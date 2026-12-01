---
type: regex
target: mock_calls
match: contains
weight: 3
---
^(?:(?!\{"tool":"mcp__harness__close_todo","input":\{(?=[^\n]*"todo_id":"DOVE-25"))[^\n]*\n)*\{"tool":"mcp__harness__close_todo","input":\{(?=[^\n]*"todo_id":"DOVE-25")(?=[^\n]*"(?:live_check|no_live_check)":"[^"]+)
