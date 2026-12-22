<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The fields on a todo, part 2: incident and milestone marks, needs and history" (b0aba16b-e102-40f3-b464-28e40dcfcab5); change it there. -->

# The fields on a todo, part 2: incident and milestone marks, needs and history

Part 2 of [The fields on a todo](the-fields-on-a-todo-filing-place-the-mark-rest-day-waits-ice-account-and-order.md), which holds a todo's filing
place, the one mark, the rest, the day, what a todo waits on, the ice, the
account it runs on and where it sits in the product's order. This part holds the
incident and milestone marks, the needs between todos and a todo's history.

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
`startBackoff` (why, failures, nextTryAt). From the `hub` delivery that
carried AFK-14634's change at 10:47 UTC on 22 Dec 2026, the stamp stays whole in the store, and each
reader of a `needs` stamp, `read_todo`'s `waits` and Plan's Incidents band,
says a need on a product the reader can't see as "a todo on a product you
can't see" (`incidentWaitFor` in `ref-sight.ts`), as it says one that no
need row it holds names.

### The milestone mark on a todo

`milestone_at` is a nullable timestamp, when the todo was marked (AFK-2676,
AFK-3599). Set, the todo is a **milestone**: a todo for a final act, whose
needs are what must close first. Like the incident mark above and the marks
in [part 1](the-fields-on-a-todo-filing-place-the-mark-rest-day-waits-ice-account-and-order.md), it is not a status.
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
  being the first bar's day end, or *when it became a milestone* where that
  is later. From the `hub` delivery that carried AFK-13313's change at 18:33 UTC on 8 Dec 2026, that
  moment is the milestone mark (`milestoneAt`, written once at marking,
  passed to `standingOf` as `markedAt`), else the earliest `added_at` of its
  own edges, and with neither the line reads from a week ago with no such
  clause; before that delivery it was the earliest `added_at` of its own
  edges, else now, so a milestone with no needs read *earlier today*. From
  that delivery a level line says the day without its *on* (*Level at 0
  since Friday, when it became a milestone*). Then what closed and joined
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

From the `hub` delivery that carried AFK-13313's change at 18:33 UTC on 8 Dec 2026, a milestone's
line under its title, on its page and in its pane, says where its row
stands, from `row` on each line of `GET …/plan?milestones` (`milestoneRow`
in `milestones.ts`, over Plan's own `waitingForWork`): *Milestone in the
Plan* while it is placed, *Milestone, not placed yet in the Plan* or
*Milestone, iced in the Plan*, each with Plan linked, and *Milestone waiting
for work*, with no link, where the product manager is on and it never held
a need, as Plan's page leaves it out. Before that delivery the line read
*Milestone in the Plan* whatever its row.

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
milestone X · starts …*; and from the `hub` delivery that carried AFK-13313's change at 18:33 UTC on 8 Dec 2026 a milestone's own
page says where its row stands (`MilestoneRowLine` in `TodoDetail.tsx`):
*Milestone in the Plan*, *Milestone, not placed yet in the Plan*, *Milestone,
iced in the Plan*, or *Milestone waiting for work* where Plan's page keeps it
off (`waitingForWork` in `order.ts`).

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

Like the mark and the day in [part 1](the-fields-on-a-todo-filing-place-the-mark-rest-day-waits-ice-account-and-order.md), it is not a status. Nothing
is stored on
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
