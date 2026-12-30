#!/usr/bin/env python3
"""Check a trusted, extracted mdbase-blood release without the original checkout."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent


def check_files():
    files = []
    for row in (ROOT / "SHA256SUMS").read_text().splitlines():
        expected, name = row.split("  ", 1)
        item = ROOT / name
        if item.is_symlink() or not item.resolve().is_relative_to(ROOT):
            raise SystemExit(f"Unexpected manifest path {name}")
        with item.open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != expected:
                raise SystemExit(f"Checksum mismatch for {name}")
        files.append(name)
    print(f"{len(files)} verified files", flush=True)
    return files


def check_clients(folder, env, stage, package=None):
    def run(*cmd, **options):
        return subprocess.check_output(cmd, env=env, text=True, cwd=folder, timeout=120, **options)

    query = ["-C", "examples/tasks", "query", "--where", 'status == "open"',
             "--select", "title,priority", "--sort", "priority"]
    result = json.loads(run("build/mdbase", *query))
    if result["paths"] != ["Tasks/Print maps.md", "Tasks/Check permits.md"]:
        raise SystemExit("Native example paths differ")
    for args in ([], ["--native"]):
        actual = json.loads(run("node", "bin/mdbase-blood.mjs", *args, *query))
        if actual != result:
            raise SystemExit("JS and native queries differ")
    print(run("node", "scripts/compare.mjs").strip())
    if (folder / "build/mdbase-data").is_file():
        run(sys.executable, "-B", "test/test_data_cli.py")
        print("Verified standalone data commands")
    if (folder / "build/mdbase-local").is_file():
        run("node", "--no-warnings", "examples/local.mjs", "standalone")
        print("Verified standalone SQLite folder client")
    if (folder / "build/libmdbase_local.so").is_file():
        print(run("scripts/test-library-abi").strip())
        run(sys.executable, "-B", "-m", "unittest", "discover", "-s", "test", "-p", "test_library.py")
    if (folder / "build/mdbase-engine.node").is_file():
        run("node", "--no-warnings", "--test", "--test-concurrency=1", "test/node-embedding.mjs")
        print("Verified embedded Node sessions and worker cleanup")
    for backend in ["native", "wasm"]:
        run("node", "--no-warnings", "examples/local.mjs", backend)
        run("node", "--no-warnings", "examples/fieldwork.mjs", backend)
    ext = "dylib" if sys.platform == "darwin" else "so"
    probe = stage / "probe"
    run(env.get("CC", "cc"), "-std=c11", "-pthread", "-Ibuild", "test/embedding.c",
        "build/libmdbase." + ext, "-o", probe)
    print(run(probe).strip())
    run(sys.executable, "-B", "-m", "unittest", "discover", "-s", "test", "-p", "test_embedding.py")
    print("Verified direct and JS CLIs, both folder backends, C and Python", flush=True)
    if package is not None:
        client = stage / "consumer"
        client.mkdir()
        (client / "package.json").write_text('{"private":true,"type":"module"}\n')
        subprocess.check_call(["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund",
                               "--no-package-lock", "--offline", str(package)], cwd=client, env=env)
        installed = client / "node_modules" / ".bin" / "mdbase-blood"
        if json.loads(run(installed, *query)) != result:
            raise SystemExit("Installed package query differs")
        # Exercise the exact packaged export conditions in a new npm project.
        subprocess.check_call(["node", "--input-type=module", "-e", """
          import {readFileSync} from 'node:fs';
          import {openWasmSession} from 'mdbase-blood';
          import {openBrowserLibrary} from 'mdbase-blood/browser';
          const bytes=readFileSync(new URL(import.meta.resolve('mdbase-blood/mdbase.wasm')));
          const s=await openWasmSession(bytes,{'example.md':'Text'});
          if ((await s.read('example.md')).body!=='Text'||typeof openBrowserLibrary!=='function')
            throw Error('Bad packaged session');
          await s.close();
          if (process.argv[1] === 'embedded') {
            const {openEmbedded}=await import('mdbase-blood/embedded');
            const other=await openEmbedded().openSession({'B.md':'from the installed library'});
            if ((await other.read('B.md')).body!=='from the installed library') throw Error('Bad Node binding');
            await other.close();
          }
        """, "embedded" if (folder / "build/mdbase-engine.node").is_file() else "wasm"], cwd=client, env=env)
        print("Verified offline package installation and WASM export", flush=True)


def environment(stage, root):
    env = {k: v for k, v in os.environ.items() if not k.startswith("BLOOD_")
           and k not in {"NODE_PATH", "NODE_OPTIONS", "MAKEFLAGS", "MAKELEVEL", "MFLAGS",
                         "MDBASE_NATIVE", "MDBASE_DEV", "MDBASE_TEST_DIR", "PYTHONHOME"}}
    tools = stage / "commands"
    tools.mkdir()
    for name in ["curl", "wget"]:
        script = tools / name
        script.write_text('#!/bin/sh\necho "Compiler download attempted" >&2\nexit 1\n')
        script.chmod(0o755)
    search = [p for p in os.get_exec_path(env) if p and Path(p).name != ".tools"]
    env.update(BLOOD_CACHE_DIR=str(stage / "cache"), BLOOD_JOBS="1", BLOOD_TOOLCHAIN="local",
               TMPDIR=str(stage), PYTHONDONTWRITEBYTECODE="1", PYTHONPATH=str(root / "bindings/python"),
               PATH=os.pathsep.join([str(tools), *search]),
               npm_config_cache=str(stage / "npm"), npm_config_offline="true",
               npm_config_update_notifier="false")
    return env


def check(rebuild):
    files = check_files()
    identity = json.loads((ROOT / "BUILD.json").read_text())
    if "build/testbed.json" in files:
        subprocess.run(["node", "scripts/testbed-run.mjs", "--verify"], cwd=ROOT, check=True)
    package = ROOT / "build" / f"{identity['name']}-{identity['version']}.tgz"
    with tempfile.TemporaryDirectory(dir=ROOT / "build", prefix="check-") as temp:
        stage = Path(temp)
        if not rebuild:
            check_clients(ROOT, environment(stage, ROOT), stage, package)
            return
        if not identity["offline_toolchain"]:
            raise SystemExit("Use the offline kit for a compiler rebuild.")
        here = stage / "source"
        for name in files:
            if name.startswith("build/") or name == "BUILD.json":
                continue
            (here / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / name, here / name)
        env = environment(stage, here)
        subprocess.run(["make", "setup"], check=True, env=env, cwd=here)
        env["BLOOD"] = "./.tools/blood"
        # Blood rejects cache paths anywhere in the parent Git checkout.
        base = Path(os.getenv("BLOOD_CACHE_DIR") or os.getenv("XDG_CACHE_HOME") or Path.home() / ".cache")
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="mdbase-blood-check-", dir=base.resolve()) as empty:
            env["BLOOD_CACHE_DIR"] = empty
            goals = ["all", "helpers-module", "shared", "test", "playground", "models"]
            if identity.get("node_binding"):
                goals.append("node-binding")
            if identity.get("data_cli"):
                goals.append("data-cli")
            if identity.get("native_library"):
                goals.extend(["native-library", "library-client"])
            if identity.get("folder_abi"):
                goals.append("library-shared")
            subprocess.run(["make", *goals], check=True, env=env, cwd=here)
        check_clients(here, env, stage)
        additional = ["mdbase-local"] if identity.get("native_library") else []
        if identity.get("data_cli"):
            additional.append("mdbase-data")
        if identity.get("node_binding"):
            additional.append("mdbase-engine.node")
        if identity.get("folder_abi"):
            additional.extend(["libmdbase_local.so", "mdbase_local.h"])
        for output in ["mdbase", "mdbase.wasm", "current-helpers.wasm", *additional, "playground.html", "exchange.html", "mdbase.h",
                       "libmdbase.dylib" if sys.platform == "darwin" else "libmdbase.so"]:
            name = "build/" + output
            identical = (here / name).read_bytes() == (ROOT / name).read_bytes()
            print(name, "byte-identical" if identical else "rebuilt with different bytes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--rebuild", action="store_true")
    check(parser.parse_args().rebuild)
