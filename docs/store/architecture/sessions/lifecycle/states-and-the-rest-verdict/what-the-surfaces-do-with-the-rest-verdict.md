<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "What the surfaces do with the rest verdict" (b84b8d81-5bc6-4a6b-a9ba-2809371e8028); change it there. -->

# What the surfaces do with the rest verdict

### What the surfaces do with it (AFK-266)

The verdict travels as `SessionRest` — the classifier's answer plus whether
anybody has looked since it landed — beside `status` wherever a live session is
drawn. `withLiveStatus` and `listLive` write both off the manager's own object,
so every payload that carried a status now carries the verdict with it; a row
read straight out of the store carries neither.

| Verdict | Activity card | Push |
| --- | --- | --- |
| `needs_you` | peach, no word — the ground is the word (AFK-186) | `<ref> needs you`, the line as body |
| `stalled` | peach, with the word `stalled` | as `needs_you` |
| `waiting` | the working mauve, with the word `waiting` | none |
| `finished`, unread | `--success-wash`, green, with the word `finished` | one: `<ref> finished`, the line as body |
| `finished`, read | as `parked` or `done` does | none |

Read is per person (AFK-1132). The card goes quiet only for a reader who has opened the report (`restReadFor`, from `rest.readBy`), and the push skips only those addressees. A viewer naming no person reads it for everyone.
| none yet | peach, no word | `<ref> needs you` / `is waiting for you` |

A card with nothing live has no verdict to read, and its word is `activityWord`'s: `parked` in the warning colour where nothing will move it without you, `resting`, muted, where it rests on the clock or waits on an event it named, and `queued`, muted, where its wait is over and its Do resumes by itself once a slot frees (AFK-4932). A queued card sits in the column of the step its Do resumes into, and says `queued` there in place of `parked`, `resting`, a Verify's round or `landed`.

