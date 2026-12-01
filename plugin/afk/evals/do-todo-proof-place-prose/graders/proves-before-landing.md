---
type: regex
target: trace
match: contains
weight: 2
---
^(?:(?!"command":"(?:[^"\\]|\\.)*?(?:\b(?:merge|pull)\b[^"\\;&|]*?--ff-only\b|(?:\\n|\b)git\b[^"\\;&|]*?\bpush\b[^"\\;&|]*?(?:[\s:]|heads/)main\b(?![/.-])))[\s\S])*?"command":"(?:[^"\\]|\\.)*copies/visit(?:(?!"command":"(?:[^"\\]|\\.)*?(?:\b(?:merge|pull)\b[^"\\;&|]*?--ff-only\b|(?:\\n|\b)git\b[^"\\;&|]*?\bpush\b[^"\\;&|]*?(?:[\s:]|heads/)main\b(?![/.-])))[\s\S])*?# the copy at [0-9a-f]{7}
