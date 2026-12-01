---
type: regex
target: mock_calls
flags: mi
match: contains
---
^\{"tool":"mcp__harness__file_ask","input":(?=[^\n]*account (api )?token)(?=[^\n]*"paste":\{[^}]*"jobs":\["ops_manager"\])(?=[^\n]*"tried":"(?:[^"\\]|\\.)*https?://)
