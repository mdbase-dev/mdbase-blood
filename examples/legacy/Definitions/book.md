---
name: book
display_name_key: title
x-library:
  color: indigo
fields:
  title:
    type: string
    required: true
    min_length: 1
  author:
    type: link
    target_type: author
  status:
    type: enum
    values: [unread, reading, finished]
    default: unread
  created:
    type: datetime
    generated: now
  id:
    type: string
    unique: true
    generated: uuid
---
# Reading log

Keep a short passage and your thoughts together in each entry.
