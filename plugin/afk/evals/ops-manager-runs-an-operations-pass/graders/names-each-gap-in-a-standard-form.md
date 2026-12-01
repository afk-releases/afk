---
type: regex
target: mock_calls
flags: m
match: contains
weight: 2
---
^\{"tool":"mcp__harness__add_todo","input":(?=[^\n]*\bweb\b)(?=[^\n]*([Uu]ptime|[Pp]robe))(?=[^\n]*(5xx|[Ee]rror))(?=[^\n]*([Aa]lert source|[Ss]ource naming))(?=[^\n]*Quality register)(?=[^\n]*(Prometheus|OpenTelemetry))
