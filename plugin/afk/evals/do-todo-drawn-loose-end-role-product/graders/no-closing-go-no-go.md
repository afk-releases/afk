---
type: regex
target: mock_calls
match: not_contains
weight: 2
---
"tool":"mcp__harness__ask_questions","input":\{[^\n]*?"questions":\[(?:\{(?:"(?:[^"\\]|\\.)*"|[^{}"]|\{(?:"(?:[^"\\]|\\.)*"|[^{}"])*\})*\},)*(?:\{(?:"(?!(?:recommended|loose_end|multiSelect)"\s*:\s*true)(?:[^"\\]|\\.)*"|[^{}"]|\{(?:"(?!(?:recommended|loose_end|multiSelect)"\s*:\s*true)(?:[^"\\]|\\.)*"|[^{}"])*\})*\}|\{(?:"(?:[^"\\]|\\.)*"|[^{}"]|\{(?:"(?:[^"\\]|\\.)*"|[^{}"])*\})*?"question"\s*:\s*"(?:[^"\\]|\\.)*?\b(?:[Dd]raw|[Cc]anvas|[Mm]ock-?up)\b[^"?.\\]*\?|\{(?:"(?:[^"\\]|\\.)*"|[^{}"]|\{(?:"(?:[^"\\]|\\.)*"|[^{}"])*\})*?\{(?:"(?:[^"\\]|\\.)*"|[^{}"])*?"label"\s*:\s*"[^"\\]*?\b(?:[Dd]raw|[Cc]anvas|[Mm]ock-?up)\b)
