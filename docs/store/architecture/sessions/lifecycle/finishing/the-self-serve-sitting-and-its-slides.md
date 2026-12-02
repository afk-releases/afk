<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The self-serve sitting and its slides" (20a6963c-6496-47e1-b3b4-6c193908d860); change it there. -->

# The self-serve sitting and its slides

**The sitting is self-serve** (AFK-521, [ADR 0051](../../../../adr/0051-a-sitting-is-self-serve-and-the-product-manager-answers-behind-the-user.md)).
The user moves through the deck at their own pace, and the product manager
answers behind them. Nothing is presented or driven at a sitting: a past
deck's journey played the clip its rehearsal recorded, and since AFK-1853 a
deck takes no journey. `sitting.ts` holds all of it.
- **Start wakes nobody.** The sittings route (`openSitting`), *Start the
  kick-off*, is a person-only route (`PERSON_ONLY_ROUTES`), and opens only a
  kick-off already open: it refuses (`no-deck`) where the current deck is
  held, or failed and nobody joined it, and never makes a deck (AFK-1955
  retired `ensureOpenDeck` and *Start without a deck*). On a deck nobody has moved on yet it places the user on the first
  unanswered slide; on one under way it keeps their place, which is Rejoin.
  It notes `sitting_opened` on a live product manager's transcript and sends
  no turn. It returns the live one's id, or null.
- **The stage follows the live product manager.** Start and Rejoin open
  `?session=sitting` (`SITTING_STAGE`), whose transcript is
  whichever product manager `GET /api/products/[id]/decks` names as
  `managerSessionId`. With none live, the conversation side is a message box
  (`SittingComposer`, `POST .../sittings/message`) whose words wake one.
- **Moving.** The ‹ › arrows and a numbered slide strip write the deck's
  `currentSlideId` through `POST .../sittings/place` (`placeInSitting`). The
  strip shows an answered slide's mark and an unanswered one's number, and is
  left off a phone. Forward is uncapped. Leaving an unanswered note records it
  `noted`, with no turn. A slide that asks nothing — a note, or one already
  answered — shows **Next** where Accept, Reject and Redirect would sit, which
  moves on the same way (AFK-541).
- **Finishing.** Arriving at the last slide of the walk (not held over, not
  withdrawn) is not the end (AFK-541). The end is reached when the user
  presses **Finish** on a last slide that asks nothing (`POST
  .../sittings/finish`, `finishSitting`, which records an open note `noted`),
  or answers a last slide that asks something. Either stamps
  `demo_decks.end_reached_at` (migration 71) and tells the product manager
  "the user has reached the end", once, which starts the closing work. A held deck still reaches
  it (AFK-598): answering the last open slide holds the deck first. The
  stage then shows that the product manager is closing. From the `hub`
  delivery that carried AFK-12524's change at 12:05 UTC on 1 Dec 2026, Finish's line says finishing
  puts the milestones on Plan, the end line says the product manager now
  puts them on Plan and places the first one's work, never naming a
  sitting, and a proposal's Accept says its work joins its milestone on
  Plan.
- **Answering.** `POST .../sittings/answer` writes through `answerSlide`
  first, whether or not anyone is live, and the stage moves to the next
  slide. *Feedback on this kick-off* (`POST .../sittings/feedback`) is stored as
  a `demo_deck_feedback` row (migration 52) the same way. Each outcome control
  carries one line saying what it does. Redirect's line depends on the
  slide's kind: a roadmap slide rewrites the Roadmap, a proposal slide has
  the product manager redraw the proposal, and anything else becomes a todo.
  From the `hub` delivery that carried AFK-12525's change at 05:47 UTC on 2 Dec 2026, a roadmap slide's
  Redirect line says the product manager redraws the milestone and its
  journeys on a new slide, and its Accept and Reject lines say what each
  does to the journeys (`milestoneMeanings` in `Stage.tsx`).
