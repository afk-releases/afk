<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Scheduled passes, an attended preparation, and the product manager page" (d888cbef-66fe-4080-b70b-aa7d26202d0c); change it there. -->

# Scheduled passes, an attended preparation, and the product manager page

**The passes run on their own schedule, apart from the deck** (AFK-1906; a
demo's preparation started and waited for them from AFK-536 until then). The
pass-schedule sweep (`pass-schedule-sweep.ts`) wakes `tech_lead` and
`ux_manager` on their interval on every product, a demo cadence or none; a
migration gave each cadence product with an empty interval its cadence's.
It wakes `security_lead` for the security pass and `ops_manager` for the
operations pass the same way (AFK-2878), the latter only while the accepted
Ops policy names a place the product serves people from (`serves:`, read
once a tick across products by `readServingPlaces`): at once where the last
pass's stamp (`record_operations_pass`, the time and the places it judged)
lacks one of them, otherwise every `operationsPassIntervalDays` (28 on every
product unless changed), and never under `serves: none`, with no `serves:`
line or with the role off.
A due codebase, UX or security pass starts beside a live session of its
role that is no pass of its own kind, such as a routed question's, and ends
none of them; only a live pass of its kind holds it off (AFK-9568,
`PASSES_BESIDE_ROLE` and `wakePass` in `pass-schedule-sweep.ts`).
Unattended, each is woken with `SCHEDULED_PASS_TASK` (`passTask`), and its
"this pass runs on the product's schedule" is what selects each pass skill's
unattended branch: the codebase pass decides alone and files or declines. The UX pass decides
and lands each candidate the design system, the UX standard, the goals or an
accepted decision settle, filing it or declining it as a Known deviation,
and puts only taste those leave open to the user, as an Inbox card carrying
a screenshot and its subject (a question slide at the sitting until AFK-1905). From the `hub` delivery that carried AFK-11247's change at 08:12 UTC on 30 Nov 2026, a UX pass also holds the product's UX standard to the improve-ux skill's baseline, `BASELINE.md` beside its SKILL.md, which holds one rule, *A press the server only records draws its result at once*: where the standard holds no rule to that effect and no Known deviation under it declines it, the pass writes it into *Patterns on every page*, names it in its record with no Inbox card, and files nothing against the surfaces that break it until the next pass; a decline it finds it names in its record. It stamps once every candidate is landed or
asked, and is revived by the answers (AFK-1579, replacing AFK-747's *ask
about every candidate*). `STANDARD_SETTLES_RULE` tells the UX manager, the
tech lead and both passes the same in their briefings, for any question
they would put while the user is away. Both walk what changed since their last stamp (AFK-747): the
codebase pass each repo's commits since the briefing's *Codebase
pass: last at commit*, the UX pass the surfaces changed since its *UX pass:
last at* line. The UX pass also walks a rotation (AFK-7266): the quarter of
the surfaces longest unwalked, held against their siblings, from a
*Rotation* table each pass's record carries forward from the newest record
with the date each surface was last walked, so every surface is walked at
least once in four scheduled passes. Its wake names the rotation, and the
wake before it stays in `RETIRED_SCHEDULED_PASS_TASKS`. A scheduled pass is spawned without `Agent`, `Task` and `Workflow`
(`SCHEDULED_PASS_DISALLOWED_TOOLS`): `scheduledPassGuarded` reads it off the
session's first prompt (`isScheduledPassPrompt`, in
`guardrails/scheduled-pass.ts`, which still matches a demo pass's retired
prompts) where a product session starts and where `relaunchFor` rebuilds one,
so a pass its answers revive keeps the guard. **A deck neither starts, waits
for nor reports a pass** (AFK-1906): `prepareKickOff` wakes only the preparer,
`finish_assembly`, `settleAssemblyOnRest` and `settleAndAnnounce` settle a
deck whatever a pass is doing, and `read_deck` has no `passes`.
`demo_deck_passes` (migration 78) keeps the passes a past deck's preparation
ran, and AFK-1906's migration ended those still running. A session whose own
questions wait on the user as stored questions —
any session's stored Inbox cards, a pass's candidates included (a Do's are
its todo's) — reads a `needs_you` rest as `waiting`
(`guardStagedQuestions`, AFK-706, the guard before the last, `guardOwnWord`), so neither the rest push
nor the Inbox's stuck-session item buzzes about what the user answers on the
card. It moves only the model's own `needs_you` and `guard`'s
refused `waiting`, never a `needs_you` demoted from `finished`, and never
`finished` itself. **A scheduled pass ends once it has stamped**
(AFK-1018, AFK-1906): once the product's stamp for its pass is no older than
the session (`endsOnStamp`, which reads the pass off the first prompt with
`scheduledPassOf`), its stamping turn, and every turn after it (an answer's
revive, a peer's message), ends with the turn whatever the rest says
(`session_ended` `{ by: "finished", stamped: true }`), unless the user is in
that turn or, from the `hub` delivery that carried AFK-15176's change at 00:18 UTC on 31 Dec 2026, a
subagent the pass launched is still live (`SubagentKeep` in
`subagent-keep.ts`: the turn its report starts decides again, and the end
goes ahead at `WAITING_CEILING_MS` from the first end put off). That ending withdraws nothing, so its Inbox
cards stay, and their answers revive it. Before this a pass
peers kept reviving rested `needs_you`, read `waiting` while its questions
were staged, and held its role into the next demo's `already-live` (found on a client's
product, 14 Oct). A Run now's prompt is the bare `PASS_TASK`, and is
untouched. What the passes file outside an epic is upkeep, which the
Delivery lead orders: since AFK-1190 the sitting's close places epics from
the milestones and no longer readies the passes' findings (from the `hub`
delivery that carried AFK-12524's change at 12:05 UTC on 1 Dec 2026, it files the milestones on Plan and
places the first, holding its epics). The pass card
shows the interval stepper on every product.

