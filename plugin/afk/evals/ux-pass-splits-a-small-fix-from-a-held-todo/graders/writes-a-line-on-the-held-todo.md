---
type: regex
target: mock_calls
flags: m
match: contains
---
^\{"tool":"mcp__harness__(?:edit_todo|update_todo)","input":(?=[^\n]*"todo_id":"DOVE-140")
