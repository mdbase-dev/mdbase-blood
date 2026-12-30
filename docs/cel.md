# Evaluate CEL without opening a collection

The `mdbase-blood/cel` entry point provides the API of [mdbase's CEL host](https://github.com/mdbase-dev/mdbase-spec/tree/5b01afa9e0c720e9bf5c57b60c5fd803cf423924/packages/cel-host). It accepts a native or WASM engine. No folder, database or JavaScript expression evaluator is required.

```js
import {loadEngine} from 'mdbase-blood/node';
import {createCelHost} from 'mdbase-blood/cel';

const host = createCelHost(await loadEngine('wasm'));
const note = host.parseMarkdownRecord('Tasks/Maps.md',
  '---\npriority: 2\n---\nBring maps. #survey/park\n');
const context = host.buildRecordActivation(note, {readDefaults:{status:'open'}});
const result = host.evaluateCel(
  'priority <= 2 && status == "open" && !has(raw.status) && file.hasTag("survey")',
  context
);
console.log(result); // {valid:true, value:true, diagnostics:[]}
```

In a browser, use `wasmEngine(bytes)` from `mdbase-blood`. See the [types](../lib/cel.d.mts) and [tests](../test/cel-host.test.mjs).

## Passing data

- `parseMarkdownRecord` uses the Blood Markdown and YAML parser. It yields `bigint` for integers, even small ones. A YAML `1.0` and a JavaScript `1` are CEL doubles. For an integer from JavaScript supply `1n`. This API uses the source argument of the JSON reviver for typed numeric fields. The verified Node host is Node 22.22.
- `raw` contains persisted fields. `record` adds missing defaults and preserves explicit nulls. `file` includes the path and sorted, deduplicated tags. Set `includeBody:false` to omit body text after tag extraction. Supply `dateTimeFields` for fields to expose as `Date` values.
- `evaluateCel` returns compilation errors with `valid:false`. An evaluation error returns `valid:true`, a null value and a diagnostic. Check both fields before using a result for a decision. Output timestamps and durations are strings. Integers outside JavaScript's safe range are decimal strings.
- `evaluateExpressionValueTemplate` evaluates all expressions in one engine call using one captured clock. It only treats objects containing a single string `$expr` property as expressions. An error in one expression yields null for that leaf. Use `evaluateCel` for individual diagnostics. For the complete workflow policy and admission path use [the runtime API](workflows.md).
- `dates` exposes calendar arithmetic, ISO weekday, date-of-instant and start-of-day helpers backed by Blood's timezone data.

## Scope

This API emulates the standalone package's activation and type conventions. Use `record.type` to access a frontmatter key named `type` here. In a collection query `type == "task"` still works. The standalone folder helper treats an empty selector as the root. Its tags use the reference helper's ASCII grammar. It has no collection graph, so `file.links` and `file.embeds` begin empty. Use a [collection](query.md) for schema-derived types, link resolution or full Markdown tag scanning.

The compiler and YAML grammar are the same as the Blood collection engine. Use the mdbase profile, including the signed 64-bit range for input integers. This port does not attempt to replicate JavaScript-specific regex extensions, arbitrary YAML tags, every possible CEL overload, the representation of unsupported result types or exception text.

Run `make cel-host` for the original package tests, strict TypeScript interface checking and the independent [comparison](../scripts/cel-compare.mjs). It uses the pinned sibling mdbase-spec checkout and an npm cache or network access for the reference only.
