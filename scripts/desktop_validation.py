"""Check the desktop example against raw Core on the same, unmodified text."""
from pathlib import Path
import json
import subprocess
import sys

root = Path(sys.argv[1])
files = {p.relative_to(root).as_posix(): p.read_bytes().decode("utf-8")
         for p in sorted(root.rglob("*"))
         if p.is_file() and p.suffix in {".md", ".base", ".yaml", ".json"}}
ops = [{"op": "validate", "path": p} for p in files
       if p.endswith((".md", ".base")) and not p.startswith(("_types/", "_contracts/"))]
assert len(ops) == 104


def run(bin_name, mode, *messages):
    data = "".join(json.dumps(m) + "\n" for m in messages)
    reply = subprocess.check_output([bin_name, mode], input=data, text=True)
    return json.loads(reply.splitlines()[-1])["results"]


rust = run("build/mdbase-oracle", "--collection", dict(files=files, operations=ops))
native = run("build/mdbase", "--session", dict(action="open", files=files),
             dict(action="plan", operations=ops))


def project(row):
    return {**{k: row.get(k) for k in ("valid", "types", "resolved_links")},
            "diagnostics": [{k: v for k, v in i.items() if k != "message"}
                            for i in row["diagnostics"]]}


for op, old, new in zip(ops, rust, native, strict=True):
    assert project(old) == project(new), (op, old, new)
assert all(x["valid"] for x in native)
warnings = [i for x in native for i in x["diagnostics"]]
assert [(x["severity"], x["code"], x["field"]) for x in warnings] == [
    ("warning", "link_target_type_mismatch", "document")] * 3
print("Studio matched the Rust reference on 104 records, including the three document link warnings.")
