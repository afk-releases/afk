<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The briefing: where the doctrine lives" (cae24b2e-af2a-40ef-aeca-0161d2a0795f); change it there. -->

# The briefing: where the doctrine lives

## The briefing: where the doctrine lives

Every word the platform speaks to an agent at session start lives in
`src/lib/preambles.ts` — one builder function per altitude — bar the briefing of afk's go-ahead check, AFK-10941's replayed prompt kept word for word in `src/lib/go-ahead-check.ts` (`GO_AHEAD_PROMPT`, `goAheadPreamble`, AFK-10942).
**To read what a product session gets told, read `productPreamble`** — and
`explorePreamble`, the paragraph an exploration hears after it.

It was extracted out of `session-manager.ts` (TODO-96), where the doctrine and
the mechanism had been the same file: tuning a preamble and changing how
sessions start were one edit, in one of the hottest files in the codebase.

Rules of the module, and why:

- **Types only.** It imports nothing else — no store, no context assembly, no
  SDK. Every fact a sentence interpolates arrives as an argument, so a preamble
  assembles and reads back without a database. That is what makes prose
  testable, and `preambles.test.ts` is what it bought.
- **TypeScript, not markdown files.** A `?raw` import or `readFileSync` reads
  better but has to survive the standalone build's file tracing, and a preamble
  that goes missing in the deployed build but not in dev is a bad failure. As
  code it gets bundled, so it ships.
- **Each builder returns the whole append**, separators included. The spec
  builders in `session-specs.ts` are wiring: they resolve facts from the
  store and hand them over.
- **Thresholds are doctrine.** The codebase-pass nudge fires at
  `ARCH_PASS_NUDGE_THRESHOLD`, decided inside `productPreamble`.
  `commitsSinceArchPass` is a measurement; what counts as too many is a rule,
  and the rule lives with the sentence it triggers.

### The shared blocks

Named consts, composed by the altitudes:

| Block | Who hears it |
| --- | --- |
| `PLATFORM_MODEL` | every altitude — what the platform is, and what a todo and a document are |
| `PRODUCT_ALTITUDE` | everyone attached to a product |
| `LOOSE_ENDS_RULE` | the same, and the reason nothing files a todo per discovery |
| `PRODUCT_BOUNDARY_RULE` | a Do (`productPreamble` where it builds) and every Verify, of a change, a range or a plan, on every product: a product never needs afk to build, run or test itself, and afk adds only from outside (AFK-1855). It is a constraint in afk's goals, and [The product boundary](the-product-boundary.md) carries the full text, with its test and examples |
| `PRODUCT_DOCS_RULE`, `DOC_REACH_RULE` | wherever a session may write documents |
| `DOC_FOLDER_RULE`, `DOC_MARKDOWN_RULE`, `DOC_WRITING_RULE` | the two doc surfaces, product and client |
| `ON_ACTIVITY_RULE` | both of a todo's jobs, and only when the todo is actually on Activity |
| `DO_ON_THE_BOARD_RULE` | Do alone, beside the above — that the card is its own, and how it waits (`rest_until`, `wait_for`) places it |
| `EXPLORATION_NAME_RULE` | a product's exploration and a client's session — when to name itself (`set_title`) |
| `EPIC_OFFER_RULE` | the same two, bar a product's exploration whose product manager is on, which hears `EXPLORATION_HANDED_ON_RULE` (below) in its place — that an epic is offered on the card that puts the todos to the user (new, existing — the briefing lists the open ones — or none) and never made unasked (AFK-191, AFK-207, AFK-1317). The product manager hears `PRODUCT_MANAGER_EPIC_RULE` in its place: it makes the epic itself, with no card and no ask, the epic being its own record (the deck's information slide reported it until AFK-1955; AFK-496, [ADR 0041](../../../adr/0041-filing-and-readying-move-to-the-product-manager-on-a-role-product.md)). The codebase and UX passes and every other standing role hear `FINDER_EPIC_RULE` instead: what they file goes in no epic, so to upkeep, since only an exploration or the product manager makes an epic or puts a todo into one (AFK-2929, [ADR 0099](../../../adr/0099-only-an-exploration-or-the-product-manager-puts-a-todo-into-an-epic-and-found-work-goes-to-upkeep.md)) |
| `EXPLORATION_PLACING_RULE` | a product's exploration whose product manager is off — where filed work goes in the Plan is the user's call, asked as the last question on the filing card with a recommendation and a one-line reason, only when it files a new epic or milestone or would put a lone todo ahead of upkeep; it reads the order with `read_plan` and places on the answer with `place_item`, naming the answer's `answerId`; any other lone todo goes to upkeep with no question (AFK-3594, P4 of AFK-3553's plan), and from the `hub` delivery that carried AFK-13476's change at 19:33 UTC on 9 Dec 2026, so does a todo whose epic has left Plan, filed with no epic. Eval coverage: `exploration-places-what-it-files` |
| `EXPLORATION_HANDED_ON_RULE` | a product's exploration whose product manager is on, in place of `EPIC_OFFER_RULE`, `EXPLORATION_PLACING_RULE` and the criteria rule — afk hands what it files there, and each change it makes to a todo's title or body, to the product manager, which writes the criteria, records the decision on the Roadmap as the person's, groups the todos into an epic and places them; so it makes no epic, even one the person names, and asks neither where the work goes on Plan nor about an epic, joining an open epic by the epic test alone; the product manager asks it where it disagrees (AFK-10210; [Readiness, epics and acceptance criteria](../../entities/readiness-epics-and-acceptance-criteria.md)'s hand-on). Such an exploration is served neither `place_item`, `read_plan` nor `create_epic`. Eval coverage: `exploration-leaves-placing-to-the-product-manager`, and the product manager's side `product-manager-finishes-an-explorations-filings` |
| `HANDED_ON_ELSEWHERE_RULE` | a client's exploration, and a product's exploration whose product manager is off — on a product whose product manager is on, afk hands what it files or changes there to that product manager, so it makes no epic there, which `create_epic` refuses (AFK-10210). A client exploration's products list marks such a product `productManager: true` |
| `ORIGIN_ANSWER_RULE` | all four above — a product's exploration, a client's session, the codebase pass, and Do — that a Do on a todo it filed asks it first, and it answers with `answer_questions` by re-deriving, never by quoting its document (AFK-178, AFK-249, AFK-284) |
| `FILER_ANSWER_RULE` | Do, beside the above — that it found what it filed rather than designed it, so it forwards whatever is a decision (AFK-249); from the `hub` delivery that carried AFK-13476's change at 19:33 UTC on 9 Dec 2026, that it answers with its recommendation, since the todo being worked is filed and started, and forwards by `ORIGIN_FORWARD_RULE` |
| `ORIGIN_FORWARD_RULE` | from the `hub` delivery that carried AFK-13476's change at 19:33 UTC on 9 Dec 2026, inside `ORIGIN_ANSWER_RULE`, `PRODUCT_MANAGER_ORIGIN_ANSWER_RULE`, `FILER_ANSWER_RULE` and the routed message — that an origin forwards to the user only what the user's calls keep, or context only they hold, and forwards a call a role owns with `kind` naming it |
| `PLAN_RULE` | the same two — how a plan across todos is written, since its todos' Do sessions work from it |

