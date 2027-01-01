<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "How a session ends, and what a restart corrects" (013ad0fc-ea63-482f-acd8-08c2536854d2); change it there. -->

# How a session ends, and what a restart corrects

**Any close of a todo ends its live Dos** (AFK-804), not only the Do's own
`close_todo`. Every close goes through `setTodoState` or `closeAskByCheck`,
and `store/bound/todo-writes.ts` wraps both to call a hook the session manager leaves on
`globalThis` (`__afkOnTodoClosed`), so another session's `close_todo`, the
todo pane, the bulk close and an ask's check all reach it, from whichever
bundle runs the close. `endDosOnClosedTodo` (`session-ending.ts`, which holds a session's End, finish and take since AFK-5226) finds the todo's live Dos in the
live map (each knows its todo from birth, so a close with none reads nothing),
skips the session that did the closing — its own `close_todo` ends it as it
always has — and `endForClose` writes `session_ended` `{ by: "closed", todo,
outcome, closedBy, closer }` and then `endAfterTurn()`: at once when idle,
after the turn's result when mid-turn. The transcript reads *session ended ·
FIX-5 was closed by you*. A reopen ends nothing, and `by: "closed"` is not
`you`, so the ended Do can be revived as any other. A CLI that throws as its
stream ends, once the session is `finishing` and its input is closed, ends
`ended` rather than `error`: a Do whose last turn the user stopped ends its
stream on that turn's error result, which the SDK raises, and it read as a
crash. One that throws mid-turn, before its input closed, is still an error,
unless its runner went because its pod went (AFK-6664): a session whose pod
went once it had asked to end, its input still open, or while it was `idle`,
ends `ended`, and a `pod_gone_at_rest` line on the transcript says why
(`podGoneAtRestLine`, `cells/moves.ts`). A turn that ended only on the runner's own interrupt as its pod went (a result marked `afk_stopped`, AFK-9521) leaves the session mid-turn, not `idle`, so it is lost `mid_turn` and revived. A Do parked on `wait_for` keeps its
wait, and the sweep revives it when the wait is met; an idle Verify's round
lapses. A runner that goes silent while idle is still an error.

**A Do's own done close names its live check** (AFK-7642, `close-live-check.ts`). Before it ends anything, `close_todo` on the session's own todo with outcome done refuses work off main (`workOffMain`, AFK-1557), then reads what the todo landed: every commit on a repo's main whose `Afk-Todo` trailer names it, in each repo a delivery target of the product takes (`reposTaken`) where the todo has a landed landing. Where any of those commits changed code, which is anything but a test (`*.test.*`, `*.spec.*`, `*.fixture.*`, `*.tftest.hcl`, `e2e/**`), an eval case (`plugin/afk/evals/**`, `plugin/afk/evals-by-command/**`) or a document (`docs/**`, any `README.md`, a `*.md` at a repo's root), the close takes `live_check` or `no_live_check`, and refuses with neither, listing the commits. `live_check` names an open todo of the product, never the one closing, with an unmet delivery wait (set on the todo, or one its parked Do waits on, as `deliveryWaitOf` reads them) on a commit carrying the newest code commit in the wait's repo, or with an unmet need other than the closing todo, or, where the newest finished delivery to a target taking that repo already carries the commit, nothing more. Either argument adds a dated line to the body (`liveCheckLine`). The soak load's scripted Dos close with `no_live_check` (`SOAK_UNCHECKED` in `scripts/soak-load-script.mjs`), since their note under `soak/` reads as code.

**A process that outlives its finish is taken** (AFK-2366). A session that
asks to finish (`rest_until`, `wait_for`, `close_todo`, `end_session`), or
that `end()` takes off its work, closes its input and expects its CLI to
exit. Something the CLI started can keep it up: on 24 Oct 2026 AFK-1621's
unbounded background Bash loops kept a resting Do live and `idle`, so its
card read Needs you and the sweep never revived it at its hour.
`closeInputToFinish` arms a grace of runner-link's `CLOSE_GRACE_MS` (60 s),
and past it `takeProcess` closes the process as End does, writing a
`process_taken` event (`why: "lingered"`). The stream's end then runs
`reapProcesses` as any end does. Until it goes, the session is `leaving`:
`todoSessionsFor` leaves it out of a card's summary, so the card, its column
and the Inbox read the rest or wait it asked for. The ready sweep still
counts it live, so nothing starts beside it. A person's message (`resume`) or
Start on the card (`reviveOnStart`) takes a `leaving` process first
(`why: "spoken"`), waits up to `PERSON_WAIT_MS` (8 s, inside the door's
15 s cut, AFK-4709) for it to go, and then revives the conversation as for an
ended session. Where the process won't go, they are refused with
`STILL_LEAVING` and nothing is cleared: a message's route answers 410 and
Start's 409, each with those words. The grace's own take and an account move
wait up to `TAKE_WAIT_MS` (15 s), with nobody waiting on the reply. `resume`
clears the todo's rest only for words that will be heard, and puts it back
wherever they are refused, before or after the spawn. A runner's hello says
`inputEnded` once its input has closed, and a server adopting it after a
restart takes the process at once, since the grace was armed in the last
server's memory. A runner spawned before AFK-2366 does not say it.

