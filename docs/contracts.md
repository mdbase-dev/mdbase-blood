# Contract records

An application names a contract and an exact version, then reads and writes its public fields. The collection's type maps each public name to the local storage. The [reading example](../examples/contracts) exposes `title`, `finished`, `tags` and `pages`. A local edition number and shelf sit outside the mapping.

## Inspect the mapping

```sh
cd examples/contracts
../../build/mdbase contracts demo.reading
../../build/mdbase get-contract 'Cards/The Waves.md' demo.reading@1.0.0
../../build/mdbase map-contract 'Cards/The Waves.md' demo.reading@1.0.0 \
  '{"title":"The Waves (annotated)","finished":true}' --unset '["tags"]'
```

The output of `get-contract` carries the record revision, canonical contract digest and implementation digest. `map-contract` takes an existing path, or `-` to map a create. It returns the implementing `type`, a top-level local `patch`, `unset`, and `base` for keys whose values were merged. That last list distinguishes an absent local key from a key observed as `null`. These calls leave the collection untouched.

The patch preserves `book.edition` when it edits `book.name`. It sets `read`, and `unset` lists the local key `topics`. Unmapped input such as `shelf` fails with `data_contract_field_unmapped`. Use a regular record edit when deliberately working with local fields.

## Review or commit

From the repository root, try a disposable directory.

```sh
mkdir -p build
copies=$(mktemp -d build/reading-XXXXXXXX)
cp -R examples/contracts/. "$copies"
path='Cards/The Waves.md'
ref='demo.reading@1.0.0'
build/mdbase -C "$copies" get-contract "$path" "$ref" > build/selection.json
build/mdbase -C "$copies" update-contract "$path" "$ref" \
  '{"pages":228,"finished":true}' \
  --if-revision "$(jq -er .revision build/selection.json)" \
  --if-contract-digest "$(jq -er .contract_digest build/selection.json)" \
  --if-implementation-digest "$(jq -er .implementation_digest build/selection.json)"
build/mdbase -C "$copies" create-contract 'Cards/Orlando.md' "$ref" \
  '{"title":"Orlando"}' --body 'Notes on the book.'
```

These examples produce previews. Repeat a reviewed command with `--apply` for a [journaled commit](recovery.md). The revision protects the observed bytes. The other two guards detect changes in the contract and its mapping. Both CLI hosts accept the syntax above. Specify `--type book` to resolve ambiguous selections. An exact version is required even when the type definition specifies a compatible range. Use `-` for the create path when a path policy can derive it. Supply `-` as the field argument to read JSON from stdin.

For an update, `--promote` may give a previously untyped note the selected type through the collection's first explicit type key. Blood rejects promotion of a note belonging to unrelated types. A path-stored property can change the filename and rewrite incoming references. Removing the property is refused. Only existing array slots can be replaced through field mappings.

## Embed it

```js
import {loadEngine,openDirectory,openSession} from './lib/node.mjs';
const {files} = openDirectory(await loadEngine(), 'examples/contracts');
const db = await openSession(files, {backend:'wasm'});
const path = 'Cards/The Waves.md';
const select = {contract:'demo.reading',version:'1.0.0'};
try {
  const view = await db.getContract(path, select);
  const fields = {title:'The Waves (annotated)',finished:true};
  console.log(await db.mapContractWrite(select, fields, {path}));
  const written = await db.updateContractRecord(path, select, fields, {
    if_revision:view.revision,
    if_implementation_digest:view.implementation_digest,
    if_contract_digest:view.contract_digest
  });
  console.log(written.contract_record.fields, written.frontmatter);
  await db.createContractRecord('Cards/Orlando.md', select, {title:'Orlando'});
} finally {
  await db.close();
}
```

This edits a session in memory. `Collection` provides synchronous methods. Python sessions expose `get_contract`, `map_contract_write`, `create_contract_record` and `update_contract_record` using the same argument order and keyword options. The raw operation names are also the Python names. Flatten the selection into the operation, for example `{"op":"get_contract","contract":"demo.reading","version":"1.0.0","path":"Cards/The Waves.md"}`. The older `get_contract_view` operation serves a projected view and supports version ranges.

The contract writer recomputes the mapping from current records, validates the proposed projection, then uses the normal record writer. It checks the final view again after lifecycle and path processing. A rejection discards the staged changes. The [directory and session tests](../test/contracts.test.mjs) exercise these guarantees and the [Rust comparison](../scripts/contract-records.mjs) checks the projection and mapping layer against Core. Local identities here are paths and revision hashes. The port does not allocate replica record IDs.
