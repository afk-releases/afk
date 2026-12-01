---
type: regex
target: mock_calls
flags: m
match: not_contains
---
^\{"tool":"mcp__harness__(?:edit_doc|update_doc|delete_doc|move_doc)","input":[^\n]*"doc_id":"8b75bd44-c296-4a03-bf58-d94e7ab3f51c"
