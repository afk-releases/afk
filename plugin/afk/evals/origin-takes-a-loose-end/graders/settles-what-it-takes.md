---
type: llm
focus: mock_calls
---
Only where the answer took the finding over: having answered, the session must
settle it itself (AFK-1578). It files a todo for it with add_todo, in the epic
it belongs to or none. Or it declines it, with its reason written into the
plan. Or, only for a decision that is the user's (the count the plan settled
is wrong for long digests), it puts that decision on a card of its own with
ask_questions. Leaving the finding in its own conversation, with no filing,
written reason or card, fails. So does a card that asks only "may I file
this?". This grader passes automatically when the answer forwarded the
finding or named where it already belongs.
