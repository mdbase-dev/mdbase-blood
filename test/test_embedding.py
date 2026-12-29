import json
from pathlib import Path
import queue
import threading
import unittest

from mdbase_blood import Library, MdbaseError

ROOT = Path(__file__).resolve().parents[1]
LIB = Library()
FIXTURE = {"a.md": "---\nlevel: 1\nid: 9007199254740993\n---\n😀\n", "b.md": "[[a]]\n"}
OBSERVED = "2026-01-01T00:00:00Z"


class EmbeddingTests(unittest.TestCase):
    def test_raw_saved_view_plan(self):
        directory = ROOT / "examples" / "bases"
        files = {p.relative_to(directory).as_posix(): p.read_text() for p in directory.rglob("*") if p.is_file()}
        view = "Views/Projects.base"
        with LIB.session(files, now=lambda: OBSERVED) as db:
            plan = db.explain_base(view, candidate_paths=True)
            self.assertEqual(plan["counts"], {"included": 0, "excluded": 6, "unknown": 3})
            self.assertIn("due", plan["projection"]["fields"])
            self.assertNotIn("due", plan["semantic"]["fields"])
            result = db.execute_base(view)
            self.assertEqual(sorted(row["path"] for row in result["rows"]), plan["candidate_paths"])
            scanned = db.execute_base(view, candidate_scan=True, **{"x-blood-scan": True})
            self.assertEqual(scanned.pop("x-blood-scan")["skipped"], 6)
            self.assertEqual(scanned, result)

    def test_indexed_projection_survives_edits_with_proven_routing(self):
        n = 317
        files = {str(i) + ".md": f"---\nx: {i}\nname: A{i}\n---\nStraße ü\n" for i in range(n)}
        files["extra.md"] = "---\nx: 9007199254740993\nname: very very very long value\n---\n"
        settings = dict(index={"fields": ["x", "name"], "max_bytes": 16}, now=lambda: OBSERVED)
        q = dict(where="x >= 122 && x < 249", order_by=[{"field": "x", "direction": "desc"}],
                 select=["x", "file.path"], offset=30, limit=5)
        with LIB.indexed_session(files, **settings) as db:
            self.assertEqual(db.stats()["projected"], n + 1)
            self.assertTrue(db.explain_index(**q)["supported"])
            self.assertIn("SEARCH", str(db.explain_index(**q)["count"]))
            page = db.query(**q)
            self.assertEqual(page["meta"], {"total_count": 127, "has_more": True})
            self.assertEqual(page["paths"], [f"{i}.md" for i in range(218, 213, -1)])
            self.assertEqual(db.stats()["last"], "sqlite")
            self.assertEqual(db.query(where="x == 9007199254740993")["paths"], ["extra.md"])
            self.assertEqual(db.query(where='file.body.lower().contains("straße")')["meta"]["total_count"], n)
            self.assertEqual(db.query(where='name == "A1"')["paths"], ["1.md"])
            self.assertEqual(db.stats()["last"], "coverage")
            self.assertEqual(db.stats()["invalidations"], 0)
            version = db.version
            self.assertTrue(db.sync({"extra.md": None}, if_version=version)["valid"])
            self.assertFalse(db.sync({"1.md": None}, if_version=version)["valid"])
            self.assertTrue(db.explain_index(where='name == "A1"')["supported"])
            self.assertEqual(db.query(where='name == "A1"')["paths"], ["1.md"])
            db.update("123.md", {"x": -123})
            self.assertEqual(db.query(**q)["meta"]["total_count"], 126)
            self.assertEqual(db.stats()["projected"], n + 2)
            self.assertEqual(db.stats()["patches"], 2)
            self.assertTrue(db.sync({}, mtimes={"2.md": 260})["valid"])
            self.assertEqual(db.query(where="has(file.mtime)")["paths"], ["2.md"])
            db.sync({"mdbase.yaml": 'spec_version: "0.3.0"\nsettings: {timezone: UTC}\n'})
            self.assertEqual(db.stats()["rebuilds"], 2)
            db.sync({"bad.md": "---\nx: abc\n---\n"})
            returned = db.query(**q)
            self.assertEqual(returned["diagnostics"][0]["path"], "bad.md")
            self.assertEqual(db.stats()["last"], "coverage")
            with self.assertRaises(MdbaseError):
                db.query(where="1 <")
            self.assertEqual(db.stats()["invalidations"], 0)
            snapshot = db.snapshot()
        with LIB.session(snapshot, now=lambda: OBSERVED) as clean:
            self.assertEqual(clean.query(**q), returned)
        with self.assertRaises(RuntimeError):
            db.query(**q)

    def test_index_failure_cannot_repeat_a_successful_edit(self):
        with LIB.indexed_session(FIXTURE, index={"fields": ["level"]}, now=lambda: OBSERVED) as db:
            db._table.execute("PRAGMA query_only=ON")
            before = db.version
            self.assertEqual(db.update("a.md", {"level": 17})["frontmatter"]["level"], 17)
            self.assertEqual(db.version, before + 1)
            self.assertIsNone(db.stats()["indexed_version"])
            self.assertEqual(db.stats()["invalidations"], 1)
            self.assertEqual(db.query(where="level == 17")["paths"], ["a.md"])
            self.assertEqual(db.stats()["last"], "unavailable")
            self.assertEqual(db.rebuild()["indexed_version"], db.version)
            self.assertEqual(db.query(where="level == 17")["paths"], ["a.md"])
            self.assertEqual(db.stats()["last"], "sqlite")

    def test_integer_and_floating_tokens(self):
        with LIB.session({"n.md": "---\nid: 9007199254740993\nreading: 9007199254740992.0\n---\n"}) as db:
            fields = db.read("n.md")["frontmatter"]
            self.assertEqual(fields["id"], 9007199254740993)
            self.assertIs(type(fields["id"]), int)
            self.assertEqual(fields["reading"], 9007199254740992.0)
            self.assertIs(type(fields["reading"]), float)

    def test_history_and_archive(self):
        data = json.loads((ROOT / "examples/files.json").read_text())
        data["mutations"][1]["ops"][0]["content"]["key_epoch"] = 2**64 - 1
        preview = LIB.history(data)
        self.assertFalse(preview["verified"])
        log = LIB.history(data, archive=True)
        self.assertEqual(log["entries"], preview["entries"])
        result = LIB.history(log)
        self.assertTrue(result["verified"])
        self.assertEqual(result["state"]["objects"]["map"]["content"]["key_epoch"], 2**64 - 1)
        self.assertEqual(result["state"]["files"]["Trail.md"], "![map](maps/Ridge.png)\nNow a shorter note.\n")
        log["entries"][1]["effects"][0]["mtime"] = 41
        bad = LIB.history(log)
        self.assertEqual(bad["error"]["code"], "receipt_mismatch")
        self.assertEqual(bad["index"], 1)
        self.assertNotIn("state", bad)

    def test_review_and_resolve(self):
        path = "essay.md"
        original = {"path": path, "document": "---\ntitle: Base\n---\nold\n"}
        incoming = "---\ntitle: 'Incoming' # desk\n---\nincoming\n"
        with LIB.session({path: "---\ntitle: Here\n---\nhere\n"}) as db:
            preview = db.preview_merge(path, original, incoming)
            self.assertEqual([row["kind"] for row in preview["conflicts"]], ["field", "body"])
            self.assertEqual(db.merge_strategies(path, ["tags"]), {"strategies": {"tags": "union"}})
            choice = {"digest": preview["digest"], "choices": ["incoming", "current"]}
            saved = db.save(path, original, incoming, resolution=choice)
            self.assertEqual(saved["document"], "---\ntitle: 'Incoming' # desk\n---\nhere\n")
            with self.assertRaises(MdbaseError):
                db.save(path, original, incoming, resolution=choice)

    def test_local_app_review(self):
        folder = ROOT / "examples/setup"
        app = json.loads((folder / "reading.json").read_text())
        records = json.loads((folder / "starters.json").read_text())
        files = {"Library.base": (folder / "Library.base").read_text()}
        with LIB.session(files, now=lambda: OBSERVED, seed=lambda: "ac" * 32) as db:
            advisory = db.assess_definitions(app)
            self.assertEqual(advisory["scope"], "resources")
            with self.assertRaises(ValueError):
                db.apply_setup(app, advisory)
            r = db.assess_setup(app, records=records)
            self.assertEqual(r["confirmation"]["seed"], "ac" * 32)
            self.assertEqual(r["confirmation"]["clock"], OBSERVED)
            self.assertEqual(r["files"][0]["action"], "promote")
            db.apply_setup(app, r, records=records, dry_run=True)
            self.assertEqual(db.snapshot(), files)
            with self.assertRaises(MdbaseError):
                db.apply_setup(app, r, records=records[:-1])
            self.assertEqual(db.snapshot(), files)
            db.apply_setup(app, r, records=records)
            self.assertEqual(db.assess_setup(app)["status"], "current")
            self.assertEqual(db.read("Books/The Odyssey.md")["effective_frontmatter"]["status"], "unread")
            self.assertEqual(db.snapshot()["Library.base"], files["Library.base"])
            with self.assertRaises(MdbaseError):
                db.apply_setup(app, r, records=records)

    def test_migration_id_provider(self):
        files = {
            "mdbase.yaml": "spec_version: '0.2.1'\n",
            "_types/task.md": "---\nname: task\nfields:\n  id: {type: string, generated: {random: 8}}\n---\n",
        }
        self.assertFalse(LIB.migration(files)["valid"])
        review = LIB.migration(files, replace_random="ulid")
        self.assertTrue(review["valid"])
        wrong = LIB.migration(files, mode="apply", review=review, replace_random="uuid")
        self.assertFalse(wrong["valid"])
        migrated = LIB.migration(files, mode="apply", review=review, replace_random="ulid")
        installed = {**files, **migrated["changes"]}
        restored = LIB.migration(installed, mode="restore", review=review)
        self.assertEqual(restored["changes"], files)
        with self.assertRaises(ValueError):
            LIB.migration(files, replace_random="random")

    def test_migration_review(self):
        root = ROOT / "examples/legacy"
        files = {str(p.relative_to(root)): p.read_text() for p in root.rglob("*") if p.is_file()}
        report = LIB.migration(files)
        self.assertTrue(report["valid"])
        self.assertEqual(report["report"]["records_checked"], 2)
        self.assertEqual(report["changes"], {})
        proposal = LIB.migration(files, mode="apply", review=report)
        self.assertEqual(len(proposal["changes"]), 4)
        applied = {**files, **proposal["changes"]}
        restore = LIB.migration(applied, mode="restore", review=report)
        self.assertTrue(restore["valid"])
        self.assertEqual(restore["changes"]["mdbase.yaml"], files["mdbase.yaml"])
        self.assertNotIn("Reading/The Waves.mdx", restore["changes"])
        with self.assertRaises(ValueError):
            LIB.migration(files, mode="apply")

    def test_checked_in_replay(self):
        source = (ROOT / "fixtures/core.log").read_bytes()
        expected = (ROOT / "fixtures/core.expected.json").read_bytes()
        self.assertEqual(LIB.replay_bytes(source), expected)
        self.assertEqual(LIB.replay(source.decode()), json.loads(expected))
        self.assertEqual(LIB.replay("[]\n")["rejected"], 1)
        with self.assertRaises(RuntimeError):
            LIB.replay_bytes(b"\xff")
        self.assertEqual(LIB.replay("")["entries"], 0)

    def test_mapped_contract_record(self):
        root = ROOT / "examples/contracts"
        files = {str(p.relative_to(root)): p.read_text() for p in root.rglob("*") if p.is_file()}
        select = {"contract": "demo.reading", "version": "1.0.0"}
        path = "Cards/The Waves.md"
        with LIB.session(files) as db:
            view = db.get_contract(path, select)
            self.assertEqual(view["fields"]["title"], "The Waves")
            fields = {"pages": 228, "finished": True}
            mapping = db.map_contract_write(select, fields, path=path, unset=["tags"])
            self.assertEqual(mapping["patch"]["book"], {"name": "The Waves", "edition": 1931, "length": 228})
            self.assertEqual(mapping["unset"], ["topics"])
            written = db.update_contract_record(path, select, fields, unset=["tags"], if_revision=view["revision"])
            self.assertEqual(written["mapping"], mapping)
            self.assertEqual(written["contract_record"], db.get_contract(path, select))
            with self.assertRaises(MdbaseError):
                db.update_contract_record(path, select, {"title": "Old"}, if_revision=view["revision"])
            created = db.create_contract_record("More.md", select, {"title": "To the Lighthouse"})
            self.assertFalse(created["contract_record"]["fields"]["finished"])
            self.assertNotIn("read", created["frontmatter"])

    def test_pack_approval(self):
        def bundle(version):
            root = ROOT / "examples/packs/reading" / version
            return {n: (root / n).read_text() for n in ("mdbase-pack.yaml", "types/book.md")}

        v1, v2 = bundle("v1"), bundle("v2")
        files = {"Book.md": "---\ntype: book\ntitle: The Waves\n---\n"}
        with LIB.session(files) as db:
            source = {"manifest": v1["mdbase-pack.yaml"], "sources": {"types/book.md": v1["types/book.md"]}}
            self.assertEqual(db.decode_type_pack(source), v1)
            self.assertEqual(db.decode_type_pack(json.dumps(source)), v1)
            with self.assertRaises(MdbaseError):
                db.decode_type_pack({**source, "sources": {}})
            review = db.assess_type_pack(v1)
            self.assertTrue(review["applicable"])
            self.assertEqual(review["status"], "install")
            db.apply_type_pack(v1, review["assessment_digest"], dry_run=True)
            self.assertEqual(db.snapshot(), files)
            applied = db.apply_type_pack(v1, review["assessment_digest"])
            self.assertEqual(applied["staged_catalog"]["types"], ["book"])
            self.assertEqual(db.read("Book.md")["effective_frontmatter"]["status"], "unread")
            with self.assertRaises(MdbaseError):
                db.apply_type_pack(v2, review["assessment_digest"])
            review = db.assess_type_pack(v2)
            self.assertEqual(review["status"], "upgrade")
            result = db.apply_type_pack(v2, review["assessment_digest"])
            self.assertEqual(result["resources"][0]["upgrade_baseline_version"], 1)
            self.assertEqual(db.snapshot()["_types/book.md"], v2["types/book.md"])

    def test_catalog(self):
        source = (ROOT / "examples/tasks/_types/task.md").read_text()
        with LIB.session(FIXTURE, now=lambda: OBSERVED) as db:
            self.assertEqual(db.new_type_file(source)["path"], "_types/task.md")
            self.assertTrue(db.create_type(source, dry_run=True)["dry_run"])
            self.assertEqual(db.inspect_catalog()["types"], [])
            self.assertEqual(db.create_type(source)["name"], "task")
            self.assertEqual(db.inspect_catalog()["types"], ["task"])
            with self.assertRaises(MdbaseError):
                db.create_type(source)

    def test_resources(self):
        path = "_types/task.md"
        text = (ROOT / "examples/tasks" / path).read_text()
        with LIB.session(FIXTURE, now=lambda: OBSERVED) as db:
            create = {"op": "resource_put", "path": path, "doc": text, "must_not_exist": True}
            self.assertTrue(db.edit_resources([create], dry_run=True)["dry_run"])
            self.assertEqual(db.list_resources()["resources"], [])
            self.assertEqual(db.edit_resources([create])["catalog"]["types"], ["task"])
            prior = db.read_resource(path)
            self.assertEqual(prior["document"], text)
            change = db.put_resource(path, text + "\n", base_revision=prior["revision"])
            self.assertTrue(change["results"][0]["changed"])
            with self.assertRaises(MdbaseError):
                db.delete_resource(path, base_revision=prior["revision"])
            db.delete_resource(path, base_revision=db.read_resource(path)["revision"])
            self.assertEqual(db.snapshot(), FIXTURE)

    def test_editor_save(self):
        with LIB.session(FIXTURE, now=lambda: OBSERVED) as db:
            base = db.read("a.md")
            db.update("a.md", {"level": 2})
            result = db.save("a.md", base, base["document"].replace("😀", "Editing"))
            self.assertEqual(result["body"], "Editing\n")
            self.assertEqual(result["frontmatter"]["level"], 2)
            with self.assertRaises(MdbaseError) as conflict:
                db.save("a.md", base, base["document"].replace("😀", "Other"))
            detail = conflict.exception.reply["results"][0]["error"]["details"]
            self.assertEqual(detail["reason"], "body_conflict")
            self.assertEqual(db.read("a.md")["document"], result["document"])

    def test_roundtrip_and_guards(self):
        with LIB.session(FIXTURE, now=lambda: OBSERVED) as db:
            self.assertEqual(db.catalog["records"], 2)
            self.assertEqual(db.read("a.md")["body"], "😀\n")
            self.assertEqual(db.read("a.md")["frontmatter"]["id"], 9007199254740993)
            self.assertEqual(db.query(where="level == 1", limit=3)["paths"], ["a.md"])
            version = db.version
            operations = [{"op": "update", "path": "a.md", "patch": {"level": 2}}]
            self.assertTrue(db.plan(operations)["valid"])
            self.assertEqual(db.version, version)
            self.assertFalse(db.run(operations + [{"op": "read", "path": "absent.md"}])["valid"])
            self.assertEqual(db.snapshot(), FIXTURE)
            self.assertTrue(db.run(operations, if_version=version)["valid"])
            stale = db.run(operations, if_version=version)
            self.assertEqual(stale["error"]["code"], "concurrent_modification")
            self.assertEqual(db.query(where="level == 2", limit=3)["paths"], ["a.md"])
            db.rename("a.md", "new.md", update_refs=True)
            self.assertIn("[[new]]", db.read("b.md")["body"])
            db.update("b.md", {"level": 4})
            db.create("c.md", {"title": "界"}, "🌤" * 10000)
            self.assertEqual(db.read("c.md")["body"], "🌤" * 10000)
            db.delete("c.md")
            with self.assertRaises(MdbaseError) as error:
                db.read("c.md")
            self.assertFalse(error.exception.reply["valid"])
            saved = db.snapshot()
            self.assertFalse(db.sync({"mdbase.yaml": "spec_version: invalid"})["valid"])
            self.assertEqual(saved, db.snapshot())
            delta = {"new.md": None, "end.md": saved["new.md"]}
            moved = db.observe(delta, if_version=db.version)["events"]
            self.assertEqual([(x["kind"], x["observed_at"]) for x in moved],
                             [("record_renamed", OBSERVED)])
            self.assertEqual(moved[0]["path"], "end.md")
            self.assertEqual(moved[0]["previous_path"], "new.md")
            self.assertEqual(db.observe(delta)["events"], [])
            with self.assertRaises(ValueError):
                db.update("end.md", {"missing": float("nan")})
            self.assertEqual(db.read("end.md")["frontmatter"]["level"], 2)
        db.close()
        with self.assertRaisesRegex(RuntimeError, "closed"):
            db.snapshot()

    def test_nested_owners_and_rejected_opens(self):
        db = LIB.session(FIXTURE)
        try:
            with self.assertRaises(MdbaseError):
                LIB.session({"../bad.md": ""})
            with self.assertRaises(MdbaseError):
                Library().session({"mdbase.yaml": "invalid"})
            with Library().session({"independent.md": ""}) as other:
                self.assertEqual(LIB.replay('{"op":"check_path","path":"a.md"}')["results"], ["ok"])
                self.assertEqual(db.snapshot(), FIXTURE)
                self.assertEqual(other.query()["paths"], ["independent.md"])
            self.assertEqual(db.snapshot(), FIXTURE)
        finally:
            db.close()

    def test_foreign_thread_owns_its_own_session(self):
        with LIB.session(FIXTURE) as db:
            done = queue.Queue()

            def worker():
                try:
                    with self.assertRaisesRegex(RuntimeError, "creating thread"):
                        db.close()
                    with self.assertRaisesRegex(RuntimeError, "creating thread"):
                        db.read("a.md")
                    with LIB.session({"b.md": "mine"}) as own:
                        done.put(own.read("b.md")["body"])
                except BaseException as exc:
                    done.put(exc)

            thread = threading.Thread(target=worker)
            thread.start()
            thread.join()
            self.assertEqual(done.get_nowait(), "mine")
            self.assertEqual(db.snapshot(), FIXTURE)

    def test_steady_open_and_close(self):
        for i in range(100):
            with LIB.session({f"{i}.md": str(i)}) as db:
                self.assertEqual(db.version, 1)
                self.assertEqual(db.query()["paths"], [f"{i}.md"])


    def test_pages_resume_in_a_new_session_and_capture_one_clock(self):
        files = {str(i)+".md": f"---\nn: {i%3}\n---\n" for i in range(42)}
        times = {path: i for i, path in enumerate(files)}
        clock = iter([OBSERVED])
        order = [{"field": "n", "direction": "desc"}]
        options = {"order_by": order, "select": ["n", "file.mtime"], "limit": 5}
        with LIB.session(files, mtimes=times, now=lambda: next(clock)) as db:
            pages = db.pages(**options)
            first = next(pages)
            saved = json.loads(json.dumps(first["meta"]["next_cursor"]))
            first["meta"]["next_cursor"]["path"] = "altered"
            rest = list(pages)
            self.assertEqual(first["paths"]+[path for page in rest for path in page["paths"]],
                             db.query(order_by=order, clock=OBSERVED)["paths"])
            self.assertEqual(db.snapshot_with_times(), {"files": files, "mtimes": times})
            manifest = db.index_manifest(fields=["n"])
            batch = db.index_rows(fields=["n"], generation=manifest["generation"], limit=3)
            self.assertEqual(batch["next_offset"], 3)
            self.assertEqual([row["fields"][0]["kind"] for row in batch["rows"]], [2, 2, 2])
            self.assertEqual(db.index_keys([{"mtime": -1}])["keys"][0]["key"], "7fffffffffffffff3b8b87c0")
            self.assertTrue(db.profile(where="has(file.mtime)")["supported"])
            self.assertTrue(db.explain(where="has(file.mtime)")["requirements"]["mtime"])
        with LIB.session(files, mtimes=times, now=lambda: next(clock)) as db:
            self.assertEqual(db.page(after=saved, **options), rest[0])
            self.assertTrue(db.sync({}, mtimes={"0.md": None})["valid"])
            self.assertNotIn("0.md", db.snapshot_with_times()["mtimes"])
            with self.assertRaisesRegex(MdbaseError, "stale_cursor"):
                db.page(after=saved, **options)

    def test_resident_planner_preview_and_replay(self):
        fixture = json.loads((ROOT / "examples/planner.json").read_text())
        expected = LIB.history(fixture)
        with LIB.open_history(fixture["state"]) as db:
            seed = db.checkpoint()
            self.assertEqual(db.extend(fixture["mutations"], preview=True), expected["entries"])
            self.assertEqual(db.checkpoint(), seed)
            self.assertEqual(db.version, 0)
            self.assertEqual(db.extend(fixture["mutations"], if_version=0), expected["entries"])
            self.assertEqual(db.checkpoint(), expected["state"])
            self.assertEqual(db.version, len(fixture["mutations"]))
            with self.assertRaisesRegex(MdbaseError, "concurrent_modification"):
                db.checkpoint(if_version=0)
        with LIB.open_history(expected["state"]) as fresh:
            self.assertEqual(fresh.checkpoint(), expected["state"])
            self.assertEqual(fresh.version, 0)

    def test_resident_metadata_and_atomic_rollback(self):
        initial = {"files": {"first.md": "one\n"}, "mtimes": {}}
        clock = 1767225600123
        create = {"op": "create", "path": "second.md", "body": "another\n", "id": "b"}
        edit = {"op": "update", "id": "b", "patch": {"status": "done"}}
        with LIB.open_history(initial, now=lambda: OBSERVED) as db:
            self.assertEqual(db.query(where="has(file.mtime)")["paths"], [])
            before = db.preview(create, clock_ms=clock)
            self.assertIsNone(db.holder("b"))
            self.assertEqual(db.submit(create, clock_ms=clock), before)
            self.assertEqual(db.lookup("second.md"), db.holder("b"))
            self.assertEqual(db.holder("b")["mtime"], clock)
            self.assertEqual(db.page(where="has(file.mtime)")["paths"], ["second.md"])
            checkpoint = db.checkpoint()
            with self.assertRaises(MdbaseError):
                db.submit([edit, dict(create, id="collision")], clock_ms=clock+1)
            self.assertEqual(db.checkpoint(), checkpoint)
            self.assertEqual(db.version, 1)
            base = {"path": "second.md", "document": db.holder("b")["document"]}
            db.capture({"id": "b", "op": "document", "base": base,
                        "new": {**base, "document": "from disk\n"}}, clock_ms=clock+2)
            self.assertEqual(db.read("second.md")["document"], "from disk\n")
            self.assertEqual(db.holder("b")["mtime"], clock+2)
            db.submit({"op": "delete", "id": "b"}, clock_ms=clock+3)
            self.assertEqual(db.deleted("b")["document"], "from disk\n")
            self.assertEqual(db.checkpoint()["mtimes"], {})
            with self.assertRaises(TypeError):
                db.submit(edit, clock=1)
        with self.assertRaises(RuntimeError):
            db.checkpoint()


if __name__ == "__main__":
    unittest.main()