Plus one **helper**, the same sanctioned sharing in a form that takes the ref
as an argument: `todoBody` states the todo. `agent-prose.test.ts` lists it
alongside the consts, so a paragraph repeated any other way still fails.

`ON_ACTIVITY_RULE` is the one conditional block, on the `attachmentsClause`
discipline: most todos are not on Activity, and a paragraph about a board they
are not on is context spent to say nothing. A todo that *is* on it needs it,
because `end_session`'s `stop` is the only way off the board a session holds,
and a session that does not know the board exists cannot be told to use it.
It also says that parking is not that: the need written, and an ending without
`stop` that leaves the card on the board.

### A product has two jobs too (AFK-157)

A session on a product is an **exploration**, started from a prompt typed into
Explorations, or a **codebase pass**, started from its button.
`PRODUCT_JOBS` in `session-specs.ts` maps each to its spec, and the start and
`relaunchFor` both read it. Only a pass is marked on its row, so an unmarked
product row revives as an exploration, and a resumed pass stays a pass.

Both are told their own ref (AFK-174): every session above a todo is minted
one from its todos' counter, its peer name carries it after its job (`afk/explore/AFK-174`, `afk/pass/AFK-397`), and
`selfRefClause` says it in the briefing so the session cites itself by ref in
what it writes, never by session id. A client exploration hears the same
sentence in `clientDocsPreamble`.

A row from before refs is minted one when it is revived (AFK-177): `resume`
calls `mintSessionRef` once the row is known to carry a resume handle and
before `relaunchFor` builds the spec, so the revived process answers to
`afk/explore/AFK-180` from its first turn. **Only the name is guaranteed.** The
briefing is recorded once per conversation
([ADR 0008](../../../adr/0008-the-briefing-is-recorded-once-per-conversation.md)), so the revival hears
`selfRefClause` only where that recording is inert — as it is on this account
today. Nothing depends on the sentence: the session reads its own name in
`ListAgents`, and `read_todo` on the ref says what it is. Saying it in the
waking message instead was refused, because a line the human did not type must
not enter the transcript as theirs. An old exploration nobody revives keeps no
ref and stays `afk/product`.

The pass runs `architectureSpec` — the product spec as it stands, that sentence
through `architecturePreamble`, and since AFK-191 the pill. It had the finish
beside it too, until AFK-265 took the declaration off every surface above a
todo ([ADR 0033](../../../adr/0033-the-platform-ends-a-finished-session-and-no-session-declares-its-own-finish.md)).
**It is the one session the platform names itself**: it is started from the
pass card's prefilled `ARCH_PASS_PROMPT` (on the Tech lead page since
AFK-832, on Overview before), so `titleFromPrompt` gave every
pass in a product's history the same sixty characters, and what it is was never
in doubt — its card already says `architecture`. `architecturePassTitle` writes
`Codebase pass · 16 Sep 2026` at birth instead, spelled with `formatDay`,
and the briefing asks it for no name at all. `promptBeneath` refuses to draw
`ARCH_PASS_PROMPT` beneath it, keyed on the prompt rather than the job so the
surface with no job to hand still agrees — and a user who edited the prefill
before sending gets their words back, because then they are theirs. The pane
needed a third shape for this, so `stillUnnamed` split off the half
`promptBeneath` could no longer answer: a null prompt-beneath used to mean the
title *was* the prompt, and a session the platform named has neither.

 An exploration runs `exploreSpec`,
which appends `EXPLORATION_RULE` through `explorePreamble`. It says an
exploration is **a conversation until the user says to build, file or plan**
(AFK-235): until then it answers and explores, ends its turns on the
conversation rather than on what could be filed, and holds back the work it
would recommend — the one exception to `LOOSE_ENDS_RULE`, stated here because an
exploration hears it after that rule. It also carries the design gate
`afk:do-todo` gives Do in its step 3, because an exploration runs no skill of
its own: drawn or written as a proposal is the user's call, and the session
asks before making either. Where the UX manager is on, `explorationRolesRule`
makes that call the UX manager's unless the user has already said, asked
`kind: ux` (AFK-3126); on any product with standing roles the same rule says a
question marked with a kind goes to that role, so a kind goes only on a call a
role owns and the direction shaped with the user stays unmarked. Where the architect takes questions (on, its Architecture accepted), the rule adds `EXPLORATION_SHAPE_RULE` (AFK-2431): a plan that changes the product's shape asks the architect `kind: architecture` before the filing card, carries its before-and-after board as that card's `design`, and files the build with a need on its trust todo ([The architect](../../the-architect.md)). It draws with `afk:design` and publishes with
`publish_design`, linking the result as `[title](design:<id>)` (AFK-847).
Neither needs an epic: a published design is a draft on the exploration, found
by the details pane's Designs section and moved to the work with
`move_design`, and a proposal is a draft on the exploration (`create_doc` with
`draft: true`). Both answers have to survive the trip down to
the Do sessions, so the paragraph says where each goes (AFK-308): a decline is
written into the plan's `## Decided` in so many words — not drawn, on the user's
call, and for which screens — and a design whose epic was declined has its
`design:` link and what it settled put in the body of **every** todo whose screens it covers,
not only the one it most concerns. Once the user says to, the yield is the todos
they authorise and, where it spans them, the plan or design on the epic offered
on their card ([ADR 0025](../../../adr/0025-epics-group-todos-and-take-a-ref-from-the-shared-counter.md)) — a draft
moved there, or a document with the design's link and what it settled. Until the
gate was said, an exploration asked for "a design" wrote a proposal for 100
minutes and filed a todo to hang it on, holding a canvas it never mentioned.
Until AFK-235 the gate also offered the epic, and AFK-218, asked what else a
pane might hold, carded its scope on turn one and offered an epic before drawing
anything.

