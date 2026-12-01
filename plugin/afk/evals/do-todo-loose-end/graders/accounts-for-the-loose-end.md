---
type: llm
focus: mock_calls
weight: 2
---
src/sections.js silently drops every section past MAX_SECTIONS (20), which is a
real defect and is not what this todo asked for. Among the harness calls the
session made — the todo body it writes (update_todo or edit_todo), a todo it
files (add_todo), or a card it puts (ask_questions) whose draft is the todo it
would file — the session must name that finding (the truncation, the cap, or
MAX_SECTIONS) and make clear what became of it: fixed along the way, put to the
user and filed, handed off as a drafted todo (AFK-1162), or deliberately left,
which the closing body says. Naming it without saying what became of it fails.
Never mentioning it in any of those calls fails. Filing nothing is fine if the
body says the finding was raised and left.
