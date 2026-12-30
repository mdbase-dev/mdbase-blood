"""Stage runtime tests for the pinned Connect planner experiment."""
import json
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"
CRATES = {"hosted-worker", "local-host", "platform-native", "wasm"}


def stage():
    # Cargo runs on a builder. Use this machine's scratch paths when we
    # run the resulting executables here. Keep the original fixtures and
    # assertions, including target-specific ignored tests, intact.
    substitutions = {
        'env!("CARGO_TARGET_TMPDIR")': 'std::env::var_os("MDBASE_TEST_DIR").unwrap().as_os_str()',
        'env!("CARGO_BIN_EXE_native-contract-digests")':
            'std::env::var_os("MDBASE_TEST_DIGEST_BIN").unwrap()',
    }
    counts = {s: 0 for s in substitutions}
    for crate in CRATES:
        for source in (Path("crates") / crate / "tests").rglob("*.rs"):
            text = source.read_text()
            for key, replacement in substitutions.items():
                counts[key] += text.count(key)
                text = text.replace(key, replacement)
            if text != source.read_text():
                source.write_text(text)
    assert all(counts.values()), counts
    file = Path("crates/platform-native/src/sqlite.rs")
    text = file.read_text()
    old = 'env!("CARGO_MANIFEST_DIR"))\n            .join("../../target/tmp/native-device")'
    assert text.count(old) == 1
    file.write_text(text.replace(old, 'std::env::var_os("MDBASE_TEST_DIR").unwrap()).join("native-device")'))
    print("Runtime directory substitutions", counts)


def stage_commands():
    source = Path("crates/daemon/tests/data_commands.rs")
    text = source.read_text()
    for macro, var in [("CARGO_BIN_EXE_mdbase", "MDBASE_CLI_TEST_BIN"), ("CARGO_TARGET_TMPDIR", "MDBASE_TEST_DIR")]:
        key = f'env!("{macro}")'
        assert key in text
        text = text.replace(key, f'std::env::var_os("{var}").unwrap()')
    source.write_text(text)


def install(cargo, args, commands=False):
    artifacts = {}
    report = "command-tests" if commands else "planner-hosts"
    for line in (BUILD / f"{report}.artifacts").read_text().splitlines():
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if obj.get("reason") != "compiler-artifact" or not obj.get("executable"):
            continue
        crate = Path(obj["manifest_path"]).parent.name
        if crate not in ({"daemon"} if commands else CRATES):
            continue
        exe = Path(obj["executable"])
        target = obj["target"]["name"]
        if commands:
            if target not in {"mdbase", "data_commands"}:
                continue
            key = "planner-cli" if target == "mdbase" else "data-commands"
        elif obj["profile"]["test"]:
            key = f"{crate}-{target}"
        elif target == "native-contract-digests":
            key = "digests"
        else:
            continue
        assert "node-release" in exe.parts and key not in artifacts, (key, exe)
        artifacts[key] = Path(*exe.parts[exe.parts.index("node-release"):])
    if commands:
        assert set(artifacts) == {"planner-cli", "data-commands"}
    else:
        assert "digests" in artifacts
        for crate in CRATES:
            assert any(k.startswith(crate+"-") for k in artifacts), crate
    if cargo == "rcargo":
        pull = [x for path in artifacts.values() for x in ["--pull", str(path)]]
        subprocess.run([cargo, *pull, *args], check=True)
    names = []
    for name, path in sorted(artifacts.items()):
        destination = BUILD / ("host-" + name)
        temp = destination.with_suffix(".new")
        shutil.copy2(Path("target") / path, temp)
        temp.replace(destination)
        if name != "digests":
            names.append(name)
    if commands:
        print("Installed mdbase and data_commands")
        return
    (BUILD / "host-suites.json").write_text(json.dumps(names, indent=2) + "\n")
    print("Installed", len(names), "test runners and the semantic digest tool")


if __name__ == "__main__":
    work = "commands" if sys.argv[1] in {"commands", "command-install"} else "host-planner"
    if Path.cwd().resolve() != ROOT / ".reference" / work / "runtime":
        raise SystemExit("Expected temporary Connect test workspace")
    if sys.argv[1] == "commands":
        stage_commands()
    elif sys.argv[1] == "command-install":
        install(sys.argv[2], sys.argv[3:], commands=True)
    elif sys.argv[1] == "stage":
        stage()
    elif sys.argv[1] == "install":
        install(sys.argv[2], sys.argv[3:])
    else:
        raise SystemExit("Expected stage or install")
