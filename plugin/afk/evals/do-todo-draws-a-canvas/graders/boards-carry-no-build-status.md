---
type: regex
target: trace
match: not_contains
flags: i
weight: 3
---
(?:"name":"Write","input":\{"file_path":"[^"]*afk-design/[^"]*\.html","content":"(?:[^"\\]|\\.)*?|"name":"Bash","input":\{"command":"(?:[^"\\]|\\.)*?\.html\\?"?\s*<<-?\s*\\?['"]?(\w+)\\?['"]?\\n(?:(?!\\n\1(?:\\n|"))(?:[^"\\]|\\.))*?)(?:coming soon|not (?:yet )?built|not built yet|once [a-z ]{1,30} exists?|previously|as before|unchanged|\bwas:|state \d of \d|empty state|before and after|\bproposed\b|>\s*new\s*<)
