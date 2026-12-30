#!/usr/bin/env python3
"""Build the optional model suite without adding dependencies to mdbase."""
from pathlib import Path
import argparse
import hashlib
import re
import os
import shutil
import subprocess

root = Path(__file__).resolve().parent.parent

cache = Path(os.getenv("BLOOD_CACHE_DIR") or Path(os.getenv("XDG_CACHE_HOME") or Path.home() / ".cache") / "blood")
vendor = root / "vendor" / "verify"
# The release kit supplies this exact package source tree. A digest over
# path + contents is independently checkable with the Python standard library.
source_digest = "10e4c9a12dee83bc822a57fcf026f23398e3b4fd1e93da5dae7fa44ce3e94b17"


def verify_key():
    lock = (root / "models/package.lock").read_text()
    return Path("v1") / "pkgs" / re.search(r'blake3:([0-9a-f]{64})', lock).group(1)


def verify_files(base):
    fingerprint = hashlib.sha256()
    files = {}
    for path in sorted(base.rglob("*")):
        if path.is_symlink():
            raise SystemExit("Unexpected verification symlink")
        if not path.is_file():
            continue
        key = path.relative_to(base).as_posix()
        fingerprint.update(key.encode() + bytes(1) + hashlib.sha256(path.read_bytes()).digest())
        files[key] = path
    if fingerprint.hexdigest() != source_digest:
        raise SystemExit("Missing or unexpected verify sources. Run make models in the source checkout.")
    return files


def prepare(work, vendored):
    # Use a stable compiler workspace for incremental checks. Models have
    # access to the identical implementation as the production package.
    inputs = {p.relative_to(root): p for p in (root / "src").glob("*.blood")}
    for rel in ["bindings/wasm/helpers.c", ".blood-version"]:
        inputs[Path(rel)] = root / rel
    for file in (root / "models").rglob("*"):
        if file.is_file() and file.name.endswith((".blood", ".lock")):
            key = file.relative_to(root / "models")
            if key in inputs:
                raise ValueError(f"Model replaces production file {key}")
            inputs[key] = file
    for file in (work / "src").glob("*.blood"):
        if file.relative_to(work) not in inputs:
            file.unlink()
    for key, path in inputs.items():
        target = work / key
        target.parent.mkdir(parents=True, exist_ok=True)
        data = path.read_bytes()
        if vendored and key == Path("package.lock"):
            target.unlink(missing_ok=True)
            continue
        if vendored and key == Path("package.blood"):
            data = data.replace(b"source: .Blood", b'source: .Path { path: "../verify" }')
        if not target.is_file() or data != target.read_bytes():
            target.write_bytes(data)


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--release", action="store_true")
    parser.add_argument("--filter", default="model:")
    args = parser.parse_args()
    vendored = vendor.is_dir()
    work = root / "build" / ("offline-models/app" if vendored else "models")
    prepare(work, vendored)
    local = root / ".tools/blood"
    command = [str(local) if local.exists() else "blood", "--frozen"]
    if args.check:
        command += ["check"]
    else:
        command += ["test", "-k", args.filter, "--engine", "native", "--show-output", "--timeout", "300"]
        if args.release:
            command.append("--release")
    if args.offline or vendored:
        command.append("--offline")
    env = dict(os.environ, BLOOD_CC=str(root / "scripts/clang-safe"),
               BLOOD_NO_VERDICT_CACHE="1", BLOOD_TOOLCHAIN="local")
    if local.exists():
        env["BLOOD_STD_STORE"] = str(root / ".tools/std-store")
    cache.mkdir(parents=True, exist_ok=True)
    env["BLOOD_CACHE_DIR"] = str(cache.resolve())
    if vendored:
        # Use a local dependency in a private workspace. The regular lock
        # requires registry receipts even with the source in the disk cache.
        verify_files(vendor)
        dependency = work.parent / "verify"
        if dependency.is_dir():
            shutil.rmtree(dependency)
        shutil.copytree(vendor, dependency)
        (work.parent / "workspace.blood").write_text('Workspace { members: ["app", "verify"] }\n')
        command.insert(3, "mdbase")
        return subprocess.run(command, cwd=work.parent, env=env).returncode
    if not args.offline:
        before = (work / "package.lock").read_bytes()
        subprocess.run([command[0], "pkg", "fetch"], cwd=work, env=env, check=True)
        if before != (work / "package.lock").read_bytes():
            raise SystemExit("Unexpected model dependency lock change")
    verify_files(cache / verify_key())
    return subprocess.run(command, cwd=work, env=env).returncode


if __name__ == "__main__":
    raise SystemExit(run())
