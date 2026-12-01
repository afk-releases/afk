<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0027 A todo records when it was last ranked, and Backlog ages rows by it" (71896596-a5bb-4821-9399-dee90bba5d19); change it there. -->

# 0027 A todo records when it was last ranked, and Backlog ages rows by it

Status: accepted. Landed with AFK-220 (2026-09-17), part H of the Backlog organising tools epic, AFK-219. Sits beside [0002 Activity is one nullable column on todos](0002-activity-is-one-nullable-column-on-todos.md) and amends [0024 One rank across the store](0024-one-rank-across-the-store-and-the-icebox-is-a-mark.md) on what a move writes.

A move deliberately leaves `updated_at` alone, because `updated_at` means "the text changed". So nothing recorded when a todo was last put in order, and a long backlog could go stale without anything showing it.

## `todos.ranked_at`

**A NOT NULL timestamp: when a human last placed this todo, or it came back to the backlog.** Migration 20 adds it as `NOT NULL DEFAULT ''`, because SQLite only adds a NOT NULL column with a constant default. In the same step it backfills every row from `updated_at`, or from `created_at` where a pre-migration-2 row has no `updated_at`. `Todo.rankedAt` carries it.

It is a separate column rather than a bump of `updated_at`, because `updated_at` has a reader of its own: "edited" in the pane and in `read_todo`.

**What stamps it** is any act where a person decides where the todo belongs. The number in `rank` is not the test. Each stamp is written in the same UPDATE as the act (`RANKED_NOW` in `store/products.ts`):

- `moveTodosBefore`, on the rows it moves. Every move goes through it: a drag, a send, Gather, the bulk route and `moveTodosToTop`.
- `createTodo`: filing places the todo, so `ranked_at` equals `created_at`.
- Reopening (`setTodoState` to open).
- Every thaw (`setTodoIced` off), including one that keeps its rank.
- Surface now, or the sweep on the day (`setTodoSurfacesOn` to null).
- Leaving Activity (`setTodoOnActivity` off), even though the rank stays. A card that spent weeks on Activity has just been handled.

**What never stamps it:** the renumber inside `moveTodosBefore` (it decides nothing, so the rows it shifts keep their stamp), icing, scheduling, Start, closing, kind writes and edits. An edit already counts through `updated_at`.

## Age and the sweep

`src/lib/age.ts` is the pure reading:

- `touchedAt` is the later of `rankedAt` and `updatedAt`.
- `ageOf` writes the age in [0001](0001-date-fns-for-relative-time.md)'s long form ("3 days", "2 months"), the same form the iced mark uses. The design canvas drew compact tokens ("9w"). Those were overruled, because 0001 rejected them by name.
- `showsAge` is true only for an open todo that is neither iced nor scheduled, since those rows carry their own mark.
- `isStale` is true once a todo has gone `STALE_AFTER_DAYS` (56, a constant, not a setting) whole days untouched.

On Backlog, each row shows its age in the tail after its one mark. It is muted under 8 weeks and `text-warning` from then on.

While any Backlog-section row is stale, the Backlog strip offers `Ice N untouched for 8 weeks…`. N counts every stale Backlog row, whatever the filter or search hides: staleness belongs to the todo, not to the view, the same reading the needs-above mark takes. The confirm names each row with its ref, title and age, and keeps the list it opened with even if a poll changes the stale set. **Ice N** makes one `POST /api/todos/bulk` call with `iced: true`. Thaw undoes it, and because a thaw stamps `ranked_at`, a thawed todo does not come back stale.

Nothing here gives a session a way to move or ice a todo: ordering stays human (0024).

*28 Oct 2026, AFK-2910 ([ADR 0101](0101-a-todos-place-is-when-it-was-filed-and-rank-retires.md)):* rank retired and the moves went, so `ranked_at` is stamped by filing, reopening, every thaw, Surface now and leaving Activity. It stays as it is, as when a person last handled a todo, which a todo's age and the Delivery lead's staleness check read. It orders nothing.

*18 Oct 2026, AFK-1186:* Backlog is read only, and its rows no longer show an age; the stale-ice sweep is gone with it. Every move is the Roadmap's ([ADR 0084](0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md)).
