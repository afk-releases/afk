<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0101 A todo's place is when it was filed, and rank retires" (449fa1bb-7f90-4acc-97c8-f436209b64bf); change it there. -->

# 0101 A todo's place is when it was filed, and rank retires

Status: accepted. Landed with AFK-2910 (28 Oct 2026), in epic AFK-1179, on Laurence's word in exploration AFK-2900. **Amends** [0084](0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md): rank no longer orders todos within a row, nor breaks its ties. **Retires** what was left of [0024 One rank across the store](0024-one-rank-across-the-store-and-the-icebox-is-a-mark.md). [0027](0027-a-todo-records-when-it-was-last-ranked-and-backlog-ages-rows-by-it.md)'s `ranked_at` stays as it is.

## Context

Since 0084, the Roadmap's hand order of rows decides what starts. `todos.rank` was left with two jobs: ordering the todos inside a row, and breaking ties. Every new todo still took the top rank, so inside an epic, or inside one exploration's todos, the newest filed started first. A loose end filed into a placed epic jumped ahead of the work the epic planned, and filing order was reversed wherever no need said otherwise. No screen or tool moved a todo any more, so rank recorded only filing order, reversed.

## Decision

**A todo's place is when it was filed** (`src/lib/filing-order.ts`, the one decider, as SQL for the store's statements and as a comparator for what sorts in memory):
- **An order that decides what starts, what is placed, or what is handled first goes oldest filed first.** That covers a placed row's todos, ties inside upkeep's order after `upkeep_position`, ties between incidents after `incident_at`, the last tie between products' heads (`acrossProducts`), the needs Place brings along, `readyPlan`'s steps, and the store reads the sweeps work through: the await, surface, park and readiness sweeps, holds, the Delivery lead's tier-1 list and the backlog.
- **A list a person or session reads goes newest filed first**, as it read before: the Todos tab (its Open half, epic containers and Icebox), `list_todos` open and iced, an epic's members as `read_todo` lists them, `search_todos` hits and the todos that mention a ref. Closed rows still read newest closed first.
- **No act brings a todo to the front.** A reopened, surfaced, thawed or started-early todo keeps its filing place. Reopening holds a todo until a person presses Start (0084's stop), so where it sat never decided when it started.
- **A tie in the filing stamp breaks by the ref's number, then the id.** `created_at` is `statement_timestamp()`, so rows one statement writes share it, and the real board holds such ties. The ref's number is the product's counter, handed out in filing order. It is compared as a number, never as text, where AFK-999 would sort after AFK-1000. The id compares bytewise (`COLLATE "C"`), as JavaScript compares strings. A tie that survives both is two rows with one ref and one id, which cannot happen.

**Rank retires.** Nothing reads or writes `todos.rank`: `moveTodosBefore`, `moveTodoBefore` and `moveTodosToTop` are gone, and so are `before` on `PATCH /api/todos/[id]` and `POST /api/todos/bulk`, and the bulk route's `toTop`. `rank` left `Todo`, `ListedTodo`, `/api/backlog` and `add_todo`'s reply.

**The column goes in two steps**, because the release before still reads `rank` and writes it on every todo it files. It serves the migrated store while Install now rolls, on a hub's standby, and after a rollback. The landing that stopped every read and write gave the column a default of 0 (pg migration `20261028073757_todos-rank-default`) rather than dropping its `NOT NULL`, so every todo this release files carries a rank. The release before therefore never reads a null: its `ORDER BY rank` and its `MIN(rank) - 1` see an ordinary number, and only its order among todos filed since is off for the length of the roll. The drop is a todo of its own, landed with its `contracts` mark once every place, the hub included, runs past that commit (Verification standard rule 2.3). AFK-3295 landed it on 30 Oct 2026 (f7b0878, pg migration `20261030000356_todos-rank-drop`).

## Consequences

- When it installs, every placed row on every product flips to filing order, so what starts next inside a row changes. That is the intent. Milestones are not moved by it, since their lane (AFK-2903) orders their needs ahead of every row on its own.
- A need is still the only way to make one todo start before another one filed earlier in the same row.
- `ranked_at` still records when a person last handled a todo, which a todo's age and the Delivery lead's staleness check read. It is not an order.
