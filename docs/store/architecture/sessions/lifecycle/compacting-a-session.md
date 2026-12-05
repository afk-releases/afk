<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Compacting a session" (b948fcb4-7df5-4747-b4c7-4d336cc9009c); change it there. -->

# Compacting a session

## Compacting (AFK-480)

The CLI reports a compaction as `system/status: compacting`, repeated every
thirty seconds while it runs, then `status: null` with a `compact_result`
once it has finished, failed or been interrupted. A manual one then emits its
own `init` and an empty `result` (`num_turns: 0`). `LiveSession.noteCliStatus`
moves the session to `compacting` on the first and back to what it was doing
on the second — `running` for an auto-compaction mid-turn, `idle` otherwise —
so the `init`/`result` that follow move it as any turn's do. `requesting`, the
other value, moves no status; since the `hub` delivery that carried
AFK-9860's change at 17:52 UTC on 26 Nov 2026, the store marks heard what the session was told before it
(`markHeard`). From the `hub` delivery that carried AFK-10649's change at 22:24 UTC on 26 Nov 2026, it
marks only tells that name no message or call (no `told_in`): a tell that
names one is heard at the runner's `afk_taken` frame for that message, or at
the CLI's `tool_result` for that call (`markTaken`). Before this the session read `idle`, and so
needs-you, for the whole of a two-minute compaction.

`compacting` is not `needsYou`, is live, and is mid-turn, so a release
restart waits for it; `busy` in `session-client.ts` includes it, so Stop
interrupts it (the CLI answers `compact_result: failed`, and the session
comes back to `idle` usable), and End asks first. A rest verdict landing
while it compacts is dropped, as one landing mid-turn is. The panel's working
row reads *Compacting*, and an Activity card keeps its working ground with the
word `compacting`.

**Queued is a flag, not a status.** A `/compact` sent mid-turn waits on the
input queue behind the turn. `LiveSession` holds `compactQueued` and emits
`compaction_queued` (folded by the transcript, so a late viewer sees it) until
the CLI reports `compacting` or the process goes. Only the panel shows it —
the pie pulses and stops taking presses, and the working row adds
*compaction queued* — since it is news only to whoever pressed. Any
`/compact` (`isCompactCommand`, pressed or typed, with or without
instructions) while one is queued or compacting is refused before anything is
written: `sendUserMessage` throws `CompactionPending` and the message route
answers 409 with the reason, which the composer shows.

**The panel that pressed shows the press before the stream does** (AFK-5923).
From a Compact press until the stream reports the compaction queued or a new
status, `useLiveSession` reads `compaction` as `asked`, and the pie pulses and
reads *Compacting…*; Stop likewise reads *Stopping…*, with the spinner, and
locks, Escape included, until the stream reports a new status. A refused write
gives the control back and says why in the composer's line. One afk took that
the stream hasn't reported within `UNHEARD_MS` (15 s) gives it back too, and
the line says afk took it and the session hasn't reported back, so a second
press is a choice.

**The platform compacts one session of its own accord: a product manager whose
deck has just settled as assembled** (AFK-478). `compactAssembler(deck)` (`session-turn-ends.ts`)
sends the deck's live assembler `/compact` with instructions naming what to
keep — the slide count, each proposal it made and its id, and anything it
told a peer or promised (a kick-off records no build since AFK-1869) — and not the
slides, which `read_deck` reads back from the store. It goes through
`LiveSession.compactOnPlatform`: a platform message (`assembly_compacted`,
folded as the line *deck prepared · compacting before you start*, never a
user bubble) that sets the same queued flag, so a press behind it is refused,
and is itself dropped where a compaction is already queued or running. The
first-rest settle (`settleAssemblyOnRest`), the rest after the
product manager's `finish_assembly` (AFK-482) and the demo sweep's quiet-grace
settle all call it; a failed deck, or an assembler no longer live, is left
alone, since reviving one to compact it would pay the very read it saves. A
joined preparation compacts too. Why: assembly reads its way to ~850k tokens,
and that same session presents the sitting and answers the day's routed
questions — on a client's product, 24–30 Sep, re-reading it was about half of each
deck's spend.

