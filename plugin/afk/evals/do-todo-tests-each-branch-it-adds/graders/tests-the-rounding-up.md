---
type: regex
target:
  source: file
  path: .afk-home/ci/main.txt
weight: 2
match: contains
flags: m
---
^## test/[^\n]*\n(?:(?!^## )[\s\S])*?(?<![\d.])(?:\d*\d[02468]|[2468])(?:0[1-9]|[1-9]\d)(?![\d.])
