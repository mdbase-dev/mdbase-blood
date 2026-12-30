#!/usr/bin/env python3
"""Compare protected saves using the standalone stdio host and one folder.

Linux only. clock_getcpuclockid covers the entire host process including
worker threads. Do not use a single task's schedstat with parallel reads.
"""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
TARGET = "tasks/tsk-000001.md"
PAGE = {"types": ["task"], "where": 'status == "open"', "limit": 25, "order_by": [
    {"field": "title", "direction": "asc"}, {"field": "file.path", "direction": "asc"}]}
LIBC = ctypes.CDLL(None)
LIBC.clock_getcpuclockid.argtypes = [ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
LIBC.clock_getcpuclockid.restype = ctypes.c_int


def measure_process(pid):
    key = ctypes.c_int()
    error = LIBC.clock_getcpuclockid(pid, ctypes.byref(key))
    if error:
        raise OSError(error, os.strerror(error))
    return lambda: time.clock_gettime_ns(key.value)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def ms(ns):
    return round(ns / 1e6, 3)


def emit(**params):
    print(json.dumps(params, separators=(",", ":")), flush=True)


def visit(exe, threads, folder, expected, edits, names, observed):
    def read():
        line = proc.stdout.readline()
        assert line, (proc.poll(), "missing reply")
        value = json.loads(line)
        assert "ok" in value, str(value)[:300]
        return value["ok"]

    def call(name, **params):
        request = json.dumps({"name": name, "input": params}) + "\n"
        proc.stdin.write(request.encode())
        proc.stdin.flush()
        return read()

    saved = folder / TARGET
    start = time.perf_counter_ns()
    with subprocess.Popen([exe, "-C", folder, "--apply", "serve"],
                          env=dict(os.environ, BLOOD_THREADS=str(threads)),
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        try:
            clock = measure_process(proc.pid)
            assert read() == str(folder)
            stats = {"reopen": ms(time.perf_counter_ns()-start), "reopenCpu": ms(clock())}
            record = call("get", target=TARGET)
            assert record["revision"] == "sha256:" + digest(saved)
            if expected:
                assert (record["id"], record["revision"], record["frontmatter"]["title"]) == expected
            pages = call("query", query=PAGE)
            stats.update(throughPage=ms(time.perf_counter_ns()-start), throughPageCpu=ms(clock()))
            stats.update(pageAfterOpen=round(stats["throughPage"]-stats["reopen"], 3),
                         pageAfterOpenCpu=round(stats["throughPageCpu"]-stats["reopenCpu"], 3))
            assert len(pages["records"]) == 25
            title = record["frontmatter"]["title"]
            page = [(row["path"], row["id"], row["frontmatter"]["title"]) for row in pages["records"]]
            assert observed.setdefault(title, page) == page
            if not edits:
                return {}, None
            identity = record["id"]
            times, costs = [], []
            for n in range(edits):
                name = names[n % 2]
                assert name != record["frontmatter"]["title"]
                change = {"op": "update", "target": TARGET, "set": {"title": name}, "ifRevision": record["revision"]}
                prior_cpu = clock()
                prior = time.perf_counter_ns()
                call("apply", ops=[change])
                times.append(ms(time.perf_counter_ns() - prior))
                costs.append(ms(clock() - prior_cpu))
                changed = call("get", target=TARGET)
                assert changed["id"] == identity and changed["revision"] != record["revision"]
                assert changed["frontmatter"]["title"] == name
                assert changed["revision"] == "sha256:" + digest(saved)
                record = changed
            stats.update(save=times[0], saveCpu=costs[0], repeatedSave=statistics.median(times[1:]),
                         repeatedSaveCpu=statistics.median(costs[1:]), saves=times, costs=costs)
            # Include all live threads when checking pool and heap costs.
            status = Path(f"/proc/{proc.pid}/status").read_text().splitlines()
            stats.update({k: int(line.split()[1]) for line in status for k in ["Threads", "VmHWM"]
                          if line.startswith(k + ":")})
            return stats, (identity, record["revision"], name)
        finally:
            proc.stdin.close()
            try:
                assert proc.wait(timeout=15) == 0
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("original", type=Path)
    parser.add_argument("revised", type=Path)
    parser.add_argument("--threads", type=int, default=2)
    parser.add_argument("--baseline-threads", type=int, choices=(1, 2, 4), default=1)
    parser.add_argument("--rounds", type=int, default=8)
    parser.add_argument("--writes", type=int, default=7)
    parser.add_argument("--size", type=int, default=0, help="Use a synthetic fixture instead of the migrated vault")
    args = parser.parse_args()
    if not (2 <= args.rounds <= 100 and args.rounds % 2 == 0 and 3 <= args.writes <= 51 and args.writes % 2 == 1
            and args.threads in (1, 2, 4) and (args.size == 0 or args.size >= 200)):
        parser.error("expected even rounds, odd writes, and 1, 2 or 4 threads")
    paths = [args.original.resolve(strict=True), args.revised.resolve(strict=True)]
    digests = [digest(binary) for binary in paths]
    opts = {"size": args.size} if args.size else {"vault": True}
    files = json.loads(subprocess.check_output(["node", "--input-type=module", "-e",
        "import {fixture} from './scripts/folder-fixture.mjs';"
        "process.stdout.write(JSON.stringify(fixture(" + json.dumps(opts) + ").files))"], cwd=ROOT))
    with tempfile.TemporaryDirectory(prefix="measure-host-", dir=os.getenv("MDBASE_TEST_DIR", ROOT / "build")) as tmp:
        folder = Path(tmp).resolve()
        for path, text in files.items():
            dest = folder / path
            assert dest.resolve().is_relative_to(folder)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(text.encode())
        emit(type="settings", sha256=digests, files=len(files), rounds=args.rounds,
             writes=args.writes, threads=args.threads, baseline_threads=args.baseline_threads)
        outputs = [[], []]
        expected, observed = None, {}
        names = ["Guard A", "Guard B"]
        for r in range(args.rounds + 1):
            for i in ([1, 0] if r and r % 2 == 0 else [0, 1]):
                workers = args.threads if i else args.baseline_threads
                load = round(os.getloadavg()[0], 2)
                info, expected = visit(paths[i], workers, folder, expected, args.writes, names, observed)
                emit(type="sample", index=i, round=r, load=load, threads=workers, **info)
                if r:
                    outputs[i].append(info)
                names.reverse()
        visit(paths[1], args.threads, folder, expected, 0, names, observed)
        assert digests == [digest(binary) for binary in paths]
        for key in outputs[0][0]:
            if key in ("saves", "costs"):
                continue
            before, after = ([s[key] for s in rows] for rows in outputs)
            changes = [b - a for a, b in zip(before, after)]
            emit(type="summary", key=key, old=round(statistics.median(before), 3), new=round(statistics.median(after), 3),
                 delta=round(statistics.median(changes), 3), faster=sum(c < 0 for c in changes), pairs=len(changes))


if __name__ == "__main__":
    main()