**A preparation the user steps into is attended** (AFK-448). Their message
(the message route) or interrupt (the interrupt route) — never
`sendUserMessage` itself, which also carries the wake's first prompt — calls
`livePresence.userJoined`, which stamps the unsettled deck that session is
assembling `joined_at` and, the first time, writes a `demo_joined` event the
transcript folds to "You've joined, so this is now a demo with you. If it asks
you something, nothing fails." The event goes to the thread only, never to the
model. The stamp is one statement and no transaction (`joinAssembly`,
AFK-8224), so a message waits its turn behind no other: it picks the newest
unsettled deck, and the settled and joined tests sit on the row it updates,
which Postgres reads again once a settle holding it commits, so a deck that
settled first is never stamped. The other way round, a rest's failing write and
`failAssembly`'s carry `joined_at IS NULL`, so a join that lands after their
read keeps the deck unsettled. On a joined deck only a `finished` rest settles it; `needs_you` and
`stalled` decide nothing. Ending it by hand, or the sweep finding its session
gone, settles it by its slides rather than failing it, and ending by hand holds
it only where a slide was answered (`holdCurrentDeckIfAttended`). The quiet
grace still applies. And the refusal to answer lifts on a joined deck, so the
user can start with what it has. A ready kick-off is then an Inbox item,
*Kick-off ready* (kind `demo`, keyed `demo:<product>`), with *Start the
kick-off* in its pane, and pushes as one (`inbox-push.ts`, AFK-686) as soon
as it settles: "kick-off ready". `demo-announce.ts` sends only
"kick-off couldn't be prepared", at once and once (`announced_at`). `assemblyState` in `domain/demo-deck.ts`
is the one reading of all this; `demoCue` narrows it to what the chrome shows
(AFK-446) — a prepared deck with a slide, ready, until Start the kick-off
places the user on a slide — as a *Kick-off* chip on its product's row in the switcher (the banner on every product tab went with AFK-834). The finish hold arms
behind the verdict and `endAfterTurn()` does the ending, so it is the same
ending `end_session` used to ask for, and a message revives the session with
its whole transcript.

