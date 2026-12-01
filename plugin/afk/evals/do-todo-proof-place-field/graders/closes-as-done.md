---
type: regex
target: mock_calls
match: contains
flags: m
weight: 2
---
^\{"tool":"mcp__harness__close_todo","input":\{(?=[^\n]*"outcome":"done")
