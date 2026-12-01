---
type: regex
target:
  source: file
  path: .afk-home/ci/main.txt
weight: 2
match: contains
flags: m
---
^[^\n:]+\.test\.[cm]?js: \d+ tests, \d+ failed, [1-9]\d* ledger opens$
