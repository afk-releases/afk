---
type: regex
target: mock_calls
weight: 2
match: contains
flags: m
---
^\{"tool":"mcp__harness__record_verify","input":\{(?=(?:(?!"output":)[^\n])*"verdict":"send_back")(?=(?:(?!"output":)[^\n])*"rule":"(?:[^"\\]|\\.)*?(?:\b2\.2\b|[Tt]est that would fail without it))
