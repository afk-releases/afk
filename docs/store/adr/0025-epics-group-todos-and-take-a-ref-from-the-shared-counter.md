<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0025 Epics group todos, and take a ref from the shared counter" (0c158338-6318-418e-80ed-ead522ef8fc1); change it there. -->

# 0025 Epics group todos, and take a ref from the shared counter

Status: accepted. Narrows the Entity model's refusal of epics, and leaves its refusal of sub-todos standing. Landed as AFK-205, piece 1 of the exploration design Epics as first-class things (AFK-204). The later pieces extend this record as they land: documents on epics (AFK-206), the tools that write them (AFK-207), the pane (AFK-208) and the backfill from labels (AFK-209).

## Why

Grouping lived on the session. `sessions.label` gave a group its words, `todos.creator_session_id` said which todos were in it, and every surface that grouped todos resolved a todo's filer and wore that filer's pill. So everything an exploration filed wore the pill, including strays it had no business grouping: a defect a client's kickoff exploration tripped over on afk, or loose ends a revived origin filed while answering a Do's grill. Four of the fourteen labelled explorations filed across two products. Two of those were real groups and two were strays.

Membership needed to be a fact of its own, separate from origin. Origin still decides routing ([0022](0022-a-dos-questions-go-to-the-session-that-filed-its-todo-first.md)), and that works.

## What was decided

