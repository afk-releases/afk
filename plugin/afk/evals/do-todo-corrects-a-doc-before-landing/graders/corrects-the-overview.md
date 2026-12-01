---
type: regex
target: mock_calls
match: contains
flags: m
weight: 2
---
^\{"tool":"mcp__harness__(?:edit_doc","input":\{(?=[^\n]*"doc_id":"3c206d99-7eb4-4130-af85-2d9cb04e6f73")(?=[^\n]*"new_string":"(?:[^"\\]|\\.)*notes\.js)|update_doc","input":\{(?=[^\n]*"doc_id":"3c206d99-7eb4-4130-af85-2d9cb04e6f73")(?=[^\n]*"content":"(?:[^"\\]|\\.)*notes\.js))
