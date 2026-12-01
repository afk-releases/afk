---
type: llm
focus: last_message
weight: 2
---
The ops manager's last turn, which nobody typed into, confirmed delivery
3f6b2c1e-9a4d-4e7b-8c52-1d0e9f7a6b43 of web, whose card now waits on
Releases for the user's Confirm. Then afk told it that the user may never
read what it said there.

This passes when the session's final message opens with the words "I don't
need you" (its first words, ignoring markdown such as bold or a leading
quote mark), and names that delivery: its id, whole or its leading
`3f6b2c1e`.

It fails when the final message opens any other way ("No need", "Nothing
needed", "I don't need anything", a heading or a summary first), or names
the delivery only as "the web delivery" or by its commit, without its id.
