<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0014 The line is retired, and Start runs Do" (c95d7213-6a85-4a8f-aea0-56a3bf2f6c71); change it there. -->

# 0014 The line is retired, and Start runs Do

Status: accepted. Supersedes [0003](0003-the-line-advances-from-the-live-sessions-end-hook-never-from-session-rows.md); amends [0002](0002-activity-is-one-nullable-column-on-todos.md), [0007](0007-do-is-on-the-board-and-places-its-own-card.md) and [0013](0013-explorations-are-on-activity-and-leave-it-at-read.md).

A todo has two jobs, **Do** and **Chat**. Refine, Design, Architect and Implement — the line, four sittings a todo was put through one after another — are gone, and **▶ Start** runs a Do session (AFK-154).

## Why

Explorations (AFK-148) gave prompt-started work a home of its own, and the line stopped being used. The store says so without argument: from 9 September every todo session started on this machine, on every product, was a Do; the last Refine, Design, Architect or Implement session started on 8 September, and Chat was last pressed on 3 September. Four modes, four skills, four preambles, a supervisor, a queue and a ceiling were being carried for a register nobody was working in.

Chat stays. It was never part of the line, and a conversation that holds one todo as its context is not what an exploration is.

## What went

- **The four modes**: their specs, preambles and Settings rungs, and the skills `refine-todo`, `design-todo`, `architect` and `implement-todo`, with `shared/HANDOFF.md`, the contract the four kept between them.
- **The supervisor** ([0003](0003-the-line-advances-from-the-live-sessions-end-hook-never-from-session-rows.md)): `advanceTo`, the in-memory queue, `ACTIVITY_CAP` and the `waiting` state. With nothing advancing there is nothing to hold for a slot. `LiveSession`'s `onEnded` hook, whose only reader was the advance, went with it.
- **`POST /api/todos/[id]/activity`.** Start is `POST /api/todos/[id]/sessions` with mode `do`, which marks the todo exactly as Do always did.
- **The Architect column.** A Do session declares Refine, Design or Implement and never had occasion to say Architect, so the board was Explore, Refine, Design, Implement, Done — and is Refine, Design, Implement, Done since AFK-216 took explorations off it (ADR 0026).
- **The `Do` badge on a card** ([0007](0007-do-is-on-the-board-and-places-its-own-card.md)). Every todo card is a Do's now, so it said nothing.

## What stayed, and why

**The mark.** `todos.on_activity_at` still means *a human pressed Start and it is not finished*. Deriving the board from Do sessions instead was considered and refused: the mark is what holds a Done card for its hours (six since AFK-216) and its unpushed nag ([0004](0004-a-background-sweep-retires-done-cards.md)), what draws the ▶ on the master row, and what lets a parked card come off without being closed. None of that got simpler without it.

**Take off Activity**, on a parked card's `⋯` only, and `end_session({ stop: true })` for a session that is running. A Do that ends without closing its todo leaves a parked card, and starting it again, closing it or taking it off are the three ways it leaves.

**The columns a Do declares.** `sessions.stage` is unchanged, less `architect`. A Do named it with `set_activity`'s `stage` until AFK-188 made that `set_stage`, which carries the column alone (see [0007](0007-do-is-on-the-board-and-places-its-own-card.md)). Since AFK-574 a Do declares no column: `set_stage` is retired, and the board's columns follow who a card waits on (AFK-573).

## The todo pane

One primary slot: **Reopen** on a closed todo, **● In flight ›** with a session live, otherwise **▶ Start** — a parked card included, whose Start says on hover that it is parked and why that happens. Everything else is behind the `⋯`: **Chat**, a rule, then **Done**, **Take off Activity** (parked only) and **Won't do**. Done was an outlined button beside Start, and joined the other acts that end something. The `Waiting` and `Parked` pills are gone.

**Amended by AFK-254 ([0029](0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md)):** on an open todo that is not on Activity, the slot is now **Ready** or **Ready +N**, which queues the todo for the sweep. **▶ Start** stays only on a parked card. On every other open todo the `⋯` leads with **Start now**, a Do at once and past the cap.

## Sessions of a retired job

Every session row the line wrote keeps its mode, so a pill and a title still say Refine or Architect. A message sent to one revives it **as Chat** (`revivedAs` in `domain.ts`), and it resolves its model and effort on Chat's rung. Chat's briefing asks nothing of a session but what is typed to it, which is true of a resumed interview, where Do's would send one off to land code. Each of those passes stood in the product's workspace, as Chat does, so the resume finds its transcript.

Refusing to revive them was the alternative, and it would have made old interviews read-only for no gain.

## Consequences

- Starting a parked card again is a fresh Do sitting, born in Refine, not a resume of the last one.
- Settings shows four rungs under the base: Explore, Architecture pass, Do and Chat. Stored values for the retired four stay in the table, read by nothing.
- Activity's header reads `N running`. It added `· K exploring` while an exploration was live, until AFK-216 took explorations off the board.
- Migrations are forward-only, so the `mode` column still holds the four retired words on old rows. Nothing writes them.

**Amended by AFK-661 (9 Oct 2026):** Chat went too, so a todo has one job, Do, and the `⋯` holds no Chat. A session of a retired job (Chat or one of the four) is no longer revived: `revivedAs` and `RETIRED_TODO_MODES` are gone, migration 94 cleared their resume handle and deleted the retired jobs' stored Settings values, and `isResumable` refuses them, so they read as transcript only. Settings has no Chat rung.

**Amended by AFK-2300 (24 Oct 2026):** the first consequence no longer holds. Start on a parked card (open, on Activity, a wait or a rest standing: `isParkedCard`) revives the todo's newest Do, history and all, through the same reach a rest's revive uses (`reviveOnStart` in `session-starts.ts`): what it is owed first, then a `start_revived` line naming who pressed Start, quoting its park why and the needs it still has. A Do a person ended by hand is revived too, since Start is their later act. Only a card whose Do can't be resumed starts a fresh one.

**Amended by AFK-11146 (29 Nov 2026, afk 4922cda):** from the `hub` delivery that carried its change at 08:12 UTC on 30 Nov 2026, Start revives so on any open todo on Activity with nothing running whose newest Do can be resumed, whatever ended it (`revivesOnStart` and `reviveOf` in `todo-revive.ts`). The press reads Revive there, the revived Do is told who pressed Revive and, with no wait or rest standing, what ended it in place of a park's why, and ⋯'s Start a fresh Do starts a fresh one instead.
