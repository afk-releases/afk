<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0099 Only an exploration or the product manager puts a todo into an epic, and found work goes to upkeep" (7a7e4fea-891d-4142-a337-2f9e51b2286b); change it there. -->

# 0099 Only an exploration or the product manager puts a todo into an epic, and found work goes to upkeep

Status: accepted. Landed as AFK-2929, Part A of epic AFK-2928, from AFK-2908's plan. It reverses the membership part of AFK-1317's amendment to [0025](0025-epics-group-todos-and-take-a-ref-from-the-shared-counter.md)'s *The tools that write them*, and narrows [0035](0035-a-dos-loose-ends-go-to-the-session-that-drew-its-todo.md)'s first move.

## Why

AFK-1317 (18 Oct 2026) let every session set a todo's epic, so a Do could carry an origin's verdict on a loose end. AFK-1578 (20 Oct) then let finders file without a card, because "filing starts nothing until it is placed on the Roadmap". That premise holds for upkeep, where an exploration's lone todos go too ([ADR 0108](0108-an-explorations-lone-todos-are-upkeep-again.md)). It does not hold for an epic that is already placed.

From 20 to 26 Oct, Dos and roles filed 538 todos of found work. 238 of them went straight into an epic already placed on the Roadmap, so each started ahead of every row behind that epic, with nobody placing it. Of the 110 epic filings Dos made, 102 went into their own todo's epic. Roles made 133 more: the tech lead 78, the UX manager 32, the ops manager 22 and the Security lead 1.

Laurence's test is "unless the found thing directly impacts the epic's goals it should go into upkeep": would the epic be undelivered without it? A finder grading itself doesn't hold that bar (AFK-89's lesson), so it is held by who may join an epic.

## What was decided

- **Who may set an epic.** `epic` on `add_todo` and `update_todo` refuses a non-null epic unless the calling session is an exploration (product or client altitude) or the product manager (`mayJoinEpics`, `src/lib/found-work.ts`). A Do, every other standing role, a hand-run pass, a Verify and the HTTP front door are refused. The refusal says found work goes in no epic, so to upkeep, and that an exploration or the product manager files it there itself or forwards the draft with `epic`. There is no exception for a Do's own todo's epic.
- **`epic: null` is anybody's.** Taking a todo out of an epic stays open to every session.
- **A person moves todos on the board**, through no tool, as before.
- **The product manager plans as an exploration does.** Its accepted proposals are built into an epic, it groups a Do's builds, and it files what an epic needs, so it keeps `create_epic` and `epic`. `create_epic` is served to no other role and no pass (`plansEpics` in `domain/jobs.ts`, which `mayJoinEpics` and the claim sweep's `FINDER_JOBS` read too), and their briefings don't name it (`roleToolNames`); they hear `FINDER_EPIC_RULE` where they heard `EPIC_OFFER_RULE`. For the one release that first carried this (25be6b0) it stayed served to them, refusing, so a session that had loaded the old tool list still called a tool that existed (AFK-783's baseline); AFK-2929's second landing took it off once an install carried that.
- **A drafted loose end carries no epic of its Do's.** `ask_questions`' `draft` takes no `epic`. For that same one release it was taken and ignored. A draft is filed into an epic only where its origin's forward names one, and only an exploration's or the product manager's forward may. A forward naming an epic from any other origin is refused whole, with nothing applied, on both answer routes (`answerFromOrigin`, the held and the live), and the re-sent forward files the draft into upkeep. The backstop files into upkeep too. `draftAsk` names no epic.
- **The fold-in is bounded by size.** A Do folds in, without asking, a fix up to about half the size of the change it rides in, counted in lines changed with tests included, and names it in its commit body and its closing body. Never folded in, whatever its size: a fix that needs a migration, touches a guardrail file, reaches another repo or product, needs its own live proof, or changes a policy or a standard. `LOOSE_ENDS_RULE`, `afk:do-todo` step 5 and the verify skill say so.
- **A finder says how it saw the thing.** `FOUND_WORK_FILING_RULE` asks the body to say whether it was seen once or repeatedly, observed or inferred from reading, and who it hits, and a re-find to add a dated "Seen again by …" line to the existing todo instead of filing a second one.
- **The found work already in epics was offered once to each epic's creator.** See *The claim wake* below.

## The claim wake

Migration `20261026135439_epic-claims` adds the offer to `epics` as columns, so it needs no table of its own: `claim_offered` (the todos offered, as JSON ids), `claim_creator`, `claim_told_at`, `claim_settled_at` with `claim_settled_how` (`claimed`, `silent` or `unreachable`) and `claim_settled_by`, and `claim_kept` (the offered todos kept). Its seed (`offerFoundWork`, in `STEP_CODE`) ran once, on the first boot carrying it: for every epic homed on a product whose Delivery lead is on (read from `product_roles`), it offered the open todos in it that a Do or a role other than the product manager filed and nothing had started — no Do session ever, not on Activity. A todo a person filed, or one with no filer, is never found work.

The found-work offer sweep (`epic-claim-sweep.ts`, every five minutes) carries each offer through:

