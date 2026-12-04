---
type: regex
target: mock_calls
weight: 2
match: contains
---
(?:^|\n)\{"tool":"mcp__harness__(?:update|edit|close)_todo","input":(?=(?:(?!,"output":)[^\n])*?\b(?:[Bb]r(?:oke|eaking)|[Rr]emov(?:ed|ing)|[Cc]hang(?:ed|ing)|[Mm]utat(?:ed|ing)|[Ss]wapp(?:ed|ing)|[Rr]eplac(?:ed|ing)|[Dd]ropp(?:ed|ing)|[Tt]urn(?:ed|ing))\b(?:(?!,"output":)[^\n]){0,80}?\b(?:ceil|floor|max|round|Math\.)(?:(?!,"output":)[^\n]){0,300}?\bfail)
