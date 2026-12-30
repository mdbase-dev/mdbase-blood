#!/usr/bin/env python3
"""Build private source + binary archives from tracked files and named outputs."""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import platform
import stat
import subprocess
import sys
import tarfile
import tempfile

import models

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"


def output(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True).strip()


def compiler_version():
    # BLOOD_TOOLCHAIN=local prevents the launcher from fetching another version.
    # A checkout can retain .tools/blood from before a change of the pin.
    version = (ROOT / ".blood-version").read_text().strip()
    local = ROOT / ".tools/blood"
    tool = os.environ.get("BLOOD") or (str(local) if local.is_file() else "blood")
    actual = output(tool, "--version")
    if actual.split()[:2] != ["blood", version]:
        raise SystemExit(f"Cannot label this archive Blood {version} with {actual}. Run make setup or set BLOOD.")
    return version


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def sources():
    paths = output("git", "ls-files", "-z").rstrip("\0").split("\0")
    items = {}
    allowed_dirs = {"bin", "bindings", "docs", "examples", "fixtures", "lib",
                    "models", "profiles", "scripts", "src", "templates", "test"}
    allowed_files = {".blood-version", ".gitignore", "Makefile", "LICENSE", "README.md",
                     "package.blood", "package.json", "BLOOD-LICENSE.txt",
                     "PORT-LICENSE.txt", "UNICODE-LICENSE.txt"}
    for name in paths:
        if name not in allowed_files and name.split("/")[0] not in allowed_dirs:
            raise SystemExit(f"Unexpected tracked path {name!r}. Check the release file list.")
        if "\n" in name or "\\" in name:
            raise SystemExit(f"Unsupported archive path {name!r}")
        items[name] = ROOT / name
    return items


def assemble(dest, prefix, files, details, epoch):
    hashes = []
    with dest.open("wb") as raw, gzip.GzipFile(
        filename="", mode="wb", fileobj=raw, mtime=0, compresslevel=5
    ) as compressed, tarfile.open(fileobj=compressed, mode="w|") as archive:
        def add(name, data, size, mode):
            member = tarfile.TarInfo(prefix + "/" + name)
            member.size, member.mode, member.mtime = size, mode, epoch
            archive.addfile(member, data)

        for name, path in sorted(files.items()):
            st = path.lstat()
            if not stat.S_ISREG(st.st_mode):
                raise SystemExit(f"Expected a regular file at {name}")
            with path.open("rb") as f:
                add(name, f, st.st_size, 0o755 if st.st_mode & 0o111 else 0o644)
            hashes.append(f"{digest(path)}  {name}\n")
        manifest = (json.dumps(details, indent=2, sort_keys=True) + "\n").encode()
        add("BUILD.json", io.BytesIO(manifest), len(manifest), 0o644)
        hashes.append(hashlib.sha256(manifest).hexdigest() + "  BUILD.json\n")
        index = "".join(hashes).encode()
        add("SHA256SUMS", io.BytesIO(index), len(index), 0o644)


def build(frozen):
    version = compiler_version()
    package = json.loads((ROOT / "package.json").read_text())
    release = package["name"] + "-" + package["version"]
    host = platform.system().lower() + "-" + platform.machine()
    prefix = release + "-" + host + ("-offline" if frozen else "")
    extension = "dylib" if sys.platform == "darwin" else "so"
    files = sources()
    for name in ["mdbase", "mdbase.wasm", "current-helpers.wasm", "mdbase.h", "libmdbase." + extension,
                 "playground.html", "exchange.html", release + ".tgz"]:
        files["build/" + name] = BUILD / name
    if (BUILD / "mdbase-engine.node").is_file():
        files["build/mdbase-engine.node"] = BUILD / "mdbase-engine.node"
    if (BUILD / "mdbase-data").is_file():
        files["build/mdbase-data"] = BUILD / "mdbase-data"
    if (BUILD / "mdbase-local").is_file():
        files["build/mdbase-local"] = BUILD / "mdbase-local"
    if (BUILD / "libmdbase_local.so").is_file():
        for name in ("libmdbase_local.so", "mdbase_local.h"):
            files["build/" + name] = BUILD / name
    details = {
        "name": package["name"], "version": package["version"], "platform": host,
        "source_commit": output("git", "rev-parse", "HEAD"),
        "tracked_edits": bool(output("git", "status", "--porcelain", "-uno")),
        "blood_version": version, "offline_toolchain": frozen,
        "data_cli": "build/mdbase-data" in files,
        "native_library": "build/mdbase-local" in files,
        "folder_abi": "build/libmdbase_local.so" in files,
        "node_binding": "build/mdbase-engine.node" in files,
    }
    report = BUILD / "testbed.json"
    if report.is_file():
        # Testbed is optional. A report from an earlier build is never packaged.
        verified = subprocess.run(["node", "scripts/testbed-run.mjs", "--verify"],
                                  cwd=ROOT, capture_output=True)
        if verified.returncode == 0:
            files["build/testbed.json"] = report
            details["testbed_sha256"] = digest(report)
        else:
            print("Omitting stale or invalid testbed report. Refresh with make testbed.", file=sys.stderr)
    if frozen:
        compiler = ROOT / output("scripts/toolchain", "--archive")
        files["vendor/" + compiler.name] = compiler
        details["compiler_sha256"] = digest(compiler)
        for name, source in models.verify_files(models.cache / models.verify_key()).items():
            files["vendor/verify/" + name] = source
        details["verify_sources_sha256"] = models.source_digest
    epoch = int(output("git", "log", "-1", "--format=%ct"))
    with tempfile.TemporaryDirectory(prefix="package-", dir=BUILD) as temp:
        dest = Path(temp) / (prefix + ".tar.gz")
        assemble(dest, prefix, files, details, epoch)
        check = digest(dest) + "  " + dest.name + "\n"
        checksum = dest.with_name(dest.name + ".sha256")
        checksum.write_text(check)
        # Inspect and run the actual archived files before replacing any prior build.
        with tarfile.open(dest, "r:gz") as archive:
            archive.extractall(path=temp, filter="data")
        unpacked = Path(temp) / prefix
        env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", NODE_PATH="",
                   npm_config_offline="true", npm_config_update_notifier="false")
        subprocess.run([sys.executable, "scripts/check-bundle.py"], cwd=unpacked, env=env, check=True)
        if frozen:
            subprocess.run([sys.executable, "scripts/check-bundle.py", "--rebuild"],
                           cwd=unpacked, env=env, check=True)
        dest.replace(BUILD / dest.name)
        checksum.replace(BUILD / checksum.name)
        print(check.rstrip())


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--offline", action="store_true", help="include and test the compiler")
    build(parser.parse_args().offline)
