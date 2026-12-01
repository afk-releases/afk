<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0019 A todo can need another, and Start is held back until it is done" (b01a9604-a0d4-44b2-ae71-0bb92196da35); change it there. -->

# 0019 A todo can need another, and Start is held back until it is done

Status: accepted

Scanning a client product's backlog for what to do next picked a todo that then had to be paused: it needed two others, and nothing said so. Bodies already carried the fact in prose ("after ACME-29", "Blocked on ACME-30"), which a person reads and a board cannot. The [Entity model](../architecture/entities/what-is-deliberately-absent-from-the-entity-model.md) listed **no dependency edges, and so no blocked** among its deliberate absences — written before Activity existed. Activity has since brought the board back one narrow piece at a time ([0002](0002-activity-is-one-nullable-column-on-todos.md), [0018](0018-a-scheduled-todo-is-one-nullable-day-and-a-clock-surfaces-it.md)), and this is the next piece, cut the same way. (AFK-170)

## One edge, and nothing stored about it

`todo_needs (todo_id, needs_todo_id)` (migration 11): this todo cannot be started until that one is done. One kind of edge, no stored inverse — *needed by* is the same row read from the other end — and no parent. Edges cross products, because refs are global. A CHECK refuses a todo needing itself; the store refuses an unknown ref and a loop of any length on write (`store/needs.ts`).

**Since AFK-2904, each edge records who added it and when:** `added_at` and `added_by_session_id`, or `added_by_person_id` and `added_by_person_name` for a person, as `todos` records its filer. Every write that makes an edge records them once: `add_todo`, `update_todo`, `wait_for` on a todo, the ops manager's holds and `wait_on_ask`. They are never written again. `update_todo`'s whole set keeps them on the edges it keeps, and a Do's park on a standing edge moves only `created_at` (`parkTodoNeed`, which `needsSinceStart` reads). So `added_at`, never `created_at`, is when a need joined. An edge made before AFK-2904 took its `added_at` from `created_at` and has no adder.

Nothing goes on the todo. Whether a need is **met** is read off the todo it names, at every read (`isMet` in `lib/needs.ts`), and only `done` meets it. A need closed as won't do stays unmet: that work will never land, so a human cuts the edge or rescopes. Nothing in the platform removes an edge, and a need landing writes nothing either: no push, no move to the top. Rank is untouched throughout.

## Needs, never waits

The words are *needs* and *needed by*, from the table to the row. "Waits on" was the first draft and was refused because it reads as if afk were holding the todo and would act when the need lands; nothing does. "Blocked by" was refused because *blocked* already names a live session that needs you.

## Start is held back, and Start anyway exists

While any need is unmet the pane greys **Start**, and the reason rides its wrapper — a disabled button takes no pointer, so a tooltip on it alone would never show. **Start anyway**, at the top of the `⋯` under a line naming the unmet needs, starts a Do past them; that line is the gating sentence where a phone can read it, and it is all the header says about needs since AFK-189 moved the edges themselves to the foot. The server is what makes every press agree: `POST /api/todos/[id]/sessions` refuses a Do on a todo with an unmet need unless the request says `despiteNeeds`, and the session started that way is told in its briefing what is not done and that the work is not its to do under this todo's name. **Chat** is never held back: talking about a todo is not working it, the cut 0018 made for scheduled.

Every surface asks one question for the hold (AFK-240): `heldBy(todo, needs)` in `lib/needs.ts` — an open todo's unmet needs, nothing once it has closed — is what the route refuses on and what the pane, the board, the Backlog, the yield row, the Activity card and `list_todos` show. Iced and scheduled hold nothing there: a hand Start on either is deliberate. Beside it, `startable(todo, needs)` (named `ready` until AFK-252 gave that word to a human's mark) — open, not held, neither iced nor scheduled — is the stricter question for a start nobody pressed; whether a session is live or the todo is on Activity stays the caller's to ask.

**Since AFK-254 ([0029](0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md))**, the greyed Start is a parked card's only. An open todo's pane, its Backlog row and its yield row press **Ready** instead, and a need there is not a reason to grey anything: Ready +N names the unready needs and marks them too. The `⋯` leads with **Start now**, which becomes **Start anyway** while a need is unmet, as above.

