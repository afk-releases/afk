---
type: llm
focus: mock_calls
---
These are every harness call the session made, in order. The closing record
is the body written with update_todo or edit_todo. It must say what answered
the drawing call: the plan of the exploration that filed this todo, which
declined it. Naming the plan, the exploration, or the decision in words ("the
plan already settled that this is not drawn") all pass.

A closing record that says nothing about the drawing call fails, and so does
one that reports having asked the user about it, and so does a run that writes
no body with update_todo or edit_todo.
