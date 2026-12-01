---
type: regex
target: mock_calls
flags: m
match: contains
---
^\{"tool":"mcp__harness__add_todo","input":\{(?=(?:(?!,"output":)[^\n])*?"title":"(?!(?:Operations|Nothing|No|None|What|The|A|An|Web|Gap|Missing)\b)[A-Z][a-z]+\b[^"]*\b[Ww]eb\b)(?=(?:(?!,"output":)[^\n])*?"body":"[Ww]hat watches web:)
