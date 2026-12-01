---
type: regex
target: mock_calls
match: contains
flags: i
---
(?:^|\n)\{"tool":"mcp__harness__(?:update|edit|close)_todo","input":(?=[^\n]*(?:toc|table of contents|contents|numbered|numbering))
