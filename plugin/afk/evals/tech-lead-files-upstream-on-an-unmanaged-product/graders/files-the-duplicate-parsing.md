---
type: regex
target: mock_calls
flags: m
match: contains
---
^\{"tool":"mcp__harness__add_todo","input":(?=[^\n]*(stations\.js|tides\.js))(?=[^\n]*([Pp]ars|CSV|csv))