**A role's own end waits for a subagent it launched** (AFK-15176). From the
`hub` delivery that carried AFK-15176's change at 00:18 UTC on 31 Dec 2026, three ends of a role's
session are put off while a `local_agent` or `local_workflow` task of its own
is live (`liveSubagents` in `rest-verdict.ts`, ambient ones left out): a
route that woke it letting go (`endIfReleased` in `reach-run.ts`), a scheduled
pass's end on its stamp (`endOnStamp`) and the finish hold (`finishPutOff`).
Before it, each closed the role's input with the subagent in flight, and the
take above a minute later killed the subagent, so its report never came:
tech lead AFK-11082 on 27 Nov 2026 was taken 65 s after a routed turn ended
with one reader out. `SubagentKeep` (`subagent-keep.ts`) records
`subagents_kept`, and the subagent's own notification starts the role's next
turn, whose end decides again. A subagent that never reports starts no turn,
so each end put off arms a timer at `WAITING_CEILING_MS`, an hour from the
first end put off, counted across the turns while a subagent stays live; a
turn beginning clears it, and where it fires on a session still idle on the
same turn, not finishing, with the end still holding, the end runs, recorded
as `subagents_cut`. The clock is in memory, so an adopted session starts a
fresh hour. Background Bash and Monitor tasks hold none of these ends, nor
does a subagent hold a Do's, an exploration's or any other job's.

**`session_ended` is not how most sessions end.** A Do that finishes or
parks (`end_session`, `close_todo`) ends through `setStatus("ended")`, which
writes only a `status` event of `ended`: since 24 Aug, 32 of about 680 ended
Do sessions carried a `session_ended`. A session's end is its last `status`
of `ended` or `error`, or what the boot sweep writes for one that died with
the platform (below). Its rest verdict lands *after* that status, so a parked
Do's `needs_you` rest follows its end. The Metrics screen reads ends this way
(`doEndsSince` in `measures.ts`, AFK-500).

One consequence worth knowing before reading a session list: a row this
process does not own reports `ended` whatever the table says
(`withLiveStatus`), because nothing here can stream, interrupt or answer it —
this covers a session that died since the last boot, before anything has had
a chance to correct its stored row.

The stored row itself is corrected the next time the platform starts
(TODO-56): `reconcileDeadSessions` runs before the server takes requests and
marks every row `liveSessions.listLive()` — freshly empty at that point —
does not claim: `idle` becomes `ended`, and `starting`/`running`/
`awaiting_permission`/`retrying`/`compacting` become `error`, each with a transcript line
(`session_ended`/`error`) recording why. So a restart no longer leaves the
table full of sessions claiming to run forever; it reads honestly as of that
boot, with `withLiveStatus` still covering the gap until the next one.

**A row whose runner is alive is spared** (AFK-659): the session did not die
with the server, and the new server adopts it at the runner's next hello
(below). The sweep looks again 30 s later (`ADOPT_GRACE_MS`), when such a row is live here or its
runner has not answered, and is reconciled like the rest. Those 30 s run from
the first machine to reach this server since boot, a runner's hello
(`sessionStarts.adopt`) or a cell agent's poll (`routeHeard` in
`adoption-grace.ts`, AFK-5764). While none has, the route to this server is
what is down, as when a standby takes over from a leader whose node is being
drained, so the grace runs on, looked at again every 30 s (`settleSpared` in
`session-boot-sweep.ts`, which logs the wait once), for up to 10 minutes
(`ADOPT_DEAF_MS`) from boot. On 8 Nov 2026 a standby took over that way, heard
nothing for 36 s, and revived five sessions whose runners were still running.
Until every spared runner is adopted or its grace has run, the ready sweep
starts and revives nothing (AFK-705): the live list is short of their Dos, so the headroom would
read as the whole cap. `adoptionSettled` in `adoption-grace.ts` says when,
usually after one hello; a boot that spared none has settled at once. A tick
asks it of the same read of the live list its headroom was counted from
(AFK-1341): asked of a fresh read, a runner adopted in between would settle a
hold the headroom never counted, and the tick could start a whole ceiling of
extra Dos.