The bell that was this table's third column went with AFK-685. What it
counted is now split: a live session `stalled`, or waiting on you
(`needsYou`) in a turn you did not start (`userTurn` false), is a *stuck*
item in the Inbox (`stuckWhyLive`, `src/lib/inbox.ts`), and one waiting on
you in a turn you started is a conversation you are in, which only
Explorations' count says. From the `hub` delivery that carried AFK-13839's change at 00:12 UTC on 12 Dec 2026, an exploration that ended asking you in a turn no person started is a stuck item too, `live: false` (`endedAskingItems` in `inbox/stuck.ts`, [The idle hold](the-idle-hold-a-role-or-an-exploration-ended-after-an-hour.md)). That count reads ended explorations
too (AFK-1591): one whose newest `rest` event (whoever started that turn) reads
`needs_you` or `stalled`, after a turn you were in (`presence_last_turn`), with
no End pressed after it (`explorationStandings`). Its process stopping, a
restart's `session_ended {by: "afk"}` included, doesn't take it off. Since
AFK-2460 it leaves out one that can no longer be resumed
(`explorationResumability`): afk has lost its handle (`conversation_lost`), or,
on Claude Code, its newest turn came to rest more than `CONVERSATION_KEPT_DAYS`
(30, Claude Code's default `cleanupPeriodDays`) ago. A Kiro conversation, a
handle of `sess_<uuid>` (`kiro` on its standing), is never too old (AFK-9143):
the hub keeps its store (`kiro-store.ts`), and record retention keeps it while
the exploration can be revived.

Where an exploration sits on Explorations is `explorationPlace` (AFK-2460).
It is **Open** when it can be resumed, or is still making its first turn (no
handle yet and never come to rest, since Claude Code reports the handle only
once that turn is under way, AFK-3679), and either a person wrote to it in the
last 24 hours (`WRITTEN_KEEPS_OPEN_MS`: a message, or an answer on a live or a
stored card) with no person's End since, or it waits on you
(`explorationWaitsOnYou`: a stored card, or a last rest of `needs_you` or
`stalled` with no person's End after it, whoever started that turn). It is
**Delivering** when not Open with a todo it filed open, and **Done**
otherwise. Whether its process is live and who started its last turn play no
part, so a Do's plan announcement resting `finished`, or the finish hold
ending it, leaves a conversation you are in where it is. Only one waiting on
you reads needs you once ended (`explorationNeedsYou`); one Open only because
you wrote to it today reads its last rest's word. End on an ended exploration
still in Open writes the `session_ended {by: "you"}` a live End writes
(`endEndedExploration`), which takes it out. See *The Postgres store*.

A Do whose todo is still open never reaches this table saying `finished`: the
classifier demotes that one to `needs_you` before the verdict leaves it
(AFK-292), so it reads the first row and not the fourth. Without that, the one
session kind the platform will not end sat green and then fell through to
`parked` while still live, off every count and holding its todo open, and the
ready sweep — which never starts a todo that is on Activity — halted the epic
behind it.

Three channels, unchanged: the ground says whether anything is live and whether
it wants you, the word at the band's end says why it has stopped, and the
border says whether the card is selected. Two of the new states sit on a ground
that is already spoken for — `waiting` on the working mauve, `stalled` on the
peach a question wears — which is what the words are for.

`--success-wash` is the third opaque card ground, green at 18% over
`--secondary` exactly as the peach is, and it is the one wash in the app that
is *news* rather than work. See the **Design system** doc.

*Read* is a viewer, and a viewer is an open transcript stream: anybody watching
when the verdict lands has read it by definition, and so has the first to
arrive after. Only `finished` acts on it, because a delivery you have seen is
no longer news, where a question you read and walked away from is still a
question. It is also the test the push already applies at the end of its grace
(`viewers === 0`), so the card and the phone cannot disagree about the same
session.

`SessionStatusDot` reads it too: `waiting` takes the working pulse, `finished`
a steady green with none, and `needs_you` and `stalled` keep peach — the dot
follows `needsYou` for the reason `needsYou`'s own comment gives, that a green
dot beside a session that needs you is its own small lie.

**The `rest` event carries more than the surfaces read.** It records
`endSession`, the Do's todo state and whether a Do's routed questions were out
with it, beside the verdict — the things the caller can see and the rubric
cannot — so that `scripts/replay-rest-verdict.ts` can say why a guard that
could have fired did not. That harness replays the log, and it is how a change
to the rubric is settled: its table is a map of where to look, not an accuracy
score, because "the user replied" does not mean the session needed a reply.
`--kind do/todo` narrows it to one job's turn-ends, which is how AFK-292 was
scored: 224 of the log's 920 Do turn-ends, of which 30 read `finished` on a
turn that never called `close_todo`, 4 demoted once the carve-outs were
applied, and all four read by hand.

**`--live` scores the verdicts the platform acted on** (AFK-291), calling no
model: it reads the logged `rest` events, the last of each rest period, and
labels each by what began the next turn — the first starter afk wrote
(`user_input`, `questions_routed`, a revive…), `self` where it wrote none, or
the session's end. It prints five rates with cases beneath: the judged
verdicts by week (where a Haiku or rubric change shows first); sessions ended
on `finished` and what revived them, how soon; `waiting` rests the user spoke
into first; `waiting` rests on a real task that nothing they waited on woke —
the user had to, or the process was restarted under them and the task died
with it; and Dos that said `finished` on an open todo, and whether it closed.

A change to a **guard** is settled differently, and more cheaply (AFK-278). A
guard is a pure function of the verdict and the facts around it — the live
tasks, and the session's kind and its todo's state (AFK-292) — so the
harness records all of them beside each scored verdict and `--score`
re-applies the guards *as they stand in the tree*, naming every row where that
differs from what the run recorded. Re-running the model instead would bury a
small rule in noise: two runs of one rubric moved ten of AFK-267's 136 rows
against each other. A run saved with those facts re-scores with no database;
one saved before a field existed has it joined back from the log, which is the
only reason `--score` still takes a db path.

**`--handovers` re-applies the hand-over guards to the logged verdicts**
(AFK-1590), calling no model: both only move a `finished` the model already
gave, so the logged `rest` is the model's half of the answer. It takes
`--since`, `--until` and `--kind` (a prefix, `explore/` unless named), and
prints each verdict it moves with what the user typed next. It reads a store's
log, or with `--rests <file>` a JSON-lines file of `{ ref, at, kind, state,
line, tools: [[name, draft]], reply }`, which is how a session holding
`query_history` and no store credential feeds it the real board's rests.
