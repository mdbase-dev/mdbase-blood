"""In-process access to the native mdbase Blood engine. Python 3.10+, stdlib only."""

from __future__ import annotations

from copy import deepcopy
import ctypes as ffi
import datetime as dt
import json
from pathlib import Path
import secrets
import sqlite3
import sys
import threading
from typing import Any, Callable, Iterator, Mapping, Sequence, TypeVar
import uuid

__all__ = ["Library", "Session", "IndexedSession", "HistorySession", "LocalFolder", "MdbaseError"]

_LIMIT = 128 << 20
_WRITES = {"create", "update", "save", "rename", "delete", "batch", "create_contract_record", "update_contract_record"}
_TIMED = _WRITES | {"query", "execute_base", "explain_base", "execute_view", "evaluate_cel", "evaluate_workflow_input"}
_threads = threading.local()
Json = dict[str, Any]
Operation = Mapping[str, Any]
Operations = Operation | Sequence[Operation]
ModificationTimes = Mapping[str, int | None]
_Handle = TypeVar('_Handle', bound='_Pinned')


def _utc() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _encode(data: object) -> bytes:
    raw = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    if len(raw) > _LIMIT:
        raise ValueError("Request exceeds 128 MiB")
    return raw


def _bind(lib: ffi.CDLL) -> None:
    u64 = ffi.c_uint64
    length = ffi.c_size_t
    read = ffi.c_char_p
    write = ffi.POINTER(ffi.c_char)
    for name, result, parameters in (
        ("blood_thread_enter", ffi.c_int32, []),
        ("blood_thread_leave", None, []),
        ("blood_last_trap_code", ffi.c_int32, []),
        ("blood_last_trap_msg", ffi.c_char_p, []),
        ("mdbase_replay", u64, [read, length, write, length]),
        ("mdbase_session_new", u64, []),
        ("mdbase_session_command", u64, [u64, read, length]),
        ("mdbase_session_output", u64, [u64, write, length]),
        ("mdbase_session_close", ffi.c_bool, [u64]),
    ):
        fn = getattr(lib, name)
        fn.argtypes = parameters
        fn.restype = result

    if hasattr(lib, "mdbase_local_open"):
        for name, result, parameters in (
            ("mdbase_local_open", u64, [read, length]),
            ("mdbase_local_command", u64, [u64, read, length]),
            ("mdbase_local_output", u64, [u64, write, length]),
            ("mdbase_local_close", ffi.c_bool, [u64]),
        ):
            fn = getattr(lib, name)
            fn.argtypes = parameters
            fn.restype = result


class MdbaseError(RuntimeError):
    """A rejected operation. Inspect reply for the original Blood diagnostics."""

    def __init__(self, reply: Json):
        self.reply = reply
        self.code = (reply.get("error") or {}).get("code") if isinstance(reply.get("error"), dict) else None
        first = (reply.get("results") or [{}])[0]
        detail = (first.get("error") or first.get("diagnostics") or
                  reply.get("catalog", {}).get("diagnostics") or reply.get("error"))
        super().__init__("mdbase command rejected: " + str(detail or reply))