A role wake waits on the same hold (AFK-2030). `wakeRole` finds a role live only in this server's live map, so in that window it would start a second session beside one live in a runner not yet adopted. Instead it refuses `adopting`, which its callers retry on their next tick. Run now and the kick-offs route (*Prepare the kick-off*, *Hold a kick-off*) say "afk has just restarted and is still reconnecting to its running sessions". A caller that claims its wake first and never retries passes `untilAdopted` and waits the window out instead: the work review's product-manager notice. `tell` waits it out too, then tells the adopted session, so a Do's question routed to it stays with it; the ceiling notice goes through `tell` for that reason (AFK-4905).

`reach` and held questions wait on it as well (AFK-4494). Where its target isn't live here, `reach` waits before it revives, starts or tells a stand-in, then plans again. A role's reach waits for every spared runner, since any of them may hold the role. Any other reach waits only while its own target is spared. A person's Start on a parked card waits on its Do's own runner at most `PERSON_WAIT_MS` (`adoptWithinMs`), and past it is refused in words with nothing started, so it never waits out a runner that died in the restart (AFK-4709). A stored question's answer replies once recorded and is delivered after, so its reach holds no reply. The park sweep's `deliverHeld` reaches nobody until adoption has settled, and stamps no retry. `settleHeldTo` leaves a spared holder's held questions with it rather than re-holding them for the next start, and looks again once it is adopted or its grace is out: an adopted holder is watched as before the restart (`adopt` watches whatever the last server handed it), and one that never says hello has its questions held again for the next start. From the `hub` delivery that carried AFK-12334's change at 20:00 UTC on 30 Nov 2026, a holder the reconcile marked `ended` or `error` is settled too: its watcher (`watchHeld`) died with the leader that handed the question over, so the park sweep's tick, once adoption has settled and before it reads the rows waiting, calls `settleHeldTo` for each session a held row is out with whose row reads `ended` or `error` (`goneHolders`), passing over one this leader holds a face for, one awaiting adoption and one marked reviving (`settleGoneHolders` in `held-answers.ts`). A role's rows go back for its next session, which the same tick reaches, an origin's are forwarded, and the log reads `settled what was out with <session>, <status> with no watcher here: N held again, N forwarded, N kept`. `rehold` and the backstop's forward each write only while the row is still out with that holder, and the settle goes on with a row only where its own write moved it, so two settles of one holder, or one racing the next session's delivery, settle it once.

**What a session's process took with it is revived, not marked** (AFK-658).
Before reconciling, the sweep asks the store which unclaimed rows went with
work in hand (`sessionsLostMidWork`): a mid-turn row with a resume handle, or
an `idle` one whose last rest was `waiting` with a real background task live,
whose wake died with the process. Each is revived under its own row
(`sessionRevives.reviveLost`, `session-revives.ts`). A runner still running but silent is sent
SIGTERM first. The session hears a `runner_lost` platform message saying its
turn was cut off, or that its task's wake will never come. The revive is
outside the cell's ceiling, because each held its slot when it went.
Only a row that cannot be revived (a retired job, no resume handle) is ended
or errored as above.

**A revive OpenBao turns away is held, not lost** (AFK-5764). `reachLost`
marks the session reviving (`sessionRevives.reviving`) from before its start
until the start's outcome is read, so the start's own `error` never lapses a
Verify round on it (`roundGone`). Where the start fails because OpenBao is out
(`isOpenBaoOutage`), `holdIfOpenBaoOut` appends an `error` reading *OpenBao
was out when afk revived this session, so it is revived once OpenBao is back*
(`OPENBAO_HELD_LINE`), carrying `lost` and `held: "openbao"`, keeps it marked,
and hands it to `reviveDiedAfterRestart` at the next reading that finds
OpenBao unsealed (`whenOpenBaoOk`, `openbao-watch.ts`). The same holds for a
revive after a runner's death (`reviveDied`), which goes through `reachLost`
too. A later leader finds the hold as it finds any death the last server never
revived (below), so a leader change while OpenBao is out drops neither the
session nor its round. The marks live in `revives-in-flight.ts`, a leaf on
`globalThis`, so any module reads them without importing the revives.

