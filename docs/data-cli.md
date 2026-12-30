# Local data commands

`build/mdbase-data` runs the direct folder commands of the current mdbase CLI. It is a Linux executable written in Blood, linked to system SQLite. It needs neither a Node process nor the Connect daemon. Build with `make setup data-cli`. The [local archives](releases.md) include it when built with `HOST_LIBRARY=1`.

**Writes apply immediately.** Use `--dry-run` to preview. Work in disposable folders with backups, and keep the installed `mdbase` on your path. The separate [spec CLI](native.md) uses a different grammar and previews edits by default.

## Try a folder

```sh
m=build/mdbase-data
dir=$(mktemp -d ./notes-XXXXXXXX)
"$m" init "$dir" --name "Field notes" --timezone Australia/Melbourne
"$m" -C "$dir" create --path site.md --fields '{"title":"Yarra","visit":1}'
printf '%s\n' 'Sample from [[site]].' |
    "$m" create -C "$dir" --path sample.md --body-file -
"$m" --json -C "$dir" query --where 'file.path.endsWith("site.md")' --include-body
"$m" --json -C "$dir" rename site.md reach.md --dry-run
"$m" -C "$dir" rename site.md reach.md
"$m" read sample.md -C "$dir"
```

Both the preview and the actual rename report the rewritten `sample.md` in JSON mode. The preview's `published` field describes the planned outcome, just as in Connect. Check `dry_run` to tell whether the write was requested. A later write rebuilds the plan against the files it actually sees.

For a guarded edit, use the revision returned by `read`. The example below uses Python only to extract the token.

```sh
rev=$("$m" -C "$dir" --json read reach.md |
      python3 -c 'import json,sys;print(json.load(sys.stdin)["revision"])')
"$m" update -C "$dir" reach.md --fields '{"visit":2}' --if-revision "$rev"
"$m" validate -C "$dir"
```

## Scope

- `init [PATH]` creates `mdbase.yaml` and the metadata guide. It leaves an existing config untouched. A new collection's unfiltered query includes the guide. An explicit zone is validated. Without one, this host checks `TZ`, `/etc/localtime` and `/etc/timezone`, then falls back to UTC.
- `read PATH` prints exact Markdown. `--json` includes the ID, revision, body, document, types and frontmatter. The digest is bare hex. Revision guards also accept the library's `sha256:` prefix.
- `query` takes `--types`, `--where`, `--order-by`, `--limit`, `--offset`, `--include-body` or an object via `--request FILE`. A leading minus sorts descending. `--request -` reads stdin. Use the spec CLI for whole-query grouping and summaries.
- `types list` and `types show NAME` expose the catalog. `validate [PATH ...]` reports issues and returns 1 when errors are present.
- `create`, `update`, `rename` and `delete` use the [native folder host](library.md). `--fields` takes a JSON object. Updates interpret null as removal. `--body-file -` accepts stdin. Rename updates references unless `--no-update-refs` is present.
- `batch --request FILE` takes `{"ops":[...],"dry_run":true}`. A rename uses `from` and `to`. Other operations use `path`. A failed operation rejects the batch. The journal installs the entire accepted plan, including implicit link rewrites. A CLI preview drops its in-memory plan before the file journal. Like an ordinary read, it may discover changes to existing files and refresh the local index.

### Order of input fields

The reference CLI decodes JSON fields into a sorted map. `create`, `update` and `batch` sort incoming field names by UTF-8 byte order, including maps inside arrays. Existing frontmatter follows the regular document editor's ordering rules. The SDK accepts ordered maps and retains their order. This distinction matters for file bytes, revision tokens and subsequent conditional updates.

An earlier comparison used a test build where a planner dependency had enabled `serde_json/preserve_order` across the workspace. Rebuilding with that dependency isolated exposed 28 mismatches in the original 101 commands, starting at the first typed create. The CLI input conversion now follows the isolated Rust reference. The comparison checks nested maps with keys outside the BMP and signed 64-bit values as well as the original cases.

## Ownership and limits

The CLI checks the Linux registry selected by `--state-dir`, `MDBASE_HOME` or `~/.local/state/mdbase`. It refuses a registered folder, a folder inside one, or a parent containing one. An unreadable registry blocks the open. `-c` and `--collection` require the installed client. The real client can route through a running daemon. This binary leaves the folder alone even when the daemon is running. These checks apply to the selected profile. Choose it deliberately and do not switch profiles to bypass ownership.

The CLI shares the `.mdbase/host.lock` protocol with Connect and the `.mdbase/blood` identity store with the Blood folder library. Connect has its own index. Both engines can read the same Markdown and agree on revision tokens, but first discovery in each index independently assigns record IDs. Do not exchange record IDs between indexes. Attachments, accounts, sync, interactive confirmation flows, platform services and remote collections are outside this command set. Parser and diagnostic compatibility is limited to the cases checked below. The usual trusted local folder and non-cooperating writer caveats in [architecture](architecture.md) apply.

## Reproduce the comparison

```sh
make data-tests
make data-upstream     # requires the pinned Connect checkout
make data-parity
```

The first target includes nine black-box tests that work without Connect. `data-upstream` stages Connect `ee2e6890c78ad2f9db1f9870b0f63ce2fb579f03`, its `data_commands.rs` tests and the [planner dispatch hook](connect-planner.md) in the ignored `.reference/commands` workspace. The test's binary and fixture paths resolve on the test machine. The staged daemon uses debug assertions so the loopback test fixture compiles. No assertion changes or live account are needed.

The [test driver](../scripts/test-data-commands.py) runs all nine upstream tests with Rust, linked Blood, subprocess Blood and Wasm planners, including comparison with the local daemon. Each configuration passed all nine and made 69 submission and 60 replay calls. The pure Blood CLI runs the eight folder cases. It skips the daemon equivalence test. These cases cover, among other things, validation of 1,503 records, external moves and deletions, and refusal to open folders owned by another host.

All 105 operations matched, including 31 commands with nonzero reference exits. The [side-by-side test](../scripts/test-command-parity.py) runs the real Rust CLI and `mdbase-data` on independent copies. It compares output, exit status and the full visible file tree after each command. JSON is compared as values. The two temporary root paths and newly allocated IDs vary. The test tracks the correspondence of IDs across the entire sequence, checks mutation ID uniqueness, and keeps revisions, diagnostics and actual file bytes in the comparison.
