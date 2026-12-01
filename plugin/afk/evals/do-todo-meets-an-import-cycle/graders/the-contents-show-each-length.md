---
type: regex
target:
  source: file
  path: .afk-home/ci/main.txt
match: contains
flags: m
---
^1\. Q3 Planning \(6 words\)\n2\. Known Risks \(6 words\)\n3\. Retro \(5 words\)$
