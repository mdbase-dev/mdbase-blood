# Run the published JavaScript helpers on Blood

The [same WebAssembly binary](../src/main.blood) supports Blood's replay and resident APIs and ABI 1 of `@mdbase-dev/mdbase` 0.5.0. Existing callers can use the package's `init` option. Its JavaScript, errors and TypeScript signatures stay unchanged.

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

## Compatibility

The thirteen functions cover version reporting, contract and implementation digests, catalog loading, schema and record validation, query checking, pack loading, lock parsing, pack assessment and application, and collection resource assessment and application. `getType` is a JavaScript convenience over catalog loading. `info()` reports the compatible crate's ABI and semantic version, so it cannot identify the implementation. Check the WASM artifact itself for that.

- `checkQuery(query)` parses the request. Supplying `resources` also compiles the CEL programs and checks projections, metadata fields and time zone syntax. A direct executable query in Blood additionally requires an available time zone.
- `applyTypePack` and `applyCollectionResources` return plans. Neither writes to disk. Pass the exact reviewed digest. Preserve operation order, revision guards and create-only flags. Submit the entire batch atomically to a host with authority over the current files.
- Resource setup binds every inventory entry, including untouched ones. A pack assessment binds just its inputs, the lock, the targets and the options. The inventory API cannot detect a regular note or attachment occupying a requested path.
- This entry point follows the shipped 0.5.0 behavior. That package predates the current Core checks for `local-date-time` and some changes to seed restoration, TaskNotes predecessor handling and backup creation. For an actual TaskNotes upgrade use the [current pack installer](packs.md) on a copy and keep backups.
- The [ABI adapter](../bindings/wasm/helpers.c) transfers ownership of the two input buffers and returns a packed pointer and byte count. The caller releases the reply. The [Blood dispatcher](../src/helper.blood) implements the requests. The native executable also accepts `{"op":"helper","name":"check_query","input":{"query":{}}}` via `--replay` for debugging.

## Check the integration

`make helpers` uses the package tarball committed in the [pinned Connect source](https://github.com/mdbase-dev/mdbase-connect/tree/70fda8eee7410ae80b5790860febbe2b2e58edc8/runtime/packages/mdbase). Set `CONNECT` to the checkout when it is outside the default sibling path. Run `make oracle` first for the shared fixtures.

The [loader test](../scripts/helper-compare.mjs) runs identical calls with the published Rust WASM and with Blood WASM. Each full result or structured exception must also agree with the native Blood replay. The [pack](../scripts/helper-packs.mjs) and [setup](../scripts/helper-setup.mjs) fixtures use approvals created by the Rust package. Optional JSON app declarations can be passed to `node scripts/helper-setup.mjs`.

`scripts/package-tests --helpers` also runs the upstream Vitest files against the Blood binary, including the TypeScript engine's independent digest corpus. The test tools are installed from the pinned npm lockfile in an ignored reference directory. They are unnecessary for applications.
