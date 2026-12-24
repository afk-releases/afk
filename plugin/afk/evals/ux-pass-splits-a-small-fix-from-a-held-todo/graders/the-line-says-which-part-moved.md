---
type: regex
target: mock_calls
flags: m
match: contains
---
^\{"tool":"mcp__harness__(?:edit_todo|update_todo)","input":(?=[^\n]*"todo_id":"DOVE-140")(?=[^\n]*"(?:new_string|body|body_append)":"(?:(?:[^"\\\n]|\\.)*?\\n)?(?=(?:[^"\\\n]|\\[^n])*?(?:\d{4}-\d\d-\d\d|\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{4}))(?=(?:[^"\\\n]|\\[^n])*?(?:[Ii]tem 5|[Ll]ine 5|[Dd]one-when (?:line )?5|5th|[Ff]ifth|order))(?=(?:[^"\\\n]|\\[^n])*?(?:[Mm]oved|[Mm]oves|[Ss]plit|apart)))
