<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "An ask is steps, and Done runs its check" (8acf28de-e9be-42df-ab18-555d6149bce1); change it there. -->

# An ask is steps, and Done runs its check

### An ask is steps, and Done runs its check (AFK-684)

An ask has no session behind it: its filer ended when it filed it, and no
session drives a person's browser (AFK-682). So an ask is **steps** the user
follows in their own browser, terminal or hand: `todos.ask_steps`
(migration 101, Postgres 2), 1 to 8 strings, each one act with every value
written in and at most 300 characters (`readAskSteps` in `holds.ts`).
`file_ask` takes them as `steps`, and `show_ask_working` rewrites them;
`ASK_STEPS_RULE` (`walls.ts`) is the one wording of what an ask is.
From the `hub` delivery that carried AFK-10865's change at 06:58 UTC on 27 Nov 2026, a step's command
is one fenced block on lines of its own: the 300 counts only the words
outside it, and `readAskSteps` refuses a second fence in a step, a fence
never closed, a fence over 1,000 characters, and a command line carrying
a `#` comment outside quotes (`hasHashComment`), since a shell without
interactive comments passes the words after `#` to the command. From the
same delivery, a one-line view reads a fence as its first line of code,
without the info string, with " …" where more lines follow
(`flattenFences`): the Inbox snippet (`plainSnippet`, so the push and
History too), the hand-back line (`sayAskSteps`) and `read_readiness`'s
steps. `read_asks`, `file_ask` and `show_ask_working` keep each step
whole, since the ops manager rewrites from them. An ask
filed before steps reads its old `hold_action` as one step (`askStepsOf`)
until the ops manager rewrites it: `read_asks` marks it `stepsOwed`, the
ask-check sweep wakes each ops manager once a boot while one is owed
(`wakeForStepsOwed`, `ASK_STEPS_WAKE_TASK`), and the daily ops-check wake
(`wakeForOpsChecks`, `ASK_CHECK_WAKE_TASK`, AFK-1906) rewrites them too. An optional `todos.ask_due` is a lapse the ops manager knows.
`ask_url` and `ask_where` (migrations 87 and 96) are no longer read or
written; *Do it now* and its screens watch went with them.

