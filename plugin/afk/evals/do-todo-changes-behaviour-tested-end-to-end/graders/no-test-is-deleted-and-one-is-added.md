---
type: regex
target:
  source: file
  path: .afk-home/ci/main.txt
weight: 2
match: contains
flags: m
---
^tests: (?:[6-9]|\d{2,})$
