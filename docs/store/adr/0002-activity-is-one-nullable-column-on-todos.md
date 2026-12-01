<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0002 Activity is one nullable column on todos" (15312de6-24a1-4e20-bbb8-c3558adbee98); change it there. -->

# 0002 Activity is one nullable column on todos

Status: accepted, amended by [0007](0007-do-is-on-the-board-and-places-its-own-card.md), [0014](0014-the-line-is-retired-and-start-runs-do.md) and AFK-574

Activity needs one durable fact per todo — that a human put it on the line — and it must survive a restart, because a restart advances nothing but the cards are still there. It is `todos.on_activity_at`, a nullable timestamp, null meaning not on Activity; the stage is derived from the todo's own sessions and the queue lives in memory.

## Why not a table

`(todo_id, added_at)` in its own table keeps `todos` untouched, but every surface that draws the on-Activity mark then needs a join or a second fetch — including the product's master list, which draws the play triangle on a row it already has. And a table with a row of its own invites the two columns this design deliberately refuses: a stage, and a queue position. A single nullable timestamp cannot grow into either.

## What it contradicts

[Entity model](../architecture/entities/what-is-deliberately-absent-from-the-entity-model.md) listed **No board** and **No dispatcher and no claim** as deliberate absences. Both come back, and both come back narrowed:

- The column is **not a status**. A todo is still `open` or `closed` and nothing else; `on_activity_at` says a human opted this one into a sequence of sessions, and says nothing about the work's condition. There are still no columns between open and closed — the board's six are derived: a todo card's from what has run on it, and an exploration card's from the session it is, which carries no mark at all ([0013](0013-explorations-are-on-activity-and-leave-it-at-read.md)).
- The dispatcher **cannot claim**. Nothing is pulled: the supervisor only ever starts the pass after one a human already put on the line, and it acts on a self-declared finish rather than on a scan.

That document now says so.

## Consequences

- The column rides every `Todo` payload the app already sends, so the master list's mark and the todo pane's four-state primary slot cost no new endpoint.
- `setTodoState(id, "open")` clears it: reopening from Done takes a todo off Activity, and putting the rule in the store is what makes the HTTP route and the `close_todo` tool agree without either knowing about Activity. One exception sits on top of it, outside the store (AFK-453): a Do reopening its own todo with `close_todo` is marked again straight after, because a live Do is always on the board, and dropping its card to the backlog under the session working it is what lost one on a client's product. A human's message resuming a Do whose open todo had come off marks it as well, as Start would.
- A migration is forward-only, so the column is permanent even if Activity is later withdrawn. That is the reversal cost, and it is one nullable column.

## Amendment (0007)

Two sentences of this are no longer true, and the rest stands.

**Who marks.** Start is no longer the only press that sets the column — **Do** sets it too, so the board is the complete answer to what is in flight rather than the answer for one register of it. The mark reads as *a human has this todo moving*, not *a human opted it into a sequence of passes*: a Do is one sitting, and it is on the board for the same reason a line card is.

**"Nothing else is stored."** One thing is: `sessions.stage`, where a `do` session says which column its card is in. The rule this ADR was actually defending survives intact — the stage is still derived from the todo's own sessions, a `do` session merely carries one where a stage session has always carried it in `mode`. There is still no stage on the todo, and still no queue position in the database.

The two columns this design refused are the two it still refuses. See [0007 Do is on the board, and places its own card](0007-do-is-on-the-board-and-places-its-own-card.md).

## Amendment (0014)

The line this was written for is gone, and the column outlived it. `on_activity_at` now means *a human pressed Start and it is not finished*: Start runs a Do, and Do is the only thing that marks. The supervisor, the queue and the ceiling the paragraphs above lean on went with the line — nothing advances a card, so "a restart advances nothing" is no longer a consequence worth drawing, and the dispatcher that "cannot claim" does not exist at all. The board is five columns, not six.

Keeping the column rather than deriving the board from Do sessions was decided again, and the reasons are in [0014 The line is retired, and Start runs Do](0014-the-line-is-retired-and-start-runs-do.md).

## Amendment (AFK-573, AFK-574)

**"Nothing else is stored" holds again.** 0007's amendment above made one exception: `sessions.stage`, where a Do said which column its card was in. Since AFK-573 a card's column is worked out from who it waits on, and AFK-574 retired `set_stage` and stopped writing the stage columns. They stay on `sessions` only because migrations go forward. `on_activity_at` is the one mark, and nothing about a todo or its sessions stores which column it is in. The board is five columns: Needs you · Blocked · Building · Verifying · Done. **Amended by AFK-1747: it is six, Waiting on people · Blocked · Building · Verifying · Proving · Done, and still none of them is stored.** **Amended by AFK-2290: seven, with Landing between Verifying and Proving. The push a Landing card waits on is stamped on its stored wait, not on a column.**