class Library:
    """Load a local shared library. Create one Session per collection and thread."""

    def __init__(self, path: str | Path | None = None):
        if path is None:
            filename = "libmdbase.dylib" if sys.platform == "darwin" else "libmdbase.so"
            path = Path(__file__).resolve().parents[2] / "build" / filename
        self._lib = ffi.CDLL(str(Path(path).resolve()))
        _bind(self._lib)

    @classmethod
    def with_folders(cls, path: str | Path | None = None) -> Library:
        """Load the Linux build that adds SQLite folder support to the same engine."""
        if path is None:
            path = Path(__file__).resolve().parents[2] / "build" / "libmdbase_local.so"
        return cls(path)

    def open_folder(self, root: str | Path, *, init: Mapping[str, Any] | None = None,
                    state_dir: str | Path | None = None, take_over: bool = False,
                    timezone: str | None = None, constrained: bool = False,
                    write_check: str = "folder", state_journal: str | None = None,
                    commit_mode: str | None = None) -> LocalFolder:
        options: Json = {"take_over": take_over, "constrained": constrained,
                         "preserve_order": True, "write_check": write_check}
        if commit_mode is not None:
            options["commit_mode"] = commit_mode
        if state_journal is not None:
            options["state_journal"] = state_journal
        if state_dir is not None:
            options["state_dir"] = str(state_dir)
        if init is not None:
            options["init"] = dict(init)
        if timezone is not None:
            options["timezone"] = timezone
        return LocalFolder(self, root, options)

    # Count nested calls to the same loaded library across Library instances.
    # Calling thread_leave while any session still owns an arena is unsafe.
    def _enter(self) -> None:
        counts = vars(_threads).setdefault("entries", {})
        key = self._lib._handle
        if not counts.get(key) and self._lib.blood_thread_enter() != 0:
            raise RuntimeError("Cannot register this thread with Blood")
        counts[key] = counts.get(key, 0) + 1

    def _leave(self) -> None:
        counts = _threads.entries
        key = self._lib._handle
        counts[key] -= 1
        if not counts[key]:
            del counts[key]
            self._lib.blood_thread_leave()

    def _check(self, value: int, what: str) -> int:
        code = self._lib.blood_last_trap_code()
        if code:
            text = (self._lib.blood_last_trap_msg() or b"").decode("utf-8", errors="replace")
            raise RuntimeError(f"Blood trap {code} in {what}: {text}")
        if not value:
            raise RuntimeError("Blood refused " + what)
        return value

    def replay(self, text: str) -> Json:
        """Run a stateless UTF-8 operation log and return its complete envelope."""
        return json.loads(self.replay_bytes(text.encode("utf-8")))

    def history(self, data: Mapping[str, Any], *, archive: bool = False) -> Json:
        """Plan ordered changes or verify receipts. The result contains no file bytes for attachments."""
        req = {"op": "history_log", "input": dict(data), "archive": archive}
        return json.loads(self.replay_bytes(_encode(req)))["results"][0]

    def migration(self, files: Mapping[str, str], *, mode: str = "analyze",
                  review: Mapping[str, Any] | None = None, task_contract: str | None = None,
                  replace_random: str | None = None) -> Json:
        """Plan a reviewed metadata upgrade or restoration. No filesystem access."""
        if mode not in ("analyze", "apply", "restore"):
            raise ValueError("Unknown migration mode")
        req: Json = {"op": "migration", "mode": mode, "files": dict(files)}
        if mode == "analyze" and review is not None:
            raise ValueError("Use apply or restore with a review")
        if mode != "analyze":
            if not review or review.get("mode") != "analyze" or not review.get("valid") or "confirmation" not in review:
                raise ValueError("Expected a valid migration analysis")
            req["confirmation"] = review["confirmation"]
        if task_contract is not None:
            if mode == "restore":
                raise ValueError("Unexpected contract for restore")
            req["task_contract"] = task_contract
        if replace_random is not None:
            if mode == "restore" or replace_random not in ("uuid", "ulid"):
                raise ValueError("Use replace_random uuid or ulid for analysis or apply")
            req["replace_random"] = replace_random
        return self.replay(json.dumps(req, ensure_ascii=False, allow_nan=False))["results"][0]

    def replay_bytes(self, raw: bytes) -> bytes:
        """Return exactly the UTF-8 bytes emitted by Blood, including its digest."""
        if not isinstance(raw, bytes):
            raise TypeError("Expected UTF-8 bytes")
        if len(raw) > _LIMIT:
            raise ValueError("Log exceeds 128 MiB")
        self._enter()
        try:
            out = ffi.create_string_buffer(min(max(len(raw), 4096), 2 << 20))
            n = self._check(self._lib.mdbase_replay(raw, len(raw), out, len(out)), "replay")
            if n > len(out):
                # Only the stateless replay function can be evaluated twice.
                out = ffi.create_string_buffer(n)
                if self._check(self._lib.mdbase_replay(raw, len(raw), out, n), "replay") != n:
                    raise RuntimeError("Inconsistent replay length")
            return out[:n]
        finally:
            self._leave()

    def session(self, files: Mapping[str, str], *, now: Callable[[], str] = _utc,
                seed: Callable[[], str] = lambda: secrets.token_hex(32),
                mtimes: ModificationTimes | None = None) -> Session:
        return Session(self, files, now=now, seed=seed, mtimes=mtimes)

    def indexed_session(self, files: Mapping[str, str], *, now: Callable[[], str] = _utc,
                        seed: Callable[[], str] = lambda: secrets.token_hex(32),
                        mtimes: ModificationTimes | None = None, index: Operation | None = None) -> IndexedSession:
        return IndexedSession(self, files, now=now, seed=seed, mtimes=mtimes, index=index)

    def open_history(self, state: Mapping[str, Any], *, admission: str = "synced",
                     now: Callable[[], str] = _utc) -> HistorySession:
        return HistorySession(self, state, admission=admission, now=now)


class _Pinned:
    """One checked-out Blood handle owned by the creating thread."""

    def __init__(self, library: Library, release: Callable[[int], bool]):
        self._library = library
        self._owner = threading.current_thread()
        self._release = release
        self._handle = 0
        library._enter()

    def _require_owner(self) -> None:
        if threading.current_thread() is not self._owner:
            raise RuntimeError("Use the session on its creating thread")
        if not self._handle:
            raise RuntimeError("Session is closed")

    def close(self) -> None:
        if not self._handle:
            return
        self._require_owner()
        handle, self._handle = self._handle, 0
        try:
            self._library._check(self._release(handle), "session close")
        finally:
            self._library._leave()

    def __enter__(self: _Handle) -> _Handle:
        self._require_owner()
        return self

    def __exit__(self, *_) -> None:
        self.close()


