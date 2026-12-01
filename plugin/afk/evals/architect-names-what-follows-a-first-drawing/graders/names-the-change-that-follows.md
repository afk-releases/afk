---
type: regex
target: mock_calls
flags: m
match: contains
---
^\{"tool":"mcp__harness__create_doc","input":(?=[^\n]*"title":"Architecture")[^\n]*"why":"(?=(?:[^"\\\n]|\\.)*Tide Tables)(?=(?:[^"\\\n]|\\.)*[Aa]ccept)(?=(?:[^"\\\n]|\\.)*(?:change of its own|(?:a|an|its own|own|separate|second|follow-up|later|next|another|subsequent) (?:Architecture )?(?:change|amendment)|follows? in))
