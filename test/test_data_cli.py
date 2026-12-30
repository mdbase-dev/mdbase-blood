"""Black-box checks for the offline data commands. No Connect checkout needed."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
BIN = ROOT / "build" / os.environ.get("DATA_CLI", "mdbase-data")
PARENT = Path(os.environ.get("MDBASE_TEST_DIR", ROOT / "build")).resolve()


class DataCommandTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=PARENT)
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.state = self.home / "state"
        self.folder = self.home / "n"
        self.folder.mkdir()
        self.note = self.folder / "a.md"
        self.note.write_bytes(b"---\r\ntitle: One\r\n---\r\nLine 1\r\n")
        (self.folder / "b.md").write_text("See [[a]] and [[a|here]]\n")
        (self.folder / "mdbase.yaml").write_text('spec_version: "0.3.0"\nname: Test\n')
        self.env = dict(PATH=os.environ["PATH"], HOME=str(self.home), TZ="UTC", LANG="C.UTF-8")

    def cmd(self, *args, code=0, state=True, stdin="", env=None):
        options = ["--state-dir", self.state] if state else []
        out = subprocess.run([BIN, *options, "--json", *args], cwd=self.folder,
                             input=stdin, text=True, capture_output=True,
                             env={**self.env, **(env or {})}, timeout=30)
        self.assertEqual(out.returncode, code, (args, out.stdout[:350], out.stderr[:200]))
        return json.loads(out.stdout)

    def unchanged(self, *args, **options):
        def files():
            return {file.name: file.read_bytes() for file in self.folder.iterdir() if file.is_file()}
        before = files()
        outcome = self.cmd(*args, **options)
        self.assertEqual(files(), before)
        return outcome

    def test_init_and_reopen(self):
        path = self.home / "init/new"
        result = self.cmd("init", path, "--name", 'One "two"', "--timezone", "Australia/Melbourne")
        self.assertEqual(result["path"], str(path))
        config = (path / "mdbase.yaml").read_text()
        self.assertIn('timezone: "Australia/Melbourne"', config)
        self.assertIn('name: "One \\"two\\""', config)
        self.assertTrue((path / "_mdbase/README.md").is_file())
        self.cmd("init", "--name", "Other", path)
        self.assertEqual(config, (path / "mdbase.yaml").read_text())
        rows = self.cmd("-C", path, "query")["records"]
        self.assertEqual([row["path"] for row in rows], ["_mdbase/README.md"])
        other = self.home / "machine"
        self.cmd("init", other, env={"TZ": "Europe/Paris"})
        self.assertIn('timezone: "Europe/Paris"', (other / "mdbase.yaml").read_text())
        invalid = self.home / "invalid"
        self.cmd("init", invalid, "--timezone", "Never/Here", code=1)
        self.assertFalse((invalid / "mdbase.yaml").exists())

    def test_read_and_guarded_write(self):
        row = self.cmd("read", "a.md")
        self.assertEqual(row["document"].encode(), self.note.read_bytes())
        self.assertEqual(len(row["revision"]), 64)
        text = self.cmd("update", "a.md", "--body-file", "-", "--if-revision", row["revision"],
                        stdin="🌊\n")["records"][0]
        self.assertEqual(row["id"], text["id"])
        self.assertNotEqual(row["revision"], text["revision"])
        self.assertEqual(self.cmd("read", "a.md")["body"], "🌊\n")
        err = self.unchanged("delete", "a.md", "--if-revision", row["revision"], code=1)
        self.assertEqual(err["error"]["reason"], "revision")

    def test_preview_matches_persisted_files_and_ids(self):
        initial = self.cmd("read", "a.md")
        proposed = self.unchanged("rename", "a.md", "new.md", "--dry-run")
        self.assertTrue(proposed["dry_run"])
        self.assertEqual(self.cmd("read", "a.md"), initial)
        self.assertEqual({r["path"] for r in proposed["records"]}, {"new.md", "b.md"})
        saved = self.cmd("rename", "a.md", "new.md")
        self.assertFalse(saved["dry_run"])
        self.assertEqual(proposed["records"], saved["records"])
        self.assertEqual(initial["id"], self.cmd("read", "new.md")["id"])
        self.assertEqual(self.cmd("read", "b.md")["body"], "See [[new]] and [[new|here]]\n")

    def test_request_batch_preview_and_rejections(self):
        ops = [dict(op="update", path="a.md", fields=dict(title="X"))]
        for flag in [False, True]:
            dry = ["--dry-run"] if flag else []
            payload = json.dumps(dict(ops=ops, dry_run=not flag))
            self.assertTrue(self.unchanged("batch", "--request", "-", *dry, stdin=payload)["dry_run"])
        for invalid in [
            "{", "0", "[]", '{"ops":[]}', '{"ops":[{}]}',
            json.dumps(dict(ops=ops, dry_run="true")),
            json.dumps(dict(ops=ops, pretend=True)),
            json.dumps(dict(ops=[dict(ops[0], unknown="bad")])),
            json.dumps(dict(ops=[dict(op="rename", **{"from": "a.md"}, to="b.md", update_refs=1)])),
            json.dumps(dict(ops=ops + [dict(op="delete", path="missing.md")])),
            json.dumps(dict(ops=ops + [dict(op="update", path="b.md", if_revision="0"*64)])),
        ]:
            with self.subTest(invalid=invalid):
                self.unchanged("batch", "--request", "-", stdin=invalid, code=1)

    def test_reject_ambiguous_or_unsafe_inputs(self):
        for args in [
            ["update", "a.md", "--body=x", "--body-file", "-"],
            ["rename", "a.md", "c.md", "--update-refs", "--no-update-refs"],
            ["update", "a.md", "--fields", "{title:hello}"],
            ["update", "a.md", "--fields", "[]"],
            ["delete", "a.md", "--dry-run=false"], ["delete", "a.md", "--dry_run"],
            ["delete", "a.md", "-C", ".", "--root=."],
            ["create", "--path", "../outside.md"], ["create", "--path", ".mdbase/x.md"],
            ["query", "--request=-", "--types=task"], ["batch"],
        ]:
            with self.subTest(args=args):
                self.unchanged(*args, code=1)
        self.assertFalse((self.home / "outside.md").exists())
        self.assertFalse((self.folder / ".mdbase/x.md").exists())

    def test_json_field_order_matches_the_rust_cli(self):
        fields = '{"z":"first","a":"second","m":[1,2]}'
        self.cmd("create", "--path", "order.md", "--fields", fields)
        doc = self.cmd("read", "order.md")["document"]
        self.assertLess(doc.index("m:"), doc.index("z:"))
        self.assertLess(doc.index("a:"), doc.index("m:"))
        self.cmd("update", "order.md", "--fields", '{"a":null}')
        self.assertNotIn("a", self.cmd("read", "order.md")["frontmatter"])

    def test_cli_key_order_reaches_nested_arrays_and_preserves_numbers(self):
        fields = {"x": [{"z": 9, "a": 3}, {"z": 1, "a": -8}], "key": 9223372036854775807}
        self.cmd("create", "--path", "nested.md", "--fields", json.dumps(fields))
        saved = self.cmd("read", "nested.md")
        self.assertEqual(saved["frontmatter"], fields)
        doc = saved["document"]
        self.assertLess(doc.index("key:"), doc.index("x:"))
        self.assertLess(doc.index("a: 3"), doc.index("z: 9"))
        self.assertLess(doc.index("a: -8"), doc.index("z: 1"))
        self.cmd("update", "nested.md", "--fields", '{"x":[{"s":2,"b":5}]}')
        changed = self.cmd("read", "nested.md")["document"]
        self.assertLess(changed.index("b: 5"), changed.index("s: 2"))

    def test_profile_overlap_prevents_open(self):
        for state in [self.state, self.home / ".local/state/mdbase"]:
            state.mkdir(parents=True)
            file = state / "collections.json"
            for path, code, reason in [(self.folder, 3, "daemon_not_running"),
                                       (self.home, 3, "daemon_not_running"),
                                       (self.folder / "nested", 1, "contains_collection")]:
                file.write_text(json.dumps(dict(schema_version=1, collections=[dict(root=str(path))])))
                outcome = self.unchanged("delete", "a.md", state=state == self.state, code=code)
                self.assertEqual(outcome["error"]["reason"], reason)
                self.assertFalse((self.folder / ".mdbase").exists())
        result = self.unchanged("delete", "a.md", state=False, env={"MDBASE_HOME": str(self.state)}, code=1)
        self.assertEqual(result["error"]["reason"], "contains_collection")

    def test_bad_profile_fails_closed(self):
        self.state.mkdir()
        file = self.state / "collections.json"
        for content in ["{", "[]", '{"schema_version":2,"collections":[]}',
                        '{"schema_version":1,"collections":[{"root":"relative"}]}']:
            file.write_text(content)
            self.assertEqual(self.unchanged("delete", "a.md", code=1)["error"]["reason"], "registry")
        self.unchanged("delete", "a.md", "--collection", "unknown", code=3)
        self.assertFalse((self.folder / ".mdbase").exists())


if __name__ == "__main__":
    unittest.main()
