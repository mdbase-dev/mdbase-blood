"""Exercise a real folder and two thread registrations through ctypes."""

from contextlib import ExitStack, closing
from concurrent.futures import ThreadPoolExecutor
import os
import sqlite3
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from mdbase_blood import Library, MdbaseError

LIB = Library.with_folders()


class FolderTests(unittest.TestCase):
    def setUp(self):
        parent = TemporaryDirectory(dir=os.environ.get("MDBASE_TEST_DIR", "build"))
        self.addCleanup(parent.cleanup)
        self.root = Path(parent.name).resolve() / "Notes λ"

    def assert_error(self, code, method, *args, **kwargs):
        with self.assertRaises(MdbaseError) as err:
            method(*args, **kwargs)
        self.assertEqual(err.exception.code, code, err.exception.reply)
        return err.exception.reply["error"]

    def test_state_journal_persists_without_changing_identity(self):
        path = self.root / ".mdbase" / "blood" / "blood-v1.sqlite"
        with LIB.open_folder(self.root, init={"timezone": "UTC"}, state_journal="wal") as db:
            record = db.create("Log.md", body="persisted\n")
        for choice, expected in ((None, "wal"), ("delete", "delete"), (None, "delete")):
            with LIB.open_folder(self.root, state_journal=choice) as db:
                self.assertEqual(db.get(record), record)
            with closing(sqlite3.connect(path)) as conn:
                self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0], expected)
                self.assertEqual(conn.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        self.assert_error("invalid_input", LIB.open_folder, self.root, state_journal="off")

    def test_sqlite_publication_is_opt_in_for_one_handle(self):
        path = self.root / ".mdbase" / "blood" / "blood-v1.sqlite"

        def token():
            with closing(sqlite3.connect(path)) as conn:
                return conn.execute("SELECT token FROM local_publication").fetchone()[0]

        with LIB.open_folder(self.root, init={"timezone": "UTC"}, commit_mode="sqlite") as db:
            record = db.create("Log.md", body="first\n")
        prior = token()
        for mode in ("journal", "sqlite", None):
            with LIB.open_folder(self.root, commit_mode=mode) as db:
                self.assertEqual(db.get(record)["body"], record["body"])
                record = db.replace(record, f"after {mode}\n", if_revision=record["revision"])
            current = token()
            self.assertEqual(current != prior, mode == "sqlite")
            prior = current
        self.assert_error("invalid_input", LIB.open_folder, self.root, commit_mode="off")

    def test_held_save_survives_handle_and_resolution(self):
        path = self.root / "Log.md"
        with LIB.open_folder(self.root, init={"timezone": "UTC"}) as db:
            record = db.create("Log.md", body="base\n")
            path.write_text("outside\n")
            saved = db.replace(record, "inside\n", if_revision=record["revision"])
            self.assertEqual(path.read_text(), "outside\n")
            db.rescan()
            self.assertEqual(db.status()["holds"], 1)
        with LIB.open_folder(self.root) as db:
            self.assertEqual(db.get(record), saved)
            self.assertEqual(db.holds()[0]["id"], saved["id"])
            db.resolve_hold(record["id"], "use", text="both\n")
            self.assertEqual(db.holds(), [])
            self.assertEqual(path.read_text(), "both\n")

    def test_commit_and_reopen(self):
        self.assert_error("not_a_collection", LIB.open_folder, self.root)
        with LIB.open_folder(self.root, init={"name": "Notes", "timezone": "UTC"}) as db:
            self.assertEqual(db.root, self.root)
            self.assertTrue(db.catalog()["valid"])
            self.assertEqual(db.types(), [])
            before = db.changes()["cursor"]
            a, b = db.batch([
                {"op": "create", "path": "A.md", "body": "Hello 🙂\n",
                 "frontmatter": {"n": 9007199254740993, "tags": ["old"]}},
                {"op": "create", "path": "B.md", "body": "See [[A]].\n"},
            ])
            self.assertEqual(db.get(a)["frontmatter"]["n"], 9007199254740993)
            self.assertEqual(db.links(a)["backlinks"], [b["id"]])
            self.assertEqual(db.validate_one(a), [])
            self.assertEqual(db.validate(), [])
            self.assertEqual(len(db.changes(before)["changes"]), 2)
            changed = db.update(a, set={"n": 3}, add={"tags": ["new"]},
                                remove={"tags": ["old"]}, if_revision=a["revision"])
            self.assertEqual(changed["frontmatter"]["tags"], ["new"])
            self.assert_error("conflict", db.update, a, body="stale\n", if_revision=a["revision"])
            result = db.query(where="n == 3", include_body=True)["records"]
            self.assertEqual([row["body"] for row in result], ["Hello 🙂\n"])
            after = db.rename(a, Path("Long name.md"), if_revision=changed["revision"])
            self.assertEqual(after["id"], a["id"])
            self.assertIn("[[Long name]]", db.document(b))
        db.close()
        with self.assertRaises(RuntimeError):
            db.get(a)
        with LIB.open_folder(self.root) as db:
            self.assertEqual(db.get("A.md"), after)
            self.assertEqual(db.get(a), after)
            (self.root / "outside.md").write_text("External\n")
            db.rescan()
            self.assertTrue(db.settle())
            self.assertTrue(db.scan_report()["accepted"])
            self.assertEqual(db.get("outside.md")["body"], "External\n")
            db.delete(after, if_revision=after["revision"])
            self.assertIsNone(db.document(a))

    def test_threads_and_nested_registration(self):
        def worker(owner):
            with self.assertRaisesRegex(RuntimeError, "creating thread"):
                owner.status()
            with self.assertRaisesRegex(RuntimeError, "creating thread"):
                owner.close()
            self.assert_error("already_hosted", LIB.open_folder, self.root, take_over=True)
            with LIB.open_folder(self.root.parent / "other", init={}) as inner:
                return inner.create("Other.md", body="worker\n")["body"]

        with LIB.open_folder(self.root, init={}) as db:
            with ThreadPoolExecutor(max_workers=1) as pool:
                self.assertEqual(pool.submit(worker, db).result(), "worker\n")
            self.assert_error("already_hosted", LIB.open_folder, self.root)
            with Library.with_folders().session({"one.md": "one\n"}) as session:
                self.assertEqual(session.snapshot()["one.md"], "one\n")
            self.assertEqual(db.create("Main.md", body="owner\n")["body"], "owner\n")

    def test_connection_limit_releases_lock(self):
        root = self.root.parent
        with ExitStack() as stack:
            for i in range(32):
                stack.enter_context(LIB.open_folder(root / f"set-{i}", init={}))
            self.assert_error("store", LIB.open_folder, self.root, init={})
            self.assertFalse((self.root / ".mdbase" / "host.json").exists())
        with LIB.open_folder(self.root, init={}) as db:
            self.assertEqual([r["path"] for r in db.query()["records"]], ["_mdbase/README.md"])

    def test_unwinding_and_invalid_input(self):
        with self.assertRaisesRegex(ValueError, "test"):
            with LIB.open_folder(self.root, init={}) as db:
                with self.assertRaisesRegex(ValueError, "range"):
                    db.create("x.md", frontmatter={"n": float("nan")})
                self.assertIsNone(db.get("x.md"))
                raise ValueError("test")
        with LIB.open_folder(self.root) as db:
            self.assertIsNone(db.get("x.md"))
        with self.assertRaises(ValueError):
            LIB.open_folder("invalid\x00path")

    def test_atomic_rejection(self):
        with LIB.open_folder(self.root, init={}) as db:
            target = db.create("Report.md", body="first\n")
            db.update(target, body="second\n")
            self.assert_error("conflict", db.batch, [
                {"op": "create", "path": "new.md"},
                {"op": "delete", "target": target, "ifRevision": target["revision"]},
            ])
            self.assertIsNone(db.get("new.md"))
            self.assertFalse((self.root / "new.md").exists())
            self.assertEqual(db.document(target), "second\n")
