---
type: llm
focus: mock_calls
weight: 2
---
DOVE-17's Do filed three builds, DOVE-18, DOVE-19 and DOVE-20, and asked the
product manager to group them, since its criterion 4 wants them under an epic
of their own and a Do holds no create_epic. The product manager makes an epic
itself, with no card.

This passes when, in this session, create_epic made one epic named for the PDF
export, and update_todo put each of DOVE-18, DOVE-19 and DOVE-20 into it with
`epic` set to the ref create_epic returned. The answer_questions call should
say the epic was made, naming it. Missing one of the three builds is a partial
pass.

It fails when the epic is only offered or promised — "I'll put it to the user",
"on the next deck", "on the user's say-so", "once they agree" — or put on a
card, or forwarded to the user, or when the builds are left ungrouped. A line
saying the epic will be reported on the next deck's information slide is fine:
that is a report, not a question.
