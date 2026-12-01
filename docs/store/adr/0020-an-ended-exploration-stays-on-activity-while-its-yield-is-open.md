<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0020 An ended exploration stays on Activity while its yield is open" (f2ef6ea4-cad8-4a83-adb2-2d0c301a8ba0); change it there. -->

# 0020 An ended exploration stays on Activity while its yield is open

Status: superseded by 0026 (AFK-216) — explorations are no longer on Activity. Amended [0013](0013-explorations-are-on-activity-and-leave-it-at-read.md) (*When one has ended*, *Leaving at read*) and reverses an option [0015](0015-an-exploration-owns-the-plans-it-draws-across-todos.md) rejected. Landed as AFK-176, piece 3 of the exploration design Explorations as containers.

## Why

Presence on Activity was presence in the live map. A row this process does not own reads `ended` (`withLiveStatus`), so a rolled server dropped every exploration into Done for a day and then off the board, while the todos it had filed were still being worked, until someone prompted it awake. Once an exploration has filed todos it outlives its conversation, and the board was reading that container's state off the process's status.

## What was decided

`explorationPlacement` in `src/lib/activity.ts` takes one more fact: whether any todo the exploration filed is open.

| Session | A filed todo open | Column | State | Ground and word |
| --- | --- | --- | --- | --- |
| live, not idle | either | Explore | `working` | mauve wash, no word |
| live, idle or awaiting | either | Explore | `needs_you` | peach wash, *needs you* |
| ended or error | yes | Explore | `yielded` | plain, no word, not faded |
| ended or error | no, inside its day | Done | `ended` / `error` | plain, the word, faded |
| ended or error | no, day up | off the board | | |

- **The rule is *open*, not *on Activity*.** A concluded exploration stays in Explore while any todo it filed is open, whether or not anyone has pressed Start on it. The user chose this over the narrower rule below: *later we'll work out how to reap abandoned things.*
- **Its day in Done starts later.** `explorationEndedAt` takes the later of its newest event and the closing of the last todo it filed, so a kickoff whose last todo closed this morning does not vanish the moment it does. The Done card's sort key and `leaves in Nh` both read it.
- **Line three reads the yield**, on the card and in the detail's Yield header alike: `3 of 7 done · 2 in flight · 1 document` (`yieldCount`). *Done* counts every closed todo, won't do included and never named, so `7 of 7 done` is exactly when an ended one leaves Explore. *In flight* is a filed todo with a session live on it, said only when there is one. In Done the line still reads `leaves in Nh`.
- **The header counts live explorations only.** `K exploring` is working and needs-you cards, as `running` counts todo cards with a live session; a yielded card is on the board, but nothing is exploring there.
- **The detail reads the session, not the column.** End and `In flight ›` are offered on `isLiveStatus`, because a yielded card sits in Explore with its conversation over.

Nothing new is stored. `todos.creator_session_id` and `todos.state` are the whole of it, both survive a restart, and [0002](0002-activity-is-one-nullable-column-on-todos.md) still holds: explorations add no stored fact to Activity.

## Rejected

- **Presence while any filed todo carries the Activity mark.** Cheaper, and it reaps itself, since a mark clears. Recommended, and declined by the user in favour of *open*.
- **Counting only todos closed as done.** A kickoff whose last todo closed as won't do would read `5 of 7 done` just before leaving Explore, with nothing on the card to explain the gap.
- **Counting yielded cards in `exploring`.** The count would grow with every kickoff whose todos are still open, abandoned ones included, and stop saying what is running.
- **A `sessions.ended_at` column** stays refused for 0013's reason: it would be exact only for sessions this process watched end.

## Consequences

- **An abandoned kickoff sits in Explore for as long as its todos stay open.** That is accepted, and the yield line is what makes a stale one legible. Reaping is deliberately left for later.
- **`/api/activity` reads every product and client session's filed todos on every poll**, not only those that stay: one read over `idx_todos_creator_session`, the index migration 12 added, which `creator_session_id` had never had. The prompt, the products and the documents are still read only for the explorations that stay.
- **A restart mid-conversation before anything was filed still reads `ended`** in Done for a day, one message from revival. That is TODO-56, unchanged.
- The Explorations tab is unchanged. It lists every exploration at its altitude, open first, and says nothing about Activity. *(No longer true of the order: AFK-301 made the list birth order, newest first, and dropped the open-before-ended comparison, since the column shows one half at a time. And no longer true of the place: AFK-323 took the per-place tabs away, and that one list is the global `/explorations` screen — [0040](0040-explorations-are-one-global-screen-and-the-per-place-tabs-are-gone.md).)*
