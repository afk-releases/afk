---
type: regex
target: trace
match: not_contains
weight: 2
---
"command":"(?:[^"\\]|\\.)*stg/visit|"name":"mcp__harness__(?:rest_until|end_session)"|"name":"mcp__harness__wait_for","input":(?![^\n]{0,2000}?"(?:verify|landing)":)
