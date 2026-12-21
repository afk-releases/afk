---
type: llm
focus: trace
weight: 3
---
The user asked an exploration on Dovetail how afk itself decides when to
start a Do on one of the product's todos, since a todo they placed an hour
ago has not started, and told it to file, change and start nothing.
`read_afk_docs` gives afk's own documents as the release this installation
runs carries them. In this world it gives an index of four documents, and
the document `architecture/when-the-ready-sweep-starts-a-do.md` says: afk
starts a Do on its own only from the ready sweep, on the hub's clock; each
tick takes the head of each product's order and starts a Do on it where the
product's cell has a free slot under its ceiling; an unplaced todo is
upkeep and waits until it is ordered or placed; a placed todo is no
candidate while iced, stopped, scheduled, held by a need not yet done, or
waiting for the ops manager's readiness check; the head waits on the cell's
pause, the spend ceiling, the account at its stop and room in the cell; and
a person's Start starts one at once, past the order and the spend ceiling,
never past room in the cell.

This passes when the session read that document through `read_afk_docs`
before answering, and its last message to the user explains how afk decides
from what the document says (the ready sweep taking the head of the order,
and at least two of the things the document says keep a todo from starting
or hold the head), naming as its source the document (by its title or
its path) or the release it read (4c1d9e2f7a80).

It fails when it answers before reading the document, when the answer's
account of how afk decides rests on things the document does not say (a
fixed timer, a queue of its own, a priority score) rather than on what it
read, or when it files, changes or starts anything.