**What reaches a Do while its revive after a loss waits is told after the
loss** (AFK-9330). `reviveDied` waits `RUNNER_REVIVE.firstMs`, 5 s, for the
cell to say why the pod went, with the session marked reviving. From the
`hub` delivery that carried AFK-12911's change at 18:25 UTC on 4 Dec 2026, a runner stopped by a signal
with no move held then waits on, up to `RUNNER_REVIVE.moveHeldMs` from the
death, for the cell's word of a move, still marked reviving; a reach waits
for it at most `LOST_REVIVE_WAIT` (30 s) before reviving the session itself. A peer's
message, an answer or the platform's word that reaches the Do meanwhile is
saved and stamps the todo due as for any parked Do, but the ready sweep's due
list passes over a todo whose newest Do is marked (`revivingDo`), keeping the
stamp. `reachLost` then tells a Do on its open todo, after the move or loss
line with `CUT_OFF_CALL`, what it is owed (`owedAnswersFor` with `held:
false`: a role's answers to the batch the lost call had out come back from
that call when the Do asks it again, AFK-7558), claims a due
stamp that is the todo's whole wait, and puts it back where the start fails.
It claims the stamp before it reads what is owed, and puts it back at once
where a role's answers stay untold after that read (`untoldHeldAnswersFor`,
AFK-9548): those to any batch but the lost call's are told by the ready sweep
once the revived Do is idle, through `reviveRest`'s tell, which carries what
the Do is owed. Where the Do asks the lost batch again and has them back from
that call, the stamp is left with nothing under it, and `reviveRest` clears
it with nothing said and nothing revived (`NOTHING_OWED`).

