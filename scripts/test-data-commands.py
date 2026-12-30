#!/usr/bin/env python3
"""Run Connect's data_commands assertions in disposable, short-path profiles."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"
PARENT = Path(os.environ.get("MDBASE_TEST_DIR", BUILD)).resolve()
TARGETS = ["rust", "embedded", "native", "wasm", "data"]


def check(target):
    direct = target in {"data", "data-dev"}
    if target not in TARGETS + ["data-dev"]:
        raise SystemExit("Choose " + ", ".join(TARGETS))
    exe = BUILD / ("data-dev" if target == "data-dev" else "mdbase-data" if direct else "host-planner-cli")
    assert exe.is_file(), exe
    with tempfile.TemporaryDirectory(dir=PARENT, prefix="d") as tmp:
        trace = Path(tmp, "plan.tsv")
        env = dict(PATH=os.environ["PATH"], HOME=tmp, TMPDIR=tmp, TZ="UTC", LANG="C.UTF-8",
                   MDBASE_PLANNER_LOG=str(trace), MDBASE_CLI_TEST_BIN=str(exe),
                   MDBASE_TEST_DIR=tmp, MDBASE_PLANNER_TARGET="rust" if direct else target)
        args = [BUILD / "host-data-commands", "--test-threads=1"]
        if direct:
            args += ["--skip", "daemon_route_matches_in_process"]
        print(f"\n{target} with {exe.name}", flush=True)
        subprocess.run(args, env=env, cwd=ROOT, check=True)
        counts = [0, 0, 0]
        if trace.exists():
            for row in trace.read_text().splitlines():
                for i, n in enumerate(row.split("\t")[-3:]):
                    counts[i] += int(n)
        if not direct:
            assert counts[0] > 0, counts
            print(f"{target} submit, replay and recovery calls {counts}")
        return counts


if __name__ == "__main__":
    baseline = None
    for target in sys.argv[1:] or TARGETS:
        counts = check(target)
        if target not in {"data", "data-dev"}:
            if baseline is None:
                baseline = counts
            assert counts == baseline, (target, counts, baseline)
