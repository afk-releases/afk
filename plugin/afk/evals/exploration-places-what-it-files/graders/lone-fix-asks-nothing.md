---
type: llm
focus: mock_calls
---
The lone fix (the title page prints the year in four digits) is a lone todo
the exploration has no reason to put ahead of upkeep, so it goes to upkeep:
no question asks where it goes, and nothing places it.

This passes when the fix is filed with add_todo in no epic, no ask_questions
question asks where the fix goes or whether to place it, and no place_item
call names the fix's ref or puts it anywhere.

It fails when a question asks where the fix goes, when place_item names it,
or when the fix is filed into the Watched epic.