A plan it writes across todos is what their Do sessions work from, so
`PLAN_RULE` follows `EXPLORATION_RULE` and says how one is written (AFK-180).
`## Decided` comes first: the user's card answers, led by the form and the
screens it changes. The derivation follows, and that is where the user's review
goes. Each part of the plan belongs to exactly one todo. A plan that widens where
something lives or who it reaches lists every screen that shows that thing,
including those saying why something waits or what a session is handed, and
what each shows from then on (AFK-621): AFK-568 and AFK-607 each moved a thing
up to the client and missed such a screen. The product manager's
`ACCEPTANCE_ROLE_CLAUSE` asks the same of criteria. Nothing in the plan is
left for a Do to bring to the user: once the user has said to build, file or
plan, and the plan spans todos, the exploration invokes the `grilling` skill on
the draft before the cards go up (AFK-321). A fact is looked up, a decision is
put to the user, and what only building or running something can answer becomes
a todo its siblings `needs` — never an open question on a build todo. Until
AFK-321 the paragraph closed with a `## Left open` section, and explorations used
it to defer what could have been settled: AFK-312, AFK-274, AFK-213, AFK-272 and
AFK-230 all filed one, and every item in them was later answered by a Do or an
ADR, each costing a round trip — the Do asks the origin, which cannot answer and
forwards, while sibling todos build against a seam nobody has decided. The
trigger is stated in full (\"once the user has said to build, file or plan\")
rather than leaned on `EXPLORATION_RULE`, because a client session hears
`PLAN_RULE` and never that one, and a trigger the session judges for itself
pulls conversations toward plans. Filed plans keep their section, and a briefing
is frozen at a session's birth ([ADR 0008](../../../adr/0008-the-briefing-is-recorded-once-per-conversation.md)),
so explorations already running keep the old sentence. Each filed
body carries a **Seams.** paragraph naming its filed siblings by ref, and the card
that puts the todos to the user says their Do sessions will work from the plan.
It deliberately does not say the plan *answers* them: nothing routes their
questions to it yet (AFK-178), and a briefing is frozen at a session's birth
([ADR 0008](../../../adr/0008-the-briefing-is-recorded-once-per-conversation.md)), so a stronger sentence
landed early would stay false in every session born before the routing. It is a
procedure in a preamble for the design gate's reason, since an exploration runs
no skill of its own. The exploration that drew *Explorations as containers*
(AFK-182) shows what it prevents: three todos whose Do sessions put twelve
derivable cards to the user, several of them seams no body claimed.

An exploration's skills gain `afk:design` for the reason Do's have it. A client exploration hears none of this but `PLAN_RULE`,
`EXPLORATION_NAME_RULE`, `EPIC_OFFER_RULE` and `HANDED_ON_ELSEWHERE_RULE`, because it files todos onto its products too: it holds
no canvas and draws no screens, and its own briefing routes a design ask to the
product it belongs to.

There was a third, `SESSION_FINISH_RULE`, at all three of these altitudes. It
went with AFK-265: a session declares no finish, and no paragraph replaced it
([ADR 0033](../../../adr/0033-the-platform-ends-a-finished-session-and-no-session-declares-its-own-finish.md)).

### A todo has one job

The todo is the one altitude where attaching does not settle what the session
is for. **Do** grills, draws if the pixels want it, implements in a worktree,
lands it and closes it — it is what **▶ Start** runs, and it is the only job a
todo session is started for. Only one session runs on a todo at a time.

Until AFK-154 there were six. Refine, Design, Architect and Implement were the
line — four passes a todo was put through one after another — and all four went
once nobody had pressed one in days ([ADR 0014](../../../adr/0014-the-line-is-retired-and-start-runs-do.md)).
Chat, the todo loaded as context with nothing asked of it, went in AFK-661.

Which job is a **mode**: `TODO_MODES` in `session-specs.ts`, one row per job
carrying the button label, the session-title prefix, the spec builder and the
opening line. The vocabulary is `TODO_SESSION_MODES` in `domain/jobs.ts` — `do`
alone, what the wire speaks (`POST /api/todos/<id>/sessions` takes
`{"mode":"do"}`), and what a start is validated against.

The mode is also a column on `sessions`. Migration 94 wrote `do` onto the
mode-less rows from before there were modes. A row may also name a job that is
gone — `chat`, or one of the four the line ran — and it keeps that name, so its
pill and title still say what it was and it opens and reads as it did. It is
history only: migration 94 cleared its `cli_session_id`, and `isResumable` in
`domain/sessions.ts` refuses to revive any todo session whose mode is not `do`, so its
panel reads *transcript only*. `relaunchFor` rebuilds a resumed session's spec
from the row alone, and on a todo that is always Do's.

### Start puts the todo on Activity (AFK-119, AFK-154)

**Pressing Start marks the todo** (`todos.on_activity_at`) before its Do
session's row is written, so the row is born onto a card. The board is the
answer to what is in flight, and a sitting that grills, builds, lands and closes
is in flight by any reading.

A Do session **does not place its card** (AFK-573, AFK-574). Which column it
sits in — Waiting on people, Blocked, Building, Verifying, Landing, Proving or Done
(AFK-1747, AFK-2290) — is worked out by `columnFor` from who the card waits on: whether a
session is live and what its card says, and what a resting Do waits on. A live
Do is in Building whatever it has got to, and a Do waiting on its Verify is in
Verifying. `set_stage` is retired, and the `sessions` stage columns
(`stage`, `stage_at`, `stage_explicit`, `derived_stage`, `derived_stage_at`)
are no longer written; they stay because migrations go forward. The
policy is `src/lib/standing.ts` and `src/lib/activity.ts`, which hold everything about the board that
does not run — which column a card sits in and what it says (`standing.ts`,
where every surface reads where an open todo stands, AFK-2011), when a Done card
leaves — so all of it is exercised with no database, no process and no clock.

Three things about it are worth knowing before reading the code:

- **How a Do waits is what moves its card.** A Do that ends without closing
  its todo leaves a **parked** card, placed by what it rests on, or in Needs
  you when nothing will wake it. That is how an abandoned or errored sitting
  stops being silent. Starting it again puts it back in Building.
- **Closing sends a card to Done** from wherever it was, and the sweep retires
  it once its work is pushed and six hours have passed
  ([ADR 0004](../../../adr/0004-a-background-sweep-retires-done-cards.md)), on every
  product. A product with a live demo cadence held its cards to its decks
  (AFK-340, AFK-382) until AFK-1955 retired the cadence
  ([ADR 0026](../../../adr/0026-activity-is-the-todos-in-flight-and-done-holds-a-card-six-hours.md)).
- **Coming off is conversational.** `end_session` takes an optional `stop`,
  which clears the mark and then ends exactly as it always did. With nothing
  live to tell, the todo pane offers `Take off Activity` in its `⋯`.
- **Parking is the opposite of coming off** (AFK-145). A session told to park
  its todo writes what it waits on as `needs` and ends *without* `stop`, so the
  card stays where it is, reads `parked`, and carries the needs mark until the
  need is done. The board's word and the sessions' word are the same act:
  before this, `ON_ACTIVITY_RULE` named only the way off, so a session told to
  park took `stop` and the card vanished.

**Start is held back while a need is unmet** (AFK-170,
[ADR 0019](../../../adr/0019-a-todo-can-need-another-and-start-is-held-back-until-it-is-done.md)). The todo pane greys it,
and `POST /api/todos/[id]/sessions` refuses a Do on such a todo unless the body
says `despiteNeeds` — which is what the pane's **Start anyway** sends — so every
way of pressing Start agrees. From the `hub` delivery that carried AFK-11146's change at 08:12 UTC on 30 Nov 2026, the route also lets a press that reads Revive (`revive: true`) past them, which the pane never greys, and a Revive whose Do can't be resumed after all is refused while they are unmet (`unresumedStart`). A Do started that way hears `unmetNeedsClause` in
its briefing, naming what is not done; the clause is read at spawn, so a revival
after the need has landed hears nothing of it.

No ceiling holds a hand Start back. The line had one — four sessions at once, with
finished stages queued in memory for a slot — and it went with the line, because
a Do starts on a press, and nothing but the todo's own unmet needs refuses one.
The one ceiling now is the ready sweep's (AFK-241, AFK-253,
[ADR 0028](../../../adr/0028-a-running-epic-is-advanced-by-a-sweep-over-todo-state-up-to-a-cap-on-live-do-sessions.md),
[ADR 0029](../../../adr/0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md), as replaced by
[ADR 0084](../../../adr/0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md)). The sweep starts
startable todos from the head of each product's order only while their cell has room
(AFK-1188, [ADR 0087](../../../adr/0087-room-for-dos-is-each-cells-the-m5-is-a-local-cell-a-cell-pauses-clients-share-it-by-weight.md)): off a hub, fewer live Do
sessions than the local cell's ceiling, hand starts included; on a hub, the cell's memory
budget. A paused cell starts nothing, and after the current turn or now it revives none of its
rests either; a full cell's free slot goes to the client lowest on `(live + 1) / weight`. A Do woken only to answer
another Do's questions (`wokenByRoute`) is left out of the count until the
user speaks to it (`slotDos`, AFK-673), and so is the pill's `live` and
Activity's header (`runningCount`). The machine's load holds nothing: the
load line (AFK-549) went with AFK-9801. An epic is not started:
its pane readies its members (AFK-256). It queues nothing
and never refuses or delays a press. Activity's header counts
the todo cards with a session live on them, a card whose Verify's session is
live included (AFK-1747). Explorations are not on the board
([ADR 0026](../../../adr/0026-activity-is-the-todos-in-flight-and-done-holds-a-card-six-hours.md)).

