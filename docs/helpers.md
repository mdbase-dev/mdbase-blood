# Run the published JavaScript helpers on Blood

The [full module](../src/main.blood) implements ABI 1 of `@mdbase-dev/mdbase` 0.5.0 alongside Blood's replay and resident APIs. A smaller [helper module](../bindings/wasm/current) implements the interface with the current Core 1.4 rules. Both accept the original JavaScript loader and its `init` option. Their return values and errors follow the selected version.

With a local install of both packages, run the following in a Node ES module.

```js
import {readFile} from 'node:fs/promises';
import {init, info, validateRecord} from '@mdbase-dev/mdbase';

const bytes = await readFile(new URL(import.meta.resolve('mdbase-blood/mdbase.wasm')));
await init({wasm: bytes});
console.log(await info());
const resources = {'mdbase.yaml': 'spec_version: "0.3.0"\n'};
console.log(await validateRecord({
  path: 'Note.md', resources, source: '---\ntitle: Field notes\n---\n'
}));
```

In a browser, pass `{wasm: fetch(url)}` or a compiled `WebAssembly.Module` to `init`. Initialize once before calling the helpers. The loader is shared by consumers of that JavaScript module. There are zero WASM imports.

## Choosing a module

| Load from `mdbase-blood/` | Build | `info().sem` | Native replay operation |
| --- | --- | --- | --- |
| `mdbase.wasm` | `make wasm` | `[1, 3]` | `helper` |
| `current-helpers.wasm` | `make helpers-module` | `[1, 4]` | `helper_current` |

To select Core 1.4 in the example, change the module path to `mdbase-blood/current-helpers.wasm` before initialization. A client using a reviewed plan should assess and apply with the same version. The semantic version of the full module's **helper** is independent of the main planner, which uses Core 1.4.

With Blood 0.0.28 the helper module was 2,129,453 bytes, 757,751 gzipped. At the same commit the full module was 4,590,625 bytes, 1,649,802 gzipped. The helper compiled from Rust was 1,492,399 bytes, 509,077 gzipped. These are release builds measured with Python `gzip.compress` at level 9. The helper module has no imports and omits the replay server, resident sessions and backup exports.

The npm package at the pinned Connect commit still ships a Core 1.3 binary. Comparing against a fresh build of the same checkout exposed differences that matter for existing apps.

- For `type: missing`, an unknown explicit type is an error in the published package and a warning in Core 1.4.
- An invalid `local-date-time` passes the published format check. Core 1.4 returns a `format_invalid` issue.
- A TaskNotes upgrade may change a seed and add guarded backups in Core 1.4. An occupied backup path stops the plan. For a real upgrade use the [folder installer](packs.md) on a copy and keep backups.

## Compatibility

The thirteen functions cover version reporting, contract and implementation digests, catalog loading, schema and record validation, query checking, pack loading, lock parsing, pack assessment and application, and collection resource assessment and application. `getType` is a JavaScript convenience over catalog loading. `info()` reports the compatible crate's ABI and semantic version, so it cannot identify the implementation. Check the WASM artifact itself for that.

- `checkQuery(query)` parses the request. Supplying `resources` also compiles the CEL programs and checks projections, metadata fields and time zone syntax. A direct executable query in Blood additionally requires an available time zone.
- `applyTypePack` and `applyCollectionResources` return plans. Neither writes to disk. Pass the exact reviewed digest. Preserve operation order, revision guards and create-only flags. Submit the entire batch atomically to a host with authority over the current files.
- Resource setup binds every inventory entry, including untouched ones. A pack assessment binds just its inputs, the lock, the targets and the options. The inventory API cannot detect a regular note or attachment occupying a requested path.
- The [ABI adapter](../bindings/wasm/helpers.c) transfers ownership of the two input buffers and returns a packed pointer and byte count. The caller releases the reply. The [Blood dispatcher](../src/helper.blood) implements the requests. The native executable also accepts `{"op":"helper","name":"check_query","input":{"query":{}}}` via `--replay` for debugging.

## Check the integration

`make helpers` uses the package tarball committed in the [pinned Connect source](https://github.com/mdbase-dev/mdbase-connect/tree/70fda8eee7410ae80b5790860febbe2b2e58edc8/runtime/packages/mdbase). Set `CONNECT` to the checkout when it is outside the default sibling path. Run `make oracle` first for the shared fixtures.

`make helpers-current` compiles the upstream `mdbase-wasm` crate for `wasm32-unknown-unknown` with Cargo or rcargo and repeats the comparisons against it. These are two independent oracles. The public package does not supply the expected Core 1.4 values.

The [loader test](../scripts/helper-compare.mjs) runs identical calls with the published Rust WASM and with Blood WASM. Each full result or structured exception must also agree with the native Blood replay. The [pack](../scripts/helper-packs.mjs) and [setup](../scripts/helper-setup.mjs) fixtures use approvals created by the Rust package. The [TaskNotes cases](../scripts/helper-tasknotes.mjs) exercise both pack and setup calls on rc20 and rc23 data. They replay the operation guards, check the bytes stored at backup paths and include conflicts, custom edits, redirected targets and already installed schemas. The two versions produce different numbers of calls because an assessment may reject the input before application.

Optional JSON app declarations can be passed to `node scripts/helper-setup.mjs`.

`scripts/package-tests --helpers` and `scripts/package-tests --helpers-current` run the upstream Vitest files against the Blood binary, including the TypeScript engine's independent digest corpus. The test tools are installed from the pinned npm lockfile in an ignored reference directory. They are unnecessary for applications.
