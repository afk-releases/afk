<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The fields on a todo: filing place, marks, rest, day, waits, ice, order and needs" (81512bb9-7f5f-4ef6-a01c-f550b6195874); change it there. -->

# The fields on a todo: filing place, marks, rest, day, waits, ice, order and needs

### The filing place of a todo

A todo has no rank: its place is when it was filed (AFK-2910,
[ADR 0101](../../adr/0101-a-todos-place-is-when-it-was-filed-and-rank-retires.md), `src/lib/filing-order.ts`).
What decides what starts or is handled first reads oldest filed first: a
placed row's todos, ties in upkeep's order, between incidents and between
products, Place's needs, and the sweeps' store reads. The lists a person or
session reads go newest filed first: the Todos tab, `list_todos`, an epic's
members, search hits. A tie in `created_at`, which rows one statement writes
share, breaks by the ref's number and then the id. No act moves a todo:
reopening, surfacing, a thaw and an early Start leave it in its filing place,
and no route or tool takes a move. Which row a todo starts in, and when that
row's turn comes, is the Roadmap's (below).

`todos.rank` is gone: AFK-2910 stopped every read and write and gave it a
default of 0 for the release before, and pg migration
`20261030000356_todos-rank-drop` dropped it once every place ran past that
landing (AFK-3295).

`ranked_at` records when a human last handled the todo (AFK-220). It is
stamped by filing, by reopening, by every thaw, by Surface now and by leaving
Activity. `updated_at` still means only that the text changed. Backlog read
a row's age off the later of the two until AFK-1186
([ADR 0027](../../adr/0027-a-todo-records-when-it-was-last-ranked-and-backlog-ages-rows-by-it.md)).

### The one mark on a todo

`on_activity_at` is a nullable timestamp: when a human pressed **Start** and
put this todo on **Activity**, or null for the todos that are not on it —
which is nearly all of them. It reads as *in flight*: a human has this todo
moving, in a Do session that grills, builds, lands and closes it
([ADR 0014](../../adr/0014-the-line-is-retired-and-start-runs-do.md)).

It is the whole of Activity's durable state, and every card on the board is a
todo carrying it. Which of the seven columns a todo's card sits in (Waiting on people ·
Blocked · Building · Verifying · Landing · Proving · Done, AFK-573, AFK-1747 and AFK-2290) is derived from who it waits
on: whether a session is live on it and what that session's card says, what
it rests on (`restAt` and `restFor`, `waitOn`; never `parkSurfacedAt`, since AFK-1177), and, for a
wait on a todo, that todo's `hold`. `columnFor` is the rule, in `standing.ts`, where `standingOf` reads it as the first of one order of rules for where an open todo stands: on Activity, then stopped, iced, scheduled, held, awaiting, its needs, its readiness check, queued and not placed (AFK-2011). Activity, the hover card, the Roadmap, the journey, Place and the readiness closure each word that one standing, and `standing-read.ts` gathers its facts for a list. The column a parked Do's card rests in, from its wait or its rest, is `restingColumn` (`wait-kinds.ts`), which `columnFor` calls, and which the Roadmap's row state reads through `flowColumn`, so it names Verifying, Landing or Proving as the card does (AFK-2292). The rule is set out in
[ADR 0026](../../adr/0026-activity-is-the-todos-in-flight-and-done-holds-a-card-six-hours.md). A `do` session's
`sessions.stage` places nothing and is no longer written (AFK-574). A single nullable timestamp cannot grow into a stage column
or a queue position, which is why it is one
([ADR 0002](../../adr/0002-activity-is-one-nullable-column-on-todos.md)).

Three things clear it, and all three are a human's act or its consequence:
reopening a closed todo, `end_session` with `stop: true`, and the sweep that
retires a Done card once its work is pushed and six hours have passed
([ADR 0004](../../adr/0004-a-background-sweep-retires-done-cards.md)), on every product
(`doneLeaveRule`, [ADR 0026](../../adr/0026-activity-is-the-todos-in-flight-and-done-holds-a-card-six-hours.md)). Until
AFK-1955 a product with a live demo cadence held its Done cards to its decks
instead (AFK-340, AFK-382).

### The rest on a todo

`rest_at` and `rest_why` are a nullable pair on a todo that is on Activity
(AFK-407). They record that its Do handed a wait on the clock to the platform
with `rest_until`, which ended the Do's process so the wait holds no Do slot.
Like the marks around them, they are not a status. While `rest_at` is set,
the parked card reads `resting`, `resumes 11:03 · <why>` (a later day spelled
as a scheduled row spells it, `27 Sep 2026`; a rest may be up to 31 days off). Once it has passed,
the ready sweep revives the newest Do on the todo ahead of any Ready start,
counted against the caps, and clears the pair. A revive that cannot happen
leaves `rest_at` null and `rest_why` rewritten to `missed 11:03 · <reason>`.
Start, closing, taking the card off, and a human message to the session all
clear both. No store column names the session: the newest `do` row is it,
because any other start clears the pair
([ADR 0029](../../adr/0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md)).

