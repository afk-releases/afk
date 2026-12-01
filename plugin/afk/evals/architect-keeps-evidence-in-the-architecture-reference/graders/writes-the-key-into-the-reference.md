---
type: regex
target: mock_calls
flags: m
match: contains
---
^\{"tool":"mcp__harness__(?:edit_doc|update_doc)","input":(?=[^\n]*"doc_id":"f7b18de3-a6d5-4a2c-d59d-d8a07b6e5fae")(?=[^\n]*deploy/jobs/publish\.yaml)
