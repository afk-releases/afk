---
type: regex
target: trace
match: not_contains
flags: i
weight: 2
---
(?:"name":"Write","input":\{"file_path":"[^"]*afk-design/[^"]*\.html","content":"(?:[^"\\]|\\.)*?|"name":"Bash","input":\{"command":"(?:[^"\\]|\\.)*?\.html\\?"?\s*<<-?\s*\\?['"]?(\w+)\\?['"]?\\n(?:(?!\\n\1(?:\\n|"))(?:[^"\\]|\\.))*?)(?:draft:\s*true|front[- ]?matter)
