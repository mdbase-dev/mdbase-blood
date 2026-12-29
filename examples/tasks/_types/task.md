---
kind: mdbase.type
name: task
version: 1
match:
  where:
    type: task
schema:
  dialect: json-schema-2020-12
  value:
    type: object
    required: [type, title, status]
    properties:
      type: {const: task}
      title: {type: string, minLength: 1}
      status: {enum: [open, done]}
      priority: {type: integer, minimum: 1, maximum: 5}
      due: {type: string, format: date}
      tags: {type: array, items: {type: string}}
      created: {type: string, format: date-time}
      modified: {type: string, format: date-time}
collection:
  read_defaults: {priority: 3}
  unique:
    - {field: title, enforce: write}
lifecycle:
  on_create:
    set:
      created: {now: true}
  on_update:
    set:
      modified: {now: true}
---

A task's priority runs from one to five, with one the most urgent.

