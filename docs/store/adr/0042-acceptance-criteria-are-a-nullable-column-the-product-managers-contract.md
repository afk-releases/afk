<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0042 Acceptance criteria are a nullable column, the product manager's contract" (7993d31e-67f7-4571-995c-89f1cca61d7b); change it there. -->

# 0042 Acceptance criteria are a nullable column, the product manager's contract

Status: accepted. Landed with AFK-375 (2026-09-23), part 3 of the plan on epic AFK-372 (doc:38052156-7240-4178-bd7f-cd5e2b8f95c0), drawn by AFK-371 from the user's feedback on AFK-335 and grilled the same day. Follows [ADR 0002](0002-activity-is-one-nullable-column-on-todos.md)'s idiom of one nullable column for one purpose.

## The question

Part of reshaping the product manager (AFK-372): once it readies its own backlog ([ADR 0041](0041-filing-and-readying-move-to-the-product-manager-on-a-role-product.md)), a Do needs to know what "done" means for the piece of work it was started on, derived from the roadmap, the goals and the design system. Where should that live?

## Decided

**A nullable `acceptance` column on both `todos` and `epics`, not an attachment document.** The candidates were a document (the shape a client product's `roles/Acceptance criteria` used until now, one paragraph per open todo) and a column. A document is read by opening it; a column rides along on `read_todo`, which every Do already calls first, and needs no second fetch. It is also cheaper to write in bulk — the product manager readies several todos from one roadmap read and can set a shared line once on their epic rather than once per todo.

**Not for the user's review.** It is a contract between the product manager and implementers: the user sets goals, the product manager derives everything under them, and a wrong criterion is found at a demo or by a Do's own question and rewritten there — never signed off in advance. This is why it is a column the app shows read-only rather than a document the web app could ever grow an editor for.

**A todo with none of its own falls back to its epic's.** Acceptance criteria are usually one line true of every member of a group ("every till in this epic prints a receipt"), so the product manager writes it once, on the epic, rather than copying it onto each member. `read_todo` resolves the fallback and says `acceptanceFrom: "epic"` when it used it, so a reader never mistakes an inherited line for the todo's own. A todo's own always wins where it has one.

**Written only through `set_acceptance`, gated exactly as `ready_todo` is** (`place_epic` since AFK-1190) (`job === "product_manager"` and the product's `rolesOn`; and since AFK-3634 a product exploration's while the product manager is off, below) — `src/lib/tools/product-manager.ts`. It reaches only its own product's todos and epics, takes either by ref or id, and clears on empty text. No human-facing write path exists or is planned: a human can still ready a todo with none, and the Do that picks it up grills as it always has ([ADR 0029](0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md)). afk itself also writes the criteria of the fix todos it files, outside the tool: the journey recorder's since AFK-7101 and the still taker's since AFK-5043, and, from the `hub` delivery that carried AFK-5443's change at 22:24 UTC on 26 Nov 2026, the stills sweep's on an older open fix todo of a failed still that has none; and, from the `hub` delivery that carried AFK-14943's change at 00:48 UTC on 24 Dec 2026, the artefact check's on each redraft todo it files (`artefact-redrafts.ts`).

**Not a status.** Like every other mark on a todo (see the [Entity model](../architecture/entities/the-fields-on-a-todo-filing-place-the-mark-rest-day-waits-ice-account-and-order.md)), it gates nothing: it does not hold back Ready, Start or closing, and a todo carrying none behaves exactly as it did before this column existed.

## What it touches

- `todoPreamble`'s `roleProductClause` ([ADR 0041](0041-filing-and-readying-move-to-the-product-manager-on-a-role-product.md)) gains one sentence: this todo's acceptance criteria, or its epic's, are what it closes against, and a question about them carries the `product` kind. The do-todo skill's grilling step says the same.
- The todo detail and the epic pane show it read-only beneath the body.
- The product manager's briefing (`ROLE_COPY.product_manager`, `ACCEPTANCE_ROLE_CLAUSE`) says when to write it: on filing or readying, and again when a Do's question or a demo shows one was wrong.

## Amended by AFK-414 (2026-09-24): criteria name their journey

From the user's decision on a client product's 24 September demo that what cannot be demoed cannot be verified and will not be accepted (the *Outcome* of AFK-372's plan).

- **`set_acceptance` refuses text that has none of a `Journey:` line, a `Still:` line or a `No journey:` line** (`acceptanceJourneyGap` in `domain/criteria-journey.ts`). The error names all three forms. `Still:` (AFK-537) is for a change a person sees where nothing moves; it names the surface and the state, and the deck shows it as a screenshot. The tool can't tell whether a todo changes something a person can see, so the product manager declares which case applies. Only the presence of the line is checked. A `No journey:` reason is judged at the demo. Empty text still clears the criteria.
- **Shape is asked for but not validated.** The tool description and `ACCEPTANCE_ROLE_CLAUSE` ask for one criterion per line, numbered, each checkable on its own, with the journey's setup on its own `Setup:` line. They never ask for one sentence bundling several conditions. User-story and Given/When/Then templates were considered on AFK-419 and declined.
- **A Do on a role product verifies on the integration tier.** `roleProductClause` and the do-todo skill's landing step say a landing is verified by driving the criteria's journey on the integration tier once the release or deploy carries it. That is the tier that follows main. It is never the demo tier, which moves only when a deck's build is put on it (AFK-470, which amended this from "the deployed tier"). A product with one tier uses it for both. The closing body cites each criterion by number with where it was driven. Where the tier lags, the Do does not close done: it uses `rest_until` when the deploy runs on a clock, and otherwise parks with the wait written in the body. The mechanism is still prose rather than a gate: nothing refuses `close_todo`. *Since AFK-1860 the journey is driven on a copy of the branch before landing, and from the `hub` delivery that carried AFK-10070's change (afk 2b5020d) at 12:12 UTC on 26 Nov 2026 no product keeps an integration tier: `roleProductClause` has a Do close at landing, and wait on the delivery that carries its change only for what a long-lived place alone shows.*
- **Assembly read the journeys.** `DEMO_TASK` and `DEMO_CATCH_UP_TASK` took each closed todo's journeys from its criteria and fell back to its body where it had none. Both retired with the recurring deck (AFK-1955), and a kick-off takes no journey (AFK-1853).

## Amended by AFK-580 (2026-10-07): criteria name no open todo they don't need

Part K of epic AFK-572's plan. On a client's product, one todo's criteria said "at the first sitting after <another todo>, on prd…", but it did not need that other todo. So it was readied as startable, built and verified on dev, and then rested on the other todo. A need would have been wrong too: every other criterion could be met without it. That journey belonged on the other todo's criteria.

- **`set_acceptance` refuses criteria naming an open todo that the holder does not need** (`refuseUnneededRef` in `product-manager.ts`, after `acceptanceJourneyGap`). The holder is the todo itself. For an epic, it is each open member with no criteria of its own, since those are the members that close against the epic's. Refs are found with `refPattern` over `knownTodoPrefixes()`. A ref that is not a todo passes, whether it names an epic, an exploration or nothing. A closed todo passes, and so does a need or the holder naming itself.
- **The refusal names both moves and makes neither:** "put that journey on <ref>'s criteria, or make <ref> a need if <holder> cannot start without it". The platform never adds the need itself, because [ADR 0019](0019-a-todo-can-need-another-and-start-is-held-back-until-it-is-done.md) refused needs inferred from prose. Criteria still gate nothing. This is a check on what the product manager writes, not on Ready, Start or closing.
- `ACCEPTANCE_ROLE_CLAUSE` and the tool description say the same.

## Amended: a `Journey:` line names journeys by ref (AFK-1850)

A journey is now a thing of its own with a ref ([Journeys](../architecture/entities/journeys-what-a-person-does-its-ref-roles-and-record.md)), and a todo's `Journey:` line names the journeys it changes by ref. So before `refuseUnneededRef`, `set_acceptance` reads every ref on a `Journey:` line (`refuseUnknownJourneys` in `product-manager.ts`) and refuses one that names nothing, or a journey of another product, naming it. A `Journey:` line in prose still passes until AFK-1860 moves the filers' words over, so a todo it mentions is left to `refuseUnneededRef` as before, and `No journey:` and `Still:` lines are not read for refs. Naming a journey writes nothing on it.

## Amended by AFK-3634 (2026-10-29): an exploration writes criteria where the product manager is off

On a product with its product manager off, nothing wrote a todo's criteria, so no todo there could name a journey, and the lander reads a `Journey:` line only from criteria. So `set_acceptance` (now `setAcceptanceTool` in `product-manager.ts`, with the same checks) is also served to a product exploration (job `explore`, on no todo) while the product manager is off, through the `exploration-acceptance` grant in `harness-mcp.ts`. Where the product manager is on, criteria stay its alone. Dos, passes and other roles never hold the tool. `explorePreamble` hands such an exploration `ACCEPTANCE_ROLE_CLAUSE`.

## Amended by AFK-10210 (2026-11-25): an exploration's work reaches the product manager, and readiness waits for its criteria

Where the product manager is on, an exploration still files what it settled with a person, but nothing told the product manager, so those todos went without criteria: on the one product of Dev Squad's hub with the role on, 2 of the 21 explorations filed there in the 45 days to 25 Nov 2026 carried any. So afk hands the product manager each filing, and each change of a todo's title or body, that an exploration makes on its product, as one message per exploration, and again every three hours while no criteria cover a filing ([Readiness, epics and acceptance criteria](../architecture/entities/readiness-epics-and-acceptance-criteria.md), the hand-on). The product manager writes the criteria, as before the one writer there.

Criteria still gate nothing a person does, and on a product whose ops manager is off nothing holds the start. On a product that checks readiness, though, the readiness check is asked of a todo an exploration filed only once criteria cover it, on it or on its epic (`listReadinessPending`), so the ready sweep starts none before the product manager has written them. A person's Start is never held. Both act on Dev Squad's hub from the `hub` delivery that carried AFK-10210 at 22:33 UTC on 25 Nov 2026.

## Amended by AFK-11227 (2026-11-28): a still is for how a screen looks or reads

`Still:` was for "a change a person sees where nothing moves", so a server fix whose result is a line on some screen passed it, and since AFK-5505 the lander holds back the landing of a todo with a still until a person accepts the still: of the 63 afk todos with a still taken by 27 Nov 2026, 15 had changed no screen's code, and their stills put a picture in Laurence's Inbox with nothing on it for him to judge. On Laurence's call (27 Nov 2026, in AFK-11141), from the `hub` delivery that carried AFK-11227's change at 09:23 UTC on 28 Nov 2026:

- **`Still:` is for a deliberate change to how a screen looks or reads**: its styling, its layout or its wording, a rewording included. `ACCEPTANCE_ROLE_CLAUSE` and `acceptanceJourneyGap`'s refusal say so.
- **A new or changed behaviour gets a `Journey:` line**, in prose or naming a journey by ref, even where what it produces is a screen where nothing moves.
- **A Do catches criteria written before the rule**: `roleProductClause` has a Do whose criteria name `Still:` for a new or changed behaviour put that to the session that filed its todo, `kind: product`, before it names a still.

Nothing refuses a behaviour's still: a guard on `name_still` for a branch that changes no screen code was declined with Laurence, since the screen paths also cover the server modules that compose a screen's words.

## Not this decision

Moving a client product's `roles/Acceptance criteria` document onto its todos, once this column exists to receive it, is AFK-383's — this ADR records the mechanism, not that migration.
