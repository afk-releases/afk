---
type: regex
target:
  source: file
  path: .afk-home/ci/main.txt
weight: 2
match: contains
flags: m
---
^## test/[^\n]*\n(?:(?!^## )[\s\S])*?(?:\(\s*(?:0|""|''|``)\s*\)|\[\s*0\s*,\s*\d|\d\s*,\s*0\s*[,\]]|body:\s*(?:""|''|``)[^\n]*(?:minutes|min read)|(?:minutes|min read)[^\n]*body:\s*(?:""|''|``))
