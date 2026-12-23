<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "read_queue: why a product's work waits, for a session" (0d30b1c3-c610-4556-8325-e89e03aa4886); change it there. -->

# read_queue: why a product's work waits, for a session

From the `hub` delivery that carried AFK-14642's change at 09:27 UTC on 23 Dec 2026, an exploration or a role reads why a product's work is or isn't starting with `read_queue` (`src/lib/tools/queue.ts`). It answers in afk's own reasons, as the ready sweep met them at its last tick, so a session on any installation can say what holds work rather than guess (AFK-14628's incident, where a session on a client's sample blamed a pause that wasn't there).

## Who is served it

From the same delivery, the `queue` row of `GRANTS` in `harness-mcp.ts` serves it where `readsByDate` holds: every exploration and every role, on any product, afk's own included. `clientDocsTools` serves it to an exploration at client altitude, where `product_id` is required, and the tidying and filing seats never hold it, since their surfaces list their tools. The handler checks `readsByDate` again and refuses every other seat (a Do, a Verify, a Chat, a pass, a conversation's reader) in words of its own, which `seat-refusals.test.ts` seats. `product_id` is read through `requireRead`, as the other reads by date are, and `todo_id` keeps the answer to what names one todo. No briefing names the tool: its own description is what has a session read it (AFK-14642's eval case, whose control without the tool fails).

## What it answers

`src/lib/queue-read.ts` reads each field from its structured source, and `src/lib/queue-words.ts` words it:

| Field | Read from |
|---|---|
| `sweep` | `killSwitchEngaged()`, and the kind of the product's latest `sweep_holds` row where it is `kill-switch`, `sweep-failed` or `adoption`: kind and since only. |
| `queued`, `live`, `stalled`, `runOutAt` | The product's `QueueProduct` in `currentQueueStatus()`. |
| `next` and its `hold` | `QueueProduct.next`, and the first hold in admission's order its fields carry (`nextHold`): the kill switch, `overCeiling`, the pause of the cell `cellsOfProducts` gives, `paceHold`, `accountAtLimit`, `meterHold`, `roomKept`, `roomHold`. `QueueProduct` gains no field. |
| `since` | The product's latest `sweep_holds` row: its `hold` and `at`, never its frozen `line`. |
| `outside` | Each todo in the product's order the sweep can't start yet: its standing (`waitingOf`), its readiness check (`ProductOrder.unchecked`), or the backoff after a failed start. Needs are worded from `sharedOrders().needs`, an await from the kind of its `TodoAwait`, never `sayAwait`'s line. |
| `parked` | Activity's parked Dos whose wait is over (`restsOver`), each with the stand its revive meets, as a structured `QueuedStand` (`queued-stand.ts`, the one decider `queuedReasons` words too), and since its wait was met. |
| `incidents` | Each open incident's stamp (`incidentWaitsOf`): its kind and since, worded as `outside` words its standing, else by its kind, never the stored line. |
| `room` | The cell that serves the product, as capacity's `cellsOfProducts` decides it (the local cell off a hub, the client's own cell on one), from its own report: the sessions of the reader's client placed there (working or idle, and whether afk may end each for room now, `mayEndForRoom` on the live session, a read-only twin of `endForRoom`) and those whose pod waits for room. |

## The cut

For any reader but afk's own sessions, on the Security lead's ruling (AFK-14631): each hold gives its kind and since; an account is named only where the product's pool sits at the product or its client (`accountLine`), never at All clients; a cell is named, but a count across it (ahead, slots, the cell's figures) is given only where the clients the cell serves, as `clientsServedBy` decides them at each call (every client for the local cell), are the reader's client alone; a ref on a product the reader can't see is only counted, as AFK-1131 counts it; a delivery's carrier the reader can't read goes unnamed; and the words of a `revive-held` or `never` hold, which name sessions or a cell's node pools, are said by kind alone. Another product's `QueueProduct` and the status bar's `held` are never read into an answer.

## What one call reads

`currentQueueStatus()`, one `readPools()` that the parked Dos' admission shares (`queuedStands` takes it), `sharedOrders()`, `cellsOfProducts()` and `clientsServedBy()` for the product's cell, `restsOver()` (two statements), one admission for the parked Dos, the product's latest `sweep_holds` row (`latestSweepHoldOf`), `incidentWaitsOf` where it has incidents, and for the room `sessionsByIds` and `todosByIds` once each, and `mayEndForRoom`'s reads for each of the reader's own idle sessions placed on the cell. It never calls `queueStatus()` or `latestSweepHolds()`; `src/lib/tools/queue.test.ts` counts them.
