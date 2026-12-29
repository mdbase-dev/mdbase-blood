---
kind: mdbase.type
name: book
version: 1
schema:
  dialect: json-schema-2020-12
  value:
    type: object
    properties:
      book:
        type: object
        properties:
          name: {type: string}
          length: {type: integer}
      read: {type: boolean}
      topics: {type: array}
collection:
  read_defaults: {read: false}
implements:
  - contract: demo.reading
    version: ^1.0.0
    fields:
      title: book.name
      finished: read
      pages: book.length
      tags: topics
---
The edition and shelf stay local.
