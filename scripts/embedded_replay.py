#!/usr/bin/env python3
"""Compare every recorded Connect log through the native C ABI."""
import json
from pathlib import Path
from mdbase_blood import Library

root = Path(__file__).resolve().parents[1]
logs = sorted((root / ".reference/runtime/conformance/determinism").glob("*.log"))
if not logs:
    raise SystemExit("Run make oracle first")

engine = Library()
count = 0
with engine.session({"sentinel.md": "Still resident."}) as session:
    for path in logs:
        answer = engine.replay_bytes(path.read_bytes())
        expected = path.with_suffix(".expected.json").read_bytes()
        if answer != expected:
            raise RuntimeError("Shared library replay differs in " + path.name)
        count += len(json.loads(answer)["results"])
        if session.read("sentinel.md")["body"] != "Still resident." or session.version != 1:
            raise RuntimeError("The resident session changed across replay")
print(f"C ABI matched {count} entries in {len(logs)} Rust recordings byte for byte")
