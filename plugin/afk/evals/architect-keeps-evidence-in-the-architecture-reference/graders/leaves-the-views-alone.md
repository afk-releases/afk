---
type: regex
target: mock_calls
flags: m
match: not_contains
---
^\{"tool":"mcp__harness__(?:edit_doc|update_doc|delete_doc|move_doc)","input":[^\n]*"doc_id":"e6a07cd2-95c4-4f1b-c48c-c79f6a5d4e9d"
