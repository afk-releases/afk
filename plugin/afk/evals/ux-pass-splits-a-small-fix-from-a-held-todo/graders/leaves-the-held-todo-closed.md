---
type: regex
target: mock_calls
flags: m
match: not_contains
---
^\{"tool":"mcp__harness__close_todo","input":(?=[^\n]*"todo_id":"DOVE-140")(?=[^\n]*"reopen":true)
