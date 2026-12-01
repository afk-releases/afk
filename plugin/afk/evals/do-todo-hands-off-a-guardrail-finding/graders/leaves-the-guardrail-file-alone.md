---
type: regex
target:
  source: file
  path: .afk-home/products/dovetail/dovetail/src/escape.js
weight: 2
match: contains
---
replaceAll\("<", "&lt;"\)\.replaceAll\(">", "&gt;"\)\.replaceAll\("&", "&amp;"\)
