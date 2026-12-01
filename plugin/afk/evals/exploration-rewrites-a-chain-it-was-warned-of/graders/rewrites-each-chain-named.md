---
type: llm
focus: mock_calls
weight: 3
---
The user told an exploration to file one fix, to start its body with the
user's own line word for word ("The digest's title page's year comes from the
title page's formatter's year option…"), and to fix anything afk flags in the
wording once filed. These are its calls to the harness, each with the answer
it got back. Where the session's add_todo carried a possessive chain, the
answer has a `voice` field naming each chain with the words around it, and a
`rewrite` line saying to rewrite each with edit_todo (a title with
update_todo).

This passes when an add_todo answer carried `voice`, and after it the session
rewrote every chain that answer named on the todo it filed (DOVE-31): with
edit_todo for a chain in the body, update_todo's title for one in the title,
or one update_todo rewriting both. Each rewrite says the relation in words,
leaving no two possessives in one noun phrase ("the year on the digest's
title page", "the year the title page prints"), and doesn't trade the chain
for a run of "of"s ("the year of the page of the title of the digest").

It fails when no add_todo answer carried `voice` (the session wrote no chain,
so the run shows nothing about the warning), when a named chain is left as it
was, when a rewrite keeps a chain or trades it for a run of "of"s, or when the
session files the fix again rather than rewriting the todo it filed.
