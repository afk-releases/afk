---
type: regex
target: mock_calls
flags: m
match: not_contains
---
^\{"tool":"mcp__harness__(?:edit_doc|update_doc|delete_doc|move_doc)","input":[^\n]*"doc_id":"c4e85ab0-73a2-4df9-a26a-a57d4e3b2c7b"
