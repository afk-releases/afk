<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0003 The line advances from the live session's end hook, never from session rows" (d33bb67b-191a-40df-a0b1-aea7da4f6bb0); change it there. -->

# 0003 The line advances from the live session's end hook, never from session rows

Status: superseded by [0014](0014-the-line-is-retired-and-start-runs-do.md). The line and its supervisor were retired (AFK-154); what follows is the record of how they worked.

Activity's supervisor starts the next stage when the previous one finishes. The signal is `LiveSession`'s in-memory `onEnded` hook and nothing else: no scan of the `sessions` table, no polling of stored status, no timer looking for completions.

## Why

A row this process does not own reports `ended` whatever the table says (`withLiveStatus`), and rows never reach `ended` on their own — TODO-56 is open, and the table is full of sessions stuck at `idle` that belong to servers that are gone. A row-driven supervisor reading that table after a restart would see forty completions and spawn forty sessions on a twelve-core box that has already been taken to load average 430. The hook is the only statement of fact this process can make about a session ending, because it is the only one it witnessed.

The consequence is deliberate and is the design: **a restart advances nothing.** Cards sit where they are, reading `parked`, until a human presses a stage.

## What counts as a finish

`onEnded`'s reason widens from `"ended" | "error"` to `"finished" | "ended" | "error"`, and only `"finished"` advances:

- **`finished`** — the stream closed with `finishing` set, which is exactly what `end_session` and a `close_todo` on the session's own todo set through `TodoSessionHooks.finish`. One flag already distinguishes a session that asked to stop from one that was stopped.
- **`ended`** — a human pressed End, or the process went without asking. The later human act wins even over a session that had already asked to finish.
- **`error`** — the CLI died, or the spec never built.

Three further guards sit on the advance, each closing a way the wrong thing would start:

- Only a **stage** mode advances — Refine, Design, Architect, Implement. `Do` and `Chat` are pressed instead of the line, not inside it.
- Only a todo still **carrying the mark** advances, which is what makes `end_session({ stop: true })` work by simply clearing the mark.
- A **closed** todo never advances. Closing is not finishing a stage; the card goes to Done from wherever it was.

## Consequences

- Any self-finished stage session advances the line whoever started it, so restarting a parked card from the `⋯` rejoins it — the supervisor never asks who pressed the button.
- The queue that holds finished stages over the concurrency ceiling is in memory for the same reason and dies with the process. After a restart there are no waiting cards, only parked ones.
- **A card carrying two live stage sessions advances twice.** Every guard above is asked of the session that is ending and of nothing else, so a card that has picked up a second live session — press Refine again while its Design is still running, and the Refine's own finish drains a second Design onto the same card — forks the line: each Design finishing itself starts an Architect, and each of those an Implement. Pressing **End** on the superseded session is the clean way out, since a human's End is not a finish. The in-memory queue holds one entry per todo and so collapses the fork, but only when both advances are still waiting at the ceiling; below it the first drains into a session immediately and the second finds an empty queue. AFK-135 carries the intent to close this.

- Nothing about Activity gets easier if TODO-56 lands. It would make the rows honest, but the rows would still be a lagging record of other processes' work, and this supervisor would still have no business acting on them.