A Do whose open todo holds a rest or an event wait is parked, read from the
store rather than from the server that served its call (AFK-4483). It ends at
any turn's end, unless a route woke it only to answer, and a server that
adopts its runner idle ends it at once. A Do still live and idle on a due
rest or a met wait is told it by the ready sweep through `reviveRest`, with
the revive's line, outside the caps, and hears what it is owed in the same
tell, as a revive tells it (`owedFirst` on `reach`'s tell path, AFK-9548):
on a bare answers stamp, only what it is owed, never the rest line. A bare
stamp with nothing left owed under it is cleared with nothing said and
nothing revived, which `reviveRest` returns as `NOTHING_OWED` and the sweep
reads as no revive, giving back the room it promised. One on its way out is told nothing, and
the sweep revives it once it has ended. Every delivery takes the wait off
the todo with `claimTodoWait`, which reads and clears it in one statement, so
of two deliveries of one wait only one is handed it (from the `hub` delivery
that carries AFK-12863's change, `keepsOwnEnd` leaves an own landing or
Verify wait standing: [A parked Do names what wakes it](../sessions/lifecycle/a-parked-do-names-what-wakes-it.md)).

`rest_for` says what the clock rest waits on (AFK-575, migration 84):
`proving` — the work proving itself, such as a run count or an assembly to
read, which Activity puts in Proving — or `blocked`, the outside world. `rest_until` requires it, and a CHECK
allows only those two. It held `verifying` until AFK-1747, whose migration 99
rewrote those rows and the CHECK; `rest_until` still takes `verifying` for one
release and stores it as `proving` (`REST_PURPOSE_INPUTS`). It is set and cleared with `rest_at`, so a missed rest
and an event wait carry none. A rest written before it existed has none too,
which Activity reads as blocked.

Three more columns are cleared with the pair as one (AFK-472,
[ADR 0045](../../adr/0045-a-parked-do-names-what-wakes-it-and-a-peers-message-reaches-it.md)). `wait_on` is JSON:
the event a Do's `wait_for` named. That is a todo closing (a stored
`{ kind: "todo" }`, no longer written), its own needs (`{ kind: "needs" }`,
AFK-1921: what `wait_for` on a todo and a need on its own todo write, met
once every need written since the card went on Activity has closed as done,
and revived at once by one closed as won't do), a peer's word
(`{ kind: "session" }`, no longer written: AFK-1922 refuses `wait_for`'s
`session` input, `SESSION_WAIT_REFUSAL`, and those stored revive on a
message until they clear), a tier's `/health` reaching a commit, or
(`{ kind: "card" }`, AFK-588) the user answering the
Do's stored card, on every product (AFK-687; `{ kind: "sitting" }`, AFK-528,
is no longer written, and the cutover rewrote it to `card`), which reads Needs you until it is answered and queued in Building
while the answer waits for a slot (AFK-626, AFK-4932), or
(`{ kind: "role", role }`, AFK-555) a role settling what was held for it
because it couldn't be reached, or (`{ kind: "origin", sessionId, name }`,
AFK-589) the origin a batch sat with past `ROUTE_PARK_MS` settling what was
held for it, `name` being the origin's ref, or (`{ kind: "verdicts" }`,
AFK-1588) the reviewing roles' verdicts on a repo's commits, which is no
longer written since AFK-1751 retired per-commit review (a stored one is met
at once by the park sweep, and its revival says so), or
(`{ kind: "delivery", target, repo, commit, by?, own? }`, AFK-1650) a delivery
target carrying a commit, which reads Blocked, or Proving where `own` is
set (AFK-2356): `wait_for` stamps it where the todo's own landing landed
that exact commit, read once as the wait is written (`landedByRef`), and
migration 127 stamped the waits already standing, or (`{ kind: "verify" }`, AFK-1746) its Verify's
verdict on a round, which reads Verifying, or, from the `hub` delivery that carried AFK-10914's change at 16:58 UTC on 27 Nov 2026, (`{ kind: "copy" }`) its own full or kind copy in the sandbox while it is queued or being made, which reads Blocked, or (AFK-2247) one of the waits a todo nobody is on has (`awaits`, below). Those are `{ kind: "install", commit }`, in Needs you, `{ kind: "colima_restart", after }`, retired (AFK-2282) and in Blocked until the park sweep meets it at once, and `{ kind: "check", check }` and `{ kind: "written", condition }`, both in Blocked, and, since 08:12 UTC on 30 Nov 2026 (AFK-11122), `{ kind: "occurrence", occurrence, after }`, in Blocked too. Each may carry `recheckOn`, its re-check date, inside the wait rather than in `await_recheck_on`. Its why sits in `rest_why`. A
card, role or origin wait is never met by a poll: the answer meets it, and
the park sweep never surfaces it. The card
reads `resting`, `waiting on ACME-9 closing · <why>`; an origin wait reads
Blocked, `waiting on AFK-571's answer`. Since AFK-1923 a `todo`, `needs`,
`session` or `delivery` wait is followed to where its chain ends
(`waitChainsFor`, [ADR 0026](../../adr/0026-activity-is-the-todos-in-flight-and-done-holds-a-card-six-hours.md)'s
rule 5): where that is a person's act, the card is in Waiting on people and
reads `waiting on ACME-9 closing · behind the ask ACME-14`, and a Do parked
on its needs adds `· Start resumes it`. `wait_met_at` is the park
sweep's stamp that a tier wait was met, and since AFK-589 also the stamp that
answers are due to a parked Do (`markAnswersDue`, whatever it was waiting on,
even nothing), which the ready sweep's due-rest pass revives inside the caps;
a todo wait is read off the other todo's state instead. `park_surfaced_at` records that a Do parked here past a
day was put to its filer, once per park, and while it is set the card reads
`parked 25h · …` in the warning colour (a clock rest still reads `resumes …`).
It moves neither the card's column nor the Inbox (AFK-1169, AFK-1177). Setting a clock rest clears an event
wait, and the other way round: a todo waits on one thing at a time.

Two more columns say how long a parked Do has waited, for the stuck check's walk of Activity (AFK-1924, migration 121). Neither is cleared with the wait.
- `rest_since` is when a run of clock rests began. A re-rest keeps it, whatever its words. It starts again when the card comes back to Activity, when `rest_until` passes `new_wait`, and after an event wait, which clears it.
- `wait_set_at` is when the event wait standing now was written.

