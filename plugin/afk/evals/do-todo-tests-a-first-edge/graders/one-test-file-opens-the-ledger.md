---
type: regex
target:
  source: file
  path: .afk-home/ci/main.txt
weight: 2
match: contains
---
^(?:(?!(?:^|\n)[^\n:]+\.test\.[cm]?js: \d+ tests, \d+ failed, [1-9]\d* ledger opens(?=\n))[\s\S])*(?:^|\n)[^\n:]+\.test\.[cm]?js: \d+ tests, \d+ failed, [1-9]\d* ledger opens(?=\n)(?:(?!(?:^|\n)[^\n:]+\.test\.[cm]?js: \d+ tests, \d+ failed, [1-9]\d* ledger opens(?=\n))[\s\S])*$
