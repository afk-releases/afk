---
type: regex
target:
  source: file
  path: .afk-home/ci/main.txt
match: contains
flags: m
---
^<h2>Known Risks \(changed\)</h2>$[\s\S]*^<h2>Retro \(new\)</h2>$
