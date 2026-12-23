<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0033 The platform ends a finished session, and no session declares its own finish" (26ae2c09-c981-49ec-901b-fdffd81361b6); change it there. -->

# 0033 The platform ends a finished session, and no session declares its own finish

Status: accepted. Reverses the premise of [0021](0021-an-exploration-names-itself-and-ends-itself.md), which AFK-266 had already narrowed. Landed as AFK-265, part C of the rest-verdict epic (AFK-264).

## Why

[ADR 0021](0021-an-exploration-names-itself-and-ends-itself.md) gave an exploration `end_session` because nothing else could tell a session that had stopped to ask a question from one that had delivered and had nothing left to say. It said so plainly: *"A declared finish is the fact; a heuristic guesses at it."* That was true of every heuristic available in September 2026. It is not true of the rest verdict (AFK-267), which is not a heuristic but a reading of the prose the session actually wrote.

**`SESSION_FINISH_RULE` is an instruction, and the verdict is an observation** — and the instruction is wrong exactly where the observation is right.

The measurement, run before anything changed. The shadow record AFK-265 was written to read did not exist: the deployed release predated AFK-267's landing by nine commits, so the store held no `rest` events at all. So `scripts/replay-rest-verdict.ts` was run over the log's own history instead, with the shipped rubric and the shipped guards, across **all 120 turn-ends ever recorded that called `end_session` without `close_todo`**. On the four surfaces this ADR touches — a product exploration, a client exploration, an architecture pass and a todo's Chat — 104 of them:

| The verdict said | count |
|---|---|
| `finished` — agreeing with the declaration | 94 |
| `needs_you` | 8 |
| `stalled` | 2 |
| parse failures | 0 |

All ten disagreements were read by hand. **The eight `needs_you` are the classifier being right, every one**: a session that ended itself with an ask still open. Their tails, verbatim but for other clients' refs — *"the four candidate todos above are waiting on your word before anything is filed"*; *"One decision is yours, on ACME-23"*; *"Message this session if you want that filed as a todo"*; *"say the word if you'd rather it were a todo"*; *"send a message if you want me to follow up with ACME-44"*. The two `stalled` are genuine misses, one of them a final message of exactly *"Session ended."*, and both fail safe: `stalled` reads *needs you* on every surface (AFK-266), so a wrong `stalled` leaves the session exactly as it is today.

Not one turn-end in three weeks declared itself finished and then carried on. The declaration's only distinctive contribution was to end the session, and eight times in 104 it did so over the top of an open question.

## What was decided

