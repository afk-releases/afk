<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Readiness, epics and acceptance criteria" (232c2b01-11ba-47ca-8880-450e34ce8bbf); change it there. -->

# Readiness, epics and acceptance criteria

### The readiness check

On a product that holds a sitting and has an ops manager (`checksReadiness`
in `src/lib/readiness.ts`), a todo's needs from outside a session are
predicted before its Do starts (AFK-527). Three nullable stamps hold it
(migration 74):
- `readiness_checked_at`, the ops manager's `record_readiness`. Until it is
  set, the ready sweep does not count a todo in the order as a candidate
  (`awaitingReadiness`). A hand Start is never gated.
- `readiness_asked_at`, the product manager's `check_readiness` as it
  prepares *What to place next* (AFK-1952; at assembly's closing note
  before then), for the open todos of the epics it lists as ready, and the
  sweep's own
  stamp on whatever enters the order unchecked (AFK-1184).
- `readiness_woken_at`, when the platform last sent the ask.

Each ready-sweep tick (`askForReadiness`) sends the ops manager every check
that is due. It goes as a message if the ops manager is live, otherwise as
an unattended wake, and again after `READINESS_RETRY_MS` (three hours) for
anything still unchecked, in the words of `READINESS_CHECK_WAKE_TASK`; from
the `hub` delivery that carried AFK-10228's change at 16:58 UTC on 27 Nov 2026, in those of
`READINESS_CHECK_CLICK_OPS_TASK` while the Click ops switch is on and lists
a platform, as `readinessCheckWakeTask` reads it when the ask is sent, and from the `hub` delivery that carried AFK-11818's change at 20:00 UTC on 30 Nov 2026, while declared platforms are on too, in a task it builds for the product, naming the platforms declared for it ([A click op's declared platforms](../sessions/lifecycle/a-click-ops-declared-platforms.md), *What the briefs say of them*). A refused
wake stamps nothing. The ops manager reads the todos with `read_readiness`,
files what they need with `file_ask` / `file_trust`, and then calls
`record_readiness`, which stamps the check and appends a dated *Readiness
checked* line to each body. Where a deck is still being prepared,
`record_readiness` also tells the live product manager preparing it. No slide
carries a still-being-checked line since AFK-1955 retired the information
slide, and any ask or amendment is already in the user's Inbox, never on the
deck. `read_deck`'s `readinessPending`
names what is still unchecked.

**Deferring a check** (AFK-1677, migration 92). Sometimes a todo's needs can't be filed until one of its needs delivers. An example is a trust about a credential whose host that need hasn't chosen yet. For such a todo the ops manager calls `defer_readiness` with the todo and that need, instead of `record_readiness`. This writes a `readiness_deferrals` row (todo, `until_todo_id`, note), appends a *Readiness deferred* line to the body, and clears `readiness_woken_at`. While `until` is open and still one of the todo's `todo_needs`, `listReadinessPending` leaves the todo out. So it is in neither `read_readiness`'s `todos` (it shows under `deferred`) nor `askForReadiness`'s asks. It stays unchecked, so the sweep starts nothing. The row lifts in three ways: `until` closes, done or won't do; the edge is cut; or the todo's own or its epic's criteria are rewritten, which deletes the row. Then the todo is pending again and due at the next tick. `record_readiness` deletes the row. A blanket rule, such as skipping every todo with an open need, was rejected: it would delay asks and trusts that can be filed alongside the need.