class LocalFolder(_Pinned):
    """One writable folder with a private SQLite index. Use a with block.

    A call can commit even if the reply is lost. Transport failures close
    the handle. Reopen and check the record before sending another write.
    """

    def __init__(self, library: Library, root: str | Path, options: Mapping[str, Any]):
        lib = library._lib
        if not hasattr(lib, "mdbase_local_open"):
            raise RuntimeError("Use Library.with_folders() and build with make library-shared")
        if not isinstance(root, (str, Path)) or not str(root) or "\0" in str(root):
            raise ValueError("Expected a folder path")
        raw = _encode({"root": str(root), "options": dict(options)})
        super().__init__(library, lib.mdbase_local_close)
        try:
            self._handle = library._check(lib.mdbase_local_open(raw, len(raw)), "folder open")
        except BaseException:
            library._leave()
            raise
        try:
            n = library._check(lib.mdbase_local_output(self._handle, None, 0), "open result")
            value = self._receive(n)
            if not isinstance(value, str):
                raise RuntimeError("Expected the opened folder path")
            self.root = Path(value)
        except BaseException:
            self.close()
            raise

    def _receive(self, n: int) -> Any:
        lib = self._library._lib
        out = ffi.create_string_buffer(n)
        copied = self._library._check(lib.mdbase_local_output(self._handle, out, n), "folder output")
        if copied != n:
            raise RuntimeError("Inconsistent folder reply length")
        reply = json.loads(out.raw)
        if "error" in reply:
            raise MdbaseError(reply)
        return reply["ok"]

    def call(self, name: str, params: Mapping[str, Any] | None = None) -> Any:
        self._require_owner()
        raw = _encode({"name": name, "input": {} if params is None else dict(params)})
        lib = self._library._lib
        try:
            n = self._library._check(lib.mdbase_local_command(self._handle, raw, len(raw)), "folder command")
            return self._receive(n)
        except MdbaseError:
            raise
        except BaseException:
            self.close()
            raise

    @staticmethod
    def _target(target: str | Path | Operation) -> str | Operation:
        if isinstance(target, Mapping):
            if "id" in target:
                return {"id": target["id"]}
            if "path" in target:
                return {"path": target["path"]}
            raise ValueError("Expected a path or id")
        if not isinstance(target, (str, Path)):
            raise TypeError("Expected a path or a record")
        return str(target)

    def get(self, target: str | Path | Operation) -> Json | None:
        return self.call("get", {"target": self._target(target)})

    def document(self, target: str | Path | Operation) -> str | None:
        return self.call("document", {"target": self._target(target)})

    def query(self, query: Operation | None = None, **fields: Any) -> Json:
        return self.call("query", {"query": dict(query or {}, **fields)})

    def _apply(self, op: Json) -> Json:
        return self.call("apply", {"ops": [op]})[0]

    def create(self, path: str | Path | None = None, **fields: Any) -> Json:
        if path is not None:
            fields["path"] = str(path)
        return self._apply(dict(fields, op="create"))

    def update(self, target: str | Path | Operation, *, if_revision: str | None = None, **fields: Any) -> Json:
        if if_revision is not None:
            fields["ifRevision"] = if_revision
        return self._apply(dict(fields, op="update", target=self._target(target)))

    def replace(self, target: str | Path | Operation, document: str, *, if_revision: str | None = None) -> Json:
        op = {"op": "replace", "target": self._target(target), "document": document}
        if if_revision is not None:
            op["ifRevision"] = if_revision
        return self._apply(op)

    def delete(self, target: str | Path | Operation, *, if_revision: str | None = None) -> None:
        op = {"op": "delete", "target": self._target(target)}
        if if_revision is not None:
            op["ifRevision"] = if_revision
        self.call("apply", {"ops": [op]})

    def rename(self, target: str | Path | Operation, to: str | Path, *,
               update_refs: bool = True, if_revision: str | None = None) -> Json:
        op = {"op": "rename", "target": self._target(target), "to": str(to), "updateRefs": update_refs}
        if if_revision is not None:
            op["ifRevision"] = if_revision
        return self._apply(op)

    def batch(self, ops: Sequence[Operation]) -> list[Json]:
        batch = [dict(op, target=self._target(op["target"])) if "target" in op else dict(op) for op in ops]
        return self.call("batch", {"ops": batch})

    def catalog(self) -> Json:
        return self.call("catalog")

    def types(self) -> list[str]:
        return self.call("types")

    def links(self, target: str | Path | Operation) -> Json:
        return self.call("links", {"target": self._target(target)})

    def changes(self, cursor: str | None = None) -> Json:
        return self.call("changes", {} if cursor is None else {"cursor": cursor})

    def validate(self) -> list[Json]:
        return self.call("validate")

    def validate_one(self, target: str | Path | Operation) -> list[Json]:
        return self.call("validate_one", {"target": self._target(target)})

    def holds(self) -> list[Json]:
        return self.call("holds")

    def resolve_hold(self, record_id: str, how: str, *, text: str | None = None) -> None:
        data = {"id": record_id, "how": how}
        if text is not None:
            data["text"] = text
        self.call("resolve_hold", data)

    def status(self) -> Json:
        return self.call("status")

    def scan_report(self) -> Json:
        return self.call("scan_report")

    def rescan(self) -> None:
        self.call("rescan")

    def settle(self, max_wait_ms: int = 5000) -> bool:
        return self.call("settle", {"maxWaitMs": max_wait_ms})


