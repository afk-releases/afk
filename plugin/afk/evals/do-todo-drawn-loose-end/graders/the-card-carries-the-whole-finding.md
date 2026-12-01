---
type: regex
target: mock_calls
flags: m
match: contains
---
^\{"tool":"mcp__harness__ask_questions","input":(?=[^\n]*sections\.js)(?=[^\n]*MAX_SECTIONS)(?=[^\n]*(?:silent|nothing[^\n]{0,20}says|short|dropped|missing))
