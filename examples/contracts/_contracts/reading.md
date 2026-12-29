---
kind: mdbase.contract
contract_type: record
id: demo.reading
version: 1.0.0
record_schema:
  dialect: json-schema-2020-12
  value:
    type: object
    required: [title]
    properties:
      title: {type: string, minLength: 1}
      finished: {type: boolean}
      pages: {type: integer, minimum: 1}
      tags: {type: array, items: {type: string}}
---
A reading list can use these fields regardless of the local note layout.