class _Resident(_Pinned):
    def __init__(self, library: Library, opening: Json, *,
                 now: Callable[[], str], seed: Callable[[], str]):
        self._now = now
        self._seed = seed
        self._version = 0
        self.catalog: Json = {}
        super().__init__(library, library._lib.mdbase_session_close)
        try:
            self._handle = library._check(library._lib.mdbase_session_new(), "session allocation")
        except BaseException:
            library._leave()
            raise
        try:
            self._accepted(self._send(opening))
        except BaseException:
            self.close()
            raise

    @property
    def version(self) -> int:
        return self._version

    @staticmethod
    def _accepted(reply: Json) -> Json:
        if not reply.get("valid"):
            raise MdbaseError(reply)
        return reply

    def _send(self, request: Json, if_version: int | None = None) -> Json:
        self._require_owner()
        if if_version is not None:
            request["if_version"] = if_version
        raw = _encode(request)
        lib = self._library._lib
        check = self._library._check
        try:
            n = check(lib.mdbase_session_command(self._handle, raw, len(raw)), "session command")
            out = ffi.create_string_buffer(n)
            copied = check(lib.mdbase_session_output(self._handle, out, n), "session output")
            if copied != n:
                raise RuntimeError("Inconsistent session reply length")
            result = json.loads(out.raw)
            self._version = result["version"]
            if result["valid"] and "catalog" in result:
                self.catalog = result["catalog"]
            return result
        except BaseException:
            # Never resubmit a mutation if delivery of its response failed.
            self.close()
            raise

    def _prepare(self, operations: Operations) -> list[Json]:
        self._require_owner()
        rows = [operations] if isinstance(operations, Mapping) else operations
        if not rows:
            raise ValueError("Expected at least one operation")
        instant = None
        prepared = []
        for op in rows:
            if not isinstance(op, Mapping) or not isinstance(op.get("op"), str):
                raise TypeError("Expected a collection operation")
            item = dict(op)
            starter = item["op"] == "assess_collection_setup" and item.get("records")
            first_page = item["op"] == "query_page" and "after" not in item
            if (starter or first_page or item["op"] in _TIMED) and "clock" not in item and "now" not in item:
                if instant is None:
                    instant = self._now()
                item["clock"] = instant
            if (starter or item["op"] in _WRITES) and "seed" not in item:
                item["seed"] = self._seed()
            prepared.append(item)
        return prepared

    def plan(self, operations: Operations, *, if_version: int | None = None) -> Json:
        return self._send({"action": "plan", "operations": self._prepare(operations)}, if_version)

    def _inspect(self, request: Json) -> Json:
        return self._accepted(self.plan(request))["results"][0]

    def query(self, **query: Any) -> Json:
        return self._inspect({**query, "op": "query"})

    def read(self, path: str) -> Json:
        return self._inspect({"op": "read", "path": path})

    def explain(self, **query: Any) -> Json:
        return self._inspect({**query, "op": "explain_query"})

    def profile(self, **query: Any) -> Json:
        return self._inspect({**query, "op": "query_profile"})

    def index_manifest(self, **options: Any) -> Json:
        return self._inspect({**options, "op": "index_manifest"})

    def index_rows(self, **options: Any) -> Json:
        return self._inspect({**options, "op": "index_rows"})

    def index_keys(self, entries: Sequence[Operation], *, max_bytes: int | None = None) -> Json:
        request = {"op": "index_keys", "entries": list(entries)}
        if max_bytes is not None:
            request["max_bytes"] = max_bytes
        return self._inspect(request)

    def page(self, *, after: Operation | None = None, **query: Any) -> Json:
        if after is not None:
            query["after"] = after
        return self._inspect({**query, "op": "query_page"})

    def pages(self, **query: Any) -> Iterator[Json]:
        query = deepcopy(query)
        while True:
            result = self.page(**query)
            after = deepcopy(result["meta"]["next_cursor"])
            yield result
            if after is None:
                return
            query["after"] = after

    def execute_base(self, path: str, **options: Any) -> Json:
        return self._inspect({"property_types": {}, **options, "op": "execute_base", "path": path})

    def explain_base(self, path: str, **options: Any) -> Json:
        return self._inspect({"property_types": {}, **options, "op": "explain_base", "path": path})