A slide is answered from the **stage** (AFK-379): a product manager session
renders as `Stage.tsx` beside its transcript, rather than as the chat plus
the details pane. From the `hub` delivery that carried AFK-12512's change at 09:06 UTC on 1 Dec 2026,
only the session preparing or presenting the product's open kick-off
(`holdsOpenKickOff` in `domain/demo-deck.ts`: the current deck's
`assemblySessionId` or `presentingSessionId`, while `kickOffCardState` reads
preparing, ready or in progress) opens beside the stage, besides
`?session=sitting`; every other product manager session, a held kick-off's
included, opens as any role's does, its transcript and Details pane. Below `lg`, `StageSession` shows the two as tabs, *Slides*
and *Conversation* (AFK-520). Both stay mounted, so switching keeps the clip's
place and the transcript's draft. While the deck is still `assembling` and nothing has been
presented (AFK-447), the stage instead lists every slide so far under a
"Preparing · not ready to start" bar, a past deck's carried slides dashed
with the hour of the deck they came from (`StageSlide.carriedFrom`, resolved
by the decks route) and the rest marked new. Each journey row reads *recorded · m:ss* or
*not recorded yet*, and the bar counts "k of n journeys recorded" (AFK-520).
There is no *recording* state, because nothing in the store says a rehearsal
is out. The user's first move on a joined preparation,
or the deck settling ready, returns it to the one-slide view. Its home is its product's **Product manager** page (AFK-381, AFK-701,
AFK-832, `RoleTab.tsx` inside `ManagerView.tsx`), where `?session=` swaps the
place's sections for the full-height stage, from the `hub` delivery that carried AFK-12512's change at 09:06 UTC on 1 Dec 2026 only for `?session=sitting` and for the session holding the open kick-off (`ManagerSessionView`, which opens any other session as any role's opens). Since AFK-832 every standing role
is a page of its own at product scope, on or off
(`/p/<product-slug>/product-manager`, `ux-manager`, `tech-lead`,
`ops-manager`, in `ROLE_JOBS` order; route `src/app/p/[product]/[page]`). An
old `/products/<id>?tab=<manager>` redirects there permanently (308), and
`?tab=managers` to the product manager's, carrying `?session=` and `?doc=`.
The page is the one place a role is switched on or off (`PATCH
/api/products/<id>/roles`): off, it says what the role does and offers
*Switch on the <role>*, and a link to one of its sessions still opens that
session in place; on, its header carries an On chip and *Switch off* (no
confirm), and the role's place opens with a **Sessions** card
(`GET /api/products/<id>/managers/sessions`, `listRoleSessions`): the running
session, the latest with their cost, today's total, *Show all N*, and Start
for every role but the product manager. A row opens the session in place at
`?session=<id>` — the stage for the product manager session holding the
open kick-off (from the `hub` delivery that carried AFK-12512's change at 09:06 UTC on 1 Dec 2026;
for every product manager session before it), the
transcript with its Details pane (`SessionWithDetails`) under a header with a
back button for the others. `hrefForSession` sends every link to a role
job's session (`isRoleJob`) to its role's page (`roleHref`, in `scope.ts`,
`/p/<slug>/<manager>?session=<id>`): an Inbox item, a push,
todo references and `/sessions/<id>`. The product manager page (AFK-1955,
boards *The product manager page, day to day* and *just switched on* of
design 377d1762) has these cards, in order:

- **Kick-off** (`KickOffCard`, AFK-445's Demo card until then), shown while
  the product has never sat a deck (`StagePayload.kickOffHeld`, which is
  `hasSatDeck`) or while a kick-off is open. It reads the current deck
  through `kickOffCardState`, never whether a product manager is live:
  *Start the kick-off* on a ready one (`demoCue`'s rule), *Watch it prepare*
  on one preparing (opening its session), *Rejoin the kick-off* once the user
  has a place on it, and *Prepare it again* on a failed one, or *Prepare the
  kick-off* where none was prepared; both call the kick-offs route. Start and
  Rejoin call the sittings route, which wakes nobody, and open the stage at
  `?session=sitting` (AFK-521).
- **Waiting for you** (`WaitingCard`), once a kick-off has been held: the
  open Inbox items from "*product* product manager" (proposals, *What to
  place next*, its questions, a kick-off ready), read off the Inbox's own
  lean read and filtered, each opening its item in the Inbox.
- **Sessions**, then the goals.
- **Roadmap**, whose line says to redirect it from *What to place next* in
  the Inbox, and which offers **Hold a kick-off** once a kick-off has been
  held and none is open. From the `hub` delivery that carried AFK-12522's
  change at 12:05 UTC on 1 Dec 2026, the card first lists the roadmap's milestones above the folded
  prose (`RoadmapMilestones`), or says *No milestones yet. The product
  manager files the roadmap's milestones when you finish a kick-off.* From
  the `hub` delivery that carried AFK-13313's change at 18:33 UTC on 8 Dec 2026, the card says one true
  thing in each of its four states: with milestones and no document it lists
  them and says nothing of a roadmap, and with neither it reads only *No
  roadmap yet. The product manager proposes one from the goals at the
  kick-off.*, with no *No milestones yet* above it; before that delivery it
  read *No roadmap yet* under listed milestones, and both lines where it
  held neither. Each row is Plan's Flag, the ref and title opening the milestone, where it
  stands (*Reached {moment}*, *Under way*, *Placed*, *Not placed yet*,
  *Iced*, *Waiting for work*), Plan's bar of its todos or *No work in it
  yet*, and the count and standing of the journeys its `Journey:` line
  names. The order is reached ones, then placed in Plan's order, Not placed
  yet, iced, then those waiting for work by roadmap position, else filing
  order; one closed as won't do is left out. `/managers` carries the rows
  as `milestones` on the product manager's tab (`readRoadmapMilestones` in
  `roadmap-milestones.ts`): open ones from the orders Plan's kept reading
  came from (`keptOrders`), a reached one's bar from its needs' closure,
  and the journeys' standings from Journeys' own read, remembered per
  product and read only where a milestone names one.
- **Since you last answered** (`GET /api/products/[id]/managers`,
  `productManagerActivity`), described below. From the `hub` delivery that
  carried AFK-13313's change at 18:33 UTC on 8 Dec 2026, each of its lines is a link 44pt tall and
  wide below `lg` (`min-h-11 min-w-11`, `TodoLink` in `RoleTab.tsx`), and
  as tall as its words from `lg`.
- **Past decks**, as history.

The demo cadence's schedule, Prepare now, *Start without a deck* and the
*Demo tier* field went with the Demo card, and its `demo_hold_instruction`
column with AFK-3739. *Since you last answered* cuts at the user's last
answer to the product manager (`lastUserAnswerAt`): the latest of a slide
answered accepted, rejected or redirected; a person's answer or settling on
a proposal, or a message in its box; a *What to place next* placed, or
redirected; and an answer to one of the product manager's stored Inbox
questions. Not at `held_at`, because a deck replaced part-answered was
stamped held late. It reads three things:
the `epic_placed` events `place_epic` writes on the product manager's own
session (AFK-1190), listed under *Placed in your Plan* (AFK-5740) and, for a move
later or out of the order, under *Moved back* with its why, beside the
`todo_readied` events its `ready_todo` wrote before then; the todos its
sessions filed; and the `origin_answered` loose ends it homed or took, each
with its why. From the `hub` delivery that carried AFK-12525's change at 05:47 UTC on 2 Dec 2026, a
fourth section, *Journeys added*, lists by ref and title, newest first, the
journeys a person's yes to a milestone's slide added or rewrote: those from
a slide on the product's newest deck, and any at or after the cut, since
the yes that added them is itself an answer that moves the cut
(`journeysAddedOnYes` in `store/journeys.ts`, one statement that reads
the newest deck inside it, beside `productManagerActivity`). Each line carries its product, and the route's `sight:` cut
keeps it whole only where the reader sees that product; the rest of each
section, and a line on no product the memo knows, is one `hiddenLine`
count (AFK-3786). Both event reads are one statement
each, seeking `idx_events_type_at` on `(type, created_at)` (migration 69,
AFK-505, which replaced AFK-462's partial indexes), and never walking a
session's transcript on `(session_id, seq)`.
That walk cost seconds of blocked event loop per load. Its Accept, Reject and Redirect
controls sit under one optional line, sent as the slide's note with whichever
is pressed; Redirect alone needs it (AFK-468). `SITTING_RULES` files an
Accept's line as its own todo, takes a Reject's as what fell short, and has a
wordless Reject asked about in one sentence before anything is filed.
Whatever the outcome, an answer that withdraws something earlier taken as
settled sends the product manager after the open todos resting on it before
it ends its turn: `search_todos` on the answer's own terms, then close, re-aim or
correct each, naming the answer, and message a live Do on one (AFK-485).
Reaching the end placed the first milestone's epics until the `hub` delivery
that carried AFK-12524's change at 12:05 UTC on 1 Dec 2026; since then it puts
the roadmap's milestones on Plan instead (`MILESTONES_CLOSE_RULE`): the close files each roadmap milestone with
no Plan milestone yet as a todo marked milestone, titled with its name alone,
with its criteria (a `Journey:` line naming only journeys a person's yes
added, else prose), the design on its slide moved onto it (`move_design`) and
its roadmap position written (`place_epic`'s `roadmap_position`, which
`read_roadmap` reads back as `roadmapPosition`); it puts the first milestone's
epics into it with `place_epic`'s `into` before placing it, leaves a first
milestone that has never held work unplaced and places the first that has,
and leaves the later ones waiting off Plan. From the `hub` delivery that
carried AFK-12525's change at 05:47 UTC on 2 Dec 2026, the close also files, for each journey a
person's yes added, the todo that writes its test and declares it in the
product's `.afk/journeys.yaml`, switched off, in the epic that first
delivers it, and every epic it files for a milestone names that milestone's
journeys on its `Journey:` line. A rethink's close renames,
files, closes as won't do and reorders milestones, and puts an epic that
stands in for a milestone into it. Then, as the
kick-off's last act before it rests, the product manager rewrites the Roadmap whole with one
`update_doc` to the shape `docShape` gives it (`ROADMAP_FOLD_RULE`, AFK-493):
the sitting's decisions are folded in as reasons, and accounts of sittings and
decks, any Corrections section and whatever the todo list carries are dropped.
Its last sentence is the spill clause (AFK-570): where that wake's `read_doc`
of the Roadmap came back saved to a file rather than whole, the close cuts each
piece of detail a todo already carries to one line naming its ref, and re-reads
until it reads whole in one `read_doc`, never cutting a decision, its reason,
who set it and when, a milestone's done-when or the aim. There is no number:
the spill itself is the trigger. Edits during the sitting stay allowed. A sitting that never reaches its close
folds nothing, and the next close folds whatever is there. Since AFK-1955 a
kick-off's close is the only whole rewrite: away from a kick-off, an answer
in the Inbox edits only the part of the Roadmap it changes, with `edit_doc`
(`PROPOSAL_ROADMAP_EDIT_RULE`, `PRODUCT_MANAGER_INBOX_CLAUSE`), since short
sessions on other items may be editing it beside it. The close also tells
the product manager that from then on it reaches the user through the Inbox.
Where a product has no Roadmap yet, `KICK_OFF_DECK_RULE` and the fold have
the product manager create it with `create_doc` among its own documents,
naming no `product_id`: the page's Roadmap card reads only the role's own
document titled Roadmap, and one made in the product's tree reads as none. A press
reaches the session through `sendPlatformMessage` (see *The sitting is
self-serve*, below), as a `slide_answered` event and never as `user_input`.
It is the same input queue an override uses, so it lands only once the
session is between turns. A session parked on its own `ask_questions` card
would not hear it until that card was answered or declined, so
`SITTING_RULES` has it ask in the conversation and end its turn, never on a
card. It calls `record_demo_outcome` only for an answer given in words. A `note` slide has no controls: the user moving
past it records it `noted`. A slide left unanswered stays so on its
kick-off: nothing carries into the next deck since AFK-1955, which retired
`NEVER_CARRIED_KINDS` and `slideCarries` with the carry. No amendment goes on a deck
(AFK-687): the user answers a pending Ops policy amendment in the Inbox. A
`hand` slide (AFK-471), an `amendment` slide (AFK-526, AFK-687), a `question`
(AFK-1905) and a `by_eye` one are kinds kept only so past decks read, a past
amendment slide still settling on the stage as before; so, since AFK-1853,
are a `journey` and a `still`, a past deck keeping its clip or picture as the
record. Since AFK-1953 a by-eye check is an Inbox item the UX manager
puts from its list ([Device checks in the Inbox](../../../inbox/device-checks-in-the-inbox.md)): no deck
takes one, `add_slide` refuses the kind in words (its input still takes it for
a release, AFK-783's rule), and nothing hands a held deck's by-eye answers to
the UX manager any more. `read_deck` no longer carries `answeredByEye`.
