---
kind: mdbase.type
name: book
version: 1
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
collection:
  read_defaults: {status: unread}
---

One file per book. Use the body for reading notes.
