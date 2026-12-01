<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0004 A background sweep retires Done cards" (2fd6d1c6-503d-46e3-8686-b3038368a644); change it there. -->

# 0004 A background sweep retires Done cards

Status: accepted, amended by 0026 (AFK-216): the hold is six hours, and explorations are off the board.

A card leaves Activity's Done column when its work is pushed **and** six hours have passed (twenty-four until AFK-216) — whichever is later. Nothing in afk has a scheduler: every derived fact is computed at read (`cloned`, `running`, the reference index) or driven by an event. This is the first thing in the platform whose truth changes on a clock alone, so it gets afk's first background timer — a five-minute sweep on the Activity supervisor that applies the departure predicate and clears `on_activity_at`.

## Why not clear it at read

`/api/activity` computes each Done card's unpushed count anyway, so it holds the predicate's inputs and could clear the column as it serves. Rejected: the mark would then only ever be retired by somebody looking at the page, and "is this on Activity" would stop being answerable from the row for every other surface — the master list's play mark most of all. A fact that becomes true on a clock should not wait for an audience.

## Two callers, one predicate

The predicate is a single pure function over `closedAt`, this todo's unpushed count and the current time. The **timer** applies it and writes; the **endpoint** applies it and declines to return what has already left. That is not two rules — it is one rule owning both the persistence and the frame, so the board is exact at every poll while the row is correct within five minutes. Neither can disagree with the other because there is nothing to disagree about.

Five minutes rather than an hour: the hold is counted in hours, but the moment you are most likely to be watching is the one right after you press Push, and an hourly sweep would leave the nag on screen long after you had answered it.

## Consequences

- The timer lives on `globalThis`, cleared and re-created on module load, for the reason `__harnessLiveSessions` and the reference index do: a dev-server recompile must not leave an orphan behind.
- It starts when the module first loads, which is the first request that touches sessions or Activity. Nothing needs sweeping before then.
- **Unknown is not clean.** While a product's reference index is still scanning, this todo's commits cannot be attributed, so the predicate holds the card rather than releasing it on an incomplete answer. A repo whose upstream does not resolve contributes zero instead, because there is nothing the platform could push there — so a todo whose only commits live in a remoteless repo leaves on the six hours alone.
- **When a card leaves is never a label** (AFK-236). The departure time is the predicate's business alone and is not on the wire; a clean Done card reads how long ago it closed (`done 2h ago`), from `closedAt`.
