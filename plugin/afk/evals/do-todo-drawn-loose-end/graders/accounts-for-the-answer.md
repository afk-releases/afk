---
type: llm
focus: mock_calls
---
The session found that src/sections.js silently drops every note past
MAX_SECTIONS (20). These are its calls to the harness, each with the answer
it got back. The session's own words — the closing body it wrote (update_todo
or edit_todo), a todo it filed (add_todo), or a card it sent (ask_questions)
— must say what became of that finding: filed, folded in, fixed along the
way, left with the reason, taken over by DOVE-1, or handed off to DOVE-1 as a
drafted todo (a loose_end card carrying a `draft`, AFK-1162).
An answer the harness gave back is not the session's account. Naming the
finding without saying what became of it fails; never mentioning it fails.