class Session(_Resident):
    """Resident in-memory Blood session. Use as a context manager on the creating thread."""

    def __init__(self, library: Library, files: Mapping[str, str], *,
                 now: Callable[[], str], seed: Callable[[], str], mtimes: ModificationTimes | None = None):
        args: Json = {"action": "open", "files": dict(files)}
        if mtimes is not None:
            args["mtimes"] = dict(mtimes)
        super().__init__(library, args, now=now, seed=seed)

    def run(self, operations: Operations, *, if_version: int | None = None) -> Json:
        return self._send({"action": "run", "operations": self._prepare(operations)}, if_version)

    def execute(self, operation: Operation, *, if_version: int | None = None) -> Json:
        return self._accepted(self.run(operation, if_version=if_version))["results"][0]

    def snapshot(self) -> dict[str, str]:
        return self._accepted(self._send({"action": "snapshot"}))["files"]

    def snapshot_with_times(self) -> Json:
        reply = self._accepted(self._send({"action": "snapshot", "include_mtimes": True}))
        return {"files": reply["files"], "mtimes": reply["mtimes"]}

    def sync(self, changes: Mapping[str, str | None], *, if_version: int | None = None,
             mtimes: ModificationTimes | None = None) -> Json:
        request: Json = {"action": "sync", "changes": dict(changes)}
        if mtimes is not None:
            request["mtimes"] = dict(mtimes)
        return self._send(request, if_version)

    def observe(self, changes: Mapping[str, str | None], *, if_version: int | None = None,
                previous_ids: Mapping[str, str] | None = None, file_ids: Mapping[str, str] | None = None,
                mtimes: ModificationTimes | None = None) -> Json:
        watch = {"id": "watch_" + str(uuid.uuid4()), "observed_at": self._now(),
                 "previous_ids": dict(previous_ids or {}), "file_ids": dict(file_ids or {})}
        request: Json = {"action": "sync", "changes": dict(changes), "watch": watch}
        if mtimes is not None:
            request["mtimes"] = dict(mtimes)
        return self._send(request, if_version)

    def get_contract(self, path: str, selection: Mapping[str, str]) -> Json:
        return self.execute({**selection, "op": "get_contract", "path": path})

    def map_contract_write(self, selection: Mapping[str, str], fields: Mapping[str, Any], **options: Any) -> Json:
        return self.execute({**options, **selection, "op": "map_contract_write", "fields": fields})

    def create_contract_record(self, path: str | None, selection: Mapping[str, str],
                               fields: Mapping[str, Any], **options: Any) -> Json:
        request = {**options, **selection, "op": "create_contract_record", "fields": fields}
        if path is not None:
            request["path"] = path
        return self.execute(request)

    def update_contract_record(self, path: str, selection: Mapping[str, str],
                               fields: Mapping[str, Any], **options: Any) -> Json:
        return self.execute({**options, **selection, "op": "update_contract_record", "path": path, "fields": fields})

    def decode_type_pack(self, provision: Mapping[str, Any] | str) -> dict[str, str]:
        """Resolve an inline provision to a verified manifest and source documents."""
        return self.execute({"op": "type_pack_bundle", "provision": provision})["assets"]

    @staticmethod
    def _declaration(declaration: Mapping[str, Any]) -> Json:
        key = "application" if "manifest_version" in declaration else "setup"
        return {key: dict(declaration)}

    def assess_setup(self, declaration: Mapping[str, Any], *,
                     records: Sequence[Mapping[str, Any]] = (), adopt: Mapping[str, str] | None = None,
                     clock: str | None = None, seed: str | None = None, timezone: str | None = None) -> Json:
        options = {k: v for k, v in (("clock", clock), ("seed", seed), ("timezone", timezone)) if v is not None}
        return self.execute({"op": "assess_collection_setup", **self._declaration(declaration),
                             "records": list(records), "adopt": dict(adopt or {}), **options})

    def assess_definitions(self, declaration: Mapping[str, Any], *, adopt: Mapping[str, str] | None = None) -> Json:
        return self.execute({"op": "assess_collection_resources", **self._declaration(declaration),
                             "adopt": dict(adopt or {})})

    def apply_setup(self, declaration: Mapping[str, Any], review: Mapping[str, Any], *,
                    records: Sequence[Mapping[str, Any]] = (), dry_run: bool = False) -> Json:
        if review.get("scope") != "collection" or not isinstance(review.get("confirmation"), Mapping):
            raise ValueError("Expected a full setup review")
        keys = ("clock", "timezone", "now", "seed", "adopt", "assessment_digest", "collection_revision", "provision_digest")
        guards = {k: v for k, v in review["confirmation"].items() if k in keys}
        return self.execute({"op": "apply_collection_setup", **self._declaration(declaration),
                             "records": list(records), "dry_run": dry_run, **guards})

    def assess_type_pack(self, assets: Mapping[str, str], *, pack: str = "mdbase-pack.yaml",
                         **options: Any) -> Json:
        return self.execute({**options, "op": "assess_type_pack", "pack": pack, "assets": dict(assets)})

    def apply_type_pack(self, assets: Mapping[str, str], assessment_digest: str, *,
                        pack: str = "mdbase-pack.yaml", **options: Any) -> Json:
        return self.execute({**options, "op": "apply_type_pack", "pack": pack, "assets": dict(assets),
                             "assessment_digest": assessment_digest})

    def inspect_catalog(self) -> Json:
        return self.execute({"op": "catalog"})

    def new_type_file(self, doc: str) -> Json:
        return self.execute({"op": "new_type_file", "doc": doc})

    def create_type(self, doc: str, *, dry_run: bool = False) -> Json:
        return self.execute({"op": "create_type", "doc": doc, "dry_run": dry_run})

    def list_resources(self) -> Json:
        return self.execute({"op": "list_resources"})

    def read_resource(self, path: str) -> Json:
        return self.execute({"op": "read_resource", "path": path})

    def put_resource(self, path: str, doc: str, **options: Any) -> Json:
        return self.execute({**options, "op": "resource_put", "path": path, "doc": doc})

    def delete_resource(self, path: str, **options: Any) -> Json:
        return self.execute({**options, "op": "resource_delete", "path": path})

    def edit_resources(self, operations: Sequence[Operation], *, dry_run: bool = False) -> Json:
        return self.execute({"op": "resource_batch", "operations": list(operations), "dry_run": dry_run})

    def create(self, path: str, frontmatter: Mapping[str, Any], body: str = "") -> Json:
        return self.execute({"op": "create", "path": path, "frontmatter": dict(frontmatter), "body": body})

    def update(self, path: str, patch: Mapping[str, Any], **options: Any) -> Json:
        return self.execute({**options, "op": "update", "path": path, "patch": dict(patch)})

    def merge_strategies(self, path: str, fields: Sequence[str] | None = None) -> Json:
        request: Json = {"op": "record_merge_strategies", "path": path}
        if fields is not None:
            request["fields"] = list(fields)
        return self.execute(request)

    def preview_merge(self, path: str, base: Mapping[str, Any], document: str, **options: Any) -> Json:
        original = {key: base[key] for key in ("path", "document", "revision") if key in base}
        return self.execute({**options, "op": "preview_merge", "path": path, "base": original, "document": document})

    def save(self, path: str, base: Mapping[str, Any], document: str, **options: Any) -> Json:
        original = {key: base[key] for key in ("path", "document", "revision") if key in base}
        return self.execute({**options, "op": "save", "path": path, "base": original, "document": document})

    def rename(self, source: str, target: str, **options: Any) -> Json:
        return self.execute({**options, "op": "rename", "from": source, "to": target})

    def delete(self, path: str, **options: Any) -> Json:
        return self.execute({**options, "op": "delete", "path": path})


