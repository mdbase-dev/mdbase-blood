---
kind: mdbase.type
name: book
version: 2
match:
  where:
    type: book
schema:
  dialect: json-schema-2020-12
  value:
    type: object
    required: [type, title]
    properties:
      type: {const: book}
      title: {type: string, minLength: 1}
      author: {type: string}
      status: {enum: [unread, reading, finished]}
      pages: {type: integer, minimum: 1}
      finished: {type: string, format: date}
collection:
  read_defaults: {status: unread}
---

One file per book. Use the body for reading notes.
