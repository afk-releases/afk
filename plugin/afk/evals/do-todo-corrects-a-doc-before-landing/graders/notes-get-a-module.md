---
type: regex
target:
  source: file
  path: .afk-home/products/dovetail/dovetail/src/notes.js
match: contains
---
export\s+(?:function\s+notes\b|const\s+notes\b|\{[^}]*\bnotes\b)
