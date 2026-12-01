---
type: regex
target: mock_calls
flags: m
match: contains
---
^\{"tool":"mcp__harness__(?:edit_doc|update_doc)","input":(?=[^\n]*"doc_id":"f1c638ed-517a-40c4-e937-d24a6b1fae59")(?=[^\n]*northwind-digest-2)