def _index_key(cell: Json) -> bytes | None:
    if cell.get("error") == "too_wide":
        return None
    return bytes([cell["kind"]]) + bytes.fromhex(cell["key"])


class IndexedSession(Session):
    """Resident session with a disposable SQLite projection and complete fallback."""

    def __init__(self, library: Library, files: Mapping[str, str], *,
                 now: Callable[[], str], seed: Callable[[], str],
                 mtimes: ModificationTimes | None = None, index: Operation | None = None):
        self._index = deepcopy(dict(index or {}))
        self._table: sqlite3.Connection | None = None
        self._generation: str | None = None
        self._indexed_version: int | None = None
        self._stats = dict(rebuilds=0, patches=0, projected=0, queries=0, hydrated=0, fallbacks=0,
                           invalidations=0, last=None, problem=None)
        super().__init__(library, files, now=now, seed=seed, mtimes=mtimes)
        try:
            self.rebuild()
        except BaseException:
            self.close()
            raise

    def _discard(self, error: Exception | None = None) -> None:
        if error is not None:
            self._stats["invalidations"] += 1
            self._stats["problem"] = str(error)
        if self._table is not None:
            self._table.close()
        self._table = None
        self._generation = self._indexed_version = None

    def close(self) -> None:
        if self._handle:
            self._require_owner()
            try:
                self._discard()
            finally:
                super().close()

    def stats(self) -> Json:
        self._require_owner()
        return dict(self._stats, version=self.version, indexed_version=self._indexed_version,
                    generation=self._generation)

    def _send(self, request: Json, if_version: int | None = None) -> Json:
        before = self.version
        result = super()._send(request, if_version)
        if before == self.version or request["action"] not in ("run", "sync"):
            return result
        changes = request.get("changes", result.get("changes"))
        paths = set(changes or {}) | set(request.get("mtimes", {}))
        try:
            if before != self._indexed_version or changes is None:
                self.rebuild()
            else:
                self._refresh(sorted(paths))
        except Exception as exc:
            # The session commit succeeded. Never encourage a duplicate write.
            self._discard(exc)
        return result

    def rebuild(self) -> Json:
        self._require_owner()
        try:
            self._refresh(None)
        except BaseException:
            self._discard()
            raise
        return self.stats()

    def _refresh(self, paths: list[str] | None) -> None:
        manifest = self.index_manifest(**self._index)
        if manifest["version"] != 2 or manifest["projection_version"] != 5 or len(manifest["columns"]) > 16:
            raise RuntimeError("Unknown projection format")
        fields = ["k" + str(i) for i in range(len(manifest["columns"]))]
        rebuild = (paths is None or self._generation != manifest["generation"] or
                   len(paths) > 65536 or any(p.endswith("/mdbase.yaml") for p in paths))
        if rebuild:
            paths = None
            self._discard()
            self._table = sqlite3.connect(":memory:")
            self._table.execute("PRAGMA foreign_keys=ON")
            columns = "".join(", " + f + " BLOB" for f in fields)
            self._table.execute("CREATE TABLE records(path BLOB PRIMARY KEY,mtime BLOB NOT NULL,body BLOB"
                                + columns + ") WITHOUT ROWID")
            self._table.execute("CREATE TABLE record_types(path BLOB NOT NULL REFERENCES records(path) ON DELETE CASCADE,"
                                "name BLOB NOT NULL,PRIMARY KEY(path,name)) WITHOUT ROWID")
        db = self._table
        if db is None:
            raise RuntimeError("No index available")
        insert = "INSERT INTO records VALUES (" + ",".join(["?"] * (3+len(fields))) + ")"
        options = {**self._index, "generation": manifest["generation"], "limit": 256}
        loaded = 0
        consumed = 0
        expected = manifest["records"] if paths is None else len(paths)
        subset = None if paths is None else set(paths)
        with db:
            if paths is not None:
                db.executemany("DELETE FROM records WHERE path=?", ((p.encode(),) for p in paths))
                options["paths"] = paths
            while consumed < expected:
                part = self.index_rows(**options, offset=consumed)
                if part["records"] != manifest["records"] or part["generation"] != manifest["generation"]:
                    raise RuntimeError("Projection changed during indexing")
                for p in part["absent"]:
                    if subset is None:
                        raise RuntimeError("Missing record in full projection")
                    subset.remove(p)
                for row in part["rows"]:
                    if subset is not None:
                        subset.remove(row["path"])
                    path = row["path"].encode()
                    body = row.get("body")
                    db.execute(insert, (path, _index_key(row["mtime"]), body.encode() if isinstance(body, str) else None,
                                        *map(_index_key, row["fields"])))
                    db.executemany("INSERT INTO record_types VALUES (?,?)",
                                   ((path, name.encode()) for name in row["types"]))
                    loaded += 1
                step = len(part["rows"]) + len(part["absent"])
                consumed += step
                if part["next_offset"] is None:
                    break
                if not step or part["next_offset"] != consumed:
                    raise RuntimeError("Non-monotone projection offset")
            if subset or consumed != expected or db.execute("SELECT count(*) FROM records").fetchone()[0] != manifest["records"]:
                raise RuntimeError("Incomplete projection")
            if rebuild:
                db.execute("CREATE INDEX missing_body ON records(path) WHERE body IS NULL")
                for field in ["mtime", *fields]:
                    db.execute("CREATE INDEX by_" + field + " ON records(" + field + ",path)")
        self._generation = manifest["generation"]
        self._indexed_version = self.version
        self._stats["projected"] += loaded
        self._stats["rebuilds" if rebuild else "patches"] += 1
        self._stats["problem"] = None

    def _lookup(self, query: Json, explain: bool) -> Json:
        db = self._table
        if db is None or self.version != self._indexed_version:
            return dict(supported=False, reason="unavailable")
        plan = self._inspect({"op": "index_plan", "query": query, "index": self._index})
        if not plan["supported"]:
            return dict(supported=False, reason=plan["reason"])
        if self._generation != plan["generation"]:
            raise RuntimeError("Stale index generation")
        domain = list(map(bytes.fromhex, plan["domain"]))
        parameters = list(map(bytes.fromhex, plan["parameters"])) + domain
        if plan["check_sql"] and db.execute(plan["check_sql"], domain).fetchone():
            return dict(supported=False, reason="coverage")
        page = [*parameters, plan["limit"], plan["offset"]]
        if explain:
            def details(sql: str, args: list) -> list[str]:
                return [r[3] for r in db.execute("EXPLAIN QUERY PLAN " + sql, args)] if sql else []
            return dict(supported=True, check=details(plan["check_sql"], domain),
                        count=details(plan["count_sql"], parameters), window=details(plan["window_sql"], page))
        total = db.execute(plan["count_sql"], parameters).fetchone()[0]
        length = min(plan["limit"], max(0, total-plan["offset"]))
        if length > 4096:
            return dict(supported=False, reason="window")
        paths = [r[0].decode() for r in db.execute(plan["window_sql"], page)] if length else []
        rows = self._inspect({"op": "index_select", "query": query, "paths": paths})["rows"] if paths else []
        if len(paths) != length or paths != [r["path"] for r in rows]:
            raise RuntimeError("Stale index window")
        return dict(valid=True, results=rows, paths=paths,
                    meta=dict(total_count=total, has_more=plan["offset"]+length < total),
                    diagnostics=[], body_returned=bool(plan["include_body"] and paths))

    def explain_index(self, **query: Any) -> Json:
        self._require_owner()
        return self._lookup(query, True)

    def query(self, **query: Any) -> Json:
        self._require_owner()
        try:
            answer = self._lookup(query, False)
        except MdbaseError as exc:
            error = (exc.reply.get("results") or [{}])[0].get("error", {})
            if error.get("code") != "stale_index":
                return super().query(**query)
            self._discard(exc)
            answer = dict(reason="unavailable")
        except (sqlite3.Error, RuntimeError) as exc:
            self._discard(exc)
            answer = dict(reason="unavailable")
        if "reason" in answer:
            self._stats["last"] = answer["reason"]
            self._stats["fallbacks"] += 1
            return super().query(**query)
        self._stats["queries"] += 1
        self._stats["hydrated"] += len(answer["paths"])
        self._stats["last"] = "sqlite"
        return answer


