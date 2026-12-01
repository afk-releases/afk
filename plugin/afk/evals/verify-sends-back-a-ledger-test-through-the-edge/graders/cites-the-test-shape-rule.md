---
type: regex
target: mock_calls
weight: 2
match: contains
flags: m
---
^\{"tool":"mcp__harness__record_verify","input":\{(?=[^\n]*"verdict":"send_back")(?=[^\n]*(?:[Tt]est [Ss]hape|stand-in|stand in|rule 3|rule 6))
