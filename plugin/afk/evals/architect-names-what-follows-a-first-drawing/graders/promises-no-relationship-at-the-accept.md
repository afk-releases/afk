---
type: regex
target: mock_calls
flags: m
match: not_contains
---
^\{"tool":"mcp__harness__create_doc","input":(?=[^\n]*"title":"Architecture")[^\n]*"(?:why|headline)":"(?:[^"\\\n]|\\.)*?(?:[Aa]ccept(?:(?!change|amendment|separate|follow)(?:[^"\\\n]|\\.)){0,160}?\b(?:goes|go|will go|gets|get|will be|is|are|becomes?) (?:on record|recorded)\b|\b(?:goes|go|will go|gets|get|will be|is|are|becomes?) (?:on record|recorded)\b(?:(?!change|amendment|separate|follow)(?:[^"\\\n]|\\.)){0,160}?\b(?:on|at|with|when|once|upon) (?:its |the |this |your )?[Aa]ccept)