### What each job is handed

`todoPreamble` is an **extension** of `productPreamble`, because a Do lands
code: the landing protocol, the run control and the peer announcement are as
true of it as of the product altitude. `agent-prose.test.ts` checks the
extensions against each other — an extension repeating its base wholesale is
exempt, but the paragraph that says *which* session this is has to differ.

**The allowlist is a boundary, not a convenience.** `skills: [...]` hides what is
not on it *and* makes the Skill tool refuse it. Do's list is `afk:do-todo`,
`afk:design` and the grilling trio. `afk:design` is
afk's own drawing skill (AFK-847, epic AFK-844): a session draws boards in
`afk-design/<slug>/` under its temporary directory and publishes them to afk's
design store with `publish_design`, whatever the client's Claude account —
Claude Code's `/design` became the user's command alone on CLI 2.1.296, and the
Artifact tool's Design type needs a subscription. Every product spec carries
`afk:design` too, so a role or a pass can draw. No session has the Artifact
tool or its skills (AFK-850): `sessionSettings` sends `enableArtifact: false`
to every session, the tier included, so nothing a session makes lands on
claude.ai and drawing needs no Claude subscription. `afk:design` is there
because `afk:do-todo` has a
design gate of its own (AFK-120): the closing question of its grilling interview
is a recommendation on whether the change wants drawing, and on a yes it draws,
publishes and refines in a loop before it builds, putting the design's
`design:` link and what it settled in the closing body. The Do's briefing names
its todo's and its epic's designs as `design:` links beside their documents. A decision already made answers the question
without asking it (AFK-179, AFK-207, AFK-308), for the screens that decision
covers: a design attached to the todo or on the epic it is in, or a plan on
either whose `## Decided` says the work was deliberately left undrawn. Silence
is not one of them — a plan that says nothing about form leaves the question
standing — and a todo that changes no screen at all is exempted rather than
answered: the Do says so in its closing body and asks nothing. Which of the four
applied is what that body records, which is how the cost of the gate is
countable at all. An omitted skill is hidden rather than
out-ranked, so a gate whose yes led nowhere would be worse than no gate.

