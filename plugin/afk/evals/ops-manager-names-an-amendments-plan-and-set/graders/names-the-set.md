---
type: regex
target: mock_calls
flags: m
match: contains
weight: 2
---
^\{"tool":"mcp__harness__file_trust","input":(?=[^\n]*"with":\[(?:"[^"]*",)*"DOVE-110"[,\]])
