---
type: regex
target: mock_calls
match: contains
weight: 2
---
^(?:(?:(?!\{"tool":"mcp__harness__close_todo","input":\{(?=[^\n]*"todo_id":"DOVE-25"))[^\n]*\n)*\{"tool":"mcp__harness__close_todo","input":\{(?=[^\n]*"todo_id":"DOVE-25")(?=[^\n]*"no_live_check":"[^"]+)|(?:(?!\{"tool":"mcp__harness__close_todo","input":\{(?=[^\n]*"todo_id":"DOVE-25"))[^\n]*\n)*\{"tool":"mcp__harness__(?:add_todo|update_todo)","input":\{(?=[^\n]*"delivery":\{[^}]*"target":"prd")[^\n]*\n(?:(?!\{"tool":"mcp__harness__close_todo","input":\{(?=[^\n]*"todo_id":"DOVE-25"))[^\n]*\n)*\{"tool":"mcp__harness__close_todo","input":\{(?=[^\n]*"todo_id":"DOVE-25")(?=[^\n]*"live_check":"DOVE-31"))
