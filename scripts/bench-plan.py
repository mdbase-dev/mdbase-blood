#!/usr/bin/env python3
"""Measure the three Blood commands in a guarded task save, without Rust or disk I/O."""
import argparse
import csv
import ctypes
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from time import process_time_ns

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "bindings" / "python"))
from mdbase_blood import Library, _encode


def task_edit(files, run):
    # Use the ordinary fixture migration, a fixed clock and fixture-only IDs.
    # No packet log or access to the host's actual records is needed.
    task = "tasks/tsk-000001.md"
    ids = {path: f"00000000-0000-7000-8000-{i:012x}" for i, path in enumerate(sorted(files))}
    mutation = dict(source="api", stage="submit", validation="warn", clock_ms=1798656491701,
                    timezone="Australia/Melbourne", local_date="2026-12-31", seed="a" * 64,
                    conflict_mode="reject", ops=[dict(patch={"title": "Bench B"}, unset=[], add={},
                    remove={}, body_edits=[], base=[], require_live=False, op="update", id=ids[task])])
    definitions = {k: files[k] for k in sorted(files) if k.startswith("_types/") or k == "mdbase.yaml"}
    assert len(definitions) == 18 and len(files) == 10018

    def packet(tag=None, coverage=None, head=False):
        records = {task: files[task]}
        if coverage:
            records.update({k: files[k] for k in coverage["paths"] if k in files})
            assert len(records) == 6
        state = dict(pinned_roles=True, files={**({} if tag else definitions), **records},
                     ids={ids[k]: k for k in records}, tombstones={}, objects={}, file_tombstones={},
                     retained_bodies={}, inclusion=dict(include=["image", "audio", "video", "pdf", "other"],
                                                        exclude=[], max_size=None))
        change = dict(mutation, stage="head", validation="error") if head else mutation
        return _encode(dict(action="plan_mutation", protocol="mdbase-blood/plan/1", focused=True,
                            remember_catalog=True, catalog_ref=tag, coverage=coverage,
                            inbound=None, state=state, mutation=change))

    warm = json.loads(run(packet()))
    assert warm["need"] == "candidates" and warm["catalog_tag"]
    tag = warm["catalog_tag"]
    requests = [packet(tag), packet(tag, warm["coverage"]), packet(tag, head=True)]
    answers = [run(raw) for raw in requests]
    assert json.loads(answers[0]) == warm
    for answer in answers[1:]:
        reply = json.loads(answer)
        assert reply["catalog_tag"] == tag and reply["valid"] and reply["plan"]["status"] == "applied"
        effect, = reply["plan"]["effects"]
        assert effect["path"] == task and effect["id"] == ids[task] and "Bench B" in effect["document"]
    return requests, answers


def measure(path, files, count):
    lib = Library(path)
    api = lib._lib
    buf = ctypes.create_string_buffer(65536)
    lib._enter()
    try:
        session = lib._check(api.mdbase_session_new(), "allocation")
        try:
            def run(raw):
                length = lib._check(api.mdbase_session_command(session, raw, len(raw)), "command")
                if length > len(buf) or api.mdbase_session_output(session, buf, len(buf)) != length:
                    raise ValueError("Unexpected plan size")
                return buf[:length]

            requests, answers = task_edit(files, run)
            durations = [0, 0, 0]
            for _ in range(count):
                for i, raw in enumerate(requests):
                    start = process_time_ns()
                    response = run(raw)
                    durations[i] += process_time_ns() - start
                    if response != answers[i]:
                        raise ValueError(f"Plan changed on command {i}")
            times = [round(ns / count / 1000, 1) for ns in durations]
            return hashlib.sha256(b"\n".join(answers)).hexdigest(), times + [round(sum(times), 1)]
        finally:
            lib._check(api.mdbase_session_close(session), "close")
    finally:
        lib._leave()


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--rounds", type=int, default=12)
    args.add_argument("--edits", type=int, default=170)
    args.add_argument("libraries", nargs="*", default=[ROOT / "build" / "libmdbase.so"])
    config = args.parse_args()
    if not __debug__ or min(config.rounds, config.edits) < 1:
        args.error("Use positive counts and leave Python assertions enabled")
    source = """import {fixture} from './scripts/folder-fixture.mjs';
    process.stdout.write(JSON.stringify(fixture({vault:true}).files));"""
    files = json.loads(subprocess.check_output(
        ["node", "--no-warnings", "--input-type=module", "-e", source], cwd=ROOT))
    writer = csv.writer(sys.stdout, lineterminator="\n")
    writer.writerow(["library", "round", "load", "submitUs", "withCandidatesUs", "headUs", "totalUs", "proof"])
    proof = None
    for i in range(config.rounds):
        for path in config.libraries[::(1 if i % 2 == 0 else -1)]:
            load = os.getloadavg()[0]
            digest, times = measure(path, files, config.edits)
            if proof and digest != proof:
                raise ValueError("Libraries returned different replies")
            proof = digest
            writer.writerow([path, i + 1, round(load, 2), *times, proof])
            sys.stdout.flush()


if __name__ == "__main__":
    main()