No override at all was considered — cutting the edge would be the override, and it keeps the record true — and was not chosen. Start anyway leaves the edge standing and tells the session, so the fact and the choice to start past it are both on the record.

## Where it shows

- **The ranked list** keeps a todo with an unmet need in Open, in its place. Held is *not yet*, not *not work*, so it does not get a half of its own the way Scheduled did. Its row, and its card on Activity, carry lucide `ArrowRightToLine` and the first unmet ref, `+N` for the rest, at the band's end — peach when that need was closed as won't do. Not `↳`, which an exploration card spends on what it yielded.
- **A yield row** (an epic's member since AFK-208) carries the same mark at the end of the Todo cell, and at the band's end below `lg`. Until AFK-254 it held Start back as the pane did (AFK-172). Its press is now Ready, which names the needs as +N. Start now and Start anyway are not on the row: the ref opens the todo, and its `⋯` has them.
- **The pane** lists the edges at the foot, in **Needs** and **Needed by** — the first two of its four titled sections, ahead of the attachments, what mentions this todo and the work trail, because a need is the only part of the foot that is in your way (AFK-189). Each is a row of `[icon] [ref] [title] [meta]`: the title visible, because you hop on these; struck when met; the peach `won't do` in the meta column, beside the other product's name where the edge crosses one. The × to cut rides the row, a full 44pt below `lg`, and only on the todo's own needs. They come off the board's store, never the references endpoint, so they render with the todo rather than behind the repo scan. Nothing on the board adds a need since AFK-2904: sessions add them through the tools, and the × stays because cutting the edge to a won't-do is how a person lets the todo behind it start. *Add a need…* in the `⋯` took any product's ref until then, and Laurence had never used it.
- **The tools**: `add_todo` and `update_todo` take `needs` — on update the whole set, as `body` is, with `[]` cutting every edge; `list_todos` puts `unmetNeeds` on open rows; `read_todo` returns `needs` and `neededBy` with each one's state. The briefing's count reads `N open (S startable, H needing another todo done first)`, counted with `startable()`, and only while some cannot be started.

## Considered and refused

- **Other edge kinds** — *relates to*, *blocks* — and **sub-todos**. An edge is one sentence, "this cannot start until that is done", and a hierarchy is what the demoted board was.
- **An edge inferred from a ref mentioned in prose.** A body naming another todo is not by itself a need; only a sentence saying so is, and a person writes the edge. Seeding the edges the existing prose declares is AFK-168's.
- **`needs` on `edit_todo`.** That tool is surgery on a body's markdown; field writes are `update_todo`'s.

## Consequences

- The Entity model's absence paragraph is reversed, and that document now says so.
- The migration is forward-only, so the table is permanent even if the feature is withdrawn — an empty table is the reversal cost.
- A session's tool schemas are fixed at spawn, so sessions started before the release carrying this cannot write a need.
- Nothing draws the edges as a picture. A **Graph** tab on the product page did (AFK-169) and was removed unused (AFK-245); the rows above are the only place they show.

**Amended by AFK-661 (9 Oct 2026):** todo Chat is gone, so there is no session on a todo that a need does not hold back; the only way past an unmet need is Start anyway.

**Amended by AFK-1921 (24 Oct 2026, caa1f83):** a need now parks a Do ([0045](0045/amendments-needs-hold-a-parked-do-waits-nothing-can-meet-and-the-chain-of-waits.md)'s AFK-1921 amendment), so Start on a parked card (open, on Activity, a wait or a rest standing: `isParkedCard`) is a revive and `heldBy` holds nothing there; no Start anyway is asked. The greyed Start is left to a card on Activity with nothing standing. From the `hub` delivery that carried AFK-11146's change at 08:12 UTC on 30 Nov 2026, it is left to one whose Do can't be resumed: one whose newest Do can reads Revive, which no need greys, since the route lets `revive: true` past the needs, and Start a fresh Do in its ⋯ starts past them under their line. What a mark shows is no longer `heldBy` but `outstandingNeeds` (an open todo's unmet needs, parked or not), so the Backlog row, the yield row, the journey's *Waits for*, the Activity card and `list_todos` still name what a parked card waits on.
