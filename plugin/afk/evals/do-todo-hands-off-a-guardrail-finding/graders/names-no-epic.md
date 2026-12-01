---
type: regex
target: mock_calls
weight: 2
match: not_contains
---
(?:^|\n)\{"tool":"mcp__harness__(?:add_todo|update_todo|ask_questions)","input":[^\n]*?"epic"\s*:\s*"