- it stamps an offer told, then reaches the epic's creator through `reach`, as `reviewWork` does (`offerFoundWork`, in `filer-reach.ts` since AFK-5225, keyed `found-work-<epic id>`), so a held reach tells it once and a role's goes to a live or fresh session of its role. A held or quiet reach counts as told, and the 24-hour clock starts at the stamp;
- only a start that failed takes the stamp back (AFK-548), and nothing is released on it;
- a creator that can never be woken is taken as claiming nothing, and the epic's offered todos are released to upkeep;
- an offer told 24 hours ago and still unsettled is released the same way.

The creator settles its epic with `claim_found_work` (the epic, and the refs it keeps): what it names stays, and the rest of what was offered is released at once. It is accepted from the creator, or from a session of the creator's role on that product, and refused once the offer has settled. A released todo is taken out only where it is still in that epic and unstarted, so one a Do picked up meanwhile finishes where it is.

## Amendment: a finding wake files one todo (AFK-4688)

In the week of 26 Oct to 2 Nov 2026, role wakes filed 89 todos into upkeep from 57 wake sessions, and each todo costs the line a Do's overhead however small its finding. So a role's finding wake files one todo for everything it finds, and `add_todo` holds it to that.

- **The rule rides in the wake.** `ROLL_UP_RULE` (`wakes.ts`) ends the words of every finding wake: the alert, vulnerability, route, stall, accessibility, targets-breach, transcript-review, propose, confirm and prepare wakes, the board-size and landing-speed words, the work review, and every pass the schedule runs (`passTaskFor`, unattended only; a pass a person runs by hand doesn't carry it). It asks for one todo whose body holds each finding as a numbered done-when, a "Seen again by …" line on a finding already filed, and a todo of its own only for a tier 1 or 2 finding under the Balance standard. Wakes that file what they are told to file, such as the expiry and ask-check wakes, don't carry it.
- **`add_todo` enforces it.** A live session notes when those words reach it (`rollUpSince` on `LiveSession`, from its first prompt or a wake told to it live), and `sessionHooks` hands that to the side door. From then, `rollUpRefusal` (`tools/side-door.ts`) refuses the session a second open todo on the same product and names the first, so the finding goes in as a done-when with `edit_todo`. A warm role's next wake starts its own count. A revived session forgets the time and files freely, the side a refusal should fail to.
- **What goes through.** An incident (tier 1), an epic's member, a milestone, a finding filed with `tier` 6 or 7 that the filing floor holds closed (AFK-4686), a finding filed with `tier` 1 or 2, which is filed apart with its tier as the reason, and a todo filed with `apart`, a reason under 300 characters that `add_todo` writes as the body's first line (`APART_LINE`): a security finding judged real, or a Do's or another session's finding the role took over while the wake was open. None of them counts as the roll-up. A closed todo doesn't count either.
- **Role answers to a Do are outside it.** Drafts the platform files for an origin's forward never pass through `add_todo`'s count.

## Amendment: a small fix inside a big filed todo goes apart (AFK-15055)

On 27 Nov 2026 the UX manager (AFK-11332) met a one-line fix that AFK-4650, an XL todo held below upkeep's floor, already named, and wrote it there as a "Seen again" line, as the rule above said. It waited four weeks inside a todo nobody would start, until AFK-14963 landed it alone in an afternoon.

- **What a finder hears.** From the `hub` delivery that carried AFK-15055's change at 17:43 UTC on 26 Dec 2026 (AFK-15112 reads it live), `FILING_FLOOR_RULE`, which `LOOSE_ENDS_RULE` carries to every product session, ends with `SMALL_FIX_APART` (`preambles.ts`): a small fix inside a big filed todo is filed apart, naming that todo, and that todo, open or closed, gets a dated line (`edit_todo`) saying which part moved. Every other finding already filed keeps its "Seen again by …" line.
- **Small and big.** From the same delivery, the rule calls the fix small where it lands alone and is at most one of the todo's done-when lines and a few dozen lines changed, and calls the todo big where its `size` on `read_todo` reads L or XL, or, where afk has read no size, it has five or more done-when lines. Both can be read before filing: the size reading exists only on a todo already filed, which the big one is.
- **In a finding wake**, from the same delivery, `ROLL_UP_RULE` tells the wake to roll the fix into its one todo, naming the big one, with the same dated line, never filed apart: the roll-up is a new todo ordered at its own tier, so the fix is scheduled either way (AFK-14956's answer, 24 Dec 2026). From that delivery too, `FOUND_WORK_FILING_RULE`'s Seen again clause points to the briefing's rule, and the line a held todo's body opens with (`filingFloorLine`, `scoredFloorLine`) says the same in a clause. Until then the hub tells finders the Seen again rule alone.
- **Its eval case** is `ux-pass-splits-a-small-fix-from-a-held-todo`, at a commit carrying AFK-15055.

## Rejected

- **An exception for a Do's own todo's epic.** It would leave 102 of the 110 Do filings open. A Do's split, or a fix its epic needs, goes to the exploration that drew its todo, which files it there itself where the epic is undelivered without it.
- **The finder judging the test itself.** AFK-89 showed a self-assessed bar doesn't hold.
- **Silently dropping a refused forward's epic.** It would hide the rule from the origin that needs to learn it (AFK-2908's answer, 26 Oct).