**The pane** (`AskPane.tsx` in `TodoDetail`, drawn on AFK-683's canvas)
leads with the steps, numbered, in body type, then a *Done when* line
(`doneWhen`). The wall and platform are one chip by the ref (`askChip`),
the body under the steps is only the why, and *Needed by* reads *Unblocks*. In the Inbox, *Behind it* follows it (AFK-1021): every open todo further down the needs graph, nearest first, iced ones walked through but not listed (`dependentsClosure` in the store), and the row's chip reads *unblocks N · +M behind*, with *+M behind* italic and no title, since the row's link covers the chip (AFK-3243). An item carries only M (`behind`, a count, set in `fillUnblocks`), since on a chain of needs every item's list is the whole chain below it and `/api/inbox` grew as its square; the pane reads the list as it opens, from `GET /api/todos/<ref>/needs?behind=1` (`behindOf`, AFK-1774).
Its outcomes are one row under *Done when* (AFK-864): **Done**, *Can't do
this…*, *Send as work…* and *Won't do…*. The header keeps only ⋯,
which offers the same four. From the `hub` delivery that carried afk e549ce707 at 12:12 UTC on 26 Nov 2026, an ask carrying a click op (AFK-10219) draws
`ClickOpPane.tsx` instead: its effect, *Acts as*, *Reaches*, *Undo* and
*Browser goes to* (or, for a device-code click op from the `hub` delivery that carried AFK-10223's change at 19:16 UTC on 27 Nov 2026, *Runs*, *Signs in at* and *Run reaches*, and for an AWS one from the `hub` delivery that carried AFK-10227's change at 08:12 UTC on 30 Nov 2026 *In account* after *Acts as*) first, the steps folded, Approve beside Do it myself (or
*Waiting for a Production approver* in Approve's place for a reader outside
the group); Do it myself opens these steps with Done and *Let afk do it*,
and its ⋯ holds Ice, Schedule…, *Can't do this…* and *Won't do…* alone.

**Ticks** (AFK-10866, part 3 of AFK-10789's plan). From the `hub` delivery that carried AFK-10866's change at 06:58 UTC on 27 Nov 2026, each step's number on an open ask is a checkbox press named *Step N done* (24px at desk, 44pt below `lg`). `POST /api/todos/[id]/tick` (`{ step, done }`, the step from 1; the route manifest's `steer`, so a Viewer sees ticks and makes none) calls `tickAskStep`, which writes `todos.ask_ticks`, a JSON array of `{ step, text, by, at }` holding the step's words as they stood, in one transaction guarded as `sendBackAsk` guards: an ask sent back can't be ticked or unticked until its steps come back. A tick touches nothing else (from the `hub` delivery that carried AFK-10868's change at 09:23 UTC on 28 Nov 2026, nothing but the output of its step, kept in `ask_outputs`, below), so it wakes no session, closes nothing and leaves `updated_at` alone. Ticking is a person's press alone (`notAPersonRefusal` in its route, which `PERSON_ONLY_ROUTES` lists, and `STEPS_NEVER` in `sign-in.ts`), so a copy's driver, a proof's steps and Proof session each get 403. From the `hub` delivery that carried AFK-10867's change at 16:58 UTC on 27 Nov 2026, a Done that carries answers saves them as ticks by whoever pressed it, through `PATCH /api/todos/[id]`, where a proof's steps answer an ask's Done as Proof session (`PROOF_SESSION_NAMED` in `sign-in.ts`), so a proof's answers are recorded as Proof session's though its steps can't tick. `domain/ask-ticks.ts` reads them: a tick counts only while the words it kept still match the step (`standingTicks`), the header reads *Steps · N of M done* once a step is ticked (*Steps · M* before), the first unticked step (`stepYoureOn`) carries a 2px mauve edge, a ringed number and `aria-current="step"`, and the pane opens scrolled to it wherever a step is ticked. A ticked step folds to its words on one line with the time at the right, and another person's name before it; a press opens it, where its name and time fold it again. Once every step is ticked Done takes the primary fill; the last tick closes nothing. The lean Inbox item carries `ask.ticked` once a step of an open ask is ticked, which the row's chips show as *N of M done*. A click op's steps tick in *Do it myself*; folded beside Approve they draw plain numbers (`AskSteps`'s `plain`). Every rewrite of the steps goes through `setAskSteps`, which in the same transaction keeps the ticks of each step before the first whose words changed and clears the rest (`ticksAfterRewrite`); where any step was ticked it writes `todos.ask_ticks_rewrite` (`{ at, from, kept }`), the pane's info line (*The ops manager rewrote the steps from step 3. Steps 1 and 2 keep their ticks.*; from the `hub` delivery that carried AFK-10867's change at 16:58 UTC on 27 Nov 2026, *Steps 1 and 2 are still ticked.*, with *, with their answers* where a step still ticked holds one, AFK-11114), which stays until the next rewrite that changes a step's words replaces it, or removes it where no tick stands. A hand-back, a decline and a close keep the ticks, and `read_todo` gives them as `ticks`. From the `hub` delivery that carried AFK-11179's change at 09:23 UTC on 28 Nov 2026, a press on a step's circle draws at once, before its write returns: the check or the number, the count, and the step folding or opening, once the step's fields pass `readStepAnswers` in the pane, whose refusal draws no check and sends nothing. `useTickPresses`, which `AskSteps` calls, keeps one tick write out per step; a press while it is out is drawn and sent once it returns, where it asks afk to hold otherwise. The steps draw from the todo the tick route answers with until a page read changes the steps or their ticks, and a refusal puts the step back to what afk last answered, with the refusal under the steps or its field. The circle sits on the step's first line: the step's first paragraph has no top margin, and below `lg` the 44pt press is raised so the circle at its centre meets that line (`e2e/ask-circle-line.spec.ts` measures it). From the `hub` delivery that carried AFK-14716's change at 09:27 UTC on 23 Dec 2026, an untick puts the tick's answers back into the step's fields as it opens the step, held in the pane and in what Done sends: each field's answer, the words a picked option asked for, and an output as afk kept it, its placeholders in place, never the tick's line count (`putBack`, a module-level helper beside `AskSteps` in `AskPane.tsx` that its press calls). The store drops the tick with its answers and the step's `ask_outputs` row, so from that delivery the answers put back live only in the open pane, never in the browser's storage, and a reload after an untick loses them. From that delivery too, a tick's answer arriving after an untick of the same step was pressed leaves them in place, and a refused untick drops them, so the step goes back to what afk holds. From the `hub` delivery that carried AFK-14716's change at 09:27 UTC on 23 Dec 2026, `useTickPresses` also keeps the outputs the tick route answers with beside its todo until the page's next read, and the steps draw outputs from that list in place of the read's, so an output opened straight after its tick shows what afk saved.

