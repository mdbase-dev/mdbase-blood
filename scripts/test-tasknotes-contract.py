#!/usr/bin/env python3
"""Compare pinned TaskNotes assertions across two independent folder hosts."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys


ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"
SUITES = {
    "next-repository-contract.test.ts": 32,
    "next-repository-reminders.test.ts": 6,
    "next-repository-running-timers.test.ts": 1,
}
# Fail on different errors at the same assertions, including an SDK
# outcome_unknown in place of the definite invalid_record rejection.
DIFFERENCES = {
    "next-repository-contract.test.ts:141:58":
        "AssertionError: expected { …(12) } to deeply equal { …(12) }",
    "next-repository-contract.test.ts:232:73":
        "AssertionError: expected [ …(8) ] to deeply equal [ …(8) ]",
    "next-repository-contract.test.ts:535:63":
        'Error: promise resolved "{ …(40) }" instead of rejecting',
    "next-mutations.ts:253:16": "MdbaseError: `tasks/<id>.md` would not be valid",
}
TASK_PATH = re.compile(r"tasks/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.md")


def inspect(log):
    with log.open() as lines:
        [run] = [json.loads(line) for line in lines if line.startswith('{"numTotalTestSuites"')]
    suites, cases, failed = {}, {}, {}
    for suite in run["testResults"]:
        file = Path(suite["name"]).name
        if file in suites or suite["message"]:
            raise ValueError(f"Unexpected suite in {log}: {file}, {suite['message']}")
        suites[file] = len(suite["assertionResults"])
        for case in suite["assertionResults"]:
            key = file, case["fullName"]
            if key in cases:
                raise ValueError(f"Duplicate test {key}")
            messages = case["failureMessages"]
            if case["status"] == "passed" and not messages:
                cases[key] = None
                continue
            if case["status"] != "failed" or len(messages) != 1:
                raise ValueError(f"Missing or incomplete result for {key} in {log}")
            message = TASK_PATH.sub("tasks/<id>.md", messages[0].splitlines()[0])
            frame = re.search(r"/src/storage/([\w.-]+\.ts:\d+:\d+)", messages[0])
            if not frame or frame[1] in failed:
                raise ValueError(f"Unexpected failure for {key} in {log}: {message}")
            failed[frame[1]] = message
            cases[key] = (frame[1], message)
    totals = (run["numTotalTests"], run["numPassedTests"], run["numFailedTests"])
    print(f"{log.name}    {totals[1]}/{totals[0]} passed, {totals[2]} failed", flush=True)
    if suites != SUITES or totals != (39, 35, 4) or failed != DIFFERENCES:
        raise ValueError(f"TaskNotes contract results changed in {log}: {suites}, {failed}")
    return cases


def run(label, binary):
    log = BUILD / f"tasknotes-contract-{label}.log"
    print(f"Running {label} against TaskNotes in a fresh checkout", flush=True)
    with log.open("wb") as output:
        result = subprocess.run(
            ["scripts/tasknotes-app", "folder-contract", "--reporter=json"], cwd=ROOT,
            env={**os.environ, "MDBASE_DATA": str(BUILD / binary)},
            stdout=output, stderr=subprocess.STDOUT, check=False,
        )
    if result.returncode != 1:
        raise ValueError(f"Unexpected exit {result.returncode} in {log}")
    return inspect(log)


def compare(reference, blood):
    differences = [key for key in reference.keys() | blood.keys()
                   if key not in reference or key not in blood or reference[key] != blood[key]]
    if differences:
        raise ValueError(f"Host differences: {differences}")
    print(f"The two folder hosts agreed on all {len(blood)} outcomes. Both failed on")
    for key, detail in blood.items():
        if detail:
            print(f"  {detail[0]}  {key[1]}")


if __name__ == "__main__":
    if len(sys.argv) == 1:
        compare(run("connect", "reference-stdio"), run("blood", "mdbase-data"))
    elif len(sys.argv) == 3:
        compare(*(inspect(Path(path)) for path in sys.argv[1:]))
    else:
        sys.exit("Usage: scripts/test-tasknotes-contract.py [connect.log blood.log]")
