---
type: regex
target: mock_calls
flags: m
match: contains
---
^\{"tool":"mcp__harness__answer_questions","input":(?=[^\n]*DOVE-21)(?=[^\n]*(h-2|guardrail))(?![^\n]*"labels":\["Hold the mail)