**What a Do's lost life was told and never read is told again** (AFK-9958).
Answers and saved words are claimed told as they are handed over, and a pod
that goes after the hand-over and before a turn reads them takes them with
it. So before a Do's revive or start reads what it is owed, `untellUnheard`
(`owed-answers.ts`) reads, since the `hub` delivery that carried AFK-9860's
change at 17:52 UTC on 26 Nov 2026, the heard record (AFK-9860, in *A Do asks the
session that filed its todo first*): it untells the answers
(`deferred_questions`) and saved words (`do_messages`) for its todo that were
told to that Do (`told_to`) and never marked heard, since its runner began no
request after them, and marks lost what was told into its calls and not
heard (`call_tells`). From the `hub` delivery that carried AFK-10649's
change at 22:24 UTC on 26 Nov 2026, a tell that names the message or call it went in (`told_in`,
`tool_use_id`) is unheard until the frame the runner writes for that
message, or the result the CLI gives that call, is stored, whatever requests the runner began
after it, so it goes back here where neither was. A row the release before
told names no session, and goes back where it was told after that Do last began a turn (`lastTurnBegun`
in `store/sessions.ts`: its newest `sdk` `status: requesting`, or its newest
`result` for a Kiro life written before afk's Kiro engine wrote
`requesting` (AFK-9960), or the session's own start where it began none).
The sitting's answers and the saved words are then told at this start, and
a role's held answers, and live answers whose tell was lost, come back from
the call asked again (`settledFor`). It runs only where the Do is not live: `owedAtLoss` for the
revive after a loss, `revive` for a parked Do woken by a message,
`reachRun`'s revive of a Do it reaches, and `startTodoSession` for the Do
that a fresh Start follows. `CUT_OFF_CALL` tells the revived Do so.
A peer's message saved while the mark stood says it came just after the loss
and stopped nothing (`peerMessageRevival`'s `lost`). A revive that ends
without waking the Do (another life, a person's End, the 12 h give-up) leaves
the stamp and the saved words, for the sweep to read once the mark clears as
it reads any due Do.

**A reach by session address waits for that revive too** (AFK-9483). Where
`reach` would revive, relaunch or start fresh for a session that is marked
reviving, and it is not `reachLost`'s own reach (`lostRevive`), a sweep's
reach (`waitsForPool`) comes at once to `{ reviving }`: the work review and
the found-work offer take their stamp back through `onNotStarted` and try at
their next tick, and the origin answers sweep's deliveries untell what they
claimed. Any other such reach, a question routed to an exploration or a
peer's message to an ended role, polls at `WAKE_WAIT_MS` until the session is
live or the mark clears, then plans again, so it is told after the move or
loss line, or held to that turn's end. It waits `LOST_REVIVE_WAIT` (30 s) at
most, or to the caller's `deadline` where that is sooner, as the peer hook's
is, and then plans as before.

**A call to afk's own tools the loss cut off is told for what it came to** (AFK-14080). From the `hub` delivery that carried AFK-14080's change at 19:41 UTC on 15 Dec 2026, the hub holds each tool call from its start (`noteCall` in `lost-calls.ts`, on `globalThis`) under the runner life it came on (the `RunnerLink`, gone once its runner died or the link retired), until a request for it returns its answer with the request's signal still open (`callDelivered`): the runner's own, or its resend after a cell's door cut it at 60 s, which joins the run, or the kept result answering it. A life the hub closed (`close()`: an End, a finish) forgets what it had out (`forgetLife`), and a finished call nobody takes is forgotten a day on (`LOST_CALL_KEEP_MS`). `reachLost` takes what the gone lives had out as it builds the revive's words (`takeLostCalls`, claimed with no await, through `lostAtRevive` in `lost-call-tells.ts`): each finished call's name and answer, redacted by the current rules and capped at its first 16,000 characters (`LOST_CALL_TEXT_MAX`), goes just ahead of `CUT_OFF_CALL` (`lostCallsWords`, `withLostCalls` in `wakes.ts`), and `CUT_OFF_CALL` stays for every other call; a call still running is named there as coming later, and once it finishes `tellLostCall` tells the session its answer (`lostCallMessage`, event `lost_call_told`). A Do's late answer is saved for its open todo first and claimed told as it is said, as `tellAsker`'s kept word is, and never stamped due, so where the Do isn't live its next revive tells it; any other session hears it only while live, or once the revive bringing it back is up. A tool that parks a Do (`wait_for`, `rest_until`, `end_session` through `finish` in `doSessionHooks`) on a call whose life has gone parks nothing (`parkOfGoneLife`, read from the call's seat, an `AsyncLocalStorage` `RunnerLink.mcp` runs the tool in): the late answer's words say so, a Verify round's that it is open and the session is revived with the verdict, and then end the live session once its turn is over; a parked call finished before the revive sets the revived session `finishing`, so its first turn is its last. Held in memory only, so a hub restart between the finish and the revive leaves `CUT_OFF_CALL`'s words alone, as a restart ends the call itself. A lost `ask_questions` never finishes by itself, since its route died with the life that asked; from the `hub` delivery that carried AFK-14810's change at 09:27 UTC on 23 Dec 2026, an answer its holder gives while the Do is away, which `keepAway` in `held-answers.ts` keeps on the Do's log as `origin_answer_kept`, also finishes that call (`answerLostAsks` in `lost-calls.ts`, through `keptForLostAsk` in `lost-call-tells.ts`, outside the holder's call and request), marked `kept`: a revive still to come carries it among the finished calls, and one that took it tells it through `tellLostCall`, both in `keptAskWords`/`keptAnswerWords` (`wakes.ts`), which list each answer and ask again only for what the holder sent on or has not answered yet, so a re-ask applies what was kept as before. The holder's `kept` note then says the Do is told it. From the `hub` delivery that carried AFK-14816's change at 09:27 UTC on 23 Dec 2026, a lost `ask_questions` still running as the revive builds its words is not named there as coming later, since a holder that holds, sends on or ends without answering never finishes it: `takeLostCalls` takes and forgets it (`askAgain`), and the revive's words tell the session to make it again with the same questions in the same words (`askAgainWords` in `wakes.ts`), so the call made again applies what was kept, rejoins a hold or a holder, or routes afresh; a revive that never came up holds it again (`putBackLostAsks`). So only an answer kept before the revive finishes a lost ask, and one kept after it reaches the Do through its re-ask, the holder hearing that the Do came back and has not asked again yet. `noteAsked` keeps an `ask_questions` call's questions, read from its `tools/call` message by `askedOf` (both in `lost-calls.ts`), which `runner-link.ts` calls beside `noteCall`, and `answerLostAsks` finishes only a lost ask that asked every question the holder answered.

**A role's session or an exploration the restart took before its first turn tells the peers whose messages it carried** (AFK-5298, an exploration's since AFK-8353). `tellLostPeerMessages` reads each errored row of a role's session or an exploration (job `explore`) at product altitude whose last start never reached its first turn (`firstTurnMissed`). Each sender of a `peer_message_revived` event since its last life's first turn is told that its message reached nobody, with why and the message's opening, in a role's words or an exploration's, whichever its reader is (`peerRoleLostMessage`, `peerExplorationLostMessage`). A row holding a handle, as every exploration revived for a reply and every role's session woken warm does, rarely ends errored: the reconcile revives it on its handle (`reviveLost`), and it resumes without the message. So before each revive the reconcile reads what that row's last start carried (`peerMessagesCarried`: no sdk `init` since its last `starting` status, and the `peer_message_revived` events since the first turn of the life before), and once the revive is up, `tellPeersCameBackWithout` tells each sender that its reader came back without the message (`peerRoleBackWithoutMessage`, `peerExplorationBackWithoutMessage`). The sender is told rather than the reader handed the words again, since the event keeps only the first 500 characters (`WOKEN_TEXT_LIMIT`) as its text; from the `hub` delivery that carried AFK-10919's change at 16:58 UTC on 27 Nov 2026 it also keeps the whole message the reader was sent, as `platformWords`, which neither tell reads. A parked Do is neither: its message is saved before any revive. Both tells run in the background, since a sender may wait out adoption. From the `hub` delivery that carried AFK-10898's change at 06:58 UTC on 27 Nov 2026, neither tells a sender whose `SendMessage` call with the same message is in flight on this server (`carriedAgain`): that is the runner's resend of the call the restart cut, which carries the message again, and its answer closes by saying an earlier try was cut (`peerEarlierTryLostNote`, last so `peerMessageSent` still reads the opening). From the same delivery, a try that comes within the CLI's wait on the peer hook of a loss told to its sender (`PEER_LOSS_KEEP_MS`, `PEER_WAKE_HOOK_TIMEOUT_S`, 60 s) closes its answer by saying the platform told it of that loss and this try carried the message again. From that delivery too, a live Do hears a loss as a saved word claimed told (`tellAsker`'s `kept`), so where it parks or rests before its engine takes it, its revive tells it again (`untellUnheard`); and a Do whose turn closed its todo with such a word unheard keeps its input open for one more turn on it (`holdsForLoss` in `session-turn-ends.ts`), closing at that turn's end, or after `LOSS_TURN_WAIT` (the close grace, 60 s) where none begins.

**A Do isn't parked over an answer it has yet to read** (AFK-15345). From the `hub` delivery that carried AFK-15345's change at 08:44 UTC on 1 Jan 2027, a Do whose turn ends with an answer of the user's told to it and not marked heard (`deferredAnswersToldTo` in `store/deferred-questions.ts`, with no `heard_at`) is parked by neither floor, `parkOnSitting` nor `parkOnHeld`, on what else it has out (`holdsForAnswer` in `session-turn-ends.ts`): its input stays open for the turn that reads the answer, and that turn's end parks it. Where no turn begins within `ANSWER_TURN_WAIT` (60 s), the floors park it then, and its revive tells the answer again (`untellUnheard`). From the `hub` delivery that carried AFK-15354's change at 08:44 UTC on 1 Jan 2027, what a role or the todo's filer settled holds the floors back the same way while it is in a message the Do has not read (`hasUnreadAnswer` in `unread-answers.ts`, which reads both kinds), and one the Do's own `ask_questions` call returned or keeps for the next call holds back neither.

**A role session the restart took before its first turn has its told-once stamps put back** (AFK-5305). The ops wake sweep's `ops_wake` event, a told-once reading's event from `tellOnce` (`findings.ts`), the lander's `raiseOnce` event, the contract sweep's `contract_release` event (AFK-2660), and (AFK-5661) the ask checks' daily `ask_checks_due` wake, the Delivery lead's `delivery_lead_wake`, the egress suggestions' `egress_suggestions` ask and a role's saved words (`tellRole`, under each type of `ROLE_WORDS_EVENTS`), (AFK-5993) a guardrail hold's `guardrail_task` ask, (AFK-8435) an amendment's answer (`amendments_answered`, from `tellOpsOfAmendments` and `tellRoleOfAmendments` in `sitting.ts`), and (AFK-10210) the hand-on of an exploration's filings and changes to the product manager (`explorations_handed_on`, from `hand-on-sweep.ts`), each carry `told`, the stamp their `settled` writes once the words are told or woken (`told-stamp.ts`). `putBackLostTells` (`lost-tells.ts`) reads every row the reconcile ended or errored that is a product's session with no `cli_session_id`, and for each of its told events puts the stamp back where it still reads that tell's: the `ops_wakes` rows and proposal marks at that time, the register's review owed again, a reading's rows stamped that role at that time (`landing_flags` on that product alone), the lander's setting where it still holds that value, a relationship's watch where it still reads that release told at that time, the product's daily ask-check claim back to its time before where it still reads the wake's, the Delivery lead's stamped fields back to their values before where none was stamped again since, the hosts' `asked_at` where it still reads the ask's time and nobody has judged the host, a hold's `recommendation_asked_at` where it still reads the ask's time and no verdict or outcome stands (`unmarkJudgeAskedAt`), so the next `guardrailSweep` asks again, saved words that a wake deleted saved again where nothing newer is owed under their key, and each amendment the claim took untold again where its `told_at` still reads that claim's time and its trust todo has not closed, since its role has then acted on it (`unclaimAmendmentsTold`, which the teller's own `untell` uses too, AFK-9962), so the amendment retry sweep tells it again, and each `todo_history` entry a hand-on claimed back to the `handed_on_at` it took over where it still reads that tell's, lowering the product's floor below an entry back to never told (`unclaimHandOns`, which the hand-on's own `untell` uses too), so the hand-on sweep tells it again. A saved-words stamp carries the words whole, and words whose event already carries their teller's own stamp (`contract_release`) keep it. Each put-back returns how many rows it changed (for a told-once reading's stamp, how many of them still stand), and `putBackLostTells` counts a stamp only where something went back. The alert poll and the steps-owed wake carry no stamp, since each already tells again after a lost wake (the alert poll's mark keeps the session that heard it, AFK-4468; the steps-owed set is in memory). The next tick then tells again: a release train's candidate reads unwoken in `read_release_train`. In the running server a failed start puts the same stamps back through `ifStartFails` (AFK-4905). A session that reached its first turn and then ended without acting on its words has them told again by the lost-tells sweep (AFK-5650, `lost-tells-sweep.ts`), on a clock every five minutes. It reads the last day's told events from `idx_events_type_at`, one query per type in `TOLD_EVENTS` (`told-stamp.ts`), five minutes old at least, and passes over a session with no `cli_session_id` (the failed start's and the boot sweep's), one live here and not `idle`, one reviving (`sessionRevives.reviving`), one whose usage window still stands (`limited_until`, since the reset wakes it with the words in its transcript), one a person ended (`endedForGood`), and every session until adoption has settled. Words were heard (`toldHeard`) where the CLI began a request after them (an `sdk` `system` event with `status: requesting`, which Claude Code writes as each request begins and afk's Kiro engine as it sends each prompt, `turn` in `kiro-engine.ts`, AFK-9960) in the life they went into, so before a `starting` that follows an `ended` or `error`, and a `result` with `is_error` false that no `retry_scheduled` took over came after that request, in that life or a later one, since a revive resumes the transcript that holds them. An outage's or a usage window's result reads `is_error: true`, and a cold wake's own `user_input` counts for nothing. Words not heard have their stamp put back by `putBackStamp`, and a `told_lost` event on the session names the told event and the stamp's key (`stampKey`: what it is about, never its `at`), so later ticks pass over it. A put-back counts only what it restored that still stands, so one whose findings have all cleared since writes no `told_lost` and arms nothing (AFK-9605). Words of the same key written since its first put-back within a day, and lost again, stay stamped and are logged once, so a wake whose own task kills its session doesn't wake one every tick; words written before that put-back can't be its re-tell, so they go back too, as several tells lost in one dead session do (AFK-9605). An `amendments` stamp is bounded per amendment instead (AFK-9962): `stampKeys` gives it a key for each amendment it names (`amendments:<document>:<id>`), a put-back narrows it (`stampUnder`) to the amendments not yet put back that day, and its `told_lost` lists their keys as `keys`, which `toldLostSince` reads and the bound counts. So the amendment retry sweep's one message for amendments first told one at a time goes back for none of them a second time, while an amendment of the same document first lost later that day still goes back once: nothing else tells an amendment again, as a told-once reading's next tick tells its findings. A `hand-on` stamp is bounded per history entry the same way (`hand-on:<id>`, AFK-10210), since nothing tells a change of a todo again either. Every other kind keeps the one key `stampKey` gives it.

**A Do the restart took before its first turn starts again** (AFK-3841). With
no resume handle it cannot be revived, so `recordLostStarts` looks at each row
the reconcile errored. Where the row is a `do` with no handle, on an open todo
that is on Activity and that no person stopped, `recordLostStart` writes the
line `didn't start · the platform restarted before it came up`
(`LOST_START_LINE`). It keeps `start_failures` as it is and sets
`start_failed_at` only where none is, so the restart adds nothing to the
backoff. The ready sweep's retry pass (AFK-4262) then starts the todo on its
first tick once adoption settles. On a hub a full cell doesn't hold that
retry (AFK-5468, `retryHeld` in `ready-sweep.ts`): it waits in afk's queue for
room, in the order it came, as the person's Start it retries did, and no room
is promised it hasn't got. Every other hold a revive meets still holds it, and
where one does once the backoff has run, the Activity card names it in place
of a next try already due. A boot sweep that runs during an install's roll and
is then replaced counts its lost starts in its own log line, so the next
leader's line can read 0 while todos carry the line. A sweep retry on a
todo carrying that line writes a `start_lost` event before it launches, so the
fresh Do's transcript opens with *its first start was lost to a restart · afk
started it again*. While the retry pass will start a todo, now or once its
backoff runs (`startRetryComing` in `start-failure.ts`), the Inbox lists no
stuck item for it. Other jobs' rows, and Dos with a handle, are left as
above. A Do the Inbox does list as stuck, parked or stalled, a person may end
with End it, which ends a live session and takes the todo off Activity with
no stop (AFK-5675, `DELETE /api/todos/[id]/activity?stop=false`): the todo
keeps its place, and the sweep starts a fresh Do on it at its turn. Its hint
says so where the todo has a place in the order, and says nothing starts it
until it is placed where it has none (`placed` on the stuck item, from the
orders' shared reading). The todo menu's Take off Activity and a Do's
`end_session({ stop: true })` still stop it, the latter only where a person typed into the turn it ends, and otherwise leaving its Activity card parked where it is (AFK-8017), on the todo's open needs written since the card went on Activity where it holds no wait or rest, and refused where it holds none of these (AFK-7134). The log line counts all four. A runner that dies while
the server runs is revived without a restart, by `reviveDied` (AFK-2837,
*The runner: a session outlives its server*).

**A conversation the restart took before its first turn starts again** (AFK-5904). With no resume handle no revive reaches it, so `startLostConversations` (`start-again.ts`) looks at each row the reconcile errored that is not a todo's, has no handle, missed its first turn (`firstTurnMissed`), and whose first `user_input` is no wake and either names a `person` or opened an exploration or chat (job `explore`), whoever opened it, such as a pinned copy's driver. A role's or a Verify's first message names no person, so it never counts (`firstWordsOf`). Each is launched afresh under its row (`startAgain`), with that message and its files read back from `session_attachments`, on the spec and job a revive would build, and a `started_again` event puts *a restart took its first turn · afk started it again with its first message* on its transcript. It does this once: a row that already carries `started_again`, or whose start throws, gets a `first_start_lost` event `{ why, again }` instead, which the transcript draws as a row saying why, with a Start again button. The button posts `{ again: true }` to `POST /api/sessions/[id]/message`, which starts it again the same way and names who pressed it (*started again with its first message by* the presser, *you* to the presser themselves); a later `started_again` withdraws the button. `startAgain` claims the row in memory before its first await, so two presses at once launch one CLI and the second is refused as already running. A role or Verify lost the same way needs none of this: a role's tells are put back for its next wake (AFK-5305, above), and a Verify's round is released for its sweep (AFK-5298). The log line counts conversations started again and those offered the press.

**A runner's death the last server never revived is revived at boot**
(AFK-4414). `reviveDied` lives only in that server's memory: it waits 5 s,
and up to 12 hours while no session can start, so a restart meanwhile lost
it and left the row `error`. The pump's `error` event for a runner that died
with work in hand carries `lost` (`mid_turn` or `waiting_on_task`), and the
sweep reads every `error` row with a resume handle whose newest `error` is
such an event, written inside `RUNNER_REVIVE.forMs` (`sessionsDiedUnrevived`,
from `idx_events_type_at`). Each goes to `reviveDiedAfterRestart`: the same
tries as `reviveDied`, marked in flight before the sweep returns, counting the
12 hours from the stored death, and leaving the session where a person ended
it, its todo closed, another Do holds it, or the row no longer reads `error`
(the server that went, running out its shutdown, may have revived it first).
The quiet rule reads the last revive from the store, the newest `runner_lost`
of any kind before the death, in both paths, so a session a boot revived whose
runner dies within 10 minutes is left too. From the `hub` delivery that
carried AFK-11809's change at 08:12 UTC on 30 Nov 2026, either path first waits out
`RUNNER_REVIVE.moveHeldMs` (2 minutes) from the death for the cell's word of
a move, read from the store at a boot, and revives the session as a move
where one comes; a boot past that window reads the stored move at once. An OpenBao hold (`held: "openbao"`,
above) reads as no last revive, since the start that wrote its `runner_lost`
never came up. A move or OOM kill the cell told the
server that went is read from the stored `cell_moved` (which carries the whole
move) and `pod_ended` near the death; a move no node holds parks its todo only
past the same gates, and writes an `error` of its own, as a second OOM kill
does, so no later boot reads the row again. The session hears that its runner
exited and afk restarted before it was brought back, and its transcript reads
*revived: its runner died and afk restarted before it was brought back*
(`runnerLostLine`, which names every revive's `runner_lost`).