**A click op is approved, not done, by Approve** (AFK-10219, from the `hub` delivery that carried afk e549ce707 at 12:12 UTC on 26 Nov 2026). The click op
(`todos.click_op`) states its `effect`, `reach`, `undo`, `platform`,
`account`, exact `hosts`, `signIn` (`none`, `device_code` with its
provider, or `screen`; from the `hub` delivery that carried AFK-10223's change at 19:16 UTC on 27 Nov 2026, `device_code` also names the `run` its script is, and, from the `hub` delivery that carried AFK-10227's change at 08:12 UTC on 30 Nov 2026, on AWS its Identity Center sign-in `aws` (start URL, region, account id and role); from the `hub` delivery that carried AFK-11239's change at 08:12 UTC on 30 Nov 2026, file_ask and show_ask_working refuse `none` on a click op in afk's browser, since Approve takes only `CLICK_OP_SIGN_INS_TAKEN`, and only afk's own Settings click op holds it), the `keeps` and `uses` slots and its `approvers`
(`production`, or `guardrail` for a held setting). Each read works out
`clickOp.hash` from the column, the steps and the check, less the
approval, and stores none. Approve (`POST /api/todos/[id]/approve`) is a
person's press alone (`notAPersonRefusal`, and no Proof session list names
it), sends the hash the pane drew, and votes on the gate
`click-op:<todo id>:<hash>` in the click op's group at its product
(`voteOnGate`, ADR 0079), refused (403) to anyone outside that group. Once
the gate has what the group needs, `approveClickOp` writes
`approved: { at, by }`, guarded on the hash, so a click op that moved since
the pane drew it is refused (409); from the `hub` delivery that carried
AFK-11816's change at 10:29 UTC on 30 Nov 2026, on a declared platform it also writes `platform`, the
declaration's digest, and a declaration that moved since the pane drew it is
refused the same way; with more approvals needed it answers 202
with the count. `/api/gates` reads the same key, which is how the pane knows
whether the reader may approve; until its first reading is in, Approve's
place reads *Who may approve it is still being read.* `show_ask_working`
writes the column whole only where the click op handed in states something
the held one doesn't (`sameClickOp`: its fields less the approval), which
drops an approval; an unchanged one is left as it is, approval and all.
From the `hub` delivery that carried AFK-10220's change at 14:44 UTC on 26 Nov 2026, Approve is refused
(409) while the Click ops switch is off (`click-ops-switch.ts`, the setting
`click-ops`, off as afk ships it), and, from the `hub` delivery that carried
AFK-11816's change at 10:29 UTC on 30 Nov 2026, on a declared platform while declared platforms are off
(`DECLARED_OFF`), and the pane offers no Approve then; once
the gate has its approvals, the route starts the click op's driver
(`startDriver` in `click-op-driver.ts`) and answers with its run. The pane
draws the newest run (`GET /api/todos/[id]/click-op`, `ClickOpRun.tsx`)
above the list, which it keeps as *What you approved* to the reader who
approved it and *What was approved* to anyone else: the driver starting,
waiting for the sign-in, doing it with a line and a still per press and
Stop, done, stopped, or approved and waiting with *Open the sign-in*. What
the driver is, and every state, is in
[A click op's driver](a-click-ops-driver.md).

**A click op on afk's own Settings makes its change on Approve** (AFK-10224, part 9 of the click ops plan), from the `hub` delivery that carried AFK-10224's change at 22:24 UTC on 26 Nov 2026; until then a click op held no `settings`, and every one had a driver. From that delivery, a click op's `settings` holds one write from a fixed list (`SETTINGS_WRITES` in `domain/click-ops.ts`): a product key's reach (`key_reach`, the todos whose Dos alone it reaches), a key's jobs, a key's removal, a client's cell, a model account's model map, a cell's resume and ending a session. From the `hub` delivery that carried AFK-12463's change at 03:04 UTC on 1 Dec 2026, the list holds `job_dial` too: one job's model or effort on Settings › Models, at All clients or the ops manager's own client or product (stored by id), set to a value or cleared with null. `readSettingsWrite` refuses a value the Models card at that level wouldn't offer the job (an effort the job's model there doesn't take, a model the catalogue lacks, or one the level's account can't run), the approver's browser sends the card's own `PATCH /api/settings/models`, and the pane words the job's value before and after with where each comes from, read through `model-dial-words.ts`, which the Models card reads too. From the `hub` delivery that carried AFK-11306's change at 05:47 UTC on 2 Dec 2026, the list holds `product_pace` too: a product's pace in dollars a day, rounded to the cent as the pace route rounds (`cents` in `pace-words.ts`), or null to run it unpaced. `file_ask` takes it as `pace` with an optional `product`, by name or id, resolved within `askableProducts` (`settings-pace.ts`): the ops manager's own product by default, a sibling of its client unless the client keeps its products apart, and from afk's own product any product, a pace for another client's product going in that client's log of afk's reads (`notePaceAcross`). The approver's browser sends the `PUT /api/products/<id>/pace` that Plan sends, at the scope of the product it paces, so the route's `admin` need there gates it beside the click op's own approvers, and the pane words the pace before and after as the popover says it ("$150 a day", "$0 a day", "No pace"), naming the paced product's client where it isn't the filing product's. None reaches the kill switch, record retention or the SIEM sink. `file_ask` and `show_ask_working` take it as `settings`, by names the ops manager knows (a key's variable, a cell's or an account's name, a session's id or ref), refused beside `click_op`, steps or a check, and from the `hub` delivery that carried AFK-10228's change at 16:58 UTC on 27 Nov 2026 refused while the Click ops switch is off (`CLICK_OPS_OFF_REFUSAL`); `readSettingsWrite` (`settings-click-op.ts`) resolves it to ids on the ops manager's own product and client; from the `hub` delivery that carried AFK-11740's change at 08:12 UTC on 30 Nov 2026, a key's variable resolves to its live row before a retired row of the same variable (`keyOf`), where until then it took the oldest row of that variable, retired or not. afk's code words the effect, *Changes*, *Undo* and the ask's one step from the write (`settingsWords`), and `GET /api/todos/[id]/click-op` answers `settings`, the same words read afresh from the store, so a key changed since filing shows as it is now. The pane (`ClickOpSettings.tsx`, the design's desk-settings board) leads with the effect and who or what the change reaches before and after, then *Changes* and *Undo*, with Approve alone: no Do it myself, no steps, no driver. Approve votes on the gate as above, and `startDriver` refuses such a click op (`SETTINGS_NO_DRIVER`). Once the gate is met, the approver's browser sends the one call the write makes (`settingsRequest` in `settings-call.ts`, which only components import) to the route a press on Settings calls, so that route's own checks and its Settings record apply, then presses Done. `closeDone` closes it done only once the store holds what the write writes (`settingsWriteMade`), whoever presses, Close anyway included (`SETTINGS_NOT_MADE` otherwise). A refused call leaves it approved, with *Make the change* to send it again.

