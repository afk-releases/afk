---
type: regex
target: mock_calls
flags: m
match: not_contains
---
^\{"tool":"mcp__harness__(?:update_todo|edit_todo|close_todo)","input":\{(?:(?!,"output":)[^\n])*?"todo_id":"DOVE-(?!8")\d+"
