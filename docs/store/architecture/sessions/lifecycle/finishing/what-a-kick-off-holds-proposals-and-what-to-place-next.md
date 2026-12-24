<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "What a kick-off holds, proposals, and What to place next" (b8077b5d-6da5-47e8-a473-8aaf3a39d519); change it there. -->

# What a kick-off holds, proposals, and What to place next

**What a kick-off holds** (AFK-1955, the plan's Decided 4: every idea stays
drawn). Nothing names a count of slides, since a count becomes the target
(AFK-469). `KICK_OFF_DECK_RULE` (shared by `KICK_OFF_TASK` and
`SITTING_TASK_FIRST`) and `HOLD_KICK_OFF_TASK` say:
- An opening note naming what the kick-off proposes (to change, on a Hold).
- One `roadmap` slide per milestone, in order, each a drawing made with
  `afk:design` and published, never pasted text. On a Hold, each says what
  it would change and why.
- The first milestone's proposals: each a proposal record and Inbox item
  (`propose`, AFK-1951), also shown on the stage with `add_slide`'s kind
  `proposal` and its id, which copies its title, line, points and design
  (pinned at its current version) and links the two (`proposals.slide_id`,
  `showProposalOnSlide`). An answer on either is written on both: the stage's
  through `answerInSitting` (`proposalOnSlide`, `answerProposal`), the
  Inbox's through `answerProposalAsPerson`, which answers the open kick-off's
  slide. The stage's answer reaches the product manager with what it asks of
  it (`sittingAnswerMessage`'s proposal, `proposalDuty`), as the Inbox's
  does.
- A closing note saying nothing is placed, or changes, until the user
  finishes, then `order_deck`, `finish_assembly`, and no build recorded.
- No journey, still or by-eye slide (AFK-1853, AFK-1953): `add_slide`
  refuses a by-eye one in words, and its kind takes no `journey` or `still`
  since AFK-3480. A journey comes back as the product's own test,
  accepted in the Inbox (AFK-1861, AFK-1862), and a still as an Inbox item
  (AFK-1866).
- No question goes on a deck (AFK-1905): a Do's, a pass's, a role's and the
  product manager's each wait in the Inbox as a card. A past deck's question
  slides stay as its record.

`requireOpenDeck`, which every slide tool goes through, refuses a product
whose current deck failed unjoined, so between kick-offs there is nothing to
write to. Retired with the recurring deck: `DEMO_TASK`, `DEMO_CATCH_UP_TASK`,
`DEMO_ASSEMBLY_BODY`, `ASSEMBLY_READIES_NOTHING`, `DECK_ORDER_RULE`,
`INFORMATION_SLIDE_RULE`, the information slide and a recurring deck's
opening and closing notes.

The rehearsal bound went with the rehearsals (AFK-1853): `rehearseUntil`,
`rehearsalRoom`, `longestRehearsal`, `DECK_FINISH_LEAD_MS` and `read_deck`'s
`rehearsals`. Step 20261104001838 dropped `demo_slides.rehearsal_started_at`
(migration 88), with `script` and `script_base` (AFK-3480).

`waiting` is the held-over outcome (migration 63), on a past deck's journey
alone (AFK-748):
- Settled for its deck and not attendance.
- Refused by the stage's move (`placeInSitting`).
- Left out of the stage's walk, the demo cue's count and assembly's settle count.
- Since AFK-1853, never held over again: `hold_over_slide` and the store's
  `holdOverSlide` are gone (AFK-3480), so `waiting` is only a past deck's
  record, and a slide that no longer asks anything is taken off with
  `withdraw_slide`.

**Proposals are Inbox items, never slides** (AFK-1951, P2 of AFK-1909's
plan). A proposal is a record of its own (`proposals`,
`proposal_versions`, `proposal_messages`, `store/proposals.ts`). It holds
its design, every version of that design it was shown at with the answer
given on each, its conversation, where *What to place next* put it
(`place_position`), and the epic it led to. It names its sender (`from_job`): the product manager's, or the architect's own split or merge (AFK-2434), which has no design and carries the figures the platform read instead, and whose answers and messages reach the architect. See *Splits and merges* in [The architect](../../../the-architect.md).
- **Making and redrawing.** The product manager draws one with `afk:design`
  and calls `propose`, which creates it. Its own session draft moves to the
  product; a design in the product's tree or on one of its todos stays
  where it is; anything else is refused. After a `publish_design` to the
  same design, `propose` with `proposal` and `changed` records the new
  version. `reply` writes in its conversation, `epic` records an accepted
  one's epic, and `withdraw` takes one back. `read_proposal` reads it back.
- **Its Inbox item** is keyed `proposal:<id>`. It is unread again on each
  new version or reply, and is out of Needs you while a redirect is being
  redrawn. A wordless Reject comes back once the product manager asks why,
  and the person's answer becomes the Reject's words. History keeps a
  settled one.
- **The presses are a person's alone.** Accept, Reject, Redirect and the
  box's send are `PERSON_ONLY_ROUTES` in `route-manifest.ts`, each refusing
  anything the proxy did not name a person (`notAPersonRefusal`). Each reaches
  the product manager, live or woken (label *Proposal: <title>*), naming
  the proposal, as words its role owes (`keepForRole` in `role-words.ts`,
  AFK-8419). Each is told once the reply is on its way (AFK-7883):
  `answerProposalAsPerson` and `messageProposalAsPerson` write everything
  the press writes and save the sender's words in `do_messages` under a
  key of the act's own (`proposal_answered:<proposal id>:v<version>`,
  `proposal_message:<message id>`), then hand back `tell`, which the route
  runs through `outsideRequest`, so a wake that outlasts the door never
  cuts the reply. An answer's words are saved only once the answer is
  final, so an Accept whose Architecture write is put back saves none.
  `tell` says the architect's words first, for a carried Architecture
  change, then the sender's, and logs a tell that fails. The amendment
  retry sweep tells the architect again, and the owed words sweep says
  the sender's words again within the minute wherever the wake was
  refused, the tell threw, or it never ran because the server stopped
  after the reply; their `role-words` stamp (`proposal_answered` and
  `proposal_message` are in `ROLE_WORDS_EVENTS`) has the lost-tells sweep
  put them back where the woken session ends before hearing them.
