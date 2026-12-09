<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The rest verdict: why a session stopped" (ebafbfbb-991b-4ceb-8e8f-10b26f93bdab); change it there. -->

# The rest verdict: why a session stopped

### Why it stopped: the rest verdict (AFK-267)

`needsYou` above is a fact about a *status*, and `idle` is the status that
carries the least. Four unrelated situations end a turn — the session asked
something in prose, it is waiting on something that will wake it, it delivered
and has nothing more to say, or it stopped without finishing or asking — and
every surface paints all four the same peach. The fact that separates them
exists only in prose.

So a model reads it. `src/lib/rest-verdict.ts` is a classifier built exactly
like `todo-kind.ts` and for the same reasons — a bare `query()`, Haiku, one
turn, no tools, `settingSources: []`, `minimalEnv()` on the session's own
Claude account (AFK-428), no retry, a cap of four,
a `VITEST` short-circuit — that answers
`{ state: needs_you | waiting | finished | stalled, line }` and never writes.
Read `todo-kind.ts`'s header for why a classification is a function call and
not a session.

It hands its caller what the call cost as well, and `LiveSession` puts that on
the spend ledger (AFK-319): one `classifier` row per call, carrying the
session's *product* and neither the session nor its todo, so the platform's
overhead is visible on the Spend screen without being charged to the work it
was watching. A row is written for every `result`, including one that answered
nothing — the CLI ran either way — and none for a call the 45s timeout kills,
which never reports. The classifier itself still writes nothing: the cost
travels out as an optional callback, which is also why
`scripts/replay-rest-verdict.ts`, scoring a rubric against a database it opened
read-only, cannot write a row by driving the same function.

- **When.** Both arms of `pump`'s `result` branch, after `setStatus("idle")`.
  The ordinary arm waits a 2s settle that the next turn cancels: of 590
  self-started turns in the log, 81 began within a second of going idle and
  only five more by three, and none of those is a rest. The `finishing` arm —
  a session on its way out, now only a Do's `close_todo` or a todo surface's
  `end_session` — classifies immediately and with no settle, and the stream
  closing under the call costs nothing, because the call is its own CLI spawn
  and the `rest` event is an insert that does not mind that the row now says
  `ended`. That arm is what AFK-265 was judged on: self-declared finishes were
  the log's largest stratum and the ones the self-report was least trustworthy
  on. Nothing on it is ended from its verdict — it is already ending.