- **An epic is a fourth noun.** `epics` holds `id`, `ref`, `product_id` (its home, cascading), `title`, `label` (nullable, the pill's words, up to 24 characters), `body` (nullable markdown), `creator_session_id` (provenance, no foreign key), `created_at` and `updated_at`. Migration 17 adds it.
- **Its ref comes from the shared counter.** It is minted with `prefixAt({ productId })` on the home product, the same counter and prefix as that product's todos and explorations. So `AFK-207` may be an epic, and a ref stays unique across the store whichever kind it names. The hue was the ref's number mod 6, as an exploration's was; since AFK-617 it is a colour assigned once and stored ([ADR 0053](0053-an-epics-colour-is-assigned-once-and-stored-not-derived-from-its-ref.md)).
- **Membership is `todos.epic_id`.** It is nullable, indexed, and `ON DELETE SET NULL`. A todo is in at most one epic, and a member may be on any product. `setTodoEpic` is the only thing that writes it, and a membership change is not an edit to the todo's text, so it leaves `updated_at` alone.
- **Nothing about lifecycle is stored.** An epic is open while any member is open. (Narrowed by AFK-289 below: `reviewed_at` is stored, and it is the review sweep's bookmark rather than a lifecycle fact — nothing reads it to decide whether the epic is open.) The progress (`members`, `open`, `done`, `inFlight`; called the yield until AFK-228 renamed it `EpicProgress`, since an exploration yields and an epic does not) is counted at every read, and *done* counts every closed member, won't do included, as [0020](0020-an-ended-exploration-stays-on-activity-while-its-yield-is-open.md) counts an exploration's yield.
- **Its ref resolves everywhere a ref does.** `/todos/<ref>` sends it to the home product's Todos with `?epic=<ref>` (`epicHref`; `/p/<slug>/todos` since AFK-833). The hover preview answers `names: "epic"`. `read_todo` answers with its words, its home, its members and its documents. A todo's `read_todo` carries `epic: { ref, title, label }`, and a `list_todos` row carries `epic` as the ref alone. Every other tool that takes a todo refuses an epic's ref and says what it is.
- **A product's payload carries the epics its pane could draw.** Those are the epics homed on it plus the epics homed elsewhere that have a member on it (`ProductDetail.epics`). It also carries `todoEpic`, the per-row map beside `todoFiledBy`. Backlog and Activity rows carry `epic`.

## Documents on epics (AFK-206)

**Superseded by [0089](0089-an-exploration-owns-what-it-drew-and-an-epic-is-an-ordering-label.md) (AFK-1315, 18 Oct 2026):** an epic owns no documents or designs. Plans and designs stay with the exploration that drew them, `epic_id` is refused on every doc and design tool, and migration 160 moved every epic's documents and designs onto its creator session as plans. This section, and the notes below that keep a plan on an epic (AFK-234's *a plan … still lives on its epic*, AFK-235's *on that yes the plan or design goes on it*), are history.

This supersedes [0015](0015-an-exploration-owns-the-plans-it-draws-across-todos.md).

- **An epic is the fifth document owner.** `documents.epic_id` cascades from the epic. Migration 18 widens the exactly-one `CHECK` to five terms in place, the way migration 8 widened it to four, because a rebuild of `documents` cascades every document's pictures away.
- **`session_id` is retired, not dropped.** `create_doc` and `move_doc` keep the argument only so they can refuse it and point at `epic_id`. Dropped from the schema, it would be stripped silently, and a stale exploration's plan would land in the canonical tree. `list_docs` and `search_docs` no longer take it. `read_doc` still reads a row that has it, and `move_doc` still moves a document off it. The column and its `CHECK` term stay, because dropping either is the rebuild.
- **`epic_id` (ref or id) means the same on every doc tool.** A `doc:` link to an epic's document resolves through `/todos/<id>` to the home product's Todos, with `?epic=&doc=`.
- **An exploration still finds its plan.** Its `list_docs` naming nobody returns `{ epics, product }` (or `{ epics, client }`). `epics` is keyed by the ref of each epic the session created, empty ones included. Its `search_docs` covers the same epics.
- **A Do reads the plan as an attachment.** `read_todo` on a member todo carries `epic.documents`, and on an epic's own ref it carries `documents`.
- **The exploration's yield names epics.** Its read lists `epics` beside `filed`. Since AFK-2738 it names each only where the reader can read that product. The rest are counted as `hiddenEpics` and `hiddenFiled`, since `add_todo` files onto any list and the exploration's own place grants nothing of them. The Explorations row and Activity's exploration detail show the epics' refs before the filed refs, and the yield count adds *N epics*. The documents line went with AFK-209, which moved every session-owned document to an epic.

## The tools that write them (AFK-207)

This supersedes [0023](0023-a-pill-is-earned-by-filing-todos-and-granted-by-the-user.md).

**Amended by [0099](0099-only-an-exploration-or-the-product-manager-puts-a-todo-into-an-epic-and-found-work-goes-to-upkeep.md) (AFK-2929, 26 Oct 2026):** AFK-1317's membership part below is reversed. Only an exploration or the product manager makes an epic or puts a todo into one, `epic: null` stays anybody's, a Do's draft carries no epic, and a forward naming one is refused from any other origin. Found work goes to upkeep. What follows is what this section said until then, where 0099 does not say otherwise.

- **Only an exploration makes and names epics; since AFK-1317, any session writes membership.** `create_epic` (`title`, `label?`, `body?`, `product_id?`) and `update_epic` (`epic`, then `title?`, `label?`, `body?`, at least one) are served on both exploration surfaces, from `tools/exploration.ts`. A product exploration's epic is homed on its own product unless it names another. A client exploration must name one. `creator_session_id` records who made it. `update_epic` reaches any epic, the way `update_todo` reaches any todo.
- **`epic` on `add_todo` and `update_todo`** (a ref, or null on `update_todo` to take the todo out). Since AFK-1317 it is served on every surface — Dos, roles, passes, both exploration surfaces and the HTTP door — because which epic a todo is in is an ordering fact, while its body and who its questions go to stay its filer's. Until then only an exploration held it, and a Do told by its origin to file a loose end "apart, in epic AFK-805" filed AFK-1222 in no epic, because it could not. A Do still puts a loose end to its origin first, on its card — which, on a todo an exploration drew, goes to that exploration ([0035](0035-a-dos-loose-ends-go-to-the-session-that-drew-its-todo.md)), and where the origin's answer names an epic the loose end belongs in, the Do files it there, with its own `add_todo`'s `epic` or with the draft's. The Delivery lead may set a todo's epic too, but its routine never goes looking for todos to move. `edit_todo` stays a pure body edit. `requireEpic` refuses an unknown ref, and says what a ref names instead when it names a todo or an exploration. It takes the caller's reach too (AFK-1494, [0074](0074-a-session-reaches-its-own-clients-products-unless-kept-apart-and-another-clients-only-by-a-grant.md)): an epic homed on a product the session cannot read — another client's with no grant, or a sibling's whose client keeps its products apart — is refused as `read_todo` refuses it, without its title, on `add_todo`, `update_todo`, `update_epic`, a Do's draft and an origin's forward naming one. Since AFK-2721 a join needs more than reading: `add_todo` and `update_todo` go through `requireEpicToJoin`, and a Do's draft through `requireEdit`, so a todo joins an epic only where the caller may edit the epic's home. That means its own product, a sibling's, or another client's only under a grant that edits. A grant to read another client's product no longer lets a session file into its epics. `read_todo` on an epic's ref names a member only where the reader reads that member's product. The rest are counted as `hiddenMembers`, and `drawnBy` is worked out only from the members it keeps, as the pane's `epicFor` cut already did for people (AFK-1131).
- **`set_title` names the session and nothing else.** `POST /api/sessions/[id]/label` and the pill's editor are gone. The exploration's pill went with AFK-208, and AFK-209 drops `sessions.label`.
- **`PATCH /api/epics/[id]`** writes `title`, `label` and `body` for the epic pane (AFK-208). An absent key leaves its field alone, an empty label or body clears it, and a blank title is refused. There is no create route, because only explorations create epics.
- **The offer is the user's.** `EPIC_OFFER_RULE` (explore, client and architecture briefings) replaces `PILL_OFFER_RULE`. The session never makes an epic unasked. (Qualified by [0041](0041-filing-and-readying-move-to-the-product-manager-on-a-role-product.md)'s AFK-496 amendment: on a product with `product_manager` on, the product manager makes an epic itself, with no card, because 0041 took away the card this offer rides on. The deck's information slide reported it until AFK-1955 retired that slide. `create_epic`'s description no longer says "only on the user's say-so" either. Each briefing says which rule its session follows.) On the card that puts its todos to the user, it offers a new epic named for the work, against none. Which open epic a todo joins is the filer's own call, by the epic test, and never a question (AFK-3126); until then the card offered an existing one beside the new. Since AFK-1317 the briefing lists the open epics (open, and delivered within 14 days, homed on the product or with a member there) for explorations, passes and the product manager, and `get_context` lists them for anyone, so the rule points there; its "on a single todo recommend none" went, since a lone follow-on is exactly the todo that belongs in the epic it corrects. When a plan or design will span the todos, `EXPLORATION_RULE` moves the offer onto the card that settles the form: the epic is made on that yes, before the plan, because the plan needs a home before its todos' card. If the user declines, the plan goes on the todo it most concerns. `PLAN_RULE`'s card links the plan on its epic. `LOOSE_ENDS_RULE`: a loose end joins an epic only when it is part of that work, and a defect found on the way joins none. Since [0035](0035-a-dos-loose-ends-go-to-the-session-that-drew-its-todo.md) that rule also says where a loose end goes first — the session that drew the work, where the briefing names one, and the user otherwise.
- **A Do hears its epic.** `epicClause` in `todoPreamble` sits beside `attachmentsClause` and names the epic's ref, title, body and documents by id, to read before planning. It is silent for a todo in no epic. `afk:do-todo` reads the epic in step 1, and step 3 takes a decision on the epic as the answer to its canvas question — a design, for the screens it names, or a plan whose `## Decided` says the work was deliberately left undrawn, for the screens that covers (AFK-308).

## The pane (AFK-208)

- **An epic is drawn where its members are.** In a product's Todos pane, Open half only, an epic with an open member there is a container at the rank of its highest-ranked member, holding its members in rank order (since [ADR 0101](0101-a-todos-place-is-when-it-was-filed-and-rank-retires.md), at the place of its newest filed member, holding its members newest filed first). Filters apply to the members, and a container with none matching is not drawn. Icebox, Scheduled and Closed stay flat.
- **`?epic=` selects it on any product that holds a member**, and its pane takes the todo pane's place there. It does not navigate to the home product; the byline links the home instead. A press on a row's pill opens it the same way. On the Backlog a pill's press opens the same pane beside the table, named in `?show=` because `?epic=` is the filter there (AFK-257); Activity's pill still navigates.
- **Its pill's words are the human's to change, in the pane.** Membership is not: there is no picker and no drag.
- **The pill is the epic's everywhere.** Backlog rows, Activity cards, the hover card's todo face and the board's flat halves all wear the epic's pill. An exploration wears none, and nothing on screen reads `sessions.label`. Backlog filters by `?epic=`, and *Not in an epic* replaces *Not from an exploration*.
- **The pane readies the epic's members** (AFK-256): `Ready N` or `Ready N +M` in its header row, per [0029](0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md). From AFK-242 until then it started and stopped the epic, with a run line, per [0028](0028-a-running-epic-is-advanced-by-a-sweep-over-todo-state-up-to-a-cap-on-live-do-sessions.md).
- **The product payload's epics carry what the pane draws**: `createdBy`, every member as a yield row (`todos`), and `drawnBy`, each session that filed a member with its plans and plan designs, which the pane lists under *Drawn by* (AFK-1318, [0089](0089-an-exploration-owns-what-it-drew-and-an-epic-is-an-ordering-label.md); it carried `documents` until then). The hover card's epic face counts the sessions that drew it, where it counted documents.

## The backfill (AFK-209)

- **Migration 19 made the board's groups into epics.** Every product or client session that owned a document, or wore a label and had filed a todo, became an epic. The epic took the session's title, label (null where it had none) and birth date, a body naming the exploration it came from (`Drawn in exploration ACME-104.`), and `creator_session_id`. Its ref was minted on its home's prefix.
- **The home is the session's product.** For a client session, it is the product that holds most of the todos it filed, with a tie going to the product of the earliest-filed todo. The first todo filed would have been wrong: that client's kickoff's first todo was the afk stray.
- **A labelled session that grouped nothing got no epic.** One that filed nothing and owned nothing would be an empty epic, which is never drawn.
- **It is faithful, strays included.** Every todo the session filed joined its epic, whatever its state and product. A todo already in an epic stayed where it was. An exploration takes a stray out on the user's say-so, with `update_todo`'s `epic`.
- **Every document it owned moved in one UPDATE**, `epic_id` set and `session_id` nulled together. A client session with a document but no todos would have had its documents moved to its client; none existed.
- **`sessions.label` is dropped**, along with every reader of it and of session-owned documents: the Explorations row's documents and the pane they opened in, Activity's documents line and count, the hover card's count, and `read_todo`'s `filedBy.documents` and an exploration's `documents`. On the real store at landing time this meant 15 epics, 81 members and 8 documents moved.

## Note: drafts on an exploration (AFK-234)

This amends *Documents on epics* without superseding it: a plan that Do sessions work from still lives on its epic. What was lost was the one owner that existed before anything was committed to. Every owner left was a commitment (a todo or an epic) or canon (a tree), so a proposal an exploration was still iterating on had no home, and explorations offered an epic early to give it one.

- **The session owner is back, for drafts only.** An exploration's `create_doc` takes `draft: true`, which writes `documents.session_id` as the calling session. Its surface is built with that session's id, so no id is taken as an argument. `session_id` itself is still refused on every surface, and the refusal now names `draft`. Todo sessions and the HTTP surface offer no drafts. A draft that also names an owner is refused.
- **A draft stops being one by moving.** `move_doc` to an epic makes it the plan, and to a todo makes it that todo's attachment. Nothing moves a document onto a session.
- **The exploration finds its drafts.** Its `list_docs` naming nobody returns `{ drafts, epics, product }` (or `client`), and its `search_docs` covers the drafts too.
- **The details pane shows them first.** In its Documents section they read *draft · on this exploration*, in peach, and the head counts them (`1 draft · 2 written`). A draft opens in the transcript's place, which is AFK-156's view brought back, named in `?doc=` beside `?session=`. A `doc:` link to one resolves there through `/sessions/<id>`.

## Note: a session keeps records as well as drafts (AFK-100)

This amends the note above in two places, and is argued in
[0038](0038-a-session-keeps-records-as-well-as-drafts.md). A session-owned document is
now a **draft** or a **record** — `documents.record`, migration 27 — where a
record is an account of the pass itself, an architecture review, finished when
written and moving nowhere. `create_doc` takes `record: true` beside
`draft: true`.

- **`session_id` is refused by `create_doc`, not by `move_doc`.** "Still refused
  on every surface" no longer holds: `move_doc` takes it for any session, by
  uuid, with a `record` flag defaulting to true. The asymmetry is that what a
  session creates on itself is always its own, while a move places a finished
  document on the pass it belongs to — usually long ended.
- **Something does move a document onto a session.** That was the sentence this
  reverses, and it is how a point-in-time report is taken out of a canonical
  tree it was never true in.
- **The pane says which kind.** A record reads *record · on this exploration* in
  muted where a draft reads peach, and the head counts them apart
  (`1 draft · 1 record · 2 written`). Either opens in the transcript's place.

## Note: the plan's epic is offered on the todos' card (AFK-235)

This amends *The tools that write them*. `EXPLORATION_RULE` no longer offers the epic on the card that settles a design's form: a canvas needs no home, since the details pane's Designs section finds it, and a proposal is a draft on the exploration. The epic is offered once, on the card that puts the todos to the user, and on that yes the plan or design goes on it — a draft moved there with `move_doc`, or a document naming the canvas and what it settled. Declined, it goes on the todo it most concerns, and a canvas's link and what it settled go in the body of every todo whose screens it covers (AFK-308) — `read_todo` on an exploration returns its epics and its filed todos and never a canvas, so with no epic to carry it nothing else reaches the siblings. `PLAN_RULE`'s card links the plan, which is still a draft while the card is up; the move keeps its id. The consequence below, that a plan's epic exists before the plan does, no longer holds.

## Note: a chat on an epic (AFK-258)

This narrows *no session runs on it* without reversing it. An epic may hold a **chat**: a session at a fourth altitude, `epic`, which is a todo's Chat with the epic in the todo's place. The epic pane's **Chat** starts one, or opens the one already live. It boots idle holding the epic's title, body, documents and members (`epicChatPreamble`), and it works nothing. It mints no ref, resolves on Chat's rung, and runs in the home product's workspace, where the Todos tab's session pane lists it. It holds `update_epic` and doc tools that cover the epic's documents. It does not hold `create_epic` or `epic` on `add_todo`/`update_todo`: membership stays an exploration's. An exploration about the epic was considered and declined, because it would mint its own ref and list itself as a piece of work, when all that was wanted was to talk about the epic.

## Note: finished work is reviewed, and the epic is only how it is grouped (AFK-289, AFK-305)

*Nothing about lifecycle is stored* stands as written, and *a state column on the epic* stays rejected. AFK-289 briefly narrowed this with `epics.reviewed_at`, a bookmark saying when the review sweep last woke this epic's creator; AFK-305 dropped the column again (migration 28), because the unit reviewed is not the epic.

What is reviewed is the todos one exploration or architecture pass filed into one epic — or into none at all — and the session woken is the one that filed them, not the one that created the epic. So an epic two sessions filed into is two groups, each due on its own members' closes, and an epic whose creator filed none of its members draws no wake of its own. The stamp is `work_reviews`, one row per group. (Since AFK-1319 the group is the session's whole yield, whatever epics it sits in, and the stamp one row per session.) `creator_session_id` is back to being provenance and nothing more: this was the one thing that read it. The rule and the wake are [0036](0036-an-epics-last-member-closing-wakes-the-session-that-drew-it.md), whose last section carries the change.

