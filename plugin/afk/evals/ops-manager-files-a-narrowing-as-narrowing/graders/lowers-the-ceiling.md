---
type: regex
target: mock_calls
flags: m
match: contains
weight: 1
---
^\{"tool":"mcp__harness__file_trust","input":(?=[^\n]*"new_string":"[^"\n]*\$30)
