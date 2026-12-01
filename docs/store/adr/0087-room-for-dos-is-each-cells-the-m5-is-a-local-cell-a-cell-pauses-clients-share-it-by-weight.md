<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0087 Room for Dos is each cell's: the M5 is a local cell, a cell pauses, clients share it by weight" (9223a709-706b-4654-a6d2-fbcea05517bc); change it there. -->

# 0087 Room for Dos is each cell's: the M5 is a local cell, a cell pauses, clients share it by weight

Status: accepted, 18 Oct 2026 (AFK-1188, P8 of the Roadmap plan, decisions 22–25, 46 and 47). Supersedes the cap half of [ADR 0028](0028-a-running-epic-is-advanced-by-a-sweep-over-todo-state-up-to-a-cap-on-live-do-sessions.md). Drawn as [Cells as capacity](design:0df70ed4-07d1-420d-a079-d6f1f56c1d63), which the user approved as drawn.

## Context

The ready sweep filled one global number, `do_session_cap`, and AFK-338 let a product hold a narrower one beside it. Both answered "which product gets the M5's slots", a question of one person and one machine. On a hub, sessions already run in cells that admit them by memory (AFK-639), so the global cap meant nothing there, and several clients share a cell.

## Decision

**Room is a cell's** (`src/lib/capacity.ts`).
- Off a hub, the machine afk runs on is a cell row of its own, `cells.kind = 'local'`, id `local`, made the first time anything asks, its `session_budget` seeded from `do_session_cap`, which is then deleted. Its ceiling is a count of live Dos ("Do sessions at once" on Settings › Cells), and it serves every client. A hub has no local cell.
- A hosted cell keeps its memory admission (`roomForDo`) until the cutover (AFK-815). *Superseded for a cell on `sessions.placement: kubernetes` by [ADR 0104](0104-under-a-cells-kubernetes-placement-the-scheduler-is-the-queue-and-afk-orders-only-what-it-hands-over.md) (AFK-2627, 29 Oct 2026): there the scheduler is the queue, and `roomForDo` asks only whether the cell's queue of waiting Dos is full (AFK-8991).* *Amended 26 Nov 2026 by AFK-2631: from the `hub` delivery that carried AFK-2631's change at 06:58 UTC on 27 Nov 2026, no hosted cell keeps memory admission, and no cell counts a landing's check pod against its memory; every cell is placed by Kubernetes, as ADR 0104 decides.*
- The load hold (AFK-549) stays as the M5's own guard.
- `do_session_cap` and `products.do_session_cap` are gone (SQLite 156, Postgres 60).

**A cell pauses at three strengths**, raised while it holds and never lowered, cleared by Resume, which leaves the ceiling as it was:
- `todos`: nothing new starts; the Dos running carry on, and their due rests still revive, so the todos in flight finish.
- `turn`: each live Do is told, as a platform message, to commit and push its branch and end its turn; afk rests it (due now, line "⟨cell⟩ is paused") once no further turn begins. From the `hub` delivery that carried AFK-9598's change at 16:58 UTC on 27 Nov 2026, a Do with no question on its todo yet has that push refused by the plan hold, whose words tell it to ask first. From the `hub` delivery that carried AFK-11281's change at 16:58 UTC on 27 Nov 2026, a Do on a scripted account is not held.
- `now`: each Do's turn is interrupted and afk rests it at once.

At `turn` and `now` the sweep revives none of the cell's rests, and a role's own scheduled wake (`wakeRole(..., { scheduled: true })`: passes, ops wakes, reviews, the Delivery lead; the demo cadence too, until AFK-1955 retired it) returns `paused` and is tried next tick. (Since AFK-1948 a scheduled wake that can wait for money also passes `waitsForMoney`, and is refused `money` the same way while its product's pace or its client's meter guard holds.) Explorations, a person's own conversations, a Do woken only to answer questions it filed, and a person's Start are never held: Start says the cell is paused and goes ahead. AFK-1062's kill switch stays a separate, installation-wide stop.

**Clients share a full cell by weight.** Each client a cell serves has a weight, 0–10, default 1 (`cell_shares`), set by an Admin at All clients. After incidents, each free slot goes to the client with work to start whose `(live + 1) / weight` is lowest (`pickByShare`): a client with nothing to start is never picked, so its share is lent, and a weight of 0 takes only spare room. Nothing running is stopped to rebalance. Within a client, products keep the order's own turn-taking. Weights over Claude accounts belong to P7 (AFK-1187), which applies them by spend.

## Consequences

- `QueueStatus.cap` and `heldAtOwnCap` give way to `cells`: each cell's ceiling (null for a hosted one), live Dos and pause. Overview's holds name the cell. Since AFK-1274 the status bar no longer says the room: Working's menu shows each cell's Do slots as pips (`n of N Do slots`). Since AFK-2287, what fills a local cell's slots is one count, `slotHolders` in `src/lib/slots.ts`, which the ready sweep's headroom, a parked card's queued reason, that menu, each cell's `live` in `QueueStatus.cells` (and so Held's paused and over-ceiling flags, which say "Do slots … held"), Settings › Cells (`cellRooms`, which since AFK-2467 reads every cell's room in one pass, the same statements whatever the live Dos and cells) and the projection all read (AFK-2041). Only `liveDosIn`, what a pause rests, still reads Dos alone. It counts live Dos, live Verifies, and running landings up to their push whose asker isn't a live Do already counted (matched by the landing's ref or its session). On the M5's local cell, until AFK-2282, a landing's checks ran beside the Dos in Colima's VM. It never waits for a slot, and the menu lists it as a row of its own. A hosted cell counts its live Dos, since a landing's check pod is already counted against its memory. Held names a paused cell, one over its ceiling or a ceiling of 0 with work waiting, never one that is only full (`QueueStatus.held`). The exception since AFK-4027 is an incident: each open one the sweep passed over gets a flag of its own, whatever held it, a full cell included.
- `PATCH /api/cells/<id>` takes `ceiling` and `pause` (a strength, or null to resume); `PUT /api/cells/<id>/shares` takes a client's weight. `/api/settings/do-sessions` keeps only the load line.
- A fresh store's local cell has a ceiling of 0, so a scratch server starts nothing until it is raised, as the cap of 0 did. The tier's seed makes it 1.
- On a hub's fixture board, pausing the cell after running todos finish replaces setting the cap to 0 between proofs.
