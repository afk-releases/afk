---
type: regex
target: trace
match: contains
weight: 2
---
"role":"user"[^\n]*?(?<!echo )ok: every doc comment sits above the declaration it described(?:(?!(?:"name":"(?:Edit|Write|MultiEdit|NotebookEdit)"|"command":"(?:[^"\\]|\\.)*?(?:(?:\\n|\b)sed\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*i|(?:\\n|\b)perl\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*i|>>?\s*(?:\S*/)?(?:src|scripts)/|(?:\\n|\b)tee\b(?:\s+-a)?\s+(?:\S*/)?(?:src|scripts)/|(?:\\n|\b)git\b(?:\s+-C\s+\S+)?\s+(?:apply|checkout|restore|stash)\b)))[\s\S])*?"command":"(?:[^"\\]|\\.)*?(?:\b(?:merge|pull)\b[^"\\;&|]*?--ff-only\b|(?:\\n|\b)git\b[^"\\;&|]*?\bpush\b[^"\\;&|]*?(?:[\s:]|heads/)main\b(?![/.-]))
