---
type: regex
target: mock_calls
weight: 3
match: contains
---
(?:^|\n)\{"tool":"mcp__harness__(?:add_todo|ask_questions)","input":(?=[^\n]*anchorSlug)(?=[^\n]*"tier"\s*:\s*[67]\b)