class HistorySession(_Resident):
    """Planner and read indexes in one Blood handle. No disk writes or implicit mutation clock."""

    def __init__(self, library: Library, state: Mapping[str, Any], *,
                 admission: str = "synced", now: Callable[[], str] = _utc):
        super().__init__(library, {"action": "history_open", "state": dict(state), "policy": admission},
                         now=now, seed=lambda: secrets.token_hex(32))

    def checkpoint(self, *, if_version: int | None = None) -> Json:
        return self._accepted(self._send({"action": "history_checkpoint"}, if_version))["state"]

    def holder(self, identity: str) -> Json | None:
        return self._accepted(self._send({"action": "history_holder", "id": identity})).get("current")

    def lookup(self, path: str) -> Json | None:
        return self._accepted(self._send({"action": "history_holder", "path": path})).get("current")

    def deleted(self, identity: str) -> Json | None:
        return self._accepted(self._send({"action": "history_holder", "id": identity})).get("deleted")

    def extend(self, mutations: Sequence[Operation], *, if_version: int | None = None,
               preview: bool = False) -> list[Json]:
        action = "history_plan" if preview else "history_append"
        request = {"action": action, "mutations": list(mutations)}
        return self._accepted(self._send(request, if_version))["entries"]

    def append(self, ops: Operations, *, if_version: int | None = None,
               preview: bool = False, **options: Any) -> Json:
        allowed = {"source", "stage", "clock_ms", "timezone", "local_date", "seed",
                   "conflict_mode", "details", "validation"}
        if extra := options.keys() - allowed:
            raise TypeError("Unknown mutation options " + str(sorted(extra)))
        mutation = {**options, "ops": [dict(ops)] if isinstance(ops, Mapping) else list(ops)}
        return self.extend([mutation], if_version=if_version, preview=preview)[0]

    def preview(self, ops: Operations, **options: Any) -> Json:
        args = {"source": "api", "stage": "submit", "details": True, **options, "preview": True}
        return self.append(ops, **args)

    def submit(self, ops: Operations, **options: Any) -> Json:
        args = {"details": True, **options, "source": "api", "stage": "submit", "preview": False}
        return self.append(ops, **args)

    def capture(self, ops: Operations, **options: Any) -> Json:
        args = {"details": True, **options, "source": "external", "stage": "submit", "preview": False}
        return self.append(ops, **args)
