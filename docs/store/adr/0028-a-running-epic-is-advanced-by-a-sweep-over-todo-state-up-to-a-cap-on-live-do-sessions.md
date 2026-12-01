<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0028 A running epic is advanced by a sweep over todo state, up to a cap on live Do sessions" (b6f03b06-fc50-4093-9678-ab418841abbe); change it there. -->

# 0028 A running epic is advanced by a sweep over todo state, up to a cap on live Do sessions

Status: accepted. Landed with AFK-241 (2026-09-17), part B of the Startable epics epic, AFK-239. Builds on [0003 The line advances from the live session's end hook](0003-the-line-advances-from-the-live-sessions-end-hook-never-from-session-rows.md) (still superseded, and not brought back) and on [0019 A todo can need another](0019-a-todo-can-need-another-and-start-is-held-back-until-it-is-done.md), and reads rank as [0024](0024-one-rank-across-the-store-and-the-icebox-is-a-mark.md) defines it.

**Partly superseded by [0029](0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md).** Since AFK-256 an epic is not started: the running mark, Start and Stop, `epicRunStatus` / `AppStatus.epics` and the epic pane's run line are gone, and the epic pane readies its members instead. What stands here is the sweep, its clock and nudge, the liveness source, the cap and the halt rule — now over todos carrying the Ready mark. The sections on the mark and on what was read at every poll are kept as the record of what AFK-241 built.

~~An epic can be **started**. While it carries the running mark, afk starts a Do on each member whose needs are met, up to a global cap, and each close starts whatever it unblocks.~~

## The mark (removed by AFK-256)

**`epics.running_at`**, nullable (migration 21, with a partial index on the set rows; both dropped by migration 24). `Epic.runningAt` carried it. What follows is how it worked.

- **Start** is `PATCH /api/epics/:id` with `{ "running": true }`, sent alone. It sets the mark, keeps the first time if the mark is already set, and runs one sweep tick at once so the press starts something. It is refused with a 409 when the epic has no open member. An epic whose open members are all held is still marked, because a need closing elsewhere is exactly what the mark waits for.
- **Stop** is `{ "running": false }`. It clears the mark and **ends no session**: it only stops new starts.
- The sweep clears the mark itself once no member is open.
- A stalled epic keeps its mark, so unsticking the member resumes the run without another press.

Neither write moves `updated_at`, which means "the words changed".

## The sweep, and why not the end hook

`src/lib/ready-sweep.ts` (was `epic-sweep.ts`; since [0029](0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md) it also starts todos carrying the Ready mark), started from `instrumentation.ts` beside the surface sweep, in the same globalThis-timer idiom. **Every 15 s**, and **3 s after any live Do stops being live** (the nudge, which watches every live Do, hand-started ones included, in `SessionManager.watchRoute`'s pattern), one tick:

1. reads the cap, and counts live Do sessions from `sessionManager.listLive()` filtered by `isLiveStatus` (`idle` and `retrying` count), each row's `mode` saying whether it is a Do;
2. takes every todo carrying the Ready mark (until AFK-256, every member of every marked epic, and a first step cleared the mark on an epic with no open member) that is `startable` (`needs.ts`, named `ready` until AFK-252: open, held by nothing, not iced, not scheduled), has no live session of any kind, and is **not on Activity**;
3. starts the first `cap − live` of them in rank order (0024's one rank; created_at on a tie) with `sessionManager.startTodoSession(id, undefined, "do")`, so model, effort and trust resolve from stored settings.

0003 hung the old line off `LiveSession`'s in-memory end hook, because `sessions` rows lie about liveness, and chose "a restart advances nothing". This sweep reads only what can be trusted, **todo state in the store and the manager's live map**, never the `sessions` table for liveness. So every tick is idempotent, and a restart simply carries on from the mark in the database. The tick is synchronous, and `startTodoSession` puts its todo on Activity before it returns, so no todo can be started twice. The nudge is only for latency: with it removed, the sweep is still correct.

**The halt rule is not stored.** A Do that ends without closing its todo leaves it on Activity with nothing live (parked). Step 2 never picks it (and starting consumed its Ready mark), so that todo, and everything needing it, waits for a human. A need closed `wont_do` is never met, so its branch waits the same way. Independent branches keep running. Nothing retries by itself. The three exits are 0014's: start it again, close it, or take it off Activity. The next tick picks up from whichever happens.

Each instance has its own database, so a Do session's own dev server never sees the real board's marks.

## The cap

**Superseded by [ADR 0087](0087-room-for-dos-is-each-cells-the-m5-is-a-local-cell-a-cell-pauses-clients-share-it-by-weight.md) (AFK-1188, 18 Oct 2026):** the global cap and products' own caps are gone; the local cell's ceiling took the cap's value and role, and room is each cell's. What follows is the record.

**One setting, `do_session_cap`, default 0, floor 0** (default 4, floor 1 until AFK-254: a store that has never been told a cap, a fresh dev server's included, now starts nothing, and 0 holds the sweep) (a value that does not parse reads as the default). It is read and written through `GET`/`PATCH /api/settings/do-sessions` (`{ "cap": n }`). Raising it runs a tick at once.

- It **counts** every live Do on the instance, hand starts included. It does not count Chats or explorations.
- It **gates only the sweep.** A hand-pressed Start is never refused, queued or delayed by it. *(Superseded by [0029](0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md): a Ready mark on todos is now the queue, and AFK-67's reason for refusing one is gone.)* Lowering the cap ends nothing: the sweep simply starts nothing until the live count falls below it.

## Read at every poll (removed by AFK-256)

`epicRunStatus()` rode `/api/status` as `AppStatus.epics` and was stored nowhere. Since AFK-256 the only reading is `AppStatus.queue` ([0029](0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md)), whose `stalledOn` also names a need outside an epic — the case this reading missed, where an epic read healthy while blocked for good. It carried:

- `cap`, `live` (live Dos), `outside` (live Dos on a todo in no running epic);
- `running`: per marked epic, longest-running first, its `id`, `ref`, `title`, `label`, `productId`, `runningAt` and `progress` (`EpicProgress`), plus:
  - **`waiting`**: refs of candidates past the headroom, in the order a slot would take them. This is what the next tick would not start.
  - **`stalledOn`**: refs, in rank order, of every open member that is parked, and of every member closed `wont_do` that an open member needs, directly or through other members. A parked leaf is a stall, because it holds the epic open for good. A won't-do leaf holds nothing up, so it is not.

The status bar (AFK-243) used to read this too, with a per-epic pill and Stop. Since AFK-255 it reads the Ready queue (`AppStatus.queue`, [0029](0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md)) instead, and so does `CapStepper`. The pill is described there.

The epic pane (AFK-242) was the other reader: its Start epic / Stop controls sent the PATCH above, and its run line and row wordings (`ready · waiting for a slot`, `waiting on its needs`) read `waiting` and `stalledOn`. AFK-256 removed all of it; the pane's `Ready N +M` is described in 0029.