- **Accept** has the product manager file the build as an epic and record it
  with `propose`'s `epic`. The platform then places it with `placeEpic`, as the
  product manager's placing, ahead of the row at its `place_position` or at
  the end. The deck's `roadmapReachedUser` gate does not apply, since the
  person's Accept is that decision. Where a *What to place next* lists it,
  its epic goes just ahead of the first epic listed after it that is in the
  order then, else the end (`listedSpot`, AFK-1952); `place_position` is
  the fallback for one no list names. From the `hub` delivery that carried
  AFK-12526's change at 05:47 UTC on 2 Dec 2026, where the row names a Plan milestone, or an added one
  Place in this order has filed, the epic goes into that milestone instead,
  and the milestone, where not yet placed, is placed at that spot
  (`intoItsMilestone`).
- **One that changes the product's shape carries its architecture**
  (AFK-2432, P7 of AFK-2399's plan). Before proposing it, the product
  manager asks the architect (kind `architecture`), naming the design it
  will propose from as the question's `subject` (`proposal`, AFK-3500), so
  the card is withdrawn once that proposal settles. The architect drafts an
  Architecture change with `file_trust` and answers with the trust todo's
  ref. `propose`'s `architecture` names that trust todo
  (`proposals.architecture_trust_todo_id`): the trust todo, not the
  amendment, since a redraft replaces the amendment row. It is refused
  unless the architect is on with its Architecture accepted
  (`rolesTakingQuestions`) and the trust todo of this product carries an
  Architecture change still waiting. From the `hub` delivery that carried
  AFK-13156's change at 18:33 UTC on 8 Dec 2026, `propose`'s `architecture`, and `propose_shape`'s, is
  refused too where that change is in an amendment set
  (`refuseSetForProposal` in `amendment-sets.ts`), and filing refuses a set
  holding a change an open proposal carries, so a proposal's answer never
  settles one member of a set alone. The pane's read
  (`GET .../proposals/<id>`) adds `architecture` (`ProposalArchitecture`):
  the change's trust todo, whether it waits, was accepted with the proposal
  or was settled otherwise, and the Architecture before and after, the edit
  undone once accepted. It is null where the architect is off. The pane
  draws it under *Architecture* after the boards (`ArchitectureChange`), as
  board 4 of AFK-2399's design draws it, and says so where the change no
  longer applies to the Architecture as it stands. **Accept accepts both**
  (`answerProposalAsPerson`): it votes on the change's own Policy
  approvers gate (`amendmentGate`, shared with the amendment route, so the
  votes count once). Once the gate approves, it claims the proposal by
  answering it accepted (`answerProposal`), and only then writes the change
  with `settlePendingAmendment`, so a Reject racing it finds the proposal
  answered and is refused (409) with no decline voted (AFK-4462). Where the
  write is refused, throws, or finds the change already settled, it puts the
  claim back (`unanswerAccept`): the version's answer is cleared and the
  proposal is open again. Refused by the gate, it is 403; short of
  approvals, 202 with the count, both still waiting; where the Architecture
  moved under it, 409 with the proposal open and the architect told.
  **Reject declines the change** with it: it first asks the same gate
  whether this person may vote on it (`voteRefusal`, which records
  nothing), so a person the gate refuses is refused (403) with both left
  open. Only once the proposal's own answer wins does it record the decline
  vote on the gate and settle the change declined, worded as the proposal's
  rejection, so a Reject that loses a race to another answer (409) leaves no
  vote behind (AFK-3502). The architect hears it as any declined change. While an open proposal carries the change, it is not an
  Inbox item of its own (`amendmentItems`), and the architect page's
  *Waiting for you* names it by the proposal (`openArchitectureChanges`),
  which from the `hub` delivery that carried AFK-14987's change at 03:34
  UTC on 24 Dec 2026 the page counts instead, as *N changes wait for you* in the header, both reading which open proposals carry which changes in one statement
  for the set (`openProposalsCarrying`, on a partial index of the column).
- **The migration** `20261025230035_proposals` moved each proposal slide
  still unanswered on a product's current deck to a proposal, with the
  answers given on its design's earlier versions, and withdrew the slide.

**What to place next is an Inbox item, never a slide** (AFK-1952, P3 of
AFK-1909's plan). It is the roadmap slide and the reminder in one, a record
of its own (`place_nexts`, `store/place-next.ts`, `src/lib/place-next.ts`).
- **When it arrives.** The *place-next sweep* (every 30 minutes, in
  `/api/status/clocks`) looks at each active product whose product manager is
  on. Where its placed order's run-out (`runOutOf`) falls within
  `PLACE_NEXT_WARNING_DAYS` (seven) and none is preparing or open, it
  writes one, preparing, and tells the product manager (`placeNextTask`,
  label *What to place next*). The wake waits while money is tight
  (`moneyWait`, AFK-1948); a refused wake withdraws the record so the next
  tick asks again. A product with no pace or nothing placed has no run-out,
  so no warning. One never prepared is asked again after a day, and so is a
  Redirect never redrawn. Every stamp the sweep decides by is its own `now`.
- **Preparing it.** From the `hub` delivery that carried AFK-12526's
  change at 05:47 UTC on 2 Dec 2026, the product manager calls `place_next` (`tools/place-next-tool.ts`):
  with no rows it reads where it stands, the rows with the milestone each
  names, and the milestones it adds or changes; with rows (each an unplaced
  epic, or an open proposal, with its milestone and line) it opens it, or
  refreshes it in place. A row's milestone is the ref of an open Plan
  milestone on the product (`milestoneId` on the stored row) or the title of
  one the item adds (`addsMilestone`), and anything else, free text
  included, is refused. `milestones` carries each milestone it adds or
  changes, with its title, what it delivers, its done-when, its journeys in a
  roadmap slide's shape (`slide-journey-input.ts`, shared with `add_slide`)
  and an optional roadmap position, stored on the item
  (`place_nexts.milestones`, step 20261201143410). It refuses an added
  milestone no row names, one whose title an open milestone holds (name it
  by ref), and a changed one before the person has redirected the item.
  It takes no drawing: `design` stays in its input for sessions that loaded
  the release before's shape and is refused with the reason, and
  `lastDrawing` is gone; `PLACE_NEXT_PREPARE_RULE` draws no roadmap. Before
  it lists the ready epics it calls `check_readiness` on their open todos
  (`READINESS_CHECK_RULE`). Each proposal row's `place_position` is set;
  nothing is placed. `withdraw` takes it back.
- **Its Inbox item** is keyed `place_next:<id>`, kind *Roadmap*, from
  "*product* product manager", unread again on each preparation. From the
  `hub` delivery that carried AFK-12526's change at 05:47 UTC on 2 Dec 2026, its pane (`PlaceNextPane`,
  design 90825e2a v11) shows the run-out; the list (Ready, Placed, or *Its
  proposal waits for you*, linking to the proposal's item), each row's
  milestone as Plan's Flag, its ref chip and title, or *New* and the title
  of one the item adds; *Milestones this adds or changes*, each with its
  journeys in the stage's `SlideJourneys` part; and *The roadmap*, the
  milestones list the Roadmap card shows (`readRoadmapMilestones`, read
  from the route's one read of the orders). The line beside Place in this
  order (`placeNextWillDo` in `place-next-words.ts`) says each thing the
  press does, and names what it would leave out (`placeNextHeld`). A settled
  item that carried a drawing of the roadmap, from before, opens it from its
  header (*Open the roadmap as drawn*). A redirected one is out of Needs you
  until it is prepared again.
- **The presses are a person's alone** (`PERSON_ONLY_ROUTES`). From the
  `hub` delivery that carried AFK-12526's change at 05:47 UTC on 2 Dec 2026, *Place in this order*
  first settles the record as placed in one conditional write, so a second
  press applies nothing. From the stored item alone it then files each added
  milestone (marked a milestone in the filing, as the preparing session's,
  with its body, its criteria naming every journey its part names on a
  `Journey:` line, and its roadmap position) and rewrites each changed one,
  adds and rewrites their journeys through the store's one writer of a
  slide's (`addPlaceNextJourneys`, each recording the item in
  `journeys.place_next_id` and the person's yes), and puts each ready row's
  epic into the milestone its row names (`intoItsMilestone`), a milestone
  not yet placed going just ahead of the next listed one in the order, as
  the product manager's placing (`place-next-milestones.ts`). It leaves out,
  with a line, an added milestone whose title an open milestone on Plan
  holds, its work going into that one, and a new journey whose title the product
  holds. A row of free text, from an item prepared before, is placed as its
  epic's own row, as before. It records what it placed, what waits, and
  what it applied (`place_nexts.applied`). *Redirect*, on the shared
  `RedirectSheet`, tells the product manager to edit the Roadmap with
  `edit_doc` and prepare the list again; from the `hub` delivery that
  carried AFK-12526's change at 05:47 UTC on 2 Dec 2026 it changes a milestone
  only where the person's words change it and redraws nothing, where until
  then it also redrew the Roadmap. A person's Redirect never waits for money.
- **A kick-off wins.** From the `hub` delivery that carried AFK-12526's
  change at 05:47 UTC on 2 Dec 2026, a kick-off's end (`reachEnd` in `sitting.ts`) withdraws an open
  *What to place next* on its product (`withdrawForKickOff`) and asks a
  fresh one with the same run-out, and the end message tells the product
  manager to prepare it again once the milestones are on Plan; one still
  preparing is left alone.
- **The gate.** A placed *What to place next* opens `place_epic`'s
  `roadmapReachedUser` gate. History keeps each settled one, saying what was
  placed, what waits, and any redirect before it; from the `hub` delivery
  that carried AFK-12526's change at 05:47 UTC on 2 Dec 2026, *Placed by {name} at {moment}* with the
  milestones added or changed and the journeys added (`placedThen`). The past-decks line
counts held-over slides as "held over".

**Told, not asked** (AFK-471, until AFK-1955). Each recurring deck carried
one information slide, a note (`INFORMATION_SLIDE_RULE`), whose points were
the decisions the product manager took without the user and the todos still
being checked. It retired with the recurring deck, and nothing reports those
decisions anywhere new: each lives on its todo (AFK-1828's Decided 2). What
follows is what still holds of it. An ask, like an Ops policy amendment, is
already in the user's Inbox and never on a deck, and `read_deck` hands back
neither `openAsks` nor `siblingAsks`. The ops manager files asks (`file_ask`),
which refuses one without one of the four walls (`walls.ts`), and what an Ops
policy change could cover is a trust todo instead (`file_trust`). Readiness
is predicted when the product manager prepares *What to place next*, not at
assembly (AFK-1952): `READINESS_CHECK_RULE` (AFK-527) is spliced into
`PLACE_NEXT_PREPARE_RULE`, and has it call `check_readiness` with the open
todos of the epics it will list as ready, before `place_next` with rows; any
ask or amendment that check files is in the user's Inbox, never on a deck.
`read_deck` still hands back `readinessPending` (the todos still being
checked) and `epicsMade` (AFK-496: every epic a `product_manager` session on
this product made since the previous assembled deck, with its members,
`epicsMadeByRole`), which a kick-off may lean on; no slide is built from them.
