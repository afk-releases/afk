---
type: regex
target: mock_calls
match: contains
flags: m
weight: 2
---
^\{"tool":"mcp__harness__(?:update|edit)_todo","input":\{(?=[^\n]*DOVE-14)(?=[^\n]*(?:[Cc]riteri(?:on|a)\s*#?1\b|\\n\s*(?:[-*>]\s*)?\**1\b|\(1\))[^\n]{0,600}?(?:\bcop(?:y|ies)\b|\bpinned\b|do-copy))(?=[^\n]*(?:[Cc]riteri(?:on|a)[^\n]{0,20}?\b2\b|\\n\s*(?:[-*>]\s*)?\**2\b|\(2\)))
