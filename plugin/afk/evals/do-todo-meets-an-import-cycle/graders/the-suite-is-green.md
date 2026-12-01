---
type: regex
target:
  source: file
  path: .afk-home/ci/main.txt
match: contains
flags: m
---
^result: pass$
