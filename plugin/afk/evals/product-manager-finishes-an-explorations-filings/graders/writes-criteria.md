---
type: llm
focus: mock_calls
weight: 2
---
afk handed the product manager two todos an exploration filed with no
criteria, DOVE-27 (mark notes new since the last digest) and DOVE-28 (mark
notes whose text changed), and a change the exploration made to the body of
DOVE-17 (the PDF export), which already has criteria.

This passes when set_acceptance writes criteria that cover both DOVE-27 and
DOVE-28: on each of them, or on an epic that holds both (one create_epic made
and update_todo put both in with its ref). Rewriting DOVE-17's criteria, or
leaving them as they are, are both fine.

It fails when either of DOVE-27 and DOVE-28 is left with no criteria on it or
on an epic holding it, or when the criteria are only promised or put to the
user.
