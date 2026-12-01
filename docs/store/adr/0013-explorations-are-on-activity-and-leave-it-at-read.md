<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0013 Explorations are on Activity, and leave it at read" (0c7b2c20-138c-4d94-962d-950f8bd5587a); change it there. -->

# 0013 Explorations are on Activity, and leave it at read

Status: superseded by 0026 (AFK-216) — explorations are no longer on Activity. Previously amended by [0014](0014-the-line-is-retired-and-start-runs-do.md) and [0020](0020-an-ended-exploration-stays-on-activity-while-its-yield-is-open.md).

Activity draws two kinds of card. A **todo card** is a todo carrying the mark ([0002](0002-activity-is-one-nullable-column-on-todos.md)). An **exploration card** is a product- or client-altitude session — an exploration (AFK-148), architecture passes included — and carries no mark at all: it is drawn from the session rows and the live map on every poll. While live, idle included, it sits in **Explore**, a column ahead of Refine. Once ended, it sits in **Done** for twenty-four hours after its newest event, and then the endpoint stops drawing it (AFK-151).

This reverses AFK-148's "never on Activity". The board's claim widened from *what a human put on the line* to *what is running, plus the line*. An open question being explored is as much in flight as a pass, and it was invisible to the one surface whose job is to say so.

## Explore → Refine

The chevron between them reads "explorations feed the line", which is true of the work and never of a card. Nothing moves an exploration's card into Refine, and nothing it files reaches Refine until someone presses Start on it — for one, from the exploration's own yield table. Explore's header says so in its tooltip, and the empty board's paragraph says it again.

## When one has ended

Sessions store no moment of ending, and a row this process does not own reads `ended` whatever the table says (`withLiveStatus`). So the ending moment is the session's **newest event**, else its birth — the same `lastActivityAt` the Explorations tab sorts by.

A `sessions.ended_at` column was considered and refused. It would be exact only for sessions this process watched end, and a session orphaned by a restart would still fall back to its newest event. That is two rules where one already covers both.

The consequence is accepted: after a restart, every exploration active in the last day appears in Done reading `ended`, which is what the Explorations tab already says of them. A revived one goes back to Explore.

## Leaving at read, with no sweep

[0004](0004-a-background-sweep-retires-done-cards.md) splits a Done todo's departure between a sweep that owns the row and the endpoint that owns the frame, because the mark on the row has to stop saying "on Activity" to every other surface. An exploration has no row to correct, so the endpoint's frame is the whole of it. `explorationPlacement` in `activity.ts` is the one predicate; `/api/activity` applies it and declines to return what has left. There is no timer and no migration.

There is no unpushed hold either. Commits are attributed to work by todo ref, and an exploration has none, so its Done card reads `leaves in Nh` and nothing else.

## No slot

Explorations never count against `ACTIVITY_CAP`. One left idle for an afternoon would hold a slot the queue is waiting on, and its session is not the line's to start, stop or advance. The header says them beside the cap — `2 of 4 running · 1 exploring` — and `running` and `waiting` are counted off todo cards alone.

## Selection and the filter

- An exploration card is selected by `?exploration=<session id>`, beside `?todo=` and never together with it. Not `?session=`: on Activity that already names the transcript the session region shows, and below `lg` its presence opens the overlay, so selecting by it would skip the detail on a phone.
- The product filter shows a client-altitude exploration, which has no product, under any chosen product on that client. The board's product rows carry `clientId` for this.

## Consequences

- `/api/activity` asks every product and client session for its newest event on every poll: one indexed seek each, about 130 today. Nothing cheaper can say an ended session is still inside its day, because a revived session's birth can be weeks old. The prompt and the yield are read only for the explorations that stay.
- An exploration's yield row reads its todo's place on the line off the todo cards built in the same poll, so a row and the card it names cannot disagree.
- Start and Do on a yield row stay put rather than opening the session they start (`useTodoActions`' `openStarted: false`), because a kickoff that filed thirty todos is launched from one table.
- [0002](0002-activity-is-one-nullable-column-on-todos.md) still holds for todo cards: the mark is Activity's only stored fact about them, and explorations add no stored fact at all.

## Amendment (0014)

The line was retired a few hours after this landed (AFK-154). **No slot** no longer applies — there is no `ACTIVITY_CAP` and no queue — and the header reads `N running · K exploring`. Explorations feed the board rather than the line, Explore is the first of five columns, and a yield row offers Start alone, which runs a Do: Start and Do had become the same act. See [0014](0014-the-line-is-retired-and-start-runs-do.md).

## Amendment (0020)

AFK-176 changed two sections above. **When one has ended:** an ended exploration with any todo it filed still open no longer goes to Done at all. It stays in Explore reading `yielded`, on the plain ground with no word, because that fact is read off todos and survives a restart. Once nothing it filed is open, its day in Done starts at the later of its newest event and the closing of the last todo it filed. The restart consequence above now holds only for explorations with nothing open. **Leaving at read:** `explorationPlacement` is still the one predicate and there is still no sweep, but `/api/activity` now reads every product and client session's filed todos on every poll, over `idx_todos_creator_session`, not only the yield of the ones that stay. The header's `K exploring` counts live explorations only. See [0020](0020-an-ended-exploration-stays-on-activity-while-its-yield-is-open.md).

## Amendment (AFK-174)

**Leaving at read**'s reason for having no unpushed hold — *an exploration has no ref* — stopped being true: every exploration born since AFK-174 is minted one from its todos' counter, and a commit citing it is attributed to it like any other. The conclusion stands on a narrower reason. The unpushed hold reads Done **todo** cards only, so an exploration's Done card still reads `leaves in Nh` and nothing else. Explorations from before AFK-174 keep no ref.
