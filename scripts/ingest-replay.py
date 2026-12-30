#!/usr/bin/env python3
"""Reproduce extra head checks in Connect's interrupted-import tests.

Run the original test executable against the actual native Blood process.
The relay holds the writer's first head reply until the test's snapshot
observer has replayed that exact decision twice. It never invents replies.
"""
from hashlib import sha256
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parent.parent
ENGINE = ROOT / "build/mdbase"
TEST = ROOT / "build/host-local-host-ingest_crash"


def relay():
    writer = "MDBN_INGEST_CRASH_CHILD" in os.environ
    child = subprocess.Popen([ENGINE, "--session"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        for line in sys.stdin.buffer:
            child.stdin.write(line)
            child.stdin.flush()
            result = child.stdout.readline()
            assert result.endswith(b"\n"), "missing Blood response"
            mutation = json.loads(line)["mutation"]
            if mutation["stage"] == "head" and mutation["ops"][0]["op"] == "resource_put":
                # Only compare complete planner inputs and outputs. The same
                # mutation may be observed at different points in the import.
                pair = sha256(line).hexdigest() + " " + sha256(result).hexdigest()
                if writer:
                    Path("initial").write_text(pair)
                    start = time.monotonic()
                    while not Path("observed").exists():
                        if time.monotonic() - start > 30:
                            raise TimeoutError("observer did not replay the pending declaration")
                        time.sleep(0.01)
                else:
                    with open("probes", "a") as log:
                        print(pair, file=log)
                    if len(Path("probes").read_text().splitlines()) >= 2:
                        Path("observed").touch()
            sys.stdout.buffer.write(result)
            sys.stdout.buffer.flush()
    finally:
        child.stdin.close()
        child.wait()


def exercise(name):
    parent = os.getenv("MDBASE_TEST_DIR") or ROOT / "build"
    with tempfile.TemporaryDirectory(prefix="head-replay-", dir=parent) as work:
        folder = Path(work).resolve()
        (folder / "build").mkdir()
        (folder / "build/mdbase").symlink_to(Path(__file__).resolve())
        counts = folder / "counts"
        env = dict(os.environ, MDBASE_TEST_DIR=str(folder), TMPDIR=str(folder),
                   MDBASE_PLANNER_LOG=str(counts), MDBASE_PLANNER_TARGET="native")
        # A failed test can leave a stopped writer waiting for its observer.
        proc = subprocess.Popen([TEST, "--test-threads=1", "--exact", name, "--nocapture"],
                                cwd=folder, env=env, start_new_session=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        try:
            output, _ = proc.communicate(timeout=360)
            assert proc.returncode == 0 and "1 passed; 0 failed" in output, output[-1400:]
        finally:
            if proc.returncode is None or proc.returncode != 0:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait()
        initial = (folder / "initial").read_text()
        probes = (folder / "probes").read_text().splitlines()
        assert len(probes) >= 2 and all(p == initial for p in probes), probes
        thread, submit, head, recovery = counts.read_text().strip().split("\t")
        assert thread == name and int(submit) == 30 and int(recovery) == 0
        assert int(head) == 30 + len(probes), (head, len(probes))
        print(name, submit, "submits,", head, "heads including", len(probes),
              "byte-identical declaration replays")


if __name__ == "__main__":
    if sys.argv[1:] == ["--session"]:
        relay()
    else:
        if not TEST.is_file():
            sys.exit("Run make planner-host-tests first")
        for case in ["power_loss_image_mid_ingest_converges", "sigkill_mid_ingest_converges"]:
            exercise(case)