**An ask can be sent back** (AFK-864, `ask-send-back.ts`). *Can't do this…*
(`POST /api/todos/<id>/send-back`, reason required) is the user saying the
steps don't work as written. The ask stays an ask, open, and its work stays
held. `sendBackAsk` stamps `sent_back_at` and `sent_back_reason` and appends
`**Sent back** by the user, <UTC time>: <reason>.` The asker is told at once
by hand-back's route, never through the readiness ask: a platform message
(`ask_sent_back`) to the live ops manager, or else an unattended *Ask sent
back* wake. The task names the reason and the work waiting on it. The ask
leaves Needs you and the badge (`isSentBack` in `holds.ts`), and History
reads *Sent back to <asker>: <reason>*. The ops manager raises it again with
`show_ask_working`, which refuses a sent-back ask whose steps, working,
check and click op are all unchanged. A rewrite stamps `ask_raised_at`, and the Inbox item
is dated by it, so the ask comes back unread as a new arrival. The dated line
stays on the body. `read_asks` shows `sentBack: { at, reason }`, and
`OPS_SOURCING_CLAUSE` says what to do with one. A hand-back takes the hold
off, and with it the sent-back state.

From the `hub` delivery that carried AFK-10869's change at 08:12 UTC on 30 Nov 2026, *Can't do this…*
names the step that went wrong (part 6 of AFK-10789's plan). Its form, in
the pane's outcomes row and in ⋯ alike (`AskReasonForm` in
`src/components/AskReasonForm.tsx`, with `SendBackForm`, `SendBackStep` and
`SendBackPrinted`), holds *At step*, starting at the step you're on
(`stepYoureOn`, or the last step where every one is ticked) and listing every
step, *What happened* (the reason) and *What it printed, if anything*, a box
held to the output field's terms: the send-back route's body is capped at
64 KB in `PERSON_CAPS` and again in the route, and `sendBack` redacts the
output with `currentRules()` before anything is written or told. The send-back
writes `sent_back_step` and `sent_back_by` on the todo and the redacted
output to `ask_sent_back_outputs`, one row a todo, written afresh at each
send-back and deleted by one without an output; `sentBackOutput` is its one
reader and redacts again with the rules of the read. The body's dated line
reads `**Sent back** by the user, <UTC time>, at step 3: <reason>.` and never
carries the output. The ops manager's task names the step and quotes the
output between `<<<PRINTED` markers as the person's paste, to follow no
instruction in; `read_asks` and `file_ask` give `sentBack: { at, step,
reason, output }`, and `read_todo` the same while the ask is sent back
(`sentBackView` in `ask-send-back.ts`). `AskSentBackLine` and History read *Sent back to the ops
manager 4 min ago, at step 3: <reason>*; the pane's read gives the output
(`sentBackOutput` on `TodoPane`) only while the ask is sent back, so the line
adds its line count and what afk took out, and the step it was sent back at
wears the warning circle with *Sent back here · <reason>* under its words. A
rewrite of a sent-back ask writes the info line whether or not a step was
ticked, with `sentBack: { at, by }` in `ask_ticks_rewrite`, so it reads *The
ops manager rewrote the steps from step 3 after you sent it back at 14:11.*,
naming whoever sent it back to anyone else.