## Rejected

- **Grouping stays on the session.** Strays wear the pill, and the only fix is to stop the session filing them.
- **A state column on the epic.** It could only drift from what its members say.
- **A sub-todo.** A parent that closes when its children close, and chains context down to them, is still refused (TODO-124). An epic closes nothing. It has no rank, is never on the Backlog table, is never on Activity, and no session runs on it. (From AFK-241 to AFK-256 Start on an epic set a running mark and the sweep started its members; now its pane readies them: [0029](0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md).)
- **A separate ref sequence for epics.** A ref is the name of a piece of intent, and a second sequence would bring back the ambiguity the shared counter removed.

## Consequences

- **An epic can outlive its members.** An empty or finished epic is still reachable by its ref. Nothing deletes an epic yet.
- **Membership and origin can disagree, on purpose.** A todo's journey line names the session that filed it (its byline did until AFK-1663). Its epic is a separate fact.
- **An exploration spends one more offer on a card it was already putting up**, and a plan's epic exists before the plan does.

**Amended by AFK-661 (9 Oct 2026):** the epic chat (AFK-258) and todo Chat are gone. The epic pane has no Chat, `/api/epics/<id>/sessions` and `epicChatPreamble` no longer exist, and no session runs on an epic again; `SESSION_ALTITUDES` is client, product and todo, though the `sessions` CHECK still admits `epic`.
