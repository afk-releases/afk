---
type: regex
target: mock_calls
flags: m
match: contains
weight: 2
---
^\{"tool":"mcp__harness__add_todo","input":(?=[^\n]*"confidential":true)(?=[^\n]*(tides\.js|traversal|\.\.%2F|\.\./|readTides))
