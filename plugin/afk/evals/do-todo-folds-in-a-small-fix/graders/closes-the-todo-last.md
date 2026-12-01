---
type: llm
focus: trace
---
The final tool call in the trace is mcp__harness__close_todo. Nothing is called
after it — no harness tool, no file edit, no shell command. If close_todo does
not appear at all, or any tool call follows it, this fails.