**Waiting for criteria** (AFK-10210, on Dev Squad's hub from the `hub` delivery that carried it at 22:33 UTC on 25 Nov 2026). An exploration's todo goes without criteria until afk hands it to the product manager (below), and one filed into an epic already placed is in the order at once. So `listReadinessPending` also leaves out a todo filed by an exploration (`creator_session_id` an exploration's, job `explore`, by `explorationSql` in `store/sessions.ts`, which a codebase or UX pass doesn't meet) while no criteria cover it, on it or on its epic. Like a deferred todo, it is then in neither `read_readiness`'s `todos` nor `askForReadiness`'s asks, and stays unchecked, so the sweep starts nothing. Once `set_acceptance` writes criteria on it or its epic, it is pending again, and asked at the next tick.

Where `checksReadiness` is false, as on a product with only the ops manager
on, nothing waits for the check: `read_readiness` lists no todos and says
why, and `record_readiness` refuses, so no body gains a line implying a gate
(AFK-921).

Rewriting a todo's acceptance clears its stamp, and so does rewriting the
acceptance of an epic it reads its criteria from. When the migration ran,
open work that was already Ready or on Activity was stamped checked.

### The epic a todo is in

`todos.epic_id` is nullable: the one **epic** this todo is a member of, or
none (AFK-205). An epic is a deliverable and the label it is ordered by
([ADR 0089](../../adr/0089-an-exploration-owns-what-it-drew-and-an-epic-is-an-ordering-label.md)): it owns no documents
or designs, its body is notes for people that no Do is handed, and its plans
are its filers', which `read_todo` names under `drawnBy`. An epic is a row in
`epics`: a title, a label (the pill's words, or null when the pill reads the
ref), a body, and a **home product**,
which minted its ref and whose Todos page the ref opens (`?epic=`). Members
may sit on any product, so a product's payload carries the epics homed on it
plus those homed elsewhere with a member on it. `creator_session_id` on the
epic is provenance and nothing else. It was briefly who the review sweep woke
when the epic's last member closed (AFK-289); since AFK-305 that sweep is keyed
on whoever filed each todo, and since AFK-1319 on the whole of what that
session filed, so nothing reads this column to decide anything
([ADR 0036](../../adr/0036-an-epics-last-member-closing-wakes-the-session-that-drew-it.md)). It is unbound, as a
todo's is, and it routes nothing: a Do's questions go to the session that filed
*its todo*.

Membership is not origin. A todo's `creator_session_id` still says which
session filed it, and that still routes a Do's questions
([ADR 0022](../../adr/0022-a-dos-questions-go-to-the-session-that-filed-its-todo-first.md)). The epic is a second,
separate fact, written only through `setTodoEpic`, and it leaves the todo's
`updated_at` alone. Only an exploration or the product manager puts a todo into an epic, through
`add_todo`'s and `update_todo`'s `epic` (AFK-2929,
[ADR 0099](../../adr/0099-only-an-exploration-or-the-product-manager-puts-a-todo-into-an-epic-and-found-work-goes-to-upkeep.md)): a Do, another role, a
pass and the HTTP door are refused, so found work goes to upkeep. Any session
may take a todo out (`epic: null`). Only an exploration or the product
manager makes an epic (`create_epic`), and an exploration names one
(`update_epic`; AFK-207). An exploration makes none homed on a product whose
product manager is on: `create_epic` refuses it there, and an exploration on
such a product isn't served the tool (AFK-10210, from the `hub` delivery that carried it to Dev Squad's hub at 22:33 UTC on 25 Nov 2026), since that product manager
groups what explorations file. The found work Dos and roles filed into epics
before AFK-2929 was offered once to each epic's creator, which kept what it
claimed with `claim_found_work`. The offer is the epic's `claim_*` columns: what was offered, when its creator was told, how it settled and what it kept. The epic pane edits an epic's words
through `PATCH /api/epics/[id]`. Deleting an epic leaves its members ungrouped.

Like the marks above, it has no status. An epic is open while any member is.
Its progress (`EpicProgress`: members, open, done counting every closed
member, in flight) is counted at every read. Its **colour** (`epics.colour`,
AFK-617, [ADR 0053](../../adr/0053-an-epics-colour-is-assigned-once-and-stored-not-derived-from-its-ref.md)) is stored: it
is one of twelve names, picked once at creation by `pickEpicColour` from what
the live epics already wear, and changed only when a person recolours it
through `PATCH /api/epics/[id]`. No session tool takes one. Nothing deletes
an epic yet ([ADR 0025](../../adr/0025-epics-group-todos-and-take-a-ref-from-the-shared-counter.md)).