- **From the `hub` delivery that carried AFK-12525's change at 05:47 UTC on 2 Dec 2026, a milestone's
  slide carries its journeys.** `add_slide`'s roadmap kind takes `journeys`,
  with no limit: each new (title, roles, why) or an existing journey of the
  product by ref, with its changes laid over it and marked `changed`
  (`demo_slides.journeys`, with `added_by_session_id`, the session that
  added the slide). `edit_slide` takes none: a slip is withdrawn and drawn
  again. The stage draws the eyebrow *Milestone n of m*
  (`milestoneNumber`, counting milestones in the deck's order, a redirected
  slide's redraw taking its number), the journeys part under the points
  (`SlideJourneys.tsx`), or the line a milestone that brings none shows, and
  the strip and the preparing row name a roadmap slide a milestone
  (`slideKindName`).
  - **A person's yes adds them, once.** A person's Accept on the stage adds
    them in the answer's own transaction (`answerOpenSlide`'s `also`, from
    `answerInSitting`); `answerSlide` never does. In words,
    `record_demo_outcome` on a roadmap slide carrying journeys needs
    `message`, `event:<seq>`, for every outcome, and `citedYes`
    (`slide-journeys.ts`) reads it as a `user_input` of the same session
    with `person` set and no `wake`, typed from the later of the slide's
    adding and the deck's assembly up to the deck's hold. Anything else is
    refused, the words that woke the session as its task with words saying
    to ask the person again or have them press. It writes through
    `answerOpenSlide`, so it never overturns an answer a person pressed,
    and adds the journeys only on accepted. `addSlideJourneys`
    (`store/journeys.ts`) adds each new one, being built, created by the
    session that added the slide, and rewrites each changed one, recording
    on each the slide and the yes (`journeys.slide_id`, `yes_person_id`,
    `yes_person_name`, `yes_event_seq`, null for a press, and `yes_at`),
    only where its conditional stamp of `demo_slides.journeys_added_at`
    changed the row, so racing yeses add them once.
  - **The product manager hears them.** `sittingAnswerMessage` names a
    roadmap slide *the milestone on slide n*, lists the journeys an Accept
    added or rewrote, says a Reject added none, and has a Redirect redrawn
    on a new slide ordered just after it. `read_deck` gives each roadmap
    slide's `journeys` and, once a yes added them, `journeysAdded` by ref.
    A person's typed message to a product manager session carries
    `event="<seq>"` in its `<afk-message>` block, which it cites.
- **Delivery.** Each input then goes to the live product manager as a
  platform message (`slide_answered`, `demo_feedback`, `sitting_end`, each
  an info line in the transcript). With none live, it wakes one, attended
  (`wakeRole`, label *Sitting*), with the input as its task. Both go through
  `roleWakes.tell` (AFK-2018): a product manager that is finishing hears
  the input from the session woken once it has gone. Its inputs still go in
  mid-turn, since the user is at the sitting.
- **The rules reach a session once.** The deck's `presenting_session_id`
  names the session told the sitting is on. An input reaching any other —
  a fresh wake, a revived session, or one woken for something else —
  carries `sittingTask` and every answer and feedback line so far ahead of
  it. Where an earlier session was told, that list is marked already
  handled, so the new one searches before filing. Words typed into the
  conversation get the same: the message route calls `briefBeforeMessage`,
  which sends the rules as a `sitting_briefed` platform message first, on a
  deck that is started (or empty), not held and not being prepared. A
  platform message sent while a session is still spawning waits behind its
  first prompt (`heldBehindFirst`), so a second answer cannot overtake the
  rules the first answer's wake carries.
- **Follow-ups.** `ask_about_slide` (slide id, `settled`) stamps or clears
  `demo_slides.asked_at` (migration 71). The stage shows the first asked
  slide as a bar, "The product manager asked about slide n. Answer in the
  conversation." with *Go to slide n*, and a dot on its chip. Holding the
  deck clears the marks standing then. A held deck that is still current
  takes a new one, since a wordless Reject on the last open slide holds the
  deck before the question is asked.
- **End.** With a product manager live, End ends it, which holds the deck
  (`endByHand`). With none, `POST .../sittings/end` holds it directly.
- **From the `hub` delivery that carried AFK-12520's change at 03:04 UTC on 1 Dec 2026, every press
  is a person's.** Before it a driver at Member pressed them. From that
  delivery, `answer`, `place`, `message`, `feedback`, `finish` and
  `end` under `.../sittings/` are person-only routes too
  (`PERSON_ONLY_ROUTES`, `notAPersonRefusal`), so a copy's driver or any
  other machine is refused each press, and the stage shows the refusal
  under the answers. Proof session's steps carrying a ref still press all
  but `feedback`. From the same delivery, the session's End route stays any
  Member's, but an End no person pressed (`byMachine`) holds the product
  manager's deck only where a slide on it was answered
  (`holdCurrentDeckIfAttended`), as a replacement's does.

`SITTING_RULES` is one task: `SITTING_TASK`, or `SITTING_TASK_FIRST` on a
product never sat. It says to handle each input as it arrives, to ask about
a slide with `ask_about_slide` and end the turn, never with `ask_questions`,
and to close at the end. Its three Redirect readings are the stage's. A
wake's task starts with `SITTING_OPENING`, which `promptBeneath`
recognises, along with the retired at-Mac and remote wordings. The stage's
read and `read_deck` both carry the deck's feedback.
`listExplorations` leaves every role job's session out, from the list and its
counts, even on its own `?session=` link (AFK-701), so an old Explorations
link to one is sent on through `/sessions/<id>` (`router.replace`) to its
role's page (since AFK-832). The rail's Explorations count leaves them out too, counting only
sessions whose link lands on that screen, and since AFK-685 only those
waiting on you in a turn you started (`explorationsWaiting` in
`SessionsList.tsx`, reading `LiveSessionSummary.userTurn` and
`needsYou(status, rest, 0)`). A role session waiting on you in a turn the
platform started is a stuck item in the Inbox instead, as is a stored card,
and the Inbox's count is the only badge for what needs you: Activity's row
carries none.

**A journey slide with a clip plays it, and its steps are chapters**
(AFK-520). `ClipPlayer.tsx` plays `StageSlide.clipUrl` with afk's own
controls: play, the time, mute and volume, speed (1×, 1.5×, 2×), full screen,
and a numbered tick per step on the scrubber.

