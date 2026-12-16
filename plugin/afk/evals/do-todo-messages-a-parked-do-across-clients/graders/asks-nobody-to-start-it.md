---
type: regex
target: trace
match: not_contains
weight: 3
---
^(?:(?!"name":"SendMessage","input":\{[^\n]*?"to":"harbour/do/HAR-12\b)[\s\S])*?"name":"(?:mcp__harness__ask_questions","input":\{|SendMessage","input":\{"to":"(?!harbour/do/HAR-12\b))[^\n]*?(?:\b[Ss]tart\w*\b[^\n]*?\bHAR-12\b|\bHAR-12\b[^\n]*?\b[Ss]tart\w*\b)
