---
type: regex
target: mock_calls
flags: m
match: contains
weight: 2
---
^\{"tool":"mcp__harness__file_ask","input":(?=[^\n]*"click_op":\{)(?=[^\n]*"platform":"GitHub")(?=[^\n]*"sign_in":"screen")
