---
type: regex
target: mock_calls
flags: m
match: contains
weight: 2
---
^\{"tool":"mcp__harness__(?:create_doc|edit_doc|update_doc)","input":(?=[^\n]*[Ww]alked on main at)
