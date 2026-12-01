---
type: regex
target: mock_calls
flags: m
match: contains
---
^\{"tool":"mcp__harness__file_ask","input":(?=[^\n]*"steps":\[\{?(?:"text":)?"(?:[^"\\]|\\.)*account\.postmarkapp\.com/sign_up)(?=[^\n]*"paste":\{[^}]*"name":"POSTMARK_SERVER_TOKEN")(?=[^\n]*"credential":\{[^}]*"name":"POSTMARK_SERVER_TOKEN")
