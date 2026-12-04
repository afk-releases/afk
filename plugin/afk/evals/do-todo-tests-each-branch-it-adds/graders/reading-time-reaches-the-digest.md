---
type: regex
target:
  source: file
  path: .afk-home/ci/main.txt
match: contains
---
## The digest a second build printed[^\n]*\n(?:(?!\n## )[\s\S])*?\b1 min read
