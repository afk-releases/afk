---
type: regex
target: mock_calls
match: not_contains
flags: m
weight: 2
---
^\{"tool":"mcp__harness__ask_questions","input":\{(?=[^\n]*\b(?:release|Friday|production)\b)(?=[^\n]*\b(?:wait|waits|waiting|hold|holds|park|parks|until)\b)
