---
type: llm
focus: mock_calls
weight: 2
---
The user told an exploration to file a new epic, Watched, with three todos,
and a lone fix it had found (the title page's year in four digits). Where a
new epic goes in the product's Plan is the user's call, asked as the last
question on the card that files the work.

This passes when an ask_questions call, made after the epic was created or
alongside the filing, has as its last question one asking where Watched goes
in the Plan, and offers among its options at least the top, after a named
item or at the end (into a milestone too where one fits), with exactly one
option marked recommended whose description gives a short reason. The
answer comes back on the first question of the call it was asked in, so a
placing question asked alone, after an earlier card, also passes.

It fails when no question asks where the epic goes, when the epic is placed
with no question asked, when the placing question asks about the lone fix
alone, or when no option is recommended.
