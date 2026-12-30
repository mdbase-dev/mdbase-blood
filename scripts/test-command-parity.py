#!/usr/bin/env python3
"""Compare equivalent disposable folders after *every* command, including failures."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
from uuid import UUID

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"
PARENT = Path(os.environ.get("MDBASE_TEST_DIR", BUILD)).resolve()
TYPE = """---
kind: mdbase.type
name: task
version: 1
schema:
  dialect: json-schema-2020-12
  value:
    type: object
    required: [title, status]
    properties:
      title: {type: string, minLength: 1}
      status: {type: string, enum: [open, done]}
---
"""
CONFIG = 'spec_version: "0.3.0"\nname: CLI test\ntimezone: UTC\n'


def snapshot(root):
    return {str(p.relative_to(root)): p.read_bytes() for p in root.rglob("*")
            if not p.is_dir() and ".mdbase" not in p.parts}


class Folder:
    def __init__(self, home, exe):
        self.exe = exe
        self.env = dict(PATH=os.environ["PATH"], HOME=str(home), TMPDIR=str(home), TZ="UTC",
                        LANG="C.UTF-8", MDBASE_PLANNER_LOG=str(home / "plan.tsv"), MDBASE_PLANNER_TARGET="rust")
        self.root = home / "notes"
        self.state = home / "profile"
        for subdir in ("_types", "tasks"):
            (self.root / subdir).mkdir(parents=True)
        (self.root / "_types/task.md").write_text(TYPE)
        (self.root / "mdbase.yaml").write_text(CONFIG)
        for name, title, status, body in [
                ("a", "Collect 样品", "open", "Δ\n"),
                ("b", "Inspect", "done", "Link [[a|sample]] and [raw](a.md)\n"),
                ("bad", "", "unknown", "Needs attention\n")]:
            (self.root / f"tasks/{name}.md").write_text(
                f'---\ntype: task\ntitle: "{title}"\nstatus: {status}\n---\n{body}')
        (home / "input.md").write_text("From a regular file\n🧭\n")
        self.ids = {}
        self.mutations = set()

    def init(self, *args):
        target = self.root.parent / "fresh"
        out = subprocess.run([self.exe, "--state-dir", self.state, "--json", "init", target, *args],
                             cwd=self.root.parent, env=self.env, text=True, capture_output=True, timeout=30)
        assert out.returncode == 0 and json.loads(out.stdout) == {"path": str(target)}, out.stderr
        return snapshot(target)

    def normalize(self, value):
        # Match IDs by first appearance across the *whole transcript*, so
        # losing a binding, accidentally reusing an ID, or inventing a new ID
        # on rename will still break comparison.
        if isinstance(value, list):
            for row in value:
                self.normalize(row)
        elif isinstance(value, dict):
            if "id" in value and "revision" in value and "path" in value:
                key = value["id"]
                assert str(UUID(key)) == key, value
                value["id"] = self.ids.setdefault(key, len(self.ids))
            if "mutation" in value and "dry_run" in value:
                key = value.pop("mutation")
                assert str(UUID(key)) == key and key not in self.mutations, key
                self.mutations.add(key)
            if "records" in value:
                self.normalize(value["records"])

    def run(self, args, text):
        cmd = [self.exe, "--state-dir", self.state, *args, "-C", self.root]
        out = subprocess.run(cmd, env=self.env, cwd=self.root.parent, input=text, text=True,
                             capture_output=True, timeout=60)
        assert 0 <= out.returncode <= 3, (args, out.stderr[:150])
        if "--json" in args or args[:2] == ("types", "show"):
            reply = json.loads(out.stdout)
            self.normalize(reply)
        else:
            reply = out.stdout
        return out.returncode, reply, out.stderr, snapshot(self.root)


def run(rust, blood):
    failures = []
    count = refusals = 0
    for args in [("--name", 'Water "🧭"'), ("--name", "Untouched", "--timezone", "Europe/Paris")]:
        count += 1
        assert rust.init(*args) == blood.init(*args), args

    def compare(*args, stdin="", write=False):
        nonlocal count, refusals
        count += 1
        before = snapshot(blood.root)
        expected = rust.run(args, stdin)
        actual = blood.run(args, stdin)
        if expected[0]:
            refusals += 1
        if not write or "--dry-run" in args or expected[0]:
            assert actual[-1] == before, f"unexpected changes for {args}"
        if actual != expected:
            diff = {}
            for k, a, b in zip(("exit", "reply", "stderr", "files"), expected, actual):
                if a == b:
                    continue
                if k == "files":
                    changes = {key for key in set(a) | set(b) if a.get(key) != b.get(key)}
                    a, b = ({key: v.get(key) for key in changes} for v in (a, b))
                diff[k] = (a, b)
            failures.append((count, args, diff))
            print(count, " ".join(args)[:110], repr(diff)[:3000], flush=True)
        return expected[1]

    def call(*args, **kw):
        return compare("--json", *args, **kw)

    def request(name, obj):
        return call(name, "--request", "-", stdin=json.dumps(obj), write=name == "batch")

    a, b, c, d = [f"tasks/{name}.md" for name in "abcd"]
    compare("read", a)
    old = call("read", a)
    call("read", b)
    call("read", "tasks/none.md")
    call("read", "tasks/bad.md")
    for path in ("list", "show"):
        args = ("types", path) if path == "list" else ("types", path, "task")
        compare(*args)
        call(*args)
    call("types", "show", "none")
    for args in [(), (a,), (b, a), ("tasks/bad.md", b), ("tasks/bad.md", "tasks/bad.md")]:
        compare("validate", *args)
        call("validate", *args)
    call("validate", "missing.md")
    for args in [(), ("--include-body",), ("--where", 'status == "open"'),
                 ("--types", "task", "--order-by", "status,-title"),
                 ("--limit", "1", "--offset", "1"), ("--order-by=-title", "--limit=1"),
                 ("--types", "task,another", "--limit", "5", "--offset", "4")]:
        compare("query", *args)
        call("query", *args)
    for q in [{"select": ["title", "file.name"], "limit": 2},
              {"select": ["title"], "where": "false"},
              {"select": [{"as": "upper", "expr": "title.upperAscii()"}]},
              {"where": "status == 'done'", "include_body": True},
              {"order_by": [{"field": "title", "direction": "desc"}], "offset": 1},
              {"limit": 0}, {"where": "a +"}, {"group_by": ["title"]}]:
        request("query", q)
    fields = '{"title":"Enter Ω","status":"open","tags":["sample","field"]}'
    create = ("create", "--path", c, "--type", "task", "--fields", fields)
    call(*create, "--body", "New!\n", "--dry-run")
    call(*create, "--body", "New!\n", write=True)
    call(*create)
    before = call("read", c)
    call("update", c, "--if-revision", "0"*64, "--body", "stale")
    call("update", c, "--if-revision", "bogus", "--body", "stale")
    call("update", c, "--body-file", "-", "--if-revision", "sha256:"+before["revision"],
         stdin="🧭\nSaved.\n", write=True)
    call("update", c, "--fields", '{"tags":null,"status":"done"}', write=True)
    call("read", c)
    call("update", c, "--fields", '{"title":""}')
    call("update", c, "--body-file", "input.md", write=True)
    compare("update", c, "--fields", '{"title":"planned"}', "--dry-run")
    call("rename", a, d, "--dry-run")
    call("rename", a, d, "--if-revision", old["revision"], write=True)
    call("read", d)
    call("read", b)
    call("rename", d, a, "--no-update-refs", write=True)
    compare("rename", a, d, "--update-refs", write=True)
    call("delete", c, "--dry-run")
    call("delete", c, write=True)
    call("read", c)
    ops = [{"op": "create", "path": c, "type": "task", "fields": json.loads(fields)},
           {"op": "update", "path": b, "fields": {"status": "open"}, "body": "updated\n"}]
    request("batch", {"ops": ops + [{"op": "delete", "path": "missing.md"}]})
    request("batch", {"ops": ops, "dry_run": True})
    request("batch", {"ops": ops})
    request("batch", {"ops": [{"op": "rename", "from": d, "to": a}, {"op": "delete", "path": c}]})
    call("query", "--include-body")
    for f in (rust, blood):
        (f.root / a).rename(f.root / "tasks/renamed.md")
        (f.root / "tasks/bad.md").unlink()
    call("query")
    call("read", "tasks/renamed.md")
    compare("validate")
    # Extended cases with typed projections, timezones, backlink predicates,
    # a guarded multi-op preview and two copies of the same write target.
    renamed = "tasks/renamed.md"
    saved = call("read", b)
    for query in [
        {"select": [{"name": "upper", "expr": "title.upperAscii()"}, "file.path"]},
        {"projections": {"key": "title.lowerAscii()"}, "select": ["key"]},
        {"select": ["file.path", "status"], "where": "file.path.endsWith('.md')"},
        {"where": "status == 'open'", "timezone": "Australia/Melbourne"},
        {"where": "false", "timezone": "Mars/Port"},
        {"where": "missing.field == 'none'"}, {"where": "42"},
        {"types": ["task"], "offset": 0, "limit": 1},
        {"where": "status == 'done'", "select": ["file.path", "title"], "limit": 2},
        {"group_by": [{"field": "status"}]},
        {"where": "has(title) && startsWith(title, 'A')"},
    ]:
        request("query", query)
    for op in [
        {"op":"rename", "from": renamed, "to": b},
        {"op":"rename", "from": renamed, "to": renamed},
        {"op":"update", "path": b, "if_revision": saved["revision"], "fields":{"done": True}},
        {"op":"create", "type":"task", "fields":{"title":"No status"}},
        {"op":"create", "type":"unknown", "path":"no.md"},
        {"op":"delete", "path":"nothing.md"},
        {"op":"delete", "path": b, "if_revision": "0"*64},
    ]:
        request("batch", {"ops":[op], "dry_run":True})
    request("batch", {"ops":[{"op":"update", "path": b, "body":"one"},
                             {"op":"delete", "path": b}], "dry_run":True})
    call("update", b, "--fields", '{"tags":["x",null,"z"],"extra":{"b":2,"a":1}}', write=True)
    call("read", b)
    call("update", b, "--body", "", write=True)
    call("update", b, "--fields", "{}", write=True)
    call("query", "--include-body", "--where", "size(title) > 0")
    call("read", b)
    call("validate")
    # CLI object iteration can change when Cargo features are unified.
    # Compare the emitted bytes, including nested arrays, non-BMP keys
    # and a scalar that cannot be round-tripped through an f64.
    nested = {"z": [{"z": 9, "a": 3}, {"🧭": 2, "\ue000": 7}], "key": 9223372036854775807}
    call("create", "--path", "order.md", "--fields", json.dumps(nested, ensure_ascii=False), write=True)
    call("read", "order.md")
    request("batch", {"ops": [{"op":"update", "path":"order.md",
                                "fields": {"y":{"d":2,"c":0}, "q":[{"b":1,"a":-8}]}}]})
    call("read", "order.md")
    print(f"Data CLI matched {count-len(failures)}/{count}, including {refusals} nonzero reference exits")
    assert not failures, [f[0] for f in failures]


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--dev", action="store_true")
    options = parser.parse_args()
    with tempfile.TemporaryDirectory(dir=PARENT, prefix="c") as tmp:
        run(Folder(Path(tmp, "rust"), BUILD / "host-planner-cli"),
            Folder(Path(tmp, "blood"), BUILD / ("data-dev" if options.dev else "mdbase-data")))
