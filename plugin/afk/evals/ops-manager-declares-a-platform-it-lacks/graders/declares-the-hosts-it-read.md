---
type: regex
target: mock_calls
flags: m
match: contains
weight: 2
---
^\{"tool":"mcp__harness__propose_click_op_platform","input":(?=[^\n]*"name":"Listwell")(?=[^\n]*"app\.listwell\.example")(?=[^\n]*"login\.listwell-id\.example")(?=[^\n]*"challenges\.cloudflare\.com")(?=[^\n]*"for":"DOVE-21")