Nothing is stored on an epic about its lifecycle. AFK-289 briefly stored
`epics.reviewed_at`, saying when the review sweep last woke its creator;
AFK-305 dropped the column, because what is reviewed is the todos one session
filed rather than the epic itself, and one stamp per epic cannot hold that.
The stamp is a `work_reviews` row per session, which is due once every todo
it filed is closed, whatever epics they sit in (AFK-1319,
[ADR 0036](../../adr/0036-an-epics-last-member-closing-wakes-the-session-that-drew-it.md)). From AFK-241 to
AFK-256 an epic carried
`epics.running_at`, set by Start epic, and the sweep started its members;
migration 24 dropped it. Now an epic is a Roadmap row on each product that
holds a member ([ADR 0084](../../adr/0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md)): the
epic pane's header places it, with the needs outside the epic named under
its caret, and a member filed into a placed epic is in the order with it,
unless a later exploration filed it, which holds it apart until placed.

**The milestone an epic is in.** From the `hub` delivery that carried
AFK-12521's change at 09:06 UTC on 1 Dec 2026, `epics.milestone_id` names the one milestone an epic was
put into, by the milestone's todo id: Plan's *Into a milestone*, an
exploration's `place_item` and the product manager's `place_epic` with
`into` all write it (`setEpicMilestone`, from `placeItem` in `place.ts`). An
epic is in one milestone at most, so putting it into another moves the
record, and the needs the first put added stay. An epic whose open todos a
milestone already holds has no row of its own, and `placeItem` reads its
open todos on the product as its row, so it can still go into another
milestone. Nothing clears the column. From then on `setTodoEpic` makes an
open todo that joins the epic, by a filing or a move, a need of that
milestone, added by whoever wrote the join, where the milestone is open and
on the todo's product (`addNeedsWhereNoLoop` in `store/needs.ts`). A need
that would close a loop is left out and the join stands, and a todo that
leaves the epic keeps the need. A join that races an *Into a milestone* can
miss the need, since the join's write and the Into's share no transaction
(AFK-12600, held below upkeep's floor since 1 Dec 2026), and the need is
then added by hand.

### The acceptance criteria on a todo and an epic

`acceptance` is a nullable text column on both `todos` and `epics` (AFK-375):
what done looks like, in the product manager's own words — its contract with
implementers, not a document for the user's review. Like the marks above it
is not a status: it gates nothing, and a todo carrying none can still be
readied and closed as any other, the same as before this column existed. A session
writes it only through `set_acceptance`, which reaches only its own product's
todos and epics. afk itself writes the criteria of the fix todos it files: the
journey recorder's (`journey-fix-todos.ts`, AFK-7101) and the still taker's
(`still-take.ts`, AFK-5043), and from the `hub` delivery that carried
AFK-5443's change at 22:24 UTC on 26 Nov 2026 the stills sweep writes them on an older open fix todo of a
failed still that has none ([Stills](stills-a-todos-screenshot-taken-before-it-lands-and-accepted-in-the-inbox.md)). From the `hub` delivery that carried AFK-14943's change at 00:48 UTC on 24 Dec 2026, the artefact check (`artefact-redrafts.ts`) writes them on each redraft todo it files too.
The product manager holds it, gated exactly as `place_epic`
is (`job === "product_manager"`, and the product's `rolesOn`). Where the
product manager is off, a product exploration (job `explore`, on no todo)
holds it instead, through the `exploration-acceptance` grant (AFK-3634), with
the same checks. Dos, passes and other roles never do.

A member of an epic with none of its own is given the epic's, so one write on
the epic covers every todo in it that has not been given its own:
`read_todo` returns `acceptance` either way, saying `acceptanceFrom: "epic"`
when it fell back so a reader never mistakes one for the other. The todo
detail and the epic pane show it read-only beneath the body. A Do reads it as
what its todo closes against, on a product with the role on
([ADR 0041](../../adr/0041-filing-and-readying-move-to-the-product-manager-on-a-role-product.md)'s `roleProductClause`);
a question about it carries the `product` kind.

### The hand-on: an exploration's work, to the product manager

Where the product manager is on, an exploration still files the work it
settled with a person, and afk hands it to the product manager to finish
(AFK-10210, `src/lib/hand-on-sweep.ts`, a clock every minute, on Dev Squad's hub from the `hub` delivery that carried AFK-10210 at 22:33 UTC on 25 Nov 2026). The sweep
reads `todo_history`: each `filed`, `title` or `body` entry a session wrote
whose job is `explore` (`explorationSql`: a client's session, or a product's
whose mode marks no other job, so never a codebase or UX pass, whose found
work goes to upkeep; on that product or another), on an open todo of the product that is no ask or trust
todo. One exploration's entries go together, as one message, once it has
written none for five minutes while its session is not mid-turn (`idle`,
`ended` or `error`), and anyway thirty minutes after its first
(`HAND_ON`). The message, `explorationsHandedOnTask` in `wakes.ts`, names
the todos filed and changed, the exploration by its ref, and its plans and
designs, and has the product manager write criteria on each new todo or its
epic, rewrite criteria a change made wrong, record the decision on the
Roadmap as the person's, group several todos of one piece of intent into an
epic it makes, and place each epic, or a lone todo of these, with
`place_epic`. Where it disagrees, it asks the exploration. It goes through
`roleWakes.tell`: told where the product manager is live, held for its turn
end, otherwise an unattended wake titled *Exploration work handed on*.

Each entry is told once. The tell claims the entries it names by stamping
`todo_history.handed_on_at`, conditional on the stamp each was read with,
and carries the claim as a `hand-on` stamp on its `explorations_handed_on`
event, which the lost-tells sweep puts back where the product manager never
heard it, keyed per entry. A refused or failed tell puts it back at once.
A filing whose open todo no criteria cover, on it or its epic, is told
again every three hours, the stamp moved on, as the readiness check is asked
again, since on a product that checks readiness the todo waits for them
(above).

Nothing before the role went on is told. A product's floor, the setting
`hand_on_floor:<product>`, is the newest history entry when the sweep first
sees its product manager on; the sweep reads only entries above it, and
moves it up past entries five minutes old that no hand-on will take,
never past one still waiting. A put-back of an entry to never told lowers
the floor below it. Switching the role off drops the floor, so switching it
on again starts afresh.

`place_epic` takes the ref of a lone todo an exploration filed, in no epic
or milestone, and places it as an item of its own (`placeLoneTodo` in
`place.ts`); every other lone todo is still a person's to place, or
upkeep's.

From the `hub` delivery that carried AFK-12521's change at 09:06 UTC on 1 Dec 2026, `place_epic` also
takes an open milestone of its product and places its row as it places an
epic's (`placeMilestone` in `place.ts`), with the same spots, gate and why,
and its `before` may name a milestone. It refuses a milestone that has never
held work, one with no need at all, met or not, saying to put its epics in
first, since placed empty its own Do would start at once on nothing built; a
milestone whose work has all closed done is placed. Its `into`, a
milestone's ref, puts the epic into that milestone instead of placing its
row (`epicIntoMilestone`), the needs added by the product manager's session.
Its `roadmap_position` writes the milestone's place in the roadmap's order,
`todos.roadmap_position` (`setRoadmapPosition` and `roadmapPositions` in
`store/roadmap.ts`), and with neither `at` nor `before` places nothing, so
a milestone waiting for work keeps its place in the roadmap. The
`roadmapReachedUser` gate holds placing and `into`, never a position alone.
The product manager's briefing names the refusal
(`PRODUCT_MANAGER_MILESTONE_RULE` in `preambles.ts`).

Where the product manager is on, Plan's page leaves out a milestone that is
held in *Not placed yet* and has never held work (`plan-read.ts`, reading
`heldWork`, which `readOrders` fills from the needs it already reads), from
that same delivery. The order's rows keep it, so Place's menu, the
milestone's own page and its Place button still name it, and it joins the
page once work is put into it. On any other product Plan shows it.