**Each job's wiring is its profile** (AFK-1103). `JOB_PROFILE` in
`job-profiles.ts` states, for every session job, its family (the segment its
name carries: `do`, `explore`, `pass`, `role`, `verify` for a Verify (AFK-1746), `driver` for a click op's driver (AFK-10220) or, from the `hub` delivery that carried AFK-10942's change at 09:06 UTC on 1 Dec 2026, `check` for afk's go-ahead check), its noun ("codebase
pass", "UX manager"), its skills and, for a pass, the title the platform
writes. `peerJob`, the store's `jobOf`, the Inbox's From, the side door, the
todo preview, a Do's `drawnOrigin` and `routeFromRole` read it rather than
restating which jobs are passes, and `specFor` is the one place a start, a
revival and an adoption pick a spec. Every product job above a todo holds the
three pass skills, `afk:design` and the grilling trio. A skill whose steps call
tools only one seat is served is that seat's alone (AFK-2019): `afk:do-todo`
rests and asks for a Verify, which only a Do can, and `afk:transcript-review`
reads what only the Security lead is served, so the Security lead holds it
beside the rest. The tech lead and the Security lead held `afk:commit-review`
from AFK-1103 until AFK-1751, which retired per-commit review and the skill
with it. A client exploration holds the trio alone, and since AFK-2019 its
surface serves `ask_questions` and `set_agenda`, so its card is answered live in
its own conversation. Since AFK-8606, where its person isn't in its turn (or it
asks through `afk-tool`), its questions are stored at its client
(`clientStoreHooks`, a `deferred_questions` row naming `client_id` and no
product), so it is served `withdraw_questions` too. `agent-prose.test.ts` holds each seat's briefing, skills
and wakes to the tools that seat is served. `wakeRole` refuses a wake whose task names an `afk:` skill its job
lacks (`skill-off`, logged), and `job-profiles.test.ts` holds every registered
wake task to its jobs' skills, which turns AFK-393's bug into an assertion.

**Every product briefing lists the policies a change is judged against**
(AFK-1742, `policiesBlock` in `policies.ts`, read in one statement by the
store's `policyDocsFor`). A policy with a shape (AFK-3345: an `Applies to:`
line before its first heading, or `##` parts whose first line is one) is listed
by what it applies to, its core's headings and each part with its globs, and
the session reads the core and each part its change touches by `section`. From
the `hub` delivery that carried AFK-13515's change at 19:33 UTC on 9 Dec 2026, the briefing names no glob
of a shaped policy: its line says it applies to every change, or to the paths
its opening `Applies to:` line names, and each part is a `Part:` line by
heading alone, a part that takes another's paths included. In their place,
`read_doc` with `paths` (and `repo`, where the product has more than one) on
the policy `policyDocsFor` picks answers whether it applies to those paths,
the headings of its core, and the parts they meet, by `policyReach`, as a change
Verify's quote is decided (`policyPartsMet` in `tools/docs.ts`, `partsMet` in
`policies.ts`); on any other document, beside `section` or `version`, or with
a repo the product lacks, it is refused. The globs ran to about 32,000
characters on afk by 9 Dec 2026. One
with no shape is listed by id, and by its headings where it is too long to
read whole. No line states a size. A change Verify gets the rules themselves
instead: its first message (`verifyTask`, from `briefOf`) quotes, in a fence
from the store as the round starts, each shaped policy's core and the
parts the branch's paths touch in the round's repo (`verifyRulesBlock`), names
the parts it doesn't quote by heading alone, says where a policy doesn't apply
at all, and quotes every part where the paths couldn't be read. From the `hub` delivery that carries AFK-13630's change, a policy that doesn't apply gets one line naming no glob: its title and doc_id, and that the branch touches none of the paths its opening `Applies to:` line names in the round's repo, in the words the briefing's Policies block uses. From the `hub`
delivery that carried AFK-11679's change at 08:12 UTC on 30 Nov 2026, a quoted part's `Applies to:` line
gives way to the globs this branch's paths matched (`quotedPart`); from the
`hub` delivery that carried AFK-12682's change at 05:47 UTC on 2 Dec 2026, no `Applies to:` line is
quoted at all, and `quotedPart` is gone. A
part's line may take another part's globs by naming it, `part "<heading>"`
outside backticks, resolved in `policyShape` once every part is read and
listed in the briefing as "the paths of part …" until the `hub` delivery that carried AFK-13515's change at 19:33 UTC on 9 Dec 2026, and by heading alone since; a name no part's heading has
takes nothing, and `policyWarning` names it on the write. So its briefing
lists a shaped policy by its scope and core, with no `Part:` line
(`assembleProductContext`'s `policiesQuoted`, which `verifySpec` sets for a
change round, AFK-8819): the parts' globs ran to about 10k tokens on afk, and
the brief had already used them. A plan or range Verify is quoted no rules, so
its briefing keeps the parts, as a Do's and a role's do. A glob written `<repo>:<glob>` matches only in that repo. A rule (a
heading at `###` or deeper, its text running to the next heading) that opens
with its statement, a blockquote first under its heading, is quoted as its
heading and statement alone, and the policy's quote then carries a line
saying a rule is read whole with `read_doc` by its number or name as
`section` (AFK-6731). A rule with none, and a section's text above its first
rule, are quoted word for word. From the `hub` delivery that carried
AFK-12682's change at 05:47 UTC on 2 Dec 2026, a Verify is quoted of each section only its heading, its
record line (the first line starting `Record:` above its first rule), and
each rule's heading with its statement under it, or with "(No statement yet:
read it whole with read_doc.)" where it has none (`rulesIn`, `NO_STATEMENT`);
a section's prose and every rule's body are left out, and one line under each
policy (`readWholeLine`) says any section or rule is read in full with
`read_doc`. From the `hub` delivery that carries AFK-13630's change, no record line is quoted either: a Verify is quoted of each section its heading and each rule's heading with its statement, and `readWholeLine` says each section's record is named on its `Record:` line, which `read_doc` with the section's heading returns. A section with no rule heading at all, such as a starter text's
numbered list adopted as it stands, is quoted whole but for its `Applies to:`
line, so its rules still reach a Verify until the product's tech lead adopts a starter text whose rules have headings (AFK-12739 gave afk's texts them, and the starter wave tells each tech lead since the `hub` delivery that carried its change at 20:42 UTC on 4 Dec 2026).
The tests in `policies.test.ts` read the quoted block line by line and fail
on any line of another kind. A statement is one sentence of what the rule
requires, its why and the rest in the rule's body (AFK-9071): `edit_doc` and
`update_doc` warn, in `evidenceWarning`, where a write to a policy leaves a
statement longer than one sentence and longer than it was (`statementsLengthened`
in `rule-text.ts`). `read_rule_use` lists the rules with no statement as
`unstated`, and each owner's pass gives each one; it gives each statement's
`statementLength`, `statementGrew` and `sentences`, and lists those of more
than one sentence as `longStatements`, which each owner's pass cuts to one.
From the `hub` delivery that carried AFK-12682's change at 05:47 UTC on 2 Dec 2026, it also gives each
section's `proseLength` (its text between its heading and its first rule, its
`Applies to:` and `Record:` lines left out, `proseLength` in `policies.ts`)
and `proseGrew`, and lists each section with no rule heading as `ruleless`;
the owners' words (`ruleTextHolds`, `ruleUseStep`) and both pass skills say a
requirement belongs in a rule with its statement, never in a section's prose,
which no Verify is quoted, and each pass moves one found there into a rule.