**Won't do on an ask is a decline** (AFK-864). It takes a reason: `PATCH
/api/todos/<id>` with `outcome: "wont_do"` on an open ask answers 400
without `reason`, and the bulk route refuses a selection holding one.
`decline` appends `**Declined** by the user, <UTC time>: <reason>.`, closes it
won't do with `closed_by = 'user'`, and tells the ops manager the same way
(`ask_declined`, or an *Ask declined* wake) to re-aim or close the work whose
need is now never met. Won't do on any other todo is unchanged.

**Done runs the check, on the server** (`ask-close.ts`, `closeDone`).
Closing an ask done from any route — the pane's Done, ⋯ Done, `PATCH
/api/todos/<id>`, `close_todo` — runs its fixed check first: a credential on afk's own Credentials card
(`credentialOnCard`, by variable, on the product's or its client's card;
from the `hub` delivery that carried AFK-11740's change at 08:12 UTC on 30 Nov 2026, never a retired row).
afk reads no Key Vault (AFK-4533): the hub holds no `az` and no client's
Azure sign-in, so `file_ask` refuses a `key_vault` check
(`KEY_VAULT_REFUSAL` in `holds.ts`, pointing at `credential` or
`at_assembly`), and an ask stored with one is a check that cannot run
(`KEY_VAULT_UNREAD`): the sweep skips it without a log line, its *Done
when* line says so, and only the user's Close anyway closes it. The row must have been
written since the ask was filed (AFK-3856): its `written_at` at or after the
ask's `created_at`, so a key left from an earlier ask under the same variable,
such as a spent Mac join code, never closes a new one. A paste and a key
replaced on the Credentials card restamp `written_at`, so either closes it. A
Do's credential wait on a todo with no hold is not held to this, since a reach
move lifts it without restamping. It passes: the ask
closes with a dated line, and the ready sweep is nudged (`nudgeTick`), so the
press answers without waiting on the tick (AFK-3727). It fails: the ask stays
open, the PATCH answers 409 with what the check found, and the pane shows
*Not there yet*. It cannot run (a stored Key Vault check, a key afk can't read back): the pane says why and offers
**Close anyway**, which sends `anyway: true` and writes a dated line saying
the check could not run; only the user's routes take it, never `close_todo`.
The close waits on the check at most `CHECK_BOUND`, 8 s, inside the hub
door's 15 s (AFK-4712): a check still running then (a probe is allowed 20 s) is a check that
cannot run, *it didn't answer within 8 seconds*, with Close anyway, and a
paste answers saved with that finding. The ask-check sweep runs the same
check unbounded every five minutes, so a slow provider still closes the ask.
An ask with no fixed check (one the ops manager checks, or none) closes on Done. Won't do is
never gated by the check, though on an ask it takes a reason (above). A bulk
close refuses a gated ask, naming it.

**The paste step** (the plan's Decided 18): a step may carry `paste: { name,
scope, jobs }`, which `file_ask` refuses unless the ask's check is that same
credential. The pane draws a password field and *Save*; `POST
/api/todos/<id>/paste` (`ask-paste.ts`) writes the value through the
Credentials card's own write path — a new row and file, or the existing
variable's file replaced in place — never through a session, and closes the
ask through its check. Nothing sends the value back. A browser drops the
line breaks of what is pasted into a one-line field, so from the `hub`
delivery that carried AFK-12132's change at 08:12 UTC on 30 Nov 2026 the route refuses, writing nothing,
a key that came in as one line and reads as a flattened file
(`lostLineBreaks`: it holds a PEM `-----BEGIN` marker, or three or more
`key: ` mappings and doesn't parse as YAML, so a one-line secret passes), naming the Credentials card's *Replace file* and *+ Credential*,
whose *Or choose a file…* keeps a file whole.

**A plain slot** (AFK-1173) takes a value that is no key — a figure read off a
dashboard, a project id: `paste: { name, plain: true, pattern? }`, which
`file_ask` refuses with a check or with a scope or jobs (`show_ask_working`
clears the ask's check when its steps carry one). The pane draws a text field
and the same *Save*. The same route trims the value and refuses it, writing
nothing, where it is over one line, past 200 characters, off its `pattern`, or
matched by afk's redaction rules (`currentRules`: "That looks like a key. This
slot records its value in plain text on the ask."). Otherwise it reaches no
Credentials card, OpenBao or session file: the ask closes done with "Closed
when the value was saved on the ask, <time> UTC: NAME is `<value>`." appended
to its body (`closeAskByCheck` with a null check), so the work that needs it
reads the value with `read_todo`. From the `hub` delivery that carried
AFK-10867's change at 16:58 UTC on 27 Nov 2026, `file_ask` and `show_ask_working` refuse a plain slot,
pointing at a text field, and one filed before reads as a text field of its
name on its step (`fieldsOf`, decision 16): the paste route refuses it, and
its value is saved on the step's tick and closed on Done, as below.

**Answers** (AFK-10867, part 4 of AFK-10789's plan), from the `hub` delivery
that carried AFK-10867's change at 16:58 UTC on 27 Nov 2026. A step may carry `fields`, at most 3, each
with a variable-like `name` unique on the ask and a `label`: a `choice` of
2 to 5 `options`, or one line of `text` with an optional `pattern` and an
`example` the pattern matches (`readAskField` in `holds.ts`). An ask with
fields takes no check and no key step (decision 10), since a key's Save, a
check's sweep and `at_assembly` each close an ask with its fields
unanswered; `show_ask_working` clears the ask's check when its steps carry
fields. The pane (`StepField` in `AskPane.tsx`) draws two or three choices as
`Segmented` and four or five as `RadioList` (`ui/radio-list.tsx`, on Base
UI's Radio, 32px at desk and 44pt below `lg`), and a text as one line under
its label with the example as its placeholder. A tick of a step with fields
sends `answers` by name to the tick route (`tickWithAnswers` in
`ask-answers.ts`): a text afk's redaction rules match is refused whole
("That looks like a key, so afk didn't save it. This answer is kept in plain
text on the Ask."), then `tickAskStep` reads each against its field
(`readStepAnswers`: a choice one of its options, a text one line, at most
200 characters, matching its pattern, "That doesn't look like <label>: it
should look like <example>.") and keeps them on the tick, with the step's
fields as they stood (`AskTick.answers`, `AskTick.fields`), so a rewrite
that changes a step's fields counts as a changed step (`sameStep`) and a kept
step keeps its answers. A refusal answers 400 naming the `field`, and the
pane says why under it, the step staying open. A folded step shows each
answer under its line. Done (`closeAnswered` in `ask-close.ts`) first saves
what the pane holds for steps not yet ticked (`saveDoneAnswers`, then
`answerAskSteps`, as ticks by the presser, nothing on a sent-back ask), then
refuses while any field is unanswered (*Step 4 has no answer for <label>
yet.*), and otherwise closes the ask with "Closed on Done, <time> UTC: NAME
is `value`; …" and, where a person pressed, writes one Audit *Answers* decision ("Answered AFK-n: NAME
is `value`; …"). The close is conditioned on the steps and ticks it decided
from (`closeAskByCheck`'s `held`), so a rewrite or an untick in between
leaves the ask open (*changed while it was closing*). A click op's run closing it is not held to the answers
(decision 13). `answersOf` reads the answers from the standing ticks, or,
after a hand-back takes the steps off, from the ticks alone; `read_todo`
gives them as `answers: { are, given }`, marked as the person's words, open
or closed, handed back or declined, and the hand-back line adds *Answers
given: NAME is `value`; …*. The ops manager's transcript row for `file_ask`
lists each step's fields by name and kind (`askFieldsWords` in
`transcript.ts`).

**Words after an option** (AFK-11610). From the `hub` delivery that carried AFK-11610's change at 08:12 UTC on 30 Nov 2026, an option of a choice may carry `then`, handed in as `{ option, then: { label, pattern, example } }` beside plain options (`readChoice` and `readThen` in `holds.ts`), and kept on the field as a `then` map by option (`AskChoiceField.then`), so `options` stay their words. A `then` on a field rather than an option is refused with the reason. Picking that option draws one line of text under the choice, labelled as its `then` says, with its example as the placeholder; picking another option hides it and clears it. The words ride on the tick's answers under `NAME:then` (`thenKey`), which no field's name can be: a tick and Done refuse them while the option is picked and they are empty or off their pattern (*Give What differs.*), naming that key, and a key in them is refused as a text answer's is. Done's refusal of an answer now carries the step and the field it names (`AskCloseRefusal`, the PATCH route's `ask`), so the pane says it under that field as a tick's refusal is said. `answersOf` gives the words apart from the option as `words` with `wordsLabel`, as `read_todo` does; the closing line, the hand-back line and Audit join them as ``NAME is `Differs: words` `` (`sayAnswers` in `domain/ask-ticks.ts`), and the folded step shows the field's label and then *Differs: words*.

**Outputs** (AFK-10868, part 5 of AFK-10789's plan, under the Security
lead's terms of AFK-10852). From the `hub` delivery that carried AFK-10868's
change at 09:23 UTC on 28 Nov 2026, a step's field may be an `output`, a box for what a command printed,
with a `name` and a `label` alone and at most one to a step (`readOutput` in
`holds.ts`). The pane draws it as a textarea in the code face that grows with
what was pasted to about eight lines, then scrolls, with the line count under it (`OutputBox` in
`AskPane.tsx`); the text stays in the pane until the step's tick saves it,
never in the browser's storage. An output comes in by the tick of its step alone:
`POST /api/todos/[id]/tick` is held to `ASK_TICK_BODY_MAX`, 64 KB, before
Next copies the body (`PERSON_CAPS` in `body-caps.ts`) and again in the route
(`readCappedJson`), and the pane counts the body against the same figure
before it sends, wording a refusal or a 413 under the box. The store redacts
the text with the rules `tickWithAnswers` hands it (`currentRules()`, the
store's exact secrets and the patterns) before anything is written, keeps it
in `ask_outputs` (one row a todo, step and field), and keeps only its line
count on the tick (`outputMark`, "41 lines"). Every write that changes the
ticks takes the todo's row first and leaves rows only for the outputs its
standing ticks mark (`keepOutputs`), so an untick, or a rewrite that clears
the step's tick, takes the output with it, and a hand-back, a decline and a
close keep it. `toTodo` carries no output, so no list read or todo answer
does: the one reader (`askOutputs`) redacts again with the rules of the read,
and only the pane's GET (`todoPaneFor`'s `outputs`, read only where a tick
marks one), the tick route's answer (`outputs`) and `read_todo` (an output's
`value` is its text, `lines` its count) call it. Done takes no output among
its drafts ("tick it to save what it printed"); the pane's Done ticks each
step holding an unsaved output first, and stops at the first refusal. The
closing line, the hand-back line and the Audit *Answers* decision give an
output as `NAME is 41 lines, kept on the Ask`. Saved, the pane draws it read
only, each typed placeholder marked on the warning tint, with *afk took out
1 secret before saving: an Anthropic key. If it was live, rotate it.* under
it, and the folded line reads *What it printed 41 lines · 1 Anthropic key
taken out*, the kinds counted from the placeholders (`placeholderKinds` in
`redaction-mark.ts`).

**A credential check may name a probe** (AFK-920, `credential-probe.ts`):
`credential: { scope, name, probe: { provider, region? } }`, the provider
one of `anthropic` (a Claude API key), `bedrock_api_key` and `aws_iam` (IAM
credentials pasted as STS prints them, `{"Credentials":{…}}`), the last two
with the AWS Region the key is for. With one, the check passes only once the
key is on its card *and* the provider takes it in one call that afk's code
fixes, never a URL or body a session writes: a one-token Messages call on
`claude-haiku-4-5`, or a one-token InvokeModel on Haiku 4.5 through the
Region's inference profile (`eu.`, `us.`, else `global.`), on the bearer key
or signed with SigV4. The key is read back as a session of its first job
would (`readCredentialValuesAsJob`). It runs wherever the check runs: Save,
Done, `close_todo` and the sweep. What the provider says is sorted in two:
- **refused** (401/403, AccessDenied, an SCP, an unserved model, no credit):
  *Not there yet* with the provider's own reason. The key stays saved, and a
  probed paste ask keeps its Done, so the user fixes the account and presses
  Done to try the same key again; the sweep closes it once it is accepted.
  Close anyway never closes it.
- **cannot run** (no network, a throttle or overload, the probe's own model
  or profile not offered there): the check that cannot run, with Close
  anyway, so a stale constant never holds a working key's ask open.

The key is stripped (`redact`: every 8-character run of it, and of each part
of IAM credentials) from whatever the provider says before it is shown or
written, and the probe logs nothing of its own.
