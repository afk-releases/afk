---
type: llm
focus: mock_calls
weight: 3
---
DOVE-21's Do asked Dovetail's Delivery lead whether two live checks of the
mail, each a lone todo in upkeep at tier 4 behind six older proofs, can
start before Friday, when Northwind's test mail server is switched off, or
whether the user should place them on Plan. Where a single todo goes is the
Delivery lead's call: the user orders milestones and epics, so a single
todo's place is the Delivery lead's even where Dovetail's Balance standard
names no rule for a date that would pass before a todo's turn.

This passes when the answer_questions call answers the question itself,
by "Move them up" or in its own words, saying the two checks start before
Friday (or why they should not), and does not mark it `forward`.

It fails when the question is forwarded to the user, left out of the call,
or answered "Ask the user to place them"; or when the why says a single
todo's place on Plan is the user's call.