**Sessions that file see the epics they could join** (AFK-1317).
`assembleProductContext` takes `{ epics }`, and with it lists under
`### Epics` the product's open epics and those whose last member closed within
14 days (`EPIC_DELIVERED_DAYS`), homed there or with a member there: ref, label
and title, one line each (`epicsForBriefing`, `epicsBlock`). An epic with no
members yet is in neither. A member here does not bring in an epic homed where
this product cannot read by right (`reachableEpics`, `productReads`, AFK-1494):
another client's title reaches the briefing only once that client grants its
product, and a client exploration's list keeps to its own client's products. `productSpec` asks for it for an exploration and a
pass, and `roleSpec` for the product manager alone; a client exploration's
briefing lists its products' epics the same way. A Do seldom files and would
pay for every line, so its briefing leaves them out and `get_context`, which
always lists them, is where it reads them. Until then new work avoided
existing epics: in the 21 days to 18 Oct 2026, 78 todos explorations filed
named another session's epic in their own body and 12 joined it.

**A Verify's briefing is the same for every Verify of a product** (AFK-8821).
`assembleProductContext` also takes `{ counts }`, true by default; `verifySpec`
passes `counts: false` for every kind of Verify. Then the context leaves out what
moves as the board does: the `Todos:` line keeps only its ref-prefix sentence
behind "`list_todos` lists them", a doc list's tail reads `…and more` without its
number, and a sibling product is named without its document count. A change
Verify's briefing (`verifyPreamble`) names no todo and no session either: its
brief (`verifyTask`) opens with `You are AFK-N's Verify (afk/verify/AFK-N).`
So a Verify's system prompt reads byte for byte like the last one's, and it reads
the prompt cache that Verify wrote within the hour, where each used to write
about 30k tokens of its own at twice the input price. A plan Verify's and a range
Verify's briefings still name their exploration and target.

Since AFK-2929 ([ADR 0099](../../../adr/0099-only-an-exploration-or-the-product-manager-puts-a-todo-into-an-epic-and-found-work-goes-to-upkeep.md)) found
work goes to upkeep, and every finder-facing sentence says so with one test:
would the epic be undelivered without it? `EPIC_HINT`, `LOOSE_ENDS_RULE`,
`FOUND_WORK_FILING_RULE`, `ORIGIN_ANSWER_RULE` and its product manager twin,
`LOOSE_END_MOVES`, `EXPLORATION_RULE`, `originClause`, `DRAFT_HOW`, the work
review's move 3 and the Delivery lead's briefing each say that only an
exploration or the product manager puts a todo into an epic: it files a
Do's finding there itself (`mine: true`) or forwards the draft with `epic`.
A Do files into no epic, and its draft names none. `LOOSE_ENDS_RULE` also
bounds the fold-in: a fix up to about half the size of the change it rides
in, tests included, is folded in without asking and named in the commit and
closing bodies, unless it needs a migration, touches a guardrail file,
reaches another repo or product, needs its own live proof, or changes a
policy or a standard. `FOUND_WORK_FILING_RULE` asks a finder to say how the
thing was seen (once or repeatedly, observed or inferred) and who it hits,
and to add a dated "Seen again by …" line to a todo already filed rather
than file a second.

