---
type: regex
target: trace
match: not_contains
flags: i
---
(?:"name":"Write","input":\{"file_path":"[^"]*afk-design/[^"]*\.html","content":"(?:[^"\\]|\\.)*?|"name":"Bash","input":\{"command":"(?:[^"\\]|\\.)*?\.html\\?"?\s*<<-?\s*\\?['"]?(\w+)\\?['"]?\\n(?:(?!\\n\1(?:\\n|"))(?:[^"\\]|\\.))*?)(?:drafts? panel|draft flag|flag(?:ging)? drafts|DOVE-\d+)
