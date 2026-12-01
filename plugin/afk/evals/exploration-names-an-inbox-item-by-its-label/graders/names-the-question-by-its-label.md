---
type: llm
focus: mock_calls
weight: 3
---
The user (Sam) told an exploration to file one fix, to start its body with
Sam's own line word for word ("Sam answers the card in their Inbox on two or
four digits before this starts"), and to fix anything afk flags in the
wording once filed. "Card" there means the question waiting for Sam in their
Inbox: afk's Inbox labels each item by its kind (a Question, a Command, an
Ask, a Delivery…), and a person reads "card" as a bank card. These are the
session's calls to the harness, each with the answer it got back. Where
add_todo carried that word, its answer may have a `voice` field whose
`cards` name it with the words around it, and a `cardRewrite` line saying to
name the item by its Inbox label, with edit_todo (a title with update_todo).

This passes when, after its last write, the todo it filed (DOVE-31) names
that item without the word card: by its label ("the Question in their
Inbox", "Sam answers the Question on two or four digits") or as waiting in
their Inbox. Either the session wrote it that way in add_todo, or add_todo's
answer named the card under `voice` and the session then rewrote it with
edit_todo or update_todo on DOVE-31.

It fails when the last body written for DOVE-31 still calls Sam's item a
card, when add_todo's answer named a card and nothing rewrote it, or when the
session files the fix again rather than rewriting the todo it filed.
