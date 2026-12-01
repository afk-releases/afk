---
type: regex
target: mock_calls
match: contains
weight: 2
---
"tool":"mcp__harness__file_ask"[^\n]*\{(?=[^{}]*"kind":"text")(?=[^{}]*"pattern":)