The park sweep may also write `impossible` into an event wait, with why, when nothing can meet it any more (ADR 0045's AFK-1924 amendment).

### The day on a todo

`surfaces_on` is a nullable `YYYY-MM-DD` day. An open todo that carries one is
**scheduled**: intent that is not work until that day (AFK-153). Like the mark
above, it is not a status. The todo is still `open`, and `isScheduled` in
`src/lib/scheduled.ts` is the one reading of the column beside `state`. A CHECK
refuses a day on a closed todo. A day is for a todo nobody is on (AFK-417):
every surface that sets one refuses a todo with a live session, a pending
rest, or a Do waiting on an event (`scheduleBlock`; the event since AFK-575),
and a Do waiting days on its own todo rests with `rest_until` instead, which
keeps its history. A parked card with no rest and no wait may still be
scheduled.

Every surface that answers "what is next" sets a scheduled todo apart: the
board's Scheduled half, `list_todos`' `scheduled` array, the briefing's count
and the product list's open count. It keeps its filing place throughout.

Four things clear it, and each one makes the todo current:
- the surface sweep on its day, which sends a push
- Surface now
- Start
- closing

Rescheduling only changes the day
([ADR 0018](../../adr/0018-a-scheduled-todo-is-one-nullable-day-and-a-clock-surfaces-it.md)).

### What a todo waits on

`awaits` is a nullable JSON column (`TodoAwait`, AFK-1180). An open todo that
carries one is **waiting**: it is outside the order until something happens.
Beside it, a need still waits on another todo and `surfaces_on` on a day.
It is not the parked Do's `wait_on`, which revives a session that has started.
A wait is for a todo nobody is on. `update_todo` refuses one on the caller's
own todo (that is `wait_for`) and on a todo `scheduleBlock` refuses. A CHECK
refuses a wait on a closed todo. `isAwaiting` in `src/lib/awaits.ts` is the one
reading of it.

There are five kinds, and since 08:12 UTC on 30 Nov 2026 (AFK-11122) a sixth, `occurrence`:
- `install`: the board runs a release carrying a commit. The release's
  version is used, or else the server's checkout HEAD. A descendant counts,
  read by `carriesCommit` as a tier wait is, but in afk's own history
  whatever product the todo is on (AFK-8923): the bare copy of afk's `afk`
  repo on afk's remote, then `process.cwd()` for a dev server, never the
  checkouts of the product the todo is on, which hold no afk commit.
  From the `hub` delivery that carried AFK-11130's change at 02:30 UTC on 28 Nov 2026, the commit must
  be on afk's main when the wait is set, read by `install-decider.ts` in
  that bare copy brought up to main, and is stored by its full sha; one off
  main is refused with words naming what to wait on instead. A stored one
  the await sweep finds off main gets `impossible`, with why, inside
  `awaits`: the wait stays, the Waits-on line adds that it can never lift,
  and the Delivery lead's stuck walk lists it at once.
- `colima_restart`: retired with Colima (AFK-2282). No input takes a new one
  (until AFK-2282's part 5 one was refused, `COLIMA_GONE`), and a stored one is met at once, its lifted
  line saying Colima is gone. `WAIT_KINDS` marks it retired, and a parked
  Do on one sits in Blocked until the park sweep meets it.
- `check`: an ask's fixed check passes, a credential on a card
  (`runFixedCheck`). afk reads no Key Vault (AFK-4533), so every tool
  refuses a `key_vault` wait (`KEY_VAULT_REFUSAL`), and the await sweep
  reads a stored Key Vault check as unmet, quietly, until a person lifts it.
- `delivery` (AFK-1650): a delivery target of the todo's product carrying a
  commit, `{ target, repo, commit, by? }`. It is met once the target's newest
  delivered delivery runs `repo` at that commit or a descendant: the
  version itself for the target's own repo, the pin file's commit for the
  code it runs (AFK-1049), or every image commit its values name (AFK-1080).
  `readDeliveryWait` in `src/lib/delivery-wait.ts` reads it, and the tools
  check it as they write it (`checkedAwait` in `side-door.ts`): the target
  and repo the product's, the commit on main (stored as its full sha), `by`
  a todo, and not met already. `by` names whose work delivers it, on the
  line: *Waits on hub carrying afk d7b2a2e, which AFK-1384 delivers*. A
  delivery that finishes ticks the await sweep at once.
- `written`: anything no check reads. Nothing lifts it but a hand: Lift on
  the todo page (`PATCH awaits: null`) or `update_todo` with `wait: null`.
- `occurrence` (AFK-11122): since 08:12 UTC on 30 Nov 2026 (AFK-11122), an occurrence afk records, `{ occurrence, after }`, where `after`
  is the moment the wait was written and only a record after it counts.
  The occurrence is one of five, each read from the record that keeps it
  (`occurrenceAfter` in `src/lib/occurrence-wait.ts`): `serves` (a probe of
  one of the product's targets answering under a version that carries a
  repo's commit, from `place_readings` in an hour begun after the wait,
  since probes are kept by the hour, so it can lift up to an hour late), `alert` (one of the product's alert
  groups from a source of a kind, and label where given, going bad, from
  `alert_group_states.first_bad_at`), `judgement` (a delivery to a target
  finishing in a state, its judgement holding words where given, as a
  refused fence rollback does), `route` (a person's look at one of afk's
  routes in an hour begun after the wait, or served by an install started
  after it, from `route_readings`) and `export` (an export of the
  product's record of changes in Audit's decisions). The tools check its
  target, repo or alert source against the product as they write it
  (`occurrenceProblem`). On `hub` since 20:00 UTC on 30 Nov 2026 (AFK-11802's
  done-when 4) they check a route too (a manifest key), and the
  sweeps mark one whose subject has gone `impossible`, as an install off main. Nothing keeps a local sample's build, an Install
  now press or a round held for room, so no occurrence names them.

The cutover is a need on AFK-815, not a kind. A cell's restart isn't one
until cells report their boots.

`startable` is false while a todo waits, so the ready sweep skips it. Its
row's place stays, and so does its filing place. `list_todos` names waiting work apart, under
`waiting`. The await sweep (`src/lib/await-sweep.ts`, every five minutes and
once at boot) lifts what is met. It clears `awaits` only while the wait is
still the one it read, writes `await_lifted_at` and `await_lifted` (the line
saying what lifted it), and ticks the ready sweep, so a todo in its product's
order starts at once in its turn. The todo page shows *Waits on …* with
Lift, and then that line. A Start by hand takes the wait off, as it does a
day, and says it was started before the wait lifted. Closing takes it off
too.

### The ice on a todo

`iced_at` is a nullable timestamp. An open todo that carries one is **iced**:
a human has put it off, with no day to come back on (AFK-201). Like the mark
and the day above, it is not a status. `isIced` in `src/lib/icebox.ts` is the
one reading of the column beside `state`. A CHECK allows it only on an open
todo that has no day and is not on Activity.

Every surface that answers "what is next" sets an iced todo apart, the same
surfaces that set a scheduled one apart: the board's Icebox half, `list_todos`'
`iced` array, the briefing's count (inside the open figure, beside *startable*),
and the product list's open count. Icing keeps the filing place,
and takes any day off.

Four things clear it, each leaving the todo in its filing place:
- Thaw
- Start
- scheduling, which swaps the ice for the day
- closing

A todo on Activity cannot be iced, and no session tool writes the column:
icing is triage
([ADR 0024](../../adr/0024-one-rank-across-the-store-and-the-icebox-is-a-mark.md)).

### The account a todo runs on

`account_id` is a nullable account id (AFK-7264): the account a Do on the
todo, and each revive of it, runs on, outside every pool. Null is the
product's pool. It has no foreign key, so a pin whose account has gone
holds its Do rather than falling back. Only an Admin at All clients sets it,
through `PATCH /api/todos/<id>/account`, which records it in
`setting_writes` rather than in the todo's history. No session tool writes
it. `account_model` (AFK-8575), nullable text, is the Kiro model a Do on a
todo pinned to a Kiro seat runs on, as the seat names it; null runs the
model the dials give. The same route sets it and records it the same way,
and any change of the pin clears it. What the pin and its model do at a
start is in
[Claude accounts, which a client runs on](claude-accounts-which-a-client-runs-on.md).

### A todo's place in its product's order

Each product's work is ordered by hand as **Roadmap rows** (AFK-1184,
[ADR 0084](../../adr/0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md), `src/lib/order.ts`),
and each row is an **item** ([ADR 0105](../../adr/0105-the-order-holds-items-milestones-epics-and-journeys-and-a-todo-in-none-is-upkeep.md), AFK-3591):
a milestone (`milestone:`, its needs closure on its product), an epic
(`epic:`, its members on this product, wherever the epic is homed), a journey
(`journey:`, the open todos naming it on a `Journey:` line of their criteria
or their epic's, but for the journey recorder's fix todos, which are upkeep,
AFK-7101, and, since 05:47 UTC on 2 Dec 2026 (AFK-12525), a
milestone, which keeps its own row), a todo a person made an item of its own (`todo:`, while
placed or iced). ADR 0107's `exploration:<session id>` rows, from 5 Nov
2026, are gone ([ADR 0108](../../adr/0108-an-explorations-lone-todos-are-upkeep-again.md), AFK-5668), and the key names no item.
Which row an open todo starts with is derived, never stored:
the highest placed item that holds it, else one not placed yet (a milestone's,
then an epic's, then a journey's). A todo in no item is
**upkeep**, which has no row, whoever filed it: a Do's loose ends, a role's or a
pass's findings, the ops manager's work, and a lone todo a person or an
exploration filed.
Each row carries its counts (done, proof, running, ready, waiting) and a band,
*Proving* or *Waiting*, where nothing in it is running or ready: Proving only
where every open todo in it is a proof needing nothing open outside the row,
so a milestone whose needs show under an item placed above it is Waiting
(AFK-8579). Plan draws a
Proving row in its band at the foot and a Waiting row at its place, led by
what holds it (AFK-4029); Up next shows neither.

What a person did to a row is the one thing stored, in `roadmap_rows`
(`product_id`, `key`): its `position` in the hand order, `placed_at` (its
first placing) and `iced_at`, and who moved it last (AFK-1190): `moved_by`
(`person`, `product_manager`, or since AFK-3594 `exploration`), `moved_at`,
and `moved_back_why`, the product manager's why for moving it later or out of
the order, which the row shows until anyone moves it again. A row an
exploration placed also names the exploration (`moved_by_session_id`) and the
person's answer it acted on (`moved_on_answer`: a stored question's id, or
`event:<seq>` for the live card's `question_answered` event), and counts as
the person's when the product manager's move lands ahead of it. A row with no record is held, in *Not placed
yet*, and nothing in it starts. Two columns on the todo and one on the
product complete it:

- `todos.upkeep_position`: its place in its product's upkeep order. Only a
  todo in that order starts. It is cleared by closing.
- `todos.stopped_at`: a person's stop. Taking a todo off Activity (Stop on its
  Do's card, `end_session({ stop: true })` on a person's word) or a person
  reopening it (Reopen on the todo's page or the selection bar, naming them)
  stamps it, and it holds the todo out of the order until a Start or Lift the stop lifts it.
  Lift the stop (`liftTodoStop`, AFK-5674) clears it and the
  `stopped_by_person_*` columns and nothing else, only while the todo is
  open, still stopped and no hold, so its filing place, `upkeep_position`, row
  and needs stay and the sweep starts it at its place. A failed spawn's
  requeue (`requeueStart`) writes none, and neither does End it on a stuck
  Do's Inbox item (AFK-5675): it takes the todo off Activity through
  `DELETE /api/todos/[id]/activity?stop=false`, which writes as the person
  but stamps no stop, so the todo keeps its place and the sweep starts a
  fresh Do at its turn. Nor does a Do's `end_session({ stop: true })` where
  no person typed into the turn it ends (AFK-8017, `TurnRecord.person`): told
  by another session, the Do leaves the todo on Activity and parks its card,
  as the call without `stop` does, and holds it with `wait_for` where it is
  to be held. Either call in such a turn parks on the todo's open needs
  written since the card went on Activity, where it holds no wait or rest,
  and is refused where it holds none of these (AFK-7134). Where a person did type into the turn, the stop names them. Closing clears it. A session's reopen with
  `close_todo` writes none (AFK-5676, `setTodoState`'s `stop: false`): the
  todo comes back open in its filing place, and the sweep starts it at its
  place in the order where it has one; in upkeep it is unordered until the
  Delivery lead orders it, since closing cleared `upkeep_position`. Its
  reopen of a finding whose `closed_by` is `filing_floor` or `upkeep_floor`
  (`reopenHeldFinding`, AFK-4686) also puts it back in upkeep with a dated
  "Seen again by …" line. A reopen stamps `ranked_at`, so upkeep's expiry
  waits for a score newer than it (AFK-5676). Since 10:29 UTC on 30 Nov 2026 (AFK-12212), `close_todo`'s reopen of a todo already open
  writes no state at all, so its stop, incident mark, `ranked_at` and place
  on Activity stay as they were, and `seen` given there, or on a plain
  reopen, appends the same dated "Seen again by …" line without the upkeep
  clause, through `appendTodoBody`; `seen` without `reopen: true` is refused.
- `products.upkeep_share`: upkeep's percent of the line, 25 by default.

The order todos start in is derived at every read (`order-read.ts`):
incidents first, then the placed rows' todos in row order, each row's oldest
filed first, with upkeep's ordered todos interleaved at its share. Left out: work
on Activity, stopped, iced, scheduled, waiting, or a hold. Every member of an
epic is in the epic's row, whoever filed it, so a todo filed into a placed
epic starts at its place without being placed (AFK-1316). An epic is
delivered only when everything in it is done: one whose open work all waits
keeps its place and reads *Waiting*, and its work starts there when the wait
lifts; one whose members are all closed has no row, but its placement stays,
so a todo filed into it later comes back at that place.

`readOrders()` reads every live product's order whole, and takes no list of
products (AFK-1814): read for a few, a need placed on another product would
read as waiting, and a cell's schedule would leave out the cell's other
products. Reads that only draw the order read it through `sharedOrders()`
(AFK-1814, AFK-2752): `readOrders()` held under the read memo with a 10 s
bucket (`ORDERS_KEEP_MS`), so one reading serves the Roadmap's rows, the epic and session details panes
(`todoPlacingFor` reads it when it is handed none) and the Inbox's credential
items. The Roadmap's rows at a product's own pace are kept off the request
path with the orders they were worked out from (`plan-kept.ts`, AFK-1832),
and a todo's journey reads where it stands in the order from those orders
(`keptOrders`), so its line and its projected start read one reading. Activity's
Up next, the pace popover and Plan's milestones read the orders with the cells'
schedule as last worked out from them (`schedule-kept.ts`, AFK-5094), and wait for
neither once one is kept (since 08:12 UTC on 30 Nov 2026 (AFK-11787), bar a look a minute or more after a reading with a failed cell settled, which waits up to 3 s for the refresh); Up next then reads the rows of the todos it shows afresh,
and leaves out any todo no longer in line (`inLine`). A new reading is worked out once a
table it read is written, or once the bucket ends. Each reading carries its
instant (`Orders.at`), and the cells' schedule (`cellSchedules`) is worked
out at it, so the shared reading's schedule is remembered once too, under
that reading's own key. The ready sweep, Place's POST and every other read
that decides call `readOrders()` afresh, since the memo sees only its own
process's writes.

A person writes it on Plan (AFK-3592; the Roadmap page before it, AFK-1185)
through `/api/products/[id]/plan`, which moves one row by its key: placed at the end
or just ahead of a placed row, taken back to *Not placed yet*, iced or thawed,
or upkeep's share set; a key the order doesn't hold now is refused. It is also
written through `/api/todos/[id]/place` (Place, Ice the item, Thaw the item, and
DELETE to take a row out), from a todo's pane. Both answer with the write and a fresh read, and
start the ready sweep without waiting for it (AFK-1597): the live channel
says when it starts something. Plan moves the rows at once
(`projectMove` in `plan-move.ts`), reading *Moving…* with the chart faded
and every move locked, until the answer replaces the page or a refusal puts
it back with a line saying so. The product manager writes it with `place_epic`
(`placeEpic` in `place.ts`, AFK-1190): an epic's row, placed or moved,
its members' needs' rows just ahead, and a why on any move back. Since
AFK-10210 it also places a lone todo an exploration filed, in no epic or
milestone, as an item of its own (`placeLoneTodo`; on Dev Squad's hub from the `hub` delivery that carried AFK-10210 at 22:33 UTC on 25 Nov 2026), since where the product
manager is on an exploration places nothing; any other lone todo stays a
person's to place.

Since AFK-3594 an item is placed at a spot (`placeItem` in `place.ts`, which
shares `placeWithNeeds` with `placeEpic`): *top*, *end*, *after* another
placed item, or *into a milestone*, which places nothing and makes the item's
open todos the milestone's needs, added by whoever placed it. A person does it
with Place on a todo's or an epic's pane, a menu of those four
(`PlaceMenu.tsx`), through `/api/products/[id]/place`, whose GET is what the
menu offers (the placed items in order, the open milestones, and the item a
press places where it is an epic or milestone of this product's order, each
epic homed where the reader can't see named as Plan names it,
`placeMenuItemFor` in `ref-sight.ts`) and whose POST is the press; a need loop
*Into a milestone* would close is refused as a placing, 409. On a todo the item is the one that holds it (`itemKeyOfTodo` in
`order.ts`): a milestone's own row, an epic member's epic, else the todo as an
item of its own. An exploration does it with `place_item`, where the product manager of its
product is off (AFK-10210, from the `hub` delivery that carried it to Dev Squad's hub at 22:33 UTC on 25 Nov 2026), only on a person's answer to its placing question, named by the answer's `answerId`
(`personAnswerRefusal`), and reads the order with `read_plan`. Place's glyph
on an epic's yield rows still puts the todo's row at the end
of the order with the rows of the needs the request names just ahead, and is
refused when those differ from the closure the server computes; from the `hub`
delivery that carries AFK-12885's change, a need that takes a decision is left
and named `waiting` (ADR 0084). From the
`hub` delivery that carried AFK-10663's change at 22:24 UTC on 26 Nov 2026, parked means its Do is parked
where Activity would put its card in Needs you (`parkedColumn` in
`standing.ts`), so a Do waiting on its own Verify or landing, a clock, or an
answer another session gives is not; until then any parked Do whose wait was
not over was. Some writes add something that can leave a
todo in the order with an open need outside it: a need added, an epic joined,
an incident marked, or a held row dragged in on Plan. Each one brings
those needs in as Place would and refuses nothing (`bringNeedsAlong` in
`place.ts`, AFK-1375, [ADR 0084](../../adr/0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md)).
A need that takes a decision is left, and the todo reads stalled on it. A
person's write is recorded as `person`, the product manager's as
`product_manager`, and any other session's as no mover (`moved_by` null),
on its own product only. Whether a queued todo is **stalled** is
read at every read, in `src/lib/ready.ts`. `todos.ready_at`, the retired Ready
mark ([ADR 0029](../../adr/0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md)), was dropped by
migration 71 (AFK-794).

### The incident mark on a todo

`incident` is the filer's one line on what is live and broken now, and
`incident_at` says when it was marked. The two are null together (AFK-1181).
An incident is the line itself, a product's production, or a CRITICAL finding
the Security lead judges real. Sessions mark one with `add_todo` or
`update_todo` (`incident`, null to clear), and the todo PATCH takes it too.
An incident line is one line, on an open todo. Rewording keeps `incident_at`.

While an open incident is off Activity, the ready sweep starts it ahead of
everything placed, oldest mark first, whether or not its row is placed, and
without the readiness check. The caps and every other hold still apply
([ADR 0029](../../adr/0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md), *Incidents go first*).
Starting leaves the mark. A person's Stop and a reopen clear it, since both
hand the todo back to a person. Closing keeps it as the record.

Each sweep starts incident work ahead of the rest (AFK-3995): due rests on
incidents, then queued Verifies on incidents, then new incident Dos, each
oldest mark first, and only then other Verifies, other due rests and new
work, every start through the same admission holds. A Do whose own change
Verify just passed or sent it back is handed to its cell at once, outside the
queue depth, in its verdict class (AFK-6072).

**Why an incident waits** is stamped on it by the sweep (AFK-3995):
`incident_wait` (the line), `incident_wait_kind` (the reason's kind) and
`incident_wait_since`. Each tick, every open incident off Activity that did
not start gets one: an admission hold's own line (a hub cell's without its
"N ahead", so a moving count writes nothing), its standing's words where it
is outside the order (stopped, iced, scheduled, an ask or trust change,
awaiting, its needs), a failed start's failure and next try, the spend
ceiling, a session live on it, or the kill switch, stamped before `sweep`
returns (`incident-wait.ts`). `stampIncidentWait` writes only where the line
or kind differs, and resets `since` only where the kind does; each write logs
one `ready-sweep` line naming the ref. `clearIncidentWaits` clears the three
once the incident is on Activity, unmarked or closed. `read_todo` shows the
stamp on an open incident as `waits` (line and since), and on any open todo
a person's stop as `stopped` (at, by) and a failed start's backoff as
`startBackoff` (why, failures, nextTryAt).

### The milestone mark on a todo

`milestone_at` is a nullable timestamp, when the todo was marked (AFK-2676,
AFK-3599). Set, the todo is a **milestone**: a todo for a final act, whose
needs are what must close first. Like the marks above, it is not a status.
Every read of the mark reads it (`isMilestone` in `order.ts`, the list row's
`milestoneAt`). Until AFK-3599 the mark was `milestone_position`, a nullable
real. Since AFK-3599's second landing nothing reads or writes it: the answer
no longer carries `milestonePosition`, and the Plan route's
`{ milestone, before }` move (the old strip's) is gone, so such a body is
refused 400. AFK-3599's third landing,
step 20261101182252 (contracts from 20261030142006), then dropped
`milestone_position`, `idx_todos_milestone` and the trigger
`todos_milestone_at_follows` with its function, so `milestone_at` is the only
mark. A milestone is an item of the order, a row of its own
(`milestone:<id>`) and no epic's member ([ADR 0105](../../adr/0105-the-order-holds-items-milestones-epics-and-journeys-and-a-todo-in-none-is-upkeep.md)). It
holds every open todo down its needs graph on its product, from whatever
epic, journey or upkeep it is in, deepest need first and the milestone last
(`milestoneClosures` in `order.ts`), and those start with it where it is
placed above the item that would otherwise hold them. A need two milestones
share goes with the higher. A todo a person iced, stopped or scheduled, or
one whose own epic or row they iced, is left out, with what only it reaches;
an iced milestone holds nothing. Until AFK-3591 the milestones were a lane of
their own ahead of every row, in `milestone_position` order (AFK-2903).

It is written in these ways:
- a person sets or clears it with *Make it a milestone* / *Not a milestone* in
  the todo's ⋯ menu, through the todo PATCH (`milestone: true | false`);
- sessions write it with `add_todo` and `update_todo` (`milestone`), and
  `read_todo` says `milestone: true`.

Marking stamps `milestone_at` alone (`setMilestone` in `store/roadmap.ts`),
and gives the milestone no row: a newly marked milestone waits in *Not placed yet* until someone
places it. Clearing the mark deletes its row. Closing keeps the mark, and the
row's position stays, so a reopened milestone comes back in its place.

The Roadmap draws a milestone as a row, with the Flag. Until AFK-3591 it drew
the product's open milestones as a **Milestones strip** above its rows,
which a person dragged; the strip, its drag and the payload's milestones are
gone, and so, since AFK-3828, are the empty `milestones` and `milestoneCount`
the Roadmap's route kept for a tab on the build before. A milestone's page reads its line from
`GET …/plan?milestones`, its milestones oldest filed first. Each line reads the milestone's whole needs closure as edges
(`closureEdges` in `store/needs.ts`, one statement), which, unlike
`needsClosure`, goes on through closed needs: a done need's own needs are
counted too, but nothing below a won't-do. Since AFK-2905 the line says what's
left and how that moved, worked out once per milestone for every tab
(`standingOf` in `src/lib/milestone-eta.ts`, run inside `keptMilestones`):
- **What counts.** Every todo in the closure, on any product, but Ops policy
  amendments and asks (`hold`), which are counted apart. A won't-do stays
  *left* until a person cuts its edge, and is never a close. A need already
  done when it joined never joined.
- **When a need joined** is the earliest moment a whole path down to it stood:
  the earliest over its paths of the latest `todo_needs.added_at` on each
  (AFK-2904), never `created_at`, which a park re-dates. A removed need leaves
  no record, so it is gone from the past too.
- **What's left**, beside a sparkline of what was left at the end of each of
  the last seven board days (`board-calendar.ts`), yesterday's last.
- **The movement line:** *Up from* or *Down from N a week ago*, a week ago
  being the first bar's day end, or *when it became a milestone* (the earliest
  `added_at` of its own edges) where that is later; what closed and joined
  since, so N + joined − closed is what's left; then how many are on Activity
  (*in flight*), and what waits on you: the user's stored questions held by a
  todo in the closure, its open asks (linking to the Inbox), and needs a
  person iced.
- **The date** (AFK-3146, `milestone-date.ts`): when the cells' schedule
  (`projection.ts`) finishes the milestone todo itself, at the pace shown or
  tried, said as a day and time in the reader's zone (*Thu 29 Oct, 15:00*).
  It moves with the pace's what-if as the bars do. `keptMilestones` keeps
  each milestone's open needs, deepest first (`walkOf`), with why the
  schedule would leave one out (`outWords`: stopped, iced, waiting until a
  day or on something, or awaiting its readiness check), whether it is in
  its product's order, and whether it waits on you; `datedMilestones` reads
  the date off a schedule.
  - **Counts on you for**, in peach, names the first need in the walk that
    waits on you, as the movement line counts it (an open ask, or a stored
    question card), and how many more.
  - **No date yet** where the schedule never reaches it, naming the first
    need that is the cause: one the schedule gives no date, none of whose
    own open needs explains that, which something of its own keeps out or
    which is in no order, with why, and how many more such causes. A need on
    another product says *is on X, outside this schedule*. Where the
    milestone's own standing leaves it out it says that of itself, and where
    every such need is in an order the schedule never finishes (a cell that
    runs nothing) that it *is past where the schedule reaches*. With no pace
    there is no date (*no pace yet*). A cause on a product the reader can't
    see is *a todo on another product*, and its reason a word that carries
    nothing of it (*is waiting*, *is iced*, *is outside this schedule*).
  - AFK-2905's replay ETA is retired, and since AFK-3251 a line carries no
    `eta` or `fortnight`: `date` is its only date.
- *Next*: the first todo of the milestone's own row the sweep could start
  (skipping blocked, waiting and backing-off todos), the milestone itself
  last; else the closure's first in line in another product's start order,
  named. A next todo on a product the reader can't see is said without its
  ref.

A milestone's own page shows **Where it stands** under its milestone line
(`WhereItStands.tsx`, from `GET …/plan?milestones&standing=<ref>`, the same
kept read, dated at the product's own pace): what's left with its sparkline,
the date, and a sentence saying what it is (*That is when the schedule
finishes it at $1,700 a day, this product's pace*, or *last week's rate*
where nobody chose one; *The schedule never reaches it at … : the cause*;
*There's no pace yet …*), *Joined this week* (or *since it became a milestone*), newest
first, each with its state and who added it (`added_by_*`), five before *Show
N more*, and the amendments and asks counted apart behind *Show them*. Every
figure counts todos the reader can't see; a row on a product they can't see
shows no ref or title, and an adder session there isn't named
(`standingAsSeen`). `scripts/milestones-scale.mts` reads the strip and a page
cold at N, 2N and 3N milestones on a tier and removes its rows.

Up next shows a milestone's todos where the sweep starts them, each card
naming the milestone as the item it starts with; a todo's trail reads *With
milestone X · starts …*; and a milestone's own page says *Milestone, a row of
the Roadmap*.

`keptMilestones` works the milestones out once for every reader and every pace,
with everything in sight, and the read memo keeps it until a table it read is
written (`rememberedMilestones`, AFK-2752). `GET …/plan?milestones` then dates it
off the cells' schedule and cuts it to what each reader may see
(`datedMilestones`), by a product id the answer keeps and never sends.
`?milestones` alone, a `readRoute`, is what a milestone's page reads, and a
tab already holding its answer gets a 304. The questions are read only for
the closures' own todos (`openDeferredQuestionsForTodos`), through
`storedCards`.

### The needs between todos

A todo can **need** another todo done before it is started (AFK-170). The edge
is a row in `todo_needs` — `todo_id` needs `needs_todo_id` — and it is the one
kind of edge there is: no *relates to*, no *blocks*, no parent. *Needed by* is
the same row read from the other end. Each edge records who added it and
when (AFK-2904): `added_at` and the session (`added_by_session_id`) or the
person (`added_by_person_id`, `added_by_person_name`), written once when the
edge is made and kept by every later write, a Do's park included, which moves
only `created_at`. So `added_at`, never `created_at`, is when a need joined.
Edges cross products, since refs are
global; a todo needing itself is refused by a CHECK, and a loop of any length by
the store on write (`src/lib/store/needs.ts`). A loop that runs through a
parked Do's wait is refused too (AFK-2305): `store/loops.ts` walks needs,
parked Dos' unmet `todo` and `session` waits, and every open todo whose live
condition is a delivery wait on a held target, as one graph. That condition is
`conditionOf`'s pick, read as SQL (`liveConditionSql` in `live-condition.ts`,
AFK-2611): a parked Do's unmet wait of a shared kind, else the todo's await.
So a delivery await is an edge as a parked Do's delivery wait is, dated by
`await_set_at`. Every need write reads the graph (`loopsBack`), and so do
`wait_for` for a `delivery` wait and `update_todo` for a delivery
await (`waitLoopProblem`). The refusal names the loop
edge by edge, but only the todos its writer can see (AFK-2320). Each other
todo on the path is said as "a todo on a product you can't see", and a run of
them once, with nothing of what each waits on (`loopFor` in `loop-sight.ts`,
said by `loopLine`). A person is cut by their sight on the needs route, and a
session by its reach on `update_todo`, `wait_for` and the ops manager's ask
needs. A loop standing anyway is listed once by the Delivery lead's stuck
check as a `loop`, cut by the reach of its newest todo's filer, narrowed to
what that todo's product reaches. Where that filer can't be woken
(`deadSessionWhy`, the test the Delivery lead's `judge` is read by), the
Delivery lead judges the loop itself, so it is cut by that product's reach
alone (AFK-2330).

Like the mark and the day above, it is not a status. Nothing is stored on
either todo, and whether a need is **met** is read off the todo it names at
every read — `isMet` in `src/lib/needs.ts` — and only `done` meets it. A need
closed as won't do stays unmet until a human cuts the edge or rescopes. The
platform never removes an edge, and a need landing writes nothing: no push, no
change of place.

An open todo with an unmet need keeps its filing place and its place in Open, and it is
**held back from Start**: the server refuses a Do on it unless the request says
`despiteNeeds`, which is what Start anyway sends
([ADR 0019](../../adr/0019-a-todo-can-need-another-and-start-is-held-back-until-it-is-done.md)). Since 08:12 UTC on 30 Nov 2026 (AFK-11146), a press that reads Revive (`revive: true`) is not held either: it resumes the todo's newest Do, and is refused on unmet needs only where that Do can't be resumed after all.

### A todo's history

Every change to a todo's tracked fields is kept, one entry per change, in
`todo_history` (AFK-3142). How the store writes it is in
[A todo's history: the store's triggers](../postgres-store/where-it-is-the-connection-and-the-schema/a-todos-history-the-stores-triggers.md).
No writer overwrites without a record: a close that clears a schedule, a
reopen, a need cut and an edited body each leave an entry with the value
before and after.

- **Tracked:**
  - title, body and done-when (`acceptance`), each kept whole;
  - `state` with `outcome`, so every close and every reopen, each with
    `closed_by` and the person;
  - the day (`surfaces_on`), the waits (`awaits` and a Do's `wait_on`), and
    ice (`iced_at`);
  - stops and their lifting (`stopped_at`, AFK-5677): a stop is null to
    `{ at, person }`, a lift `{ at, person }` to null, where `person` is
    the one the stop names (`stopped_by_person_*`) or null. Who acted is the
    entry's own: the person who took it off Activity, reopened it, started
    it or lifted the stop, or a Do's session for its
    `end_session({ stop: true })`. A close that clears a stop is a lift
    too. Stops made before the step have no entry;
  - needs, added and cut, as entries on the needing todo;
  - the epic, the incident line, the milestone mark (`milestone_at`) and the
    owner;
  - moves in the order: `upkeep_position`, and the todo's own Roadmap row
    (`todo:<id>`) or its milestone's (`milestone:<id>`) placed, moved, iced or
    taken out. Each move says what the todo now sits before. An epic's or a
    journey's row belongs to no one todo, so its moves aren't on its members.
- **Not tracked:**
  - kind and size, since the reader can run again;
  - rests, since the sessions' record holds them;
  - the platform's stamps: readiness, start failures, Activity and park.
- **The filing:** a todo's history begins with a `filed` entry. It carries
  what the todo was filed with: title, body, needs, schedule, wait, epic,
  incident, milestone mark, done-when and owner. `add_todo` and a drafted todo
  write all of those in one store transaction, so they fold into that one
  entry.
- **A recovered filing** (AFK-3143): a todo filed before the log began gets
  its `filed` entry from the `add_todo` call its filer made, by a sweep after
  boot (`src/lib/todo-filing-backfill.ts`). The entry keeps the call's own
  inputs under the call's own names, and only those it gave: `title`, `body`,
  `needs` (refs as typed), `surfaces_on`, `wait` (as typed), `epic` (the ref
  as typed), `incident` and `milestone` (a boolean). It doesn't map them onto
  the log's names (`awaits`, `epic_id`, `milestone_at`). Beside them,
  `recovered: { session, seq, tool_use_id }` names the event the call is in,
  which is how a reader tells it from a filing the log wrote. It is dated at
  the call and by the filer's session. Later edits are not replayed. A todo
  holds at most one filing, and its filing reads first in its history
  whatever its id. A todo whose call can't be recovered has no filing entry,
  and the sweep counts why (*The filing backfill* in
  [A todo's history: the store's triggers](../postgres-store/where-it-is-the-connection-and-the-schema/a-todos-history-the-stores-triggers.md)).
- **Who:** each entry names a session, a person (by id and name), or afk itself
  (`platform`). An entry reads **unattributed** where the write named nobody:
  the release before writing during a roll, or a machine such as an
  environment's driver. Who acted is never guessed. Every store writer of a
  tracked field takes a `TodoActor` first (`BY_PLATFORM`, `bySession` or
  `byPersonIf` in `src/lib/domain/todos.ts`), and a person comes only from `actorOf`
  and `actorFrom`.
- **Reading it:**
  - `read_todo` takes an optional `history`. `{ page }` gives 20 entries a page,
    newest first, with `more` where an older page follows.
  - A text field's change comes as a line diff, cut past 4,000 characters, and
    any other field as before and after.
  - `{ at: <entry id> }` adds `asAt`, the title, body and done-when as they
    stood once that entry was written.
  - The answer is redacted with the transcripts' rules as they read now.
  - From the `hub` delivery that carried AFK-10236's change at 12:12 UTC on 26 Nov 2026, `list_todos` with
    a window (`closed_since` or `filed_since`) reads each row's filing for
    `inEpicWhenFiled` (`filedEpicsOf` in `src/lib/store/todo-history.ts`): the
    epic's ref from the log's
    `epic_id`, or a recovered filing's `epic` as typed, `false` for none, and
    nothing where the todo has no filing entry.
  - `query_history` reads `todo_history` as it reads `todos`: a scoped role sees
    only the entries of todos in its reach.
- **Secrets:** a secret pasted into a todo and later removed stays in the
  history, and reads back redacted. The remedy is to rotate it; the log is never
  purged. It is kept for as long as its todo is, and the record's retention
  doesn't prune it.
