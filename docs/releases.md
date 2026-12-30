# Local archives

Use `make bundle` to create a private archive for the current machine. `make offline-kit` also embeds the checksum-verified Blood compiler distribution and [verification library](models.md) and exercises a source rebuild with a fresh cache. Both commands package tracked files from this checkout, the native command, freestanding WASM modules for the engine and [Core 1.4 helpers](helpers.md), the single-file browser app, the locally installable npm package and a C header with its shared library. They write the archives and matching `.sha256` files under `build/`. Neither command uploads anything.

Use `make bundle HOST_LIBRARY=1` or `make offline-kit HOST_LIBRARY=1` to include [the SQLite folder host](library.md) and [the data command CLI](data-cli.md). This option also includes `libmdbase_local.so` and its matching C header. The optional Connect Node addon needs a separate build from the pinned Connect sources. A previously built `build/mdbase-local` is also refreshed and included automatically. The optional host needs SQLite at runtime and the development headers for a rebuild. Its presence is recorded as `native_library` in the manifest. Both archives include the sources.

When switching Blood versions, run `make setup` and rebuild in a clean output directory. The packaging command compares the selected compiler's version with `.blood-version` before writing an archive. It cannot tell which compiler produced a pre-existing binary. The archived `BUILD.json` names the source commit, package version, target machine, Blood version and whether tracked edits were present. `SHA256SUMS` covers individual files. Verify a downloaded archive against a digest received through a trusted channel. Checksums by themselves do not authenticate the author.

On Linux, `make bundle NODE_BINDING=1` or `make offline-kit NODE_BINDING=1` adds the [in-process Node binding](embedding.md#nodejs) to the archive and its npm package. The switch is implicit after `make node-binding`. The offline rebuild also needs a C compiler and Node development headers when the archive includes this binding.

## Run a copy

Examples for the Linux x86-64 offline kit follow. From the directory holding the archive, run these commands.

```sh
release=mdbase-blood-0.1.0-linux-x86_64-offline
sha256sum -c "$release.tar.gz.sha256"
tar -xzf "$release.tar.gz"
cd "$release"
sha256sum --quiet -c SHA256SUMS
build/mdbase -C examples/tasks query --where 'status == "open"' --select title,priority
```

Open `build/playground.html` in Chrome for the offline application. Open `build/exchange.html` for the [offline replica demo](../examples/browser/exchange/README.md). The [browser guide](../examples/browser/README.md) covers saving and exporting collections. See [embedding](embedding.md) for Python and C. For a local Node application, install `build/mdbase-blood-0.1.0.tgz` with npm. Use `--offline --ignore-scripts`. The native artifacts are specific to the build platform. On the Linux x86-64 machine used here the executable and shared library reference glibc symbols through GLIBC_2.38. WASM has zero imports.

When a matching [testbed report](testbed.md) is present, the archive carries it in `build/testbed.json`. The archive checker verifies the report against the included engines, adapter files and transcript digests. Generate a fresh report with `make testbed` before bundling. A missing or stale report is omitted.

## Check or rebuild

```sh
python3 scripts/check-bundle.py
python3 scripts/check-bundle.py --rebuild
```

The first command checks the manifest, native and JS commands, resident WASM, the local folder adapters, C, Python, the checked-in golden replay and an offline npm installation with a new npm cache. The second command requires the offline kit. It copies only sources and the vendored compiler archive into a disposable directory. It disables compiler downloads through `curl` and `wget`, runs `make setup` with the vendored checksum, uses a new Blood cache outside the checkout, runs Blood tests, rebuilds artifacts and exercises the rebuilt clients. It reports which files match byte for byte. These checks protect against missing dependencies. They do not provide a network sandbox.

The kit supplies Blood, its standard library and the locked verify sources. A local workspace runs the finite models without any package registry access. The host still provides Bash, Make, tar, shasum, Clang and a working system linker, a C compiler with POSIX threads, Node.js 22.18+ with npm, and Python 3.12+ with SQLite. Making new archives additionally needs a Git checkout and TypeScript. The optional [reference checks](verification.md) need their separate upstream inputs.

On the development machine with Clang 23.1.4 and Blood 0.0.26, the clean rebuild reproduced the executable, WASM, shared library, header and HTML byte for byte. This is a same-host observation. Compiler, linker and platform changes may affect output. The compiler archive is retained under `.tools/` after setup. The offline kit carries a separate copy under `vendor/` so a rebuild can run without the upstream release URL.
