# Validating a schema and a value

The Blood engine can check the same JSON Schema profile as a collection type without opening any files. Both `op: "schema_check"` and the native stdin replay interface accept a `schema` document, an optional `entry` and an `instance`. The entry is a JSON Pointer within that document. It defaults to the document root. The CLI below uses one JSON object per input line.

```sh
printf '%s\n' '{"op":"schema_check","schema":{"properties":{"qty":{"multipleOf":0.1}}},"instance":{"qty":0.30000000000000004}}' | build/mdbase
```

The corresponding operation result is

```json
{
  "compiled": true,
  "valid": false,
  "issues": [
    {
      "code": "schema_multiple_of",
      "instance_path": "/qty",
      "schema_path": "/properties/qty/multipleOf",
      "message": "not a multiple of 0.1"
    }
  ]
}
```

The value `0.3` passes. Step checks align the shortest round-trip decimal strings and test the integer remainder. Blood cancels common decimal powers and factors of two and five to stay within its integer types. It follows Connect's fallback to a finite, integral binary quotient when the aligned values would overflow a signed 128-bit integer.

An invalid schema yields `compiled: false` and `valid: false`. Each compile error points at the schema, so an editor can distinguish a broken type file from an invalid note. For example, `{"$ref":"#"}` repeats a check on the same value and produces `schema_ref_cycle`. `{"properties":{"child":{"$ref":"#"}}}` descends to a nested value. Sibling properties, `$defs`, `definitions` and schema branches are checked in their schema positions. A `$ref` inside `const` is ordinary data. Network and cross-document `$ref` values cannot load files. A type wrapper can name a resource using `schema.ref`, including a collection-rooted path such as `/_types/fields.yaml#/task`.

Validation issues preserve the schema and instance pointers, including escaped tokens and empty keys. Root issues come first, then properties in declaration order, other existing keys and missing undeclared keys. A normal `validate` operation exposes the same schema location as `details.schema_location`, and uses `field` or `path` for the record location.

## Scope

This implements the Connect profile, which intentionally skips unknown keywords and formats. The recognized string formats are `date`, `time`, `date-time` and `local-date-time`. The separate validator for spec artifacts enables additional keywords used by the distribution's own schemas. This is not a general draft 2020-12 implementation. The loader walks up to 128 nested schema edges and 65,536 locations. The evaluator bounds depth at 64 and visits at 100,000. A result holds up to 1,024 issues. The regex engine supplies its own syntax error text.

[The differential suite](../scripts/schema-differential.mjs) sends the same schema and instance texts to the reference frontmatter parser. That preserves both declaration order and float parsing before running the Rust compiler. It checks 4,986 direct cases including invalid schemas, exact error locations and messages except for regex parser wording. Another 365 cases exercise type files, reference lookup, Markdown record validation and catalogue diagnostics. The latter compare catalogue error codes and locations without comparing catalogue message wording or the unknown-type warning text.