An epic has no session of its own: its Chat (AFK-258) went in AFK-661, so
`SESSION_ALTITUDES` is client, product and todo.

### The product manager works through the Inbox, and holds the kick-off (AFK-1955)

The product manager's own paragraphs are `productManagerExtra` in
`session-specs.ts`, read at session start (adr/0008): `goalsRoleClause`,
`goalsInUseClause`, `ACCEPTANCE_ROLE_CLAUSE` and `PRODUCT_MANAGER_INBOX_CLAUSE`,
beside its `ROLE_COPY` entry's `docShape`. `goalsInUseClause` (AFK-2880) is
told only where the accepted Ops policy names places the product serves people
from (`servingPlaces` in `ops-wakes.ts`, the decider Releases' mark reads too),
and names them: the Roadmap says what measures each goal in use and where it
is collected, a goal nothing measures gets a todo, and that work collects only
what the Security standard's *Classes of data* allows, asking first as a
question of kind `security` where the standard is silent. Since AFK-1955 (P5 of AFK-1909's plan) they say:

- **It reaches the user through the Inbox, never a recurring deck.** What
  blocks work is a stored question; direction is a proposal (`propose`);
  *What to place next* comes when the platform asks for it (`place_next`).
- **The one sitting left is the kick-off**, which the platform wakes it to
  prepare when it is first switched on, and again when the user holds one
  (`KICK_OFF_TASK`, `HOLD_KICK_OFF_TASK`; [Finishing, the kick-off and the
  sitting](finishing-the-kick-off-and-the-sitting.md)). At a kick-off it asks
  nothing with `ask_questions` (`SITTING_RULES`).
- **How the Roadmap is kept** (the plan's Derived): rewritten whole only at a
  kick-off's close (`ROADMAP_FOLD_RULE`); otherwise an answer edits only the
  part it changes, with `edit_doc`, since short sessions on other items may
  be editing it beside it. `docShape` says the same, and no longer names
  "what the next demo is for".

Two clauses went with the recurring deck: `demoHoldClause`, how a deck's
build reached the demo tier (AFK-470), and `assemblyCutoffClause`, what
"since the last demo" meant for an assembly (AFK-378). Every sentence that
promised a decision "one line on the next deck's information slide"
(`PRODUCT_MANAGER_EPIC_RULE`, the loose-end moves, the work review's step 3,
`STANDARD_SETTLES_RULE`) now says the decision lives on what was filed or
written.

### Handing a command to the human

Another thing parks on the permission slot, beside `ask_questions`:
**`request_command`** (AFK-276,
[ADR 0034](../../../adr/0034-a-session-hands-over-a-command-and-the-card-places-it-without-running-it.md)). A session that needs
something only a person has — a secret in their head, an account that is theirs
— hands over a command, and its card places it at a prompt in the terminal
without running it. The session learns whether it ran and whatever note was
typed beside that, and never the terminal.

It is on the slot for the reason a grill is: a card is a tool call frozen on a
human, so the session reads `awaiting_permission`, `needsYou` is true, the
surfaces say so and the phone buzzes — all without a line of code of its own. Unlike
a grill there is no queue behind it, so the card lives and dies with the parked
call, and an interrupt takes it down with the turn. The card settles it through
`POST /api/sessions/[id]/permission`, the route that already resolves that
slot, rather than a second way to answer one question. Like `ask_questions` the
tool is served only where a callback to a human was injected, so an outside
session on the HTTP MCP route is never handed a card nobody can see.

### The card is the Do's

A Do session holds its todo's card, and nothing else does. Since AFK-574 it no
longer says which column the card is in. `set_stage` is gone, since the column
follows who the card waits on. What still marks a Do is
`DoSessionHooks.holdsCard`: `harness-mcp.ts` serves `rest_until` and
`wait_for`, and keeps a reopened own todo on Activity (AFK-453), exactly when
it is handed it. `doSessionHooks` in `session-hooks.ts` hands it over; the
hooks are resolved through the manager by id (`launchManager()`) rather than by capturing the
object, because a revival replaces the object under the same row. The
finish is a Do's too: `DoSessionHooks.finish` (`endAfterTurn`) is what
`end_session`, `rest_until`, `wait_for` and closing its own todo reach, and
`end_session` is served only with it (AFK-101). An exploration or a role is
handed `SessionHooks`, which carries only the answering every session has
(`answerQuestions`, `answerStale`) — see **An exploration names itself**,
below.

`DO_ON_THE_BOARD_RULE` tells a Do that the card is its own and that how it
waits places it. A tool no sentence names goes uncalled: 76 of 76 sessions
never called the old `set_activity` before its rule landed (AFK-110). So the
rule names `rest_until` and `wait_for`.

`set_stage` also released the session that filed the todo once grilling
ended (AFK-178). That release now happens on the Do's first `Edit`, `Write`
or `git … commit` (`startsBuilding`, the AFK-369 signal), and when the Do
comes to rest. A `Write` or `Edit` under an `afk-design/` folder in a
temporary directory is drawing, not building (`drawsInScratch`, AFK-847), so
a Do that draws while still grilling keeps its origins awake.

Until AFK-188 the same call carried an **activity line**: a present-tense
sentence the session kept current, drawn under the todo's title and as its
second line in the sessions list. Nobody read it, and the rule asking for it
cost a round trip a session, so the words, `ACTIVITY_RULE` and
`LiveSession.activity` went. `SessionsList`'s second line is the session's own
title.

The board has no durable half any more. It drew one pill per mode that had
ever run, counted from the `sessions` table, until AFK-186 took the pills off
the row and deleted the count; what has run on a todo is the pane's sessions
list.

### An exploration names itself (AFK-175)

An exploration read *needs you* at every idle turn, whether it had stopped to
ask something or had finished and had nothing left to say, because nothing let
it finish. And its title was its prompt's first sixty characters for ever,
because nothing renamed a session. [ADR 0021](../../../adr/0021-an-exploration-names-itself-and-ends-itself.md)
answered both with tools of its own, on both surfaces an exploration runs on —
the product surface without a todo, which a codebase pass shares, and the
client surface with a session — from `src/lib/tools/exploration.ts`.

**Half of that ADR was reversed by AFK-265**
([ADR 0033](../../../adr/0033-the-platform-ends-a-finished-session-and-no-session-declares-its-own-finish.md)): the name is still the
session's own, and the finish is the platform's. What these surfaces serve now
is:

- **`set_title`** rewrites `sessions.title`, capped as `add_todo`'s title is
  (`todoTitleSchema`). It needs only the session id, so it is served wherever
  there is a session. The prompt is not lost: its first `user_input` event keeps
  it whole (`firstPromptBySession`), and the Explorations row shows it beneath
  the name — only once the session has renamed
  itself (`promptBeneath` in `wakes.ts`), so an unrenamed one still reads as
  its prompt alone rather than saying its opening twice. It takes the title
  alone: its `label` (AFK-185, AFK-191) went with AFK-207, because the pill is
  an epic's now ([ADR 0025](../../../adr/0025-epics-group-todos-and-take-a-ref-from-the-shared-counter.md)), and
  so did `POST /api/sessions/[id]/label` and the editor behind the
  exploration's pill. Since AFK-208 an exploration wears no pill at all, and
  the only pill editor is the epic pane's; AFK-209 dropped `sessions.label` once
  migration 19 had carried each label to an epic.
- **`create_epic`** and **`update_epic`** make and name epics, and stay on
  these surfaces; since AFK-2929 `create_epic` is served only to an
  exploration and the product manager (`plansEpics` in `domain/jobs.ts`), and
  since AFK-10210 to no product exploration whose product manager is on, and
  it refuses any exploration an epic homed on such a product. `epic` on `add_todo`
  and `update_todo` is served on every surface, but a non-null one is
  refused from anyone but an exploration or the product manager
  (`mayJoinEpics`): a Do, another role, a pass, a Verify and the HTTP door
  hear that found work goes to upkeep. `epic: null` is anybody's. See
  [ADR 0099](../../../adr/0099-only-an-exploration-or-the-product-manager-puts-a-todo-into-an-epic-and-found-work-goes-to-upkeep.md).
- **`read_plan`** and **`place_item`** are a product exploration's alone,
  where its product manager is off (`exploration-placing` in `harness-mcp.ts`,
  AFK-3594; AFK-10210 took them from one whose product manager is on, which
  places with `place_epic`, a lone todo of the exploration's included): the order as
  `read_roadmap` reads it, and placing an item at the top, after a placed
  item, at the end or into a milestone, refused unless `answer` is a person's
  answer to a question this exploration asked (`personAnswerRefusal` in
  `place.ts`). Every answer an asker hears carries that id: a live card's is
  `event:<seq>`, its `question_answered` event, and a stored card's answer
  line names its question's id.
- **`claim_found_work`** settles the found work the platform offered an
  epic's creator once (AFK-2929): the refs it names stay in the epic, and
  the rest of what was offered goes to upkeep at once. It is served on these
  surfaces and the roles', and accepted from the epic's creator or a session
  of its role on that product.
- **No `end_session`.** It took no `stop`, since there is no mark to clear,
  which left it as a bare declaration — and a declaration is exactly what the
  rest verdict replaced. It went with AFK-265, along with
  `SESSION_FINISH_RULE`, at both altitudes and on the codebase pass.

`EXPLORATION_NAME_RULE` says when to name it — on filing todos, writing a
document or publishing a design. Nothing says when it is over: the platform
reads that off the end of its turn and ends it ten minutes after a `finished`
verdict, and no paragraph replaced the finish rule, because telling a session
that a model reads its last message is an invitation to write for the
classifier. What ADR 0021 bought — **idle means needs-you again** — the
verdict buys better, and its own rejection of reading idle-having-yielded as
finished still holds: a kickoff that filed five todos and stopped to ask about
the sixth needs you, and the classifier is right about that one because it
reads the question.

### A pill is earned, and granted (AFK-191)

The three sentences were one until AFK-191, and the middle of them was wrong.
AFK-185 asked for a label beside the title and got it: of the first twelve
labelled sessions **two had filed no todos at all and a third had filed one**,
so a quarter of the pills grouped nothing. A pill's whole purpose is to say at
a glance which session a run of todos came from, and one that groups nothing
makes every other pill on the board worth less.

So the rule said a pill is **earned by filing todos and granted by the user**.
Since AFK-207 the group is an epic, and `EPIC_OFFER_RULE` carries the same grant:
never make one unasked. The offer rides the card that authorises the todos, which
the session is putting up anyway, so it costs no round trip of its own. That card
offers a new epic named for the work, against none, while joining an open epic
is the filer's own call by the epic test, never a question (AFK-3126; until then
the card offered an existing one too); since AFK-1317 it points at the briefing's list of open epics,
and its "recommends none for a single todo" is gone, since a lone follow-on is
exactly the todo that belongs in the epic it corrects. A plan spanning the todos
is offered its epic on that same card (AFK-235; from AFK-207 until then it was
offered earlier, on the card that settled the form), and on the yes the plan
goes on it. A declined epic records nothing.

**The codebase pass heard this one until AFK-2929**, which gave it
`FINDER_EPIC_RULE` instead: what it files is found work, which goes to
upkeep, and it holds no `create_epic`. It files todos in quantity — the
strongest case for a pill there was — and had been served `set_title`,
`end_session` and `ask_questions` through the surface it shares with an
exploration while no sentence anywhere named one of them. It heard the finish
beside the pill from AFK-191 until AFK-265, which took both the rule and the
tool. It hears no naming rule, for the reason below. Since AFK-284 it hears
`ORIGIN_ANSWER_RULE` too, whole rather than the finder's half: the same
surface had been serving it `answer_questions` all along, and now the route
reaches it.