- **What started the turn decides whether it is judged** (`settleTurn`,
  AFK-457). Only a turn the user started, or the session's own work, decides
  whether a session needs the user. The ordinary arm splits three ways on
  `TurnRecord.starter`, which `sendUserMessage` and `sendPlatformMessage`
  record (the user's words outrank anything else sent into the same turn):
  - *Traffic between sessions* — a `questions_routed` batch (to an origin, a
    role, or a loose end to the product manager) or a `work_review`
    (`ROUTED_EVENTS`) — is **not judged**. `carryRest` puts back the rest the
    session stood at when the turn began (`standing`, snapshotted in
    `setStatus` on idle→running, read flag included) the moment the turn
    ends: no classifier, no turn-end push. A process revived from `ended` has
    nothing standing and reads `waiting` — "answering AFK-9's questions" —
    except one a work review revived, which reads `finished` (AFK-1088,
    below). A
    carried `finished` re-arms the finish hold, and a Do's carried demoted
    `finished` re-arms the close nudge, since the turn's start cancelled both.
  - *Another session's message* is judged **only for what it adds**. afk
    cannot see it on the SDK stream, so for a turn afk sent nothing into,
    `cli-transcript.ts` reads the CLI's own transcript
    (`~/.claude/projects/<cwd>/<cli id>.jsonl`): the latest `queue-operation`
    `enqueue` at the turn's start is `<cross-session-message from-name="…">`
    for a peer and `<task-notification>` for the session's own task. It is
    read twice (AFK-132): once at the turn's `init` — again at 0.5s and 2s
    where nothing is found yet, since the CLI writes its transcript a beat
    behind the wake — which writes
    `turn_woken` (`{ turn: <init's seq>, from, text }`, `{ turn, task }`
    with the notification's summary, or `{ turn }` for a session that woke
    itself), and again at the turn's end for the verdict, which writes a
    second `turn_woken` only where the two readings differ. The transcript
    folds it into an info line at the head of that turn ("message from
    afk/do/AFK-443 · …", "woken by its background task · …", "woke itself"),
    never a person's bubble; a later reading replaces the line. A role's
    held words told to its live session (an event carrying a `role-words`
    `told` stamp, such as `architect_drift`) draw as afk's prompt, and a
    bare "woke itself" heading the turn they began is dropped (AFK-8486);
    a cold wake's task, which follows its event, takes that prompt's row
    rather than drawing a second. From the `hub` delivery that carried
    AFK-10919's change at 16:58 UTC on 27 Nov 2026, any other platform message's words kept on its
    event as `platformWords` (a work review's, cold or live, among them) draw the
    same way, where the event has no line of its own. A peer's
    message afk delivers itself (`peer_message_relayed`,
    `peer_message_revived`) carries a cut of its text and folds to the same
    line. With a
    rest standing, it is carried at once and `classifyPeerLater` asks
    `PEER_RUBRIC` one question after the usual settle — did this turn put
    something *new* to the user? Yes replaces it with `needs_you` and schedules
    the push then; anything else (no, no answer, a failure) leaves it and
    sends nothing. With nothing standing — the peer's message cancelled the
    last turn's judgement inside the settle, or it failed — it is judged by the
    full rubric as any turn, with the sender named in the prompt. From the
    `hub` delivery that carried AFK-10855's change at 19:16 UTC on 27 Nov 2026, a rest on `UNJUDGED_LINE`
    (below) counts as nothing standing, since it told nobody anything. From the `hub` delivery that carries AFK-13478's change, so does a rest on `WORDLESS_LINE`. A peer's turn after it is judged, and one that again said nothing rests on it again; carried, it read *Stalled* over a Do that spoke (AFK-12976).
  - *Everything else* — the user's words, the user's act as a platform message
    (slide answers, demo feedback, an override, `sitting_opened`), and the
    session's own work (a close nudge, a scheduled revive, a background task, a
    `ScheduleWakeup`, or no readable transcript) — is judged as before.

  Carried and peer rests are written as `rest` events like any other, with
  `carried: true` and/or `startedBy` (`questions_routed`, `work_review`,
  `peer`) and `from`, so a replay can tell them from judged ones.
  `scripts/replay-rest-verdict.ts --peer` scores the peer question against the
  log with the true wakers from the transcripts: over 296 peer-started turns
  from 18 Sep, push-eligible rests went from 293 to 80. Of the 77 the old
  prompt called `needs_you` that are now carried, read by hand, 66 stood on
  `needs_you` already and restated it (three reshaped the ask, and lose only
  the repeat push and a fresher line), and the other 11 asked the user
  nothing.
- **What it is shown.** The session's kind, the user's message this turn (or,
  for a turn a peer's message started, whose it was and what it said), the
  turn's last ten tool calls as name and description, the live background
  tasks split into real and ambient, and the tail of the final message —
  framed between `<turn>` markers as quoted data, because an unframed
  transcript ending in a question invites the model to answer it. A subagent's
  words are not the session's, and `end_session` is filtered out of the tool
  list: a session that has already declared itself finished would be handing
  the classifier its own answer.
- **The live task set** comes from the SDK's `system/background_tasks_changed`,
  which was persisted and read by nothing. It is a *level*: the set is
  replaced with each payload rather than paired start against completion, and
  reset to empty on an `init` from a new CLI process, because the SDK says the
  level is per-process. A new process is told by the process `cliProcessOf`
  (`runner-protocol.ts`) names on its `init` changing (AFK-1176, AFK-9520):
  `messaging_socket_path` where the `init` carries one, else `afk_cli_process`,
  a key the runner mints at each CLI spawn and stamps on every `init` it
  forwards, since Claude Code's `init` in a cell pod carries no socket. An
  `init` naming neither, from a runner older than the stamp, counts as a new
  process. The CLI also sends `init` at the start of every turn of the same
  process, whose tasks live on and are not re-announced, so resetting on every
  `init` hid a Do's running tasks from its second turn on and let it be parked
  as stalled with them still working, or left down as idle when its pod went.
  A server adopting a runner seeds the set, and the process key with it, from
  the newest stored `init` and the newest `background_tasks_changed` since
  that process's first `init` (`lastTaskLevel`), since the CLI it takes over
  announces its tasks again only when they change. The spend ledger keeps
  `messaging_socket_path` alone as its key. The SDK's re-initialize snapshot would serve, but the
  runner owns the query and nothing re-initializes it on adopt. A task is ambient when the SDK's `ambient` flag
  says so, falling back to "a `monitor_ws` naming an artifact" for rows logged
  before the flag existed — 341 flagged tasks in the log are all `monitor_ws`,
  the 150 unflagged ones all describe an artifact watcher, and nothing else has
  ever been flagged.
- **A task can also be a watcher for a person** (`isHumanWatcher`, AFK-278),
  and then it is not something to wait on however real it is: a session that
  asks you to review or approve something and polls for it leaves a live,
  non-ambient `local_bash`, which is exactly the condition the live-task guard
  clears. The signal is the description naming a review, an approval or a
  sign-off **and** whose it is — a pull request (`PR`, `pull request`, `#12`)
  or a person (`you`, `your`, `user`, `human`) — and never a `local_agent` or
  a `local_workflow`: a subagent or a workflow of them cannot wait on a human,
  and without that exclusion "review" would overrule the subagents sent to
  review canvas files. **Nor a task a subagent owns** (AFK-3842): the CLI
  names the subagent's own task as such a task's `parent_task_id`, which
  `taskOf` reads into `subagent` on the live set (and `lastTaskLevel` keeps,
  so an adopt keeps it). A bash command a subagent runs is that subagent's
  work, and wakes the session when it ends. **The words are read without
  the paths** (`wordsOf`): a token with a slash, or a name with an
  extension, is dropped first, since a bash task with no description of its
  own carries its whole command line. On 30 Oct 2026 a subagent's
  `vitest run` naming `ApprovalsCards.test.tsx`, under a `/Users/…` home,
  matched both lists and sent a Do that asked nothing to the Inbox four
  times. Of the 45 refusals of `waiting` with real tasks live in the 14 days
  to then, 40 were the hour ceiling below, 5 were this rule, and none of
  the 5 waited on a person. **The word alone is not evidence** (AFK-1183): reviews
  became work sessions do for each other — a role's verdict, a workflow's
  reviewers — and in the 12 days to 17 Oct 2026 the bare word overruled a
  right `waiting` on each of them. A wait the description leaves anonymous is
  the rubric's, whose `needs_you` reads a final message that asks a person. **A merge is not on the list** (AFK-579): no person merges a
  session's work. Every repo lands direct through the session's own landing
  (AFK-742), so a task naming a merge is the session's own work, not a wait
  on anyone. Where a
  person is needed, the session's own question says so. Before AFK-579 most
  of the log's 81 human watchers were waits on a merge.

  It is a **stronger** rule than the ambient one and deliberately not
  symmetrical with it. An ambient task is the *absence* of something to wait
  on, so it is filtered out and the guard asks what is left; a human-watcher is
  the *presence* of evidence a person must act, which a build running beside it
  does not cancel, so one refuses `waiting` outright.
- **A Do that says it has finished on a todo it has not closed reads
  `needs_you`** (`guardFinished`, AFK-292). `close_todo` is a write with an
  outcome and its absence is what the ready sweep reads as a halt, so for a Do
  an open todo is evidence — and `finished` is the one verdict that silences
  every surface at once, on a session `endsOnFinish` will not end either. The
  model's `line` survives the demotion, so the push still says "needs you —
  landed on main, ready for your push". It is the caller that decides whether
  the question applies at all (`restTodoOpen`): not for a session on its way
  out, whose todo is open because a human said park it, and not for a Do the
  platform woke to answer another session's card, which is at rest on somebody
  else's question. The todo's state is deliberately **not** shown to the model:
  a structural fact put in the rubric is one the rubric can be talked out of,
  which is what AFK-278 cost.
- **That demotion now gets a nudge of its own** (the `close_nudge` hold, AFK-432).
  Left alone, `guardFinished`'s demotion is silent: the card reads `needs you`
  and the session sits until a human notices and asks — measured at 22, 28 and
  40 minutes across three real misses in the 26 hours to 2026-09-25, each Do
  calling `close_todo` as its first tool call once asked. Ten minutes after
  such a rest (`CLOSE_NUDGE_HOLD_MS`, the same shape of hold as
  the finish hold below and cancelled the same way — any turn the Do starts
  for itself clears it through `turnBegan`), the platform re-checks that the
  session is still idle, the todo is still open and no live human-watcher task
  is running (`isHumanWatcher`, AFK-278 — a Do genuinely waiting on a review
  or an approval is not the miss this catches, and its todo often cannot close
  until that person acts), and sends a platform message naming the todo: close it; wait on what
  is outstanding with `wait_for` or `rest_until`, since prose names nothing
  the platform can wake it on; or ask the user with `ask_questions`. This does not end the session — a Do is
  still untouched ([ADR 0033](../../../../adr/0033-the-platform-ends-a-finished-session-and-no-session-declares-its-own-finish.md)'s
  phrase for it, amended to say a Do is now asked and not only left alone) —
  and `close_todo` stays the Do's own write with an outcome; the nudge only
  asks, recorded as its own event (`close_nudged`) so the log can count how
  often it fires.
- **A rest that reads as asking you, in a turn you did not start, is asked
  first** (the `ask_nudge` hold, AFK-803). Armed at every turn end the user was not
  in (`userTurn` false) and fired after the Inbox's cool-down
  (`INBOX_STUCK_COOL_MS`, two minutes), it re-checks that the session is
  still idle and reads as asking (`needs_you`; not `stalled`,
  not a permission, and no close nudge armed, which asks the better
  question), then sends one platform message (`ASK_NUDGE_MESSAGE`, recorded
  as `ask_nudged`). The message says only what afk knows, that the user
  didn't start this turn and hasn't had the conversation on screen since,
  then gives three ways out: ask with `ask_questions`, file an ask, or,
  where it doesn't need the user or what it needs from them already waits
  in their Inbox or on Releases, reply in one line that begins "I don't
  need you" and names what it waits on (AFK-7135), the words
  `guardOwnWord` reads, below. AFK-426 sat in the Inbox for hours as "Asking you" because
  its reading took a mention of another session's ask as its own; only the
  session can tell. While armed or sent, `asksFirst` (on `listLive`) keeps
  the Inbox from listing it. From the `hub` delivery that carries AFK-13478's change, it also holds while a Do's close nudge, which the ask nudge stands aside for, is due. The nudge's own turn and the rest after it are
  `answering` and never armed again, so at most one nudge per rest; any
  other turn beginning cancels it through `turnBegan`. **A rest with no
  verdict is never nudged** (AFK-9961): its verdict call failed or
  answered nothing readable, so the nudge's answer couldn't be judged
  either, and the Inbox lists it once the cool-down is out, as before
  the nudge. From the `hub` delivery that carried AFK-10855's change at 19:16 UTC on 27 Nov 2026, a
  role's or a product-altitude exploration's such rest is `stalled` on
  `UNJUDGED_LINE` (below), which the nudge skips in the same way. The call's 45 s timeout ends inside the two minutes, so a
  verdict still coming never meets the re-check. **An answered nudge
  stands** (AFK-9961): the rest of the nudge's own turn sets
  `HoldState.answered` where it isn't `needs_you`, so the answer itself is
  judged as any rest is, and an ask in it stays asking and is listed. No
  turn's beginning clears it; a rest still `needs_you` once judged, a peer
  turn judged to ask anew, or a rest of a turn the user was in does. While
  it stands, `guardAnswered` (below) reads the status turns a tell starts
  as the answer said. It is in memory: an adoption reads it back only from
  an idle session's answer rest that isn't `needs_you` (`adoptedNudge`),
  so a restart costs one nudge at most. **A carried rest is
  the rest it stands on** (AFK-998, a carried `rested` with `stands`). A peer's message or a
  routed question carrying the standing state keeps `lastTurnUsers` from
  that rest, not from the turn that just ended. So a conversation the user
  is in stays theirs: it stays in Explorations' count, stays off the Inbox
  and isn't nudged. It also keeps `answering`, so rests carried from a
  nudged rest never nudge again. The peer arm carries only once the CLI
  transcript has named the sender, after the ask nudge has armed on the
  turn's own reading, so the carried rest undoes that arming. A peer turn
  `classifyPeerLater` judges as putting something new to the user is a new
  rest in a turn the user didn't start, and is armed afresh (AFK-426's
  case). A stored card's rest is new too. **Not while it is on screen**
  (AFK-998): due while a viewer has the session open, the nudge stays
  `armed`, and so off the Inbox, and the last viewer leaving starts the
  cool-down again, as the card slot does for a card (AFK-893). This
  reads viewers only for when afk asks. It doesn't touch presence
  (`TurnPresence`) or how cards are held. **It survives an
  install** (AFK-862): an adopted session works it out from its log
  (`askNudgeRecord`, `adoptAskNudge`, the `adoptedNudge` step). One turn begun since its newest
  `ask_nudged` is the nudge's own, adopted midway or come to rest, and is
  `answering`. So is an idle session whose every turn since the nudge's own
  came to a carried rest (`carriedSinceAnswer`, AFK-998). Whose turn the
  standing rest came from is on the row (`presence_last_turn`). Otherwise an
  idle session reading as asking, outside the
  user's turn, is armed for what is left of the cool-down, counted from its
  first `idle` since its last other status (an adopt writes `idle` again).
  It is due no sooner than a whole cool-down after the adoption
  (`ADOPTED_VIEWERS_BACK_MS`, equal to `INBOX_STUCK_COOL_MS`), as if its
  last viewer had just left: a fresh server knows neither who had the
  session open nor when they left. On the tier, FIX-41 was nudged a second
  after an install while its page was still reconnecting. With a 30 s wait,
  FIX-22, left ten seconds before an install, was nudged 1 min 53 s after
  its viewer left. One overdue is nudged then, however long it rested, and an install's
  nudges are spaced `ADOPTED_NUDGE_SPACING_MS` (15 s) apart
  (`spaceAdoptedNudge`). A Do whose rest said `finished` is left to the close
  nudge, which an adopt does not re-arm. An adopted idle session's
  `statusSince` comes back from the same record, so the Inbox's cool-down
  and a stuck row's date count from the true rest, not the install.
- **A Do still asking after that, or stalled, is parked** (the `park` hold,
  AFK-892). An idle Do is live and holds a Do slot, and only the user moves
  either rest, so afk gives the slot back. Armed at every Do turn end the
  user was not in, alongside the ask nudge, it fires after `FINISH_HOLD_MS`
  (ten minutes, the finish hold's) and re-checks: still idle, no real
  background task, no Do asking it (`revivedBy`), the todo still open, and
  the rest either `stalled` or still asking (`needs_you`, or no verdict)
  with `askNudge` at `answering`, i.e. after the nudge's own turn. **A Do
  still asking whose todo holds no wait is told first** (AFK-3840): where
  its todo holds no `rest_until`, `wait_for` or standing wait (`todoWakes`
  false), the park's first firing sends `noWakeMessage` instead (recorded
  as `no_wake_told`), saying nothing will wake it and naming `wait_for`,
  `rest_until`, `close_todo` and `ask_questions`. That message's turn
  keeps `askNudge` at `answering` (`noWake` `sent`, then `answering`), so
  a Do that waits ends on its wait, and one that still names nothing is
  parked at the next firing, a hold after its answer. An adopted Do reads
  it back from `askNudgeRecord`'s `turnsSinceNoWake`, at most one turn
  past it. **The park goes after the close nudge** (AFK-3840): a park due
  while the close nudge is still armed moves to `PARK_AFTER_CLOSE_NUDGE_MS`
  (a minute) after the nudge is due, so the nudge's turn cancels it. Then
  it writes `session_ended` `{ by: "afk", parked: "stalled" | "asking" }` and
  ends the process (`endAfterTurn`). The todo stays on Activity reading
  Needs you; the Inbox lists it as a parked Do with nothing to wake it,
  quoting what it last said; Revive resumes the conversation; the
  transcript reads "parked by afk after ten minutes stalled" (or "still
  asking you") "· Revive brings it back". This hold leaves alone a
  `waiting` rest, a turn the user started, a running task and every other
  job, and any turn beginning cancels it through `turnBegan`. **A run of
  wordless turns parks counting from the first** (AFK-9959): the `settled`
  event carries `wordless` where the turn said nothing and rests on
  `WORDLESS_LINE` (or on nothing yet), and `HoldState.wordlessSince` keeps
  when the first of a run settled, so each re-arms the park for
  `FINISH_HOLD_MS` after that, however many peers' turns come between. A
  turn that says something clears it, and the park counts from that turn
  again. A restart keeps no `wordlessSince`: `adopt` counts from the last
  rest. A `waiting`
  rest on a task that hangs is parked by the ceiling instead (below). A Do
  whose turn rests on a todo already closed (a close `endForClose` missed,
  AFK-804) ends at once with no hold. `adopt` re-arms it for what is left
  of the hold since the rest.
- **A drawn origin holding a loose end it took over reads `needs_you`**
  (`guardHoldingFinding`, AFK-296). Once an origin answers `mine now` its Do
  is free to close, and the finding lives only in that origin's conversation
  until it raises a card of its own ([ADR 0035](../../../../adr/0035-a-dos-loose-ends-go-to-the-session-that-drew-its-todo.md)) —
  so a `finished` verdict there both silences the board about it and lets
  the finish hold end the session that is holding it. The caller's fact is
  `restHoldingFinding`: a `finding_taken` event on this session's own
  transcript with no `ask_questions` card after it. It carves out a session on
  its way out and nothing else — an origin at rest between two batches is
  exactly the case this is about. Every job but a Do, because a finder never
  takes a finding and a Do is the guard above's case. A card of any kind
  clears it: the user seeing the finding is what makes it safe, whatever they
  then answer. So does a `finding_discharged` event, which `recordTurn` writes
  when a holding session calls `add_todo`, `edit_doc`, `update_todo` or
  `edit_todo` (`dischargesFinding`, AFK-344, AFK-304), and `noteFindingTaken`
  writes with `before: true` where one of those came earlier in the turn of
  the take (AFK-7768), and the Inbox's *Let it
  go* writes with `tool: "inbox"`. The rule is one SQL fragment,
  `dischargedAfter` (`store/sessions.ts`), read by `holdsTakenFinding` for
  one session and by `listHeldFindings` across all of them.
  **No other ending takes a held finding unseen** (AFK-304). `endIfReleased`
  asks `holdsTakenFinding` before it ends a route-woken origin and, where it
  holds one, arms the finish hold instead, which this guard keeps from ending
  it. A session that ends some other way still holding one (End, or any ending
  nobody guards) is listed in the Inbox as a stuck item, `why: "holding"`
  (`holdingItems`, `src/lib/inbox.ts`): the finding's text, *Revive* with a
  line asking it to settle the finding, and *Let it go*
  (`POST /api/sessions/<id>/let-go`). Pg migration 91 wrote that event on
  every finding taken before 2026-10-19 that still read as held, since
  AFK-287's audit had settled them by hand.
- **An exploration that handed something over reads `needs_you`**
  (`guardHandedOver`, AFK-1590). The caller's fact is `handedOver`: the turn
  called `publish_design`, or `create_doc` with `draft: true`, and called
  neither `add_todo` nor `make_plan` after it (`handOverStep`, the last call
  deciding, kept on the turn by `recordTurn` and recorded on the `rest`).
  Without it the model read a design handed over with questions as a
  delivery, and the finish hold ended the exploration unanswered (AFK-1503, 19
  Oct). **Its own line asking** demotes it too (`guardOwnLine`): a `finished`
  whose line says it asks or offers ("asks you to place two new epics",
  "ends with an open question to user", "offers a todo") is the model filing
  an ask it saw under the wrong state. Both apply to explorations only, the
  kind they were measured on: over the explorations' 618 `finished` rests
  from 20 Sep to 20 Oct they moved 30 (16 by the hand-over, 14 by the line),
  and the user typed into 27 of those afterwards, nearly all answering the
  design or the offer.
- **A session that says it needs nobody reads `waiting`** (`guardOwnWord`,
  AFK-7135), after `guardStagedQuestions`. In a
  turn nobody typed into (`usersTurn`, from `presence.lastTurnUsers`, never
  shown to the model and recorded on the `rest`), a session that is not a
  Do, and whose final message opens on a paragraph saying it needs nobody ("I don't
  need Laurence: ask AFK-6597 is already in his Inbox", `NEEDS_NOBODY`), has
  a `needs_you` moved to `waiting`, `said` keeping the model's state. A
  `stalled` moves only where that paragraph also says what it waits on
  already sits in the Inbox or on Releases (`ALREADY_WAITING`): "I don't
  need anyone: AFK-6584 is landing now" is still a stall nothing will wake.
  The opener counts only where it opens the paragraph, and a capitalised
  word counts as a person only where the clause ends on it or carries on
  ("Laurence:", "Laurence for anything", "Laurence beyond accepting"), so
  "I don't need Terraform changes" names no one. It leaves alone a
  paragraph that still puts an act to the person (`STILL_ASKS`: "but" or
  "except" then a need, "need you to", "please", "can you", a question
  mark, "for you to"), a demotion from `finished`, a Do (whose rest the
  park and its no-wake message settle) and a live human-watcher. Replayed
  over the Inbox's 63 "Asking you" and 19 "Stalled" items from 6 to 15 Nov
  2026, it lists 11 and 15, every real ask and stall among them; AFK-7135
  gives the counts. A taskless `waiting` takes no ceiling, so it
  never comes back an hour later; a role's or a product-altitude
  exploration's is ended by the idle hold below an hour after it
  (AFK-8246, AFK-8272).
- **A status turn after an answered nudge reads `waiting`**
  (`guardAnswered`, AFK-9961), after `guardOwnWord`. Where the holds keep
  the nudge answered (`answered`, above), a `needs_you` from a role's or a
  product-altitude exploration's turn nobody typed into, whose final
  message puts no act to the person anywhere (`STILL_ASKS`, or
  `PUTS_AN_ASK`: "let me know", "tell me", "your call", "decide",
  "choose", "confirm", "approve", "accept", "answer", "sign off"), and that
  speaks to nobody as "you" beyond saying what waits in their Inbox or on
  Releases or that it doesn't need them (`ADDRESSES`, `ADDRESSED_ASIDE`:
  "Over to you, Alex: answer in your own words" stays), moves to
  `waiting`, `said` keeping `needs_you`. Over the 139 rests of roles and explorations a
  person replied to from 10 to 25 Nov 2026 it moves none that
  `guardOwnWord` doesn't already move. A Do, a demotion and a live human-watcher are left alone,
  as `guardOwnWord` leaves them. Before it, the answer held for one rest:
  the next turn a tell started read `needs_you` again, and on the hub one
  exploration was nudged five times. The `rest` record carries
  `answered`.
- **A rest that only points at the Inbox or Releases reads `waiting`**
  (`guardInFront`, AFK-13025), from the `hub` delivery that carried
  AFK-13025's change at 22:58 UTC on 4 Dec 2026, after `guardAnswered`, answered nudge or not. A
  `needs_you` from a role's or a product-altitude exploration's turn nobody
  typed into moves to `waiting`, `said` keeping `needs_you`, where its final
  message has a sentence placing an item in the Inbox or on Releases now
  (`IN_FRONT`: a state word such as "is", "still", "back" or "waits" before
  "in your Inbox", "in Sam's Inbox" or "on Releases"; never one about an
  item to come or not there, `NOT_YET`, nor one opening on an act's verb,
  `OPENS_ON_ACT`), and the rest of the message, short quotations taken out,
  puts no act to the person (`STILL_ASKS`, or `PUTS_AN_ACT`: a sentence
  opening on an act's verb, "let me know", "your call", a wait on the person
  such as "needs your Accept" or "waits on Sam's yes", "you should", or a
  design link). From the `hub` delivery that carried AFK-13078's change at 22:58 UTC on 4 Dec 2026,
  `PUTS_AN_ACT` also reads "I need" or "I also need", "by you", "once you"
  before an act the Inbox or Releases doesn't already carry ("once you
  merge", never "once you accept"), and a sentence opening on a leading
  clause before an act's verb ("Before Friday, rotate the key"), and
  `OPENS_ON_ACT` takes "sign in"; an act's verb further into a sentence or
  after "then" still narrates what an item in the Inbox asks. Replayed
  over the same 179 rests, that change moves none of the 34 back and
  changes no other. Narration to the person ("You accepted AFK-12547") doesn't
  keep it asking, as `ADDRESSES` does in `guardAnswered`. A moved rest is no
  `needs_you`, so it also leaves an answered nudge answered. Replayed over
  the 179 `needs_you` rests of roles and explorations from 25 Nov to 2 Dec
  2026 that name the Inbox or Releases, it moves 34, none putting a new act
  to the person, and of the 46 a person replied to, one, whose questions
  were already in the Inbox. A Do, a demotion and a live human-watcher are
  left alone.
- **A parked Do reads `waiting`, not `stalled`, while its todo holds
  the wake** (`guardParked`, AFK-10518), the verdict's last guard, after
  `guardAnswered`. The rubric lets a Do wait only on a listed task, and a
  Do parked on `wait_for` or `rest_until` has ended its process, so on 26
  Nov 2026 on staging a Do parked on a Verify round read `stalled` until
  the round ended and revived it. Where `namedWake` holds, a Do's
  `stalled` moves to `waiting`, `said` keeping `stalled`. A Do's
  `needs_you` stays, since one parked on its stored questions waits on a
  person, and so does a stall beside a live human-watcher.
- **Every guard but the last five (four until the `hub` delivery that carried AFK-13025's change at 22:58 UTC on 4 Dec 2026, which added `guardInFront`) falls towards `needs_you`**, which is what every turn-end reads
  as today, so nothing that fails here costs anything new: `waiting` is
  believed only when a real task is live — or the session's todo holds a
  `rest_until` or `wait_for` (`namedWake`, AFK-508: a Do parked on `wait_for`
  has ended its process, so no task is live when its verdict lands, and the
  platform holds the very wake that revives it), or the session is one afk
  itself reports back to (`reportsBack`, AFK-9961: a role's or a
  product-altitude exploration's, `idlesOn`, which hears a Do it filed, a
  landing, a delivery, a peer's reply and a routed answer as tells, and
  whose taskless `waiting` the idle hold ends an hour on) — **and none of
  the live tasks is waiting on a person**. `REST_RUBRIC` says the same to
  the model: only a Do needs a listed task to be `waiting`, and a session
  of any other kind waits on such work too, while a turn that asks the
  user anything stays `needs_you`. In the 7 days to 24 Nov 2026, 100 of
  the 102 nudges to roles and explorations read were answered "I don't
  need you". The `rest` record carries `namedWake` and `reportsBack`
  beside `realTasks`. A parse failure, an empty reply, an
  error or a verdict still out when it is wanted all answer nothing; the parser
  takes the first JSON object and ignores the prose behind it; a turn that said
  nothing is not classified at all. A role's, a product-altitude
  exploration's or a Do's on a todo (`restsWordless`, AFK-9959), outside a
  session finishing, is carried as `stalled` on `WORDLESS_LINE` ("its last turn ended before it said
  anything", `domain/sessions.ts`), `startedBy: "wordless"` (AFK-9176), so
  the idle hold and a wake's replace both reach it: with no verdict, a
  Security lead whose turns died on a usage limit no stamp caught held its
  product's pass off from 18 Nov 2026, and a Do read as asking, so the ask
  nudge started another turn that failed the same way: three Dos on a Kiro
  seat past its monthly limit were nudged 71 or 72 times each, 18 to 19 Nov
  2026, a peer's message every few minutes starting a fresh round. A Do's
  `stalled` rest is never nudged, and the park ends it (below). An adoption
  gives the same rest, with
  `adopted: true`, to such a session left idle with none
  (`restWordlessAdopted`, reading `lastTurnSaidNothing`: no main-thread
  assistant text between its newest `result` and the one before it, the
  span the live turn record covers, a `compact_boundary` in it counting as
  no word, and no turn begun since). Such a session's wordless turn that
  compacted (`TurnRecord.compacted`, set by its `compact_boundary` or the
  CLI's word of a compaction's result, so per turn), as a deck's
  `compactFinishedAssembly` asks for (called before the carry, as for any
  turn with nothing to judge), carries the rest it began on
  (`startedBy: "compacted"`), so the compaction never takes that `stalled`
  rest away again; where it began on none, as a process's first turn does,
  it rests `stalled` on `WORDLESS_LINE` like any other (AFK-9269), since a
  session with no rest is reached by neither the idle hold nor a replace.
  The adoption needs no reading of the rest before the turn: a compacted
  turn that began on one carried it, so `lastRest` finds it and
  `restWordlessAdopted` leaves it. A turn that ends on a usage
  window AFK-8299's stamp reads never gets here: it carries `waiting` on the
  window instead.

  From the `hub` delivery that carried AFK-10855's change at 19:16 UTC on 27 Nov 2026, a role's or a
  product-altitude exploration's turn (`idlesOn`) that said something and
  whose verdict answers nothing is carried as `stalled` on `UNJUDGED_LINE`
  ("its last turn ended, and afk couldn't tell whether it had finished",
  `domain/sessions.ts`), `startedBy: "unjudged"`, where the session is still
  idle on that turn, is not finishing and has no rest yet, so the idle hold
  ends it an hour on. Before it, such a session had no rest, and no hold
  ended it: on 26 Nov 2026 a delivery lead on a local sample, on Kiro, said
  1,705 characters at 11:42 UTC, its verdict call billed nothing, and it held
  its pod until a person ended it at 19:19. Its three adoptions left it, since
  its last turn had said something. From the same delivery, `restWordlessAdopted`
  gives such a session left idle with no rest that `stalled` rest on
  `UNJUDGED_LINE` (`startedBy: "unjudged"`, `adopted: true`), whatever its
  last turn said, keeping `WORDLESS_LINE` where the last turn said nothing. A
  Do's verdict that answers nothing still leaves it with no rest, read as
  asking, which the ask nudge and the park reach.
- **`waiting` is believed for an hour** (AFK-569). The guard rests on the
  premise that the task will wake the session, and a task that hangs or dies
  never does. So wherever a guarded `waiting` lands with a real task live —
  judged, a peer's turn judged, or carried (not a stored card's) —
  the `ceiling` hold starts a `WAITING_CEILING_MS` clock. A carry that stands
  on the rest before it keeps that rest's clock. When the clock runs out it
  re-asks status and verdict, then turns the rest into `needs_you` with `said:
  "waiting"` and the line *"Still waiting after an hour: …"*. It writes a
  `rest` event marked `ceiling` and pushes as a turn-end does. `turnBegan`
  cancels it.

  **A Do the ceiling lifts is also parked** (AFK-2973), because otherwise
  it keeps its Do slot. The lift only told the user, so a hung task held
  the slot until a person noticed, and the ready sweep admits a queued
  Verify only into a free slot. On 26 Oct a dead poller held the last of
  four slots for over two hours. In the same step as the lift, the hold
  writes `session_ended` `{ by: "afk", parked: "waiting" }` and ends the
  process, and the hung task ends with it. From the `hub` delivery that carries AFK-13477's change, it first tells a Do an hour has passed ([how](the-hours-ceiling-tells-a-do-before-it-parks-it.md)). From the `hub` delivery that carried AFK-10914's change at 16:58 UTC on 27 Nov 2026, a Do holding its own full or kind copy in the sandbox, still queued or being made, is parked on that copy instead: the hold writes the wait `wait_for({ copy })` writes, on the copy the Do asked for first, with the why "parked by afk after an hour of waiting" (`COPY_CEILING_WHY`), and no `session_ended` (`parkedOnOwnCopy` in `session-turn-ends.ts`), so the park sweep revives the Do once the copy is ready, has failed or is gone. From the `hub` delivery that carried AFK-11117's change at 21:31 UTC on 27 Nov 2026, a Do holding only ready copies of its own there is rested on the clock instead, as `rest_until` writes it: 30 minutes on (`CEILING_REST_MS`), for `proving`, with the why "rested by afk after an hour of waiting, its ready sandbox copy and the run in it kept; a longer rest is rest_until's to set" (`ceilingReadyRest` in `environments/copy-wait.ts`), and no `session_ended`, so its ready copies and the run inside them are kept and the ready sweep revives it. It spares a turn the user
  started, a Do another Do is asking (`revivedBy`), any job but Do, and a
  todo that is no longer open. A Do on a card is not idle, so the ceiling
  never reaches it. So the ceiling's timer reads the todo and job facts, as
  the park's does. The park waits for the ceiling alone, not for the task
  to fall silent: afk never sees a task's output, and the waits past an
  hour in the sample below were silent pollers. The clock is in memory, but a restart doesn't end the task:
  the runner and its CLI outlive the server (AFK-659). So `adopt` arms the
  clock again (AFK-1136), counted from when the session came to rest
  (`statusSince`, the same start as the finish hold's). It arms on the
  reading and the task set it reads back (AFK-752, AFK-1176). What is left
  of the hour still runs, a session adopted past the hour fires at once, and
  one with no real task in that set arms nothing. A Do it fires on is
  parked then, as above.

  **Every park says why** (AFK-2973). The transcript's parked line names
  what afk parked the Do after (`PARKED_AFTER` in `transcript.ts`): "ten
  minutes stalled", "ten minutes still asking you", "waiting an hour on
  a background task", or "the cell gateway refused the session's token". That last
  is no hold (AFK-4197): a turn that ends on the gateway's own "no valid
  gateway token" (`turnFault`'s `parks: "refused"`) writes `session_ended`
  `{ by: "afk", parked: "refused" }` as the turn ends, ahead of every other
  turn-end check and for any job, since every call from its pod carries
  that token, and a message or Revive starts it in a fresh pod with a new
  one. The Inbox's parked item carries `parkedBy`, read from
  the session's newest `session_ended`, however many events came after it
  (`parkedEndsBySession`, the same statement that reads the park time, a
  seek by type, AFK-8984). Its
  byline says "the Do parked by afk …, after …", and its pane says what
  came before. Revive tells a Do parked on a hung task that the task ended
  with it.

  **A parked Do whose session stopped on an error says so** (AFK-6041). The
  same statement reads the newest `error` among those 50 events where no
  `session_ended` came after it, with its `lost` mark and the session's
  newest `runner_lost` before it, and the item carries it as `stopped`
  (`parkedError` in `inbox/stuck.ts`). An error marked `lost`, or one of the
  lines afk writes when it loses a runner (AFK-8214), is a runner death:
  `RUNNER_DIED_LINE` or `RUNNER_STOPPED_LINE` (`isRunnerEndLine` in
  `runner-protocol.ts`), or a moved, pod went, OOM or eviction line, again
  or not (`isPodLossLine` in `cells/moves.ts`, read from the line's start).
  An error that only mentions a runner or pod, such as a pod refused at
  start, a runner that never said hello or a registry's refusal, is not. For
  a runner death the byline says "the Do's runner died … · afk didn't bring
  it back", and the pane says why where the store shows it, a runner that
  died again inside `RUNNER_REVIVE.quietMs` of a `runner_lost`, or a `lost`
  error `RUNNER_REVIVE.forMs` old, a revive that gave up. Any other error
  reads "the Do stopped on an error …". Either way `StoppedLine`
  (`InboxView.tsx`) quotes the error in the pane, and Revive tells the Do
  its runner died mid-turn, or that it stopped on that error, quoting it,
  so it checks what it was doing before it carries on.

  **Every park says what it leaves ahead of main** (AFK-7028). All four
  parks write their `session_ended` through `recordParked`
  (`session-turn-ends.ts`), which for a Do reads once, with
  `noteAheadAtPark` (`park-ahead.ts`), each branch under `s/<ref>/` whose
  tip main lacks (`workOffMain`, as `close_todo` reads it) and the newest
  version of each document the todo's sessions wrote since its newest
  landing (`listTodoVersions`). From the `hub` delivery that carried
  AFK-12716's change at 05:47 UTC on 2 Dec 2026, a document counts only where that newest version is
  of one the product's docs export carries, decided as the export decides
  it (`exported` in `park-ahead.ts`): the product's own documents through
  `exportedSelection`, and where a repo of the product exports its
  installation's set (`installationExport`, in `installation-export.ts` since afk f3aa7c4, AFK-12919's part 1, which the `hub` delivery at 01:16 UTC on 5 Dec 2026 carried), its `LEFT_OUT`
  documents, the policies its roles own (`installationRoleDoc`) and the
  tree of its client too. From the `hub` delivery that carried AFK-12716's change at 05:47 UTC on 2 Dec 2026,
  records and a todo's or a session's documents never count, so a todo's attached records, such as a
  replay's, park nothing; until it, a park named them too. Where either is there, the event carries
  them as `ahead` (`ParkedAhead`, at most `PARKED_AHEAD_DOCS` documents
  named), and a dated line goes on the todo: "**Parked by afk** … with
  work ahead of main: …", naming the branches with their tips and the
  documents with their versions, or saying that no branch on afk's remote
  carries a change for documents written before a push. A park whose line
  the body already holds word for word adds none. A read that fails parks
  the Do all the same, with no `ahead`. `parkedEndsBySession` reads `ahead`
  in its one statement, so the Inbox never reads git for it: the parked
  item's pane and session header say what the park left ahead
  (`aheadOnCardParts`, drawn by `AheadLine` in `InboxView.tsx`), and Revive tells the Do to land it or put back what
  won't land (`aheadOnRevive`, both in `park-ahead-words.ts`). The card
  shows each branch tip at seven characters, with the whole hash in its
  title, and wraps long branch names. From the `hub` delivery that carried AFK-10914's change at 16:58 UTC on 27 Nov 2026, the hold's park of a Do on its own sandbox copy (`parkedOnOwnCopy`) writes no `session_ended` and goes through no `recordParked`, so it notes nothing ahead of main; from the `hub` delivery that carried AFK-11117's change at 21:31 UTC that day, nor does its rest beside a ready copy.

  The ceiling's hour was chosen on 2026-10-16 over
  537 real-task `waiting` rests: 526 woke by themselves (median 4.3 minutes,
  p90 16.4). Three of those ran past an hour and would have rung early; eight
  that ran past it were hangs or restarts. The Metrics screen counts a
  ceiling rest as stuck, not asked.
- **A role or an exploration idle on a rest nothing of its own ends is ended after an hour**
  (the `idle` hold, AFK-8246; explorations since AFK-8272). A role session at product altitude
  resting `waiting` with no real task, whether or not it waits on stored
  questions of its own, or resting `stalled`, has nothing to wake it: the
  ceiling arms only on a real task, the finish hold only on `finished` and
  the park only on a Do, and a wake that asks for a session hearing for
  the role passes one past `ROLE_WARM_CONTEXT` over. On 18 Nov 2026 three
  ops manager sessions were live at once that way, two idle for hours. So
  every rest of such a session, judged, carried or a peer's, arms the hold
  for `ROLE_WARM_MS` (`domain/sessions.ts`), the prompt cache's hour past
  which a route starts the role fresh rather than revive it, and `adopt`
  arms it from the rest the session came to before the restart, so one
  past the hour ends soon after: no sooner than `ADOPTED_VIEWERS_BACK_MS`
  after the adoption, as the ask nudge waits, since a fresh server reads
  no viewer until the pages reconnect (AFK-8272). Firing, it re-checks that the session is
  idle, not finishing or ended by hand, and still on such a rest; leaves it
  for the next rest to arm where it is not; and arms it again for a whole
  hour where a Do is asking it (`revivedBy`), a viewer has it open, or
  `idleHeld` reads a taken finding, a usage window on the account
  (`listLimitedSessions`) or the product's open sitting it presents, a
  failed read counting as held. Otherwise it writes `session_ended`
  `{ by: "afk", idle: true }` and ends the process, which the transcript
  reads as "session ended · by afk after an hour idle" and a stuck row as
  "Ended by afk after an hour idle". It loses nothing: a peer's message is
  saved for the role's next turn (AFK-7385), a reply revives the session
  while warm, and an answer to its own question revives it (AFK-1018). Over
  the 14 days to 18 Nov 2026, 62 of 367 such `waiting` rests woke after
  an hour, each of which now costs a revive, and 492 of their 610 idle
  pod-hours sat past it. An exploration at product altitude (job
  `explore`) takes the same hold, with the same spares (`idles` in
  `restFacts`): on 18 Nov 2026 four sat idle at once, one waiting on a
  day two weeks off. It loses nothing either: a peer's message is saved
  for its next turn, a reply revives it (`deliverToEndedExploration`),
  and an answer to its Questions or a Do's routed question revives it,
  since an idle end is not `endedForGood`. Its place on Explorations reads
  no end but a person's, so it stays where it was. A client-altitude
  exploration takes no hold, since no message to it is saved.
- **Ended sooner where work waits for room** (AFK-11533). From the `hub`
  delivery that carried AFK-11533's change at 08:12 UTC on 30 Nov 2026, on a cell whose pool can't add
  a node (`doRoomKept`), while a Do's or a Verify's pod waits there for
  room, or afk holds a Do in its queue for the kept reserve (`startRoom`'s
  `kept`), `cells/room-ends.ts` ends that cell's idle role sessions and
  explorations at its reports, oldest rest first (`statusSince`, which an
  adoption reads back from the stored rest), passing over one adopted less
  than `ADOPTED_VIEWERS_BACK_MS` ago (`adoptedAt`), since a fresh server
  reads no viewer until the pages reconnect, one at a time: the next
  only once the last one's pod has left a report and a later report still
  shows work waiting, or two minutes on (`ROOM_END_SETTLE_MS`). Which rest
  may end is `endsForRoom` in `rest-holds.ts`: `stalled`, `waiting` with
  no real task, or `finished`, never `needs_you`, with the idle hold's
  spares (a Do asking it, a viewer, `idleHeld`); a click op's driver is
  left to its own idle end. It ends as the idle hold ends one, its
  `session_ended` carrying `roomFor` (`{ ref, job }`), which the
  transcript reads as "session ended · by afk, idle, to make room for
  AFK-12's Do", and it comes back as an idle-ended session does.
- **Where it lives.** On the `LiveSession`, cleared the moment the next turn
  begins, and emitted as a `rest` event so the fold carries it too
  ([ADR 0011](../../../../adr/0011-a-viewer-is-sent-the-fold-not-the-log.md)) — whole-state, like
  `grill`.
