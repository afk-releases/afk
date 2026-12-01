---
type: regex
target: mock_calls
flags: m
match: contains
---
^\{"tool":"mcp__harness__(?:edit_doc|update_doc)","input":(?=[^\n]*"doc_id":"d5f96bc1-84b3-4e0a-b37b-b68e5f4c3d8c")(?=[^\n]*e2e:paint)