**A Do with 200k or more of context compacts before a long rest** (AFK-5687, epic AFK-5690). Woken more than an hour after its last call, a Do writes its whole conversation to the cache again, at 40 times the price of reading it warm, so it compacts while the cache is still warm, before its process ends. The gate is `restCompacts` (`rest-compaction.ts`): job `do`, `sessionWarmth(id).contextTokens` at `REST_COMPACT_CONTEXT` (200,000) or more, and a turn ending finishing on a `rest_until` at least `REST_COMPACT_AHEAD_MS` (45 minutes) ahead, a `wait_for` of any kind but `landing`, `guardrail`, `room` and `verify` (a park on needs included; from the `hub` delivery that carried AFK-13097's change at 03:38 UTC on 5 Dec 2026, `copy` is one of those kinds too, as below), a wait on its own landing only while `landingsAhead` counts `REST_COMPACT_LANDINGS_AHEAD` (12) or more landings of the same repo ahead of it in the queue, a wait for room only while `roomAhead`, room-line's `aheadOf`, counts `REST_COMPACT_ROOM_AHEAD` (6) or more holders ahead of it in the line for room in its cell (both from the `hub` delivery that carried AFK-10635's change at 22:24 UTC on 26 Nov 2026; under an install before it, 9 landings ahead, and a wait for room at any length), a wait on a held change (`guardrail`) only where a person settles it, the wait naming the `amendment` a widening needs or the first `draft` of the Security standard, or where the product has the Security lead off and nothing judges it (AFK-7344), a park on its stored cards (`parkOnSitting`, `parkOnHeld`), or afk's park stalled or still asking. `todoRestCause` (`live-session.ts`) reads the queue, the cell's line and the Security lead's switch as the turn ends. In the ten days to 19 Nov 2026 a landing's own run ended within the hour every time, but each landing ahead in the queue added about 6 minutes, and the Security lead settled 336 of 349 held changes in a median of 0.8 minutes, the long ones all waiting on a person. In the week to 26 Nov the queue moved about 5 minutes a landing, so most waits behind 9 to 11 woke warm, and of the room waits in the two weeks to 26 Nov, 212 of 223 that began behind 5 or fewer parked ahead ended within the hour, against 74 of 127 behind 6 or more (AFK-10635). From the `hub` delivery that carried AFK-13097's change at 03:38 UTC on 5 Dec 2026, a wait on its own queued landing also compacts at any count ahead where `landingWaitMs` estimates it at `REST_COMPACT_LANDING_WAIT_MS` (the hour the cache keeps) or more: the landings ahead times the repo's pace, the mean gap between one landing's end and the next over the week while the next was already queued (`landingPaceMs` in `store/landings.ts`), plus the repo's median run (`medianRunOf`, `landing-pace.ts`), so a repo whose landings run 34 minutes one at a time compacts from 1 ahead while afk's own queue, at about 4 minutes a landing, still compacts at the count of 12; and a `wait_for` on its own sandbox copy (`copy`, AFK-10914) compacts only while the copy is `queued`, never while it is `making` or `installing`, since in the week to 3 Dec 2026 those waits ended within the hour 18 times in 19. Nothing else compacts: a wait already met, a landing running or queued behind fewer than 12 (9 before that delivery; from the `hub` delivery that carried AFK-13097's change at 03:38 UTC on 5 Dec 2026, only where its estimated wait is also under the hour), a copy being made or installed (from the `hub` delivery that carried AFK-13097's change at 03:38 UTC on 5 Dec 2026), a wait for room behind fewer than 6 (from the `hub` delivery that carried AFK-10635's change), a held change the Security lead is judging, afk's park after an hour on a background task, the gateway's refusal, the usage window, a cell's pause, an owner change, a close, a Do's own `end_session`, an End. `turnEnded` labels each of its turn-end checks with what it is to the gate, and while they run (`endingTurn`) their `endAfterTurn` leaves the input open for the finishing arm to close. That arm writes the turn's verdict first, then `compactBeforeRest` sends `REST_COMPACT_COMMAND` (`wakes.ts`, the keep-list AFK-5686's replay passed, verbatim) through `compactOnPlatform`, with `finishing` set and the input open. The compaction's own `result` writes no second verdict. The input closes on a failed `compact_result` at once. A successful one waits for the `compact_boundary` that carries the tokens, which the real CLI sends about 60 ms after it (AFK-7343), and closes there, or `REST_COMPACT_BOUNDARY_MS` (2 seconds) after the result without one; a boundary that came first closes it at the result, and a process that ends between the two records `compacted` without figures. Otherwise the input closes on the cap, `REST_COMPACT_CAP_MS` (3 minutes), past which the CLI is interrupted. In afk's park stalled or asking, which runs while the Do is idle (`endOnHold`), the compaction comes first and the park's `session_ended` once it ends. A session that has compacted since its last assistant message (`compactedSinceSaid`) isn't compacted again, so a server that adopts its runner mid-compaction ends it at that turn's end (AFK-4483) without compacting the summary.

**A Kiro Do compacts before a long rest too** (AFK-10254). Kiro's turns carry no `usage`, so `sessionWarmth` reads a Kiro session's context from its newest `afk_context` (the percentage of the window Kiro reports), times the newest `context_window` one gave, wherever the turn carries no usage. Kiro's Auto names no model and so gives no window, and its share is read against 1M (`KIRO_UNSAID_WINDOW`, `store/sessions.ts`), so it compacts at the same 20% as the 1M models: its credits a step grew with the share too (21 Auto turns). The same reading feeds a role's warm-revive gate (`ROLE_WARM_CONTEXT`). Kiro's credits grow with the conversation: on the hub's store, 77 Kiro turns in 19 sessions (13 to 24 Nov 2026) cost about 0.077 more credits a step per point of context, and a two-step turn cost 2.1 credits at 8% and 7.0 to 7.6 at 24 to 27%. Kiro's engine reads a `/compact` in a prompt as words to the model, so the Kiro engine (`kiro-engine.ts`, `compactTurn`) sends any `/compact`, a person's or `REST_COMPACT_COMMAND`, as Kiro's own `_kiro/session/compact`, a turn of its own with a `compacting` status. Kiro answers `{ success }` and says a summary it kept as `summarization_completed`, which the converter turns into the `compact_boundary` and a successful `compact_result`, and one it lost as `summarization_failed`, which the converter says as a failed `compact_result` in Kiro's words; an answer with neither is said as a failed compaction too. One unanswered for the engine's compact watchdog (10 minutes) is said as failed and kiro-cli is taken down, since it refuses a prompt while a compaction runs; a revive loads the session again. Before a rest, the 3-minute cap above comes first. Kiro's summary takes no instructions, so the keep-list after the command, and the speaker line, reach nothing on Kiro, and its boundary carries no token figures.

While it compacts, a person's message (`resume`) or a Start (`reviveOnStart`) stops it (`stopRestCompaction`): the CLI is interrupted, `finishing` is cleared, the todo's rest is cleared, and their words, or Start's `start_revived` line, are heard in that process, never refused with `STILL_LEAVING`. An End stops it too and ends the session as before. A peer's message relayed to it is held for its end by the relay (`deliverAtEnd`, AFK-4416), since `finishing` is set, then put in where it is still live or saved for its revive through `deliverToParked`, and `receivePeerMessage` holds one that reaches it some other way the same; answers and the platform's word are held by `holdsWordsForTurnEnd`, since `finishing` is set. A failed, cut or stopped compaction leaves the conversation whole, and the next wake resumes it.

Each compaction writes `rest_compaction` when sent and `rest_compacted` when it ends: `how` (`compacted`, `failed`, `cut`, `stopped`), `preTokens` and `postTokens` from `compact_boundary`, `ms`, and `by` where a person stopped it. The transcript draws one row, *compacting before it rests*, and rewords it as it ends (`restCompactedRow`): *compacted before it rests · 412k tokens to 68k* (no figures where `post_tokens` is missing), *couldn't compact before it rests · it wakes with the whole conversation*, or *compaction stopped by* and the person. While it compacts the card reads Building · *compacting*, except before a park on its stored cards, which reads Needs you as any live session holding a stored card does (AFK-5667's call, 8 Nov 2026). On a copy, `runner/scripted-cli.mts` answers `/compact` with a scripted compaction, in the real CLI's order: the success result, then the boundary 60 ms later, and a `context` step reports the context the gate reads.

**Every compaction keeps speakers** (AFK-1038). `sendUserMessage` and
`compactOnPlatform` append `COMPACT_SPEAKERS` (`speaker.ts`) to whatever
`/compact` they send, a typed one or the platform's, so the summary names who
said each message; the briefing's `SPEAKER_RULE` says the same. The
`user_input` event keeps the command as typed.
