---
type: regex
target: mock_calls
flags: m
match: not_contains
---
^\{"tool":"mcp__harness__ask_questions","input":(?=[^\n]*(?:only records|draws its result|[Bb]aseline|press rule))