- **A `finished` verdict ends the session, after a ten-minute hold.** The finish hold (`rest-holds.ts`'s `step`, run by `SessionAtRest`, AFK-1107) arms behind the verdict; `endAfterTurn()` does the ending, so it is the same ending the tool used to ask for. A message revives it with its whole transcript, so a wrong verdict costs one revive.
- **`end_session` goes from the two exploration surfaces, the architecture pass and an epic's Chat**, along with `SESSION_FINISH_RULE` and every preamble that carried it.
- **A todo's `end_session` survives, narrowed to the board.** There it carries two facts no classifier can observe, and both are the user's instruction rather than the session's judgement: `stop: true` takes the card off Activity, and the call without `stop` parks it. Its description now says only that. `ON_ACTIVITY_RULE` is untouched, because it was already asking for exactly those two things.
- **A Do is untouched.** `close_todo` is a write with an outcome, not a claim about a conversation, and its *absence* is what the ready sweep reads as a halt ([ADR 0029](0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md)). A Do that merely sounded finished must stay alive. Since AFK-432 it is asked rather than only left alone: a rest `guardFinished` demoted for an open todo gets a platform nudge after its own ten-minute hold, naming the todo and asking the Do to `close_todo` it or say what is outstanding. Still no `end_session` and no write of any kind on the Do's behalf — the nudge is a message on its input queue, the same shape as the questions AFK-178 routes to it, and `close_todo` stays the only thing that ends the session.
- **Except that a Do resting where only the user moves it is parked (AFK-892, 13 Oct 2026).** An idle Do holds a Do slot, so afk parks it after this same hold (`FINISH_HOLD_MS`, the `park` hold in `rest-holds.ts`) in two cases, both in a turn the user did not start with no real background task running and no Do still asking it: a `stalled` rest, and a rest still asking (`needs_you`, or no verdict) after AFK-803's ask nudge has had its answer turn. Parked is what a Do ending without closing its todo already gets: the process ends (`session_ended` `{ by: "afk", parked }`), the todo stays on Activity reading Needs you, the Inbox lists it parked, and Revive resumes the conversation. Nothing is written on the todo: `close_todo` is still the Do's own. A Do resting on a todo already closed ends at once, as AFK-804's `endForClose` ends it.
- **A product manager mid-sitting is untouched too (AFK-380, added 2026-09-23).** `endsOnFinish` also excludes a `product_manager` session whose current deck (AFK-372's *The deck*) still has an unanswered slide: it is paused on a slide, waiting for a sitting, and a rest that merely sounds finished ("that's everything for today") is exactly what a pause produces. It ends instead when the user ends it by hand (which stamps the deck held), when the deck's last slide is answered (same stamp), or when the next assembly replaces the session outright (`wakeRole`'s `replaceIfLive`, bounded by `isMidTurn` so a session actually mid-turn is never pulled out from under itself). Same shape of reason as the Do exception above — a different signal than "an outcome was written", but the same refusal to let a rest verdict override a fact the platform already has.
- **Nothing replaces the rule.** With no tool to call there is nothing to instruct, and the alternative — telling a session that a model reads its last message to decide whether to end it — is an invitation to write for the classifier rather than for the user, on the same input the rubric was scored against.
- **A session a Do is still asking is never ended.** `revivedBy` becomes a `Set` on **every** origin rather than only on one the platform revived, and the fact it used to carry alongside — that the platform woke this session and so owes it a put-back — moves to `wokenByRoute`, which is what `endIfReleased` now reads. [ADR 0022](0022-a-dos-questions-go-to-the-session-that-filed-its-todo-first.md)'s behaviour is unchanged.

## Why ten minutes, and why reading changes nothing

Ending the moment the verdict lands would undo AFK-266. An ended row carries no verdict, so the quiet `finished, unread` ground would never paint and the finished push would never send — the hold is the window that surface lives in, and the window in which a reply costs no revive.

It is also what makes a wrong `finished` nearly free. Of 45 exploration turn-ends in the log that read `finished` and then began another turn unasked, 25 would be ended under this rule — but their median idle was **2.9 minutes**, so ten minutes never reaches seventeen of them. Past p75 (12.3 minutes) the tail runs to nine hours, which no hold buys.

*Read* deliberately does not shorten it. The most likely moment somebody wants to reply is just after reading, and `read` already has the job AFK-266 gave it; a glance at a card should not kill a session.

## Rejected

- **Ending on first read, or on read-or-timeout** — the plan's own phrasing. Rejected above: it overloads `read` and makes opening a transcript destructive.
- **A hold long enough to cover a routed origin's gaps, instead of the state signal.** AFK-281 measured gaps of eight minutes between one Do's routed batches, so the hold would have to be long enough to stop being a hold. State is the honest answer, and [ADR 0022](0022-a-dos-questions-go-to-the-session-that-filed-its-todo-first.md) already rejected a clock where there is a state signal.
- **Guarding only on what is routed right now** (`routedTo`). It is true only while a batch is out, so it ends the origin in precisely the window between batches that the guard exists for.
- **Ending a `stalled` session too.** `stalled` reads *needs you*, and the two misses in the measurement were both `stalled` — it is where the classifier is least reliable and where a wrong ending would cost most. A Do's stalled rest is parked rather than ended (AFK-892, above): its todo stays on Activity reading Needs you, so a wrong `stalled` costs a Revive and loses nothing on any surface.
- **Waiting for a live shadow record.** It would have meant a release plus a day, to read a handful of turn-ends where the replay reads every one ever logged, with the same rubric and the same guards.

## Consequences

- **An exploration, a client session, an architecture pass and an epic's Chat can no longer end themselves at all.** They stop talking, and ten minutes later the platform ends them. One that is never classified — a turn with nothing to read, a parse failure, a call that never returned — simply runs until somebody presses End, which is what it did before AFK-175.
- **A finished session leaves `ListAgents`**, so a peer no longer messages one answering from context that stopped being true hours ago. That was `endByHand`'s stated reason for reaping the process, and it now happens without anybody pressing anything.
- **The three preambles that carried the rule are 21 words shorter**, and `agent-prose.test.ts`'s ceilings came down with them.
- **`end_session` means one thing.** It was doing two jobs on one surface and neither name said so; what is left is the board's, and reads as the board's.

**Amended by AFK-661 (9 Oct 2026):** the epic's Chat and todo Chat are gone, so the sessions the platform ends on a `finished` verdict are the explorations, client sessions and passes; a todo's `end_session` is a Do's.

**Amended by AFK-8246 (18 Nov 2026):** the rejection of ending a `stalled` session holds for the finish hold. A role session at product altitude resting `stalled`, or `waiting` with no real task, is ended an hour (`ROLE_WARM_MS`) after the rest by the `idle_role` hold in `rest-holds.ts`, unless a Do asks it, a viewer has it open or something of its own holds it, since nothing else ended such a session and an answer to its Questions revives it. AFK-8272 (18 Nov 2026) widened the hold, renamed `idle`, to an exploration at product altitude at such a rest, with the same hour and spares; a reply revives an exploration it ended. Until the `hub` delivery that carried AFK-14835's change at 13:07 UTC on 23 Dec 2026, a client-altitude exploration at such a rest ran until somebody pressed End or afk ended it for room (from the `hub` delivery that carried AFK-14833's change at 09:27 UTC that day), since no message to it was saved for its next turn; from that delivery a peer's message to it is saved or revives it, and the hold ends it as it ends one at product altitude, `needs_you` included. From the `hub` delivery that carried AFK-13839's change at 19:41 UTC on 15 Dec 2026, the hold also ends a product-altitude exploration resting `needs_you`, with the same hour and spares, and its Inbox item stays until a reply revives it or a person ends it ([The idle hold](../architecture/sessions/lifecycle/states-and-the-rest-verdict/the-idle-hold-a-role-or-an-exploration-ended-after-an-hour.md)); a role's `needs_you` rest is still never ended.
