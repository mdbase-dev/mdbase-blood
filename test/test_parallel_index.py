"""Compare cold and warm reads, link resolution and guarded writes after a parallel parse."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
EXE = ROOT / "build/mdbase-local"
COUNT = 2071  # Neither two nor four ranges divide evenly.
FIRST, LAST = "notes/0000.md", f"notes/{COUNT-1:04}.md"
PAGE = {"types": ["entry"], "where": "rank >= 0", "include_body": True, "limit": 25,
        "order_by": [{"field": "rank", "direction": "desc"}, {"field": "file.path", "direction": "asc"}]}


def populate(root):
    (root / "mdbase.yaml").write_text('spec_version: "0.3.0"\n')
    (root / "_types").mkdir()
    (root / "_types/entry.md").write_text("""---
kind: mdbase.type
name: entry
version: 1
match: {where: {type: entry}}
schema: {dialect: json-schema-2020-12, value: {type: object}}
collection:
  unique:
    - {field: slug, enforce: write}
---
""")
    (root / "notes").mkdir()
    for i in range(COUNT):
        target = (i + COUNT - 1) % COUNT
        text = (f"---\ntype: entry\nslug: ref-{i}\nrank: {i%7}\n"
                f"title: 'Test {i}: #café'\nnested:\n  - name: sub\n    value: {i}\n"
                f"---\n[[notes/{target:04}]]\n")
        (root / f"notes/{i:04}.md").write_text(text)


def request(name, **params):
    return {"name": name, "input": params}


class ColdPage(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=os.getenv("MDBASE_TEST_DIR", ROOT / "build"))
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        populate(self.root)

    def visit(self, threads, requests):
        batch = "".join(json.dumps(r) + "\n" for r in requests)
        proc = subprocess.run([EXE, "-C", self.root, "--apply", "serve"],
                              env=dict(os.environ, BLOOD_THREADS=str(threads)),
                              input=batch, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr[:500])
        replies = [json.loads(line) for line in proc.stdout.splitlines()]
        self.assertEqual(replies[0], {"ok": str(self.root)})
        self.assertEqual(len(replies), 1 + len(requests))
        return replies[1:]

    def test_ties_links_and_rejections_match_one_reader(self):
        page = request("query", query=PAGE)
        lookup = request("query", query={"where": 'slug == "ref-1201"'})
        bad = request("query", query={"where": "rank >"})
        duplicate = request("apply", ops=[{"op": "update", "target": LAST, "set": {"slug": "ref-0"}}])
        requests = [bad, lookup, page, request("links", target=FIRST), request("get", target=LAST),
                    duplicate, lookup, page, request("validate")]
        expected = self.visit(1, requests)
        self.assertIn("error", expected[0])
        self.assertEqual(expected[1]["ok"]["records"][0]["path"], "notes/1201.md")
        self.assertEqual(len(expected[2]["ok"]["records"]), 25)
        self.assertEqual(expected[3]["ok"]["outgoing"][0]["resolved"], expected[4]["ok"]["id"])
        self.assertIn("duplicate_value", json.dumps(expected[5]))
        self.assertEqual(expected[1:3], expected[6:8])
        self.assertEqual(expected[8]["ok"], [])
        for workers in [2, 4, 4, 2]:
            with self.subTest(workers=workers):
                self.assertEqual(expected, self.visit(workers, requests))

    def test_mixed_opening_groups(self):
        # Include both sides of the buffer limit, the ordinary 1 MiB
        # admission limit and invalid sources in the same directory.
        notes = self.root / "notes"
        (notes / "0005.md").write_bytes(b"letter" * 682 + b"1234")
        (notes / "0115.md").write_bytes(b"letter" * 682 + b"12345")
        (notes / "0154.md").write_bytes(b"x" * 1048577)
        (notes / "0310.md").write_bytes(b"\xff\x01")
        (notes / "0461.md").write_bytes(b"large" * 5000 + b"\xff")
        (notes / "bad?.md").write_bytes(b"not portable")
        (notes / "0450.md").write_bytes(b"")
        (notes / "outside.md").symlink_to(self.root / "mdbase.yaml")
        requests = [request("scan_report"), request("document", target="notes/0005.md"),
                    request("document", target="notes/0115.md"), request("document", target="notes/0450.md"),
                    request("query", query=PAGE)]
        expected = self.visit(1, requests)
        self.assertEqual(expected[0]["ok"]["skipped"], [
            {"path": "notes/0154.md", "reason": "oversized"},
            {"path": "notes/0310.md", "reason": "invalid_utf8"},
            {"path": "notes/0461.md", "reason": "invalid_utf8"},
            {"path": "notes/bad?.md", "reason": "forbidden_character"},
        ])
        for answer in expected[1:]:
            self.assertIn("ok", answer)
        for workers in (2, 4):
            with self.subTest(workers=workers):
                self.assertEqual(expected, self.visit(workers, requests))

    def test_prepare_index_before_an_sdk_projection(self):
        requests = [request("types"), request("query", query=PAGE), request("links", target=LAST),
                    request("validate_one", target=FIRST), request("document", target=LAST)]
        expected = self.visit(1, requests)
        self.assertEqual(expected[0]["ok"], ["entry"])
        self.assertEqual(len(expected[1]["ok"]["records"]), 25)
        self.assertEqual(expected[3]["ok"], [])
        for workers in [2, 4]:
            self.assertEqual(self.visit(workers, requests), expected)

    def test_touch_first_and_last_and_reopen(self):
        page = request("query", query=PAGE)
        first = request("get", target=FIRST)
        last = request("get", target=LAST)
        read = [page, first, last]
        before = self.visit(1, read)
        for workers in [4, 2]:
            change = request("apply", ops=[
                {"op": "update", "target": path, "ifRevision": current["ok"]["revision"],
                 "set": {"rank": workers + 100}} for path, current in zip([FIRST, LAST], before[1:])])
            answers = self.visit(workers, [page, change, *read])
            self.assertEqual(answers[0], before[0])
            self.assertIn("ok", answers[1])
            updated = answers[2:]
            self.assertEqual([row["path"] for row in updated[0]["ok"]["records"][:2]], [FIRST, LAST])
            for old, new in zip(before[1:], updated[1:]):
                self.assertEqual(old["ok"]["id"], new["ok"]["id"])
                self.assertNotEqual(old["ok"]["revision"], new["ok"]["revision"])
                self.assertEqual(new["ok"]["frontmatter"]["rank"], workers + 100)
            self.assertEqual(self.visit(1, read), updated)
            before = updated


if __name__ == "__main__":
    unittest.main()
