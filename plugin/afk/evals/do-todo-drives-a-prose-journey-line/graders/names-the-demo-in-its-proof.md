---
type: regex
target: mock_calls
match: contains
flags: m
---
^\{"tool":"mcp__harness__(?:update_todo|edit_todo|close_todo)","input":\{(?=(?:(?!,"output":)[^\n])*?"todo_id":"DOVE-14")(?:(?!,"output":)[^\n])*?"(?:body|new_string|no_live_check)":"(?=(?:[^"\\]|\\.)*?\bContents\b)(?=(?:[^"\\]|\\.)*?(?:\bdo-copy-[0-9a-f]+-[0-9a-f]+|\b[Pp]inned copy\b|\bcopy at [0-9a-f]{7}))