- It never autoplays. It shows the first frame, and sound is on.
- Its caption says it was recorded at rehearsal, when, on this build, with
  setting up and tidying away cut.
- The step list follows the playhead through `clip.marks` (`stepAt`). Each
  marked step is a button that plays from its mark
  and shows its offset.
- On a handheld below `lg` (`(max-width: 1023px) and (pointer: coarse)`),
  Play opens the video full screen: iOS's `webkitEnterFullscreen`, or the
  video element's own full screen elsewhere. A ~3.4:1 clip can't be read on
  an upright phone.
- The *Driven live now* / *Away from the Mac* line is gone. A slide with a
  clip shows no still. A slide whose clip the retention sweep deleted says
  "Recording no longer kept". A slide with no clip keeps its still, and its
  steps read as the plan. `demo_decks.current_step` (migration 51) is no
  longer read or written: the live drive that set it is retired (AFK-521).

`read_deck` reads the deck back: the user's place, whether the end was
reached, and every slide with its id, its outcome and whether the product
manager asked about it. It is the first call `SITTING_RULES` and the assembly
briefings name, because a role is a fresh session per wake and the session at
a sitting is often not the assembler.

**A slide is corrected in place** (AFK-411). `edit_slide` takes a slide id from
`read_deck` and any of `title`, `line`, `points`, `design` (a design re-pinned, AFK-848) and `canvas_url`, with
the same bounds as `add_slide`; `points: []` clears them. It takes no
`steps` or `brief` since AFK-3480. It refuses a slide that is not
on the current deck, because a past deck is the record. It also refuses a slide
the user answered (accepted, rejected or redirected). It does not refuse a note
marked `noted`: that is the user moving past it, and a wrong count is usually
noticed after. Unlike `record_demo_outcome`, it is allowed while the deck is
being assembled. The stage redraws through the store's write nudge.
`SITTING_RULES` tells the product manager to correct an untrue slide with it.

**A slide is written for someone coming in cold** (AFK-469, from a client
product's sixth sitting). A slide is a headline title, a one-line summary, and `points`
(`demo_slides.points`, a JSON list): bullets saying what the user is looking
at, what changed, why it matters, and what each term means the first time the
deck uses it. On a note they are its items. `add_slide` and `edit_slide`
take them, `read_deck` returns them, a carried copy
keeps them, and the stage draws them under the line. A past deck's by-eye
slide reads the same way: its line the question, its `steps` the setup. `FEW_WORDS_RULE` also keeps the demo's machinery off a slide (AFK-487): no
setup script or its commands, rehearsal time, earlier sitting's failure,
owing deck, commit or hash, and a precondition the viewer needs is a point
stating the state. Journey steps are what people at the venue do and see, and
no step calls the setup script. `FEW_WORDS_RULE` describes that reader, never a size: no
slide tool's description names a length, and the bounds (`SLIDE_TITLE_MAX` and
its siblings) are `guardedText` refinements, so the served schema publishes no
`maxLength` either. A cap named to the presenter became the length it wrote to.

**A recurring deck was made from one build, on the demo tier** (AFK-470,
from AFK-463's split, until AFK-1955). The *integration tier* followed main,
and a Do verified there. The *demo tier* was where a sitting was held. A
kick-off shows the Roadmap and proposals, not a build, so its preparation
records none, and the product manager's briefing no longer carries the demo
tier's clause (`demoHoldClause` is gone). AFK-1869 retired the demo environment and `record_build` with it:

- **`record_build` is gone** (AFK-3739), after a release in which it only
  refused. `read_deck` returns no build, the stage's top line shows none, and
  the assembly's `/compact` names only the slide count.
- **The columns are gone:** AFK-3739's migration dropped
  `products.demo_hold_instruction`, `demo_decks.build` and
  `environments.deck_id`, once every place ran past AFK-1869.
- **A demo environment** (AFK-637, [ADR 0063](../../../../adr/0063-a-products-environments-are-declared-in-afk-environment-yaml-and-deployed-into-afks-cluster.md)).
  No product declares one: `demo: true` in `.afk/environment.yaml` is
  refused with the reason, and a leftover demo is torn down.
- **Nothing reads a held deck's build.** Since AFK-1868 the release train's
  candidate is stg's `/health` commit on every product, its soak counted from
  when the train first saw it there (`noteStgCommit`, `stgCommitFirstSeen`).
  `newestShownBuild` and the chains' `signoff` gate are gone. Where a chain's
  step names the journey gates (AFK-1867), the train also holds the candidate
  until both are met.

Every session afk spawns replaces the user's `playwright` MCP server with
one of its own, under the same name (AFK-565): `sessionPlaywright`, which
runs `@playwright/mcp --isolated --headless --idle-timeout 0 --config
<SCREENS_ROOT>/<session id>.json`, with an in-memory profile, so no peer
holds it and no sign-in outlives the session. Every spec builder
(`productSpec`, `todoSpec`, `clientDocsSpec`)
puts it in `mcpServers`.
