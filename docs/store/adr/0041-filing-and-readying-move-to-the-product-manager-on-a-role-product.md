<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0041 Filing and readying move to the product manager on a role product" (9f2697b2-246b-4242-aab4-e677f18c4e02); change it there. -->

# 0041 Filing and readying move to the product manager on a role product

Status: accepted. Landed with AFK-344 (2026-09-23), part 8 of the plan on epic AFK-335 (doc:a7919cc3-0ef9-43ea-93fe-c27fe1ae3812), drawn by AFK-334. It amends [0029](0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md)'s "no MCP tool reaches Ready" and reverses the Overview's "no dispatcher" for the one role this gives it to.

## The rule it replaces

Until this landed, `FILING_IS_THE_USERS_RULE` held everywhere a session could file: "the user authorises every filing: you never file without their yes and never decline one on their behalf." A Do's loose end the origin did not take reached the user as a card, always — and on a product with roles (AFK-336), `ROLE_LOOSE_END_MOVES` gave the product manager the same rule, one altitude up: it could take a finding (`mine: true`) but still had to "bring the user the result on a card of your own" before it could file anything.

That card was the per-todo answer tax the whole epic exists to remove, measured at AFK-334's proposal: agent-filed todos closed done 284 times against 52 won't do, cost 4.1 cards each against 6.1 for a human-filed one, and none of 179 open agent-filed todos was older than four weeks. The user's declines were mostly aversion to another card, not a judgement the product manager cannot make itself.

## The rule now

**On a product with the `product_manager` role on**, `FILING_IS_THE_USERS_RULE` is the product manager's, not the user's:

- A loose end its own origin does not take reaches it as `roleRoutedLooseEndMessage` already did (AFK-343). `ROLE_LOOSE_END_MOVES`'s second move no longer ends in a card: it files a todo, or decides one is not needed, and says which with the reason in `why` on the `answer_questions` reply — the whole of the answer, same as `mine: true` always was. Nothing bigger goes up as a card either: a member the epic needs, a sibling whose scope changed, a decision the roadmap got wrong — these go into the roadmap or the next demo's agenda, which is how the user sees them now.
- It **readies** todos itself, up to what it judges the next demo can show — `src/lib/tools/product-manager.ts`'s `ready_todo`, gated in `harness-mcp.ts` on `getSession(sessionId)?.job === "product_manager"` and the product's `rolesOn`. It reuses `readyClosure`/`markTodosReady`/`readySelfBlock` exactly: the same closure a human's press at `/api/todos/[id]/ready` computes, the same refusal on a need that takes a decision. See [0029](0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md). Its mark joins the back of the Ready queue, as a human's press does. **Since AFK-616 it also orders its own product's Ready work**: `ready_todo`'s `at: "front"` puts the todo just ahead of the earliest other Ready todo on its own product, never ahead of another product's (ADR 0012: jumping another product's work stays the human's call on Backlog), and at the back where it has none. `at: "back"` is the back of the whole queue. Named on a todo already Ready it re-places it (`placeReadyTodo`); left out, an already-Ready todo keeps its place. Its placements never stamp `ranked_at`, which means a human placed it (ADR 0027). Each is recorded as a `todo_placed` event on its session, and *Since the last demo* lists it under *Placed in Ready*, saying to the front or to the back.
- **No numeric cap on a readying call.** "One cadence's worth" is left to the product manager's own judgement — AFK-338's per-product cap on live Do sessions and AFK-342's spend ceiling already bound what actually *runs*, so a third, invented number at the readying step would be redundant and would need a figure nobody has evidence for.

A product with no role on, or with `product_manager` off specifically, is unchanged: `FILING_IS_THE_USERS_RULE` still means the user, and Ready is still triage no MCP tool reaches.

**Amended by AFK-1578 (20 Oct 2026):** filing found work is no longer the user's on any product. `FILING_IS_THE_USERS_RULE` became `FOUND_WORK_FILING_RULE`: whoever finds work within its product files it with no card and says so, and a Do's draft that nobody settles is filed as written, unplaced. Filing that commits spend, work on another product, anything contractual and a new epic still go to the user. See [ADR 0035](0035-a-dos-loose-ends-go-to-the-session-that-drew-its-todo.md)'s AFK-1578 amendment.

**Amended by [ADR 0084](0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md) (AFK-1184, 17 Oct 2026):** the Ready mark is retired, so `ready_todo` *places* rather than readies, through `placeTodo` (`src/lib/place.ts`), the same act a person's place on the Roadmap page is (Backlog's Place, the bridge it was until then, went with AFK-1186 on 18 Oct 2026). It puts the todo's Roadmap row at the end of its product's order, or a todo in upkeep in upkeep's order, with its needs' rows just ahead. `at: "front"` puts the row at the head of its own product's order, which is the only order there is. Named on a row already placed, `at` moves it, and the call records a `todo_placed` event; a row it newly placed is recorded as `todo_readied`. The tool keeps its name until P10 (AFK-1190) has the product manager place epics on the Roadmap.

## Amended: the product manager places epics on the Roadmap (AFK-1190)

Since 18 Oct 2026, P10 of epic AFK-1179's plan (decided 11 and 18), the product manager no longer readies anything. A person orders whole rows on the Roadmap by hand, so the product manager places what it planned: epics.

- **`ready_todo` is gone. `place_epic` takes an epic's ref.** It can be this product's own epic, or another product's epic with open work here, which is placed as its row on this Roadmap only. It places the whole row, through `placeEpic` (`src/lib/place.ts`). `at` is `end` (the default), `front` or `out` (back to *Not placed yet*). `before` names another epic in the order to land just ahead of it. Place's gates hold:
  - the first sitting must have reached the user;
  - the rows of its members' needs come along just ahead of it, and a need on another product goes at the end of that product's order;
  - a need that takes a decision refused it, until the `hub` delivery that carried AFK-12885's change at 16:07 UTC on 4 Dec 2026. From that delivery, such a need (parked, iced, stopped, scheduled or won't do) is left as it is, the row's work waits on it, and the answer's `waitingOnADecision` names each with its word, as every Place does ([ADR 0084](0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md)).

  It refuses a todo ref, bar one an exploration filed outside any epic, which it places as an item of its own (`placeLoneTodo`) from the `hub` delivery that carried AFK-10210 at 22:33 UTC on 25 Nov 2026, and, from the `hub` delivery that carried AFK-12521's change at 09:06 UTC on 1 Dec 2026, an open milestone of its product that has held work (`placeMilestone`), which `before` may name too, while `into` puts an epic into an open milestone as a person's *Into a milestone* does (`epicIntoMilestone`); a person places any other row with no epic, and the Delivery lead orders upkeep. It refuses an iced epic, since thawing is the person's. It never touches upkeep, which the Delivery lead orders.
- **A person's drag stands until the product manager moves the epic back, and a move back says why.** A move back is any move that puts a placed epic later in the order, or out of it. So is placing an epic ahead of a row a person moved last, which moves that person's row back (settled with AFK-1123 on 18 Oct): the why goes on their row too (`markRowMovedBack`), and the call names it as `alsoMovedBack`. It may move one back because the person asked, or because it judges that right. It is refused without `why`.
  - `roadmap_rows` records each row's last mover (`moved_by`: `person` or `product_manager`), when (`moved_at`), and the product manager's why (`moved_back_why`). This is migration 161 on SQLite and 65 on Postgres.
  - The Roadmap row shows "Moved back by the product manager: …" until anyone moves that row again.
  - `read_roadmap` gives the product manager its rows in order, each with who moved it last, so it sees the person's drags before it places.
- **What it did is recorded as `epic_placed` events** on its session. *Since you last answered* (*Since the last demo* until AFK-1955) lists them under *Placed on the Roadmap* (in place of *Readied* and *Placed in Ready*) and under *Moved back*, each with its why. A `todo_readied` event written before this still lists, under *Placed on the Roadmap*.
- **The sitting's close places epics from the milestones** (`SITTING_RULES`). The passes' findings are no longer readied beside them. Filed outside an epic, they are upkeep, which the Delivery lead orders.
- From the `hub` delivery that carried AFK-12524's change at 12:05 UTC on 1 Dec 2026, the close files each roadmap milestone as a Plan milestone, puts the first one's epics into it and places it, and leaves the later ones waiting off Plan (`MILESTONES_CLOSE_RULE`).
- **An owed journey's fix is filed into the journey's epic** (`OWED_JOURNEY_RULE`), so it starts at the epic's place. That epic is placed at once if it isn't placed already. A fix whose journey has no epic is upkeep. Assembly's one exception to placing nothing is now that epic.

Filing, loose ends, epics, criteria, the Roadmap document and demos are unchanged.

## The Do briefing and the do-todo skill

`todoPreamble` gains `roleProductClause` (`preambles.ts`), gated on `onRoleProduct` (`product.rolesOn.length > 0`) the way `originClause` is gated on `drawnOrigin`. It tells a Do three things a role product changes: questions carry a `kind` so they reach the role accountable rather than the user (AFK-339's own addition, restated here since the tool description carrying it is not always in context); a canvas is drawn only when a role asks for one, never as a go/no-go put to the user; and grilling ends when the questions run out rather than on a closing go/no-go card.

`plugin/afk/skills/do-todo/SKILL.md` says the same in three places: step 2's "Done when" gains the role-product ending, step 3 gains one sentence that the draw/no-draw ask is not put to the user there, and the closing loose-ends paragraph says a loose end its origin does not take goes next to the product manager rather than the user.

## A taken finding with no card to discharge it

`guardHoldingFinding` (`rest-verdict.ts`) demotes a session that reports itself `finished` while still holding a finding it took (`mine: true`) and has not carded since — adr/0035's own named risk. A product manager that obeys this ADR's rule never raises that card for an ordinary finding, so unchanged it would read as permanently holding one.

`holdsTakenFinding` (`store/sessions.ts`) now also clears on a `finding_discharged` session event, alongside a card of any kind. `LiveSession.recordTurn` emits one the moment a session holding a finding calls `add_todo` or `edit_doc` (`dischargesFinding` in `session-manager.ts`) — loosely, on purpose, the same way a card of any kind already clears it: evidence the session did something durable about *a* finding, not proof it was *this* one.

## Consequences

- The Overview's "no board of columns, no dispatcher and no hierarchy" is no longer true without qualification: a product manager readying its own product's backlog is a dispatcher, for that one product, by that one role. Corrected there.
- `ROLE_LOOSE_END_MOVES`'s docstring no longer says "filing is still the user's… until AFK-344 lands" — it lands here.
- Eval coverage: `do-todo-drawn-loose-end-role-product` (plugin/afk/evals/), the same fixture as `do-todo-drawn-loose-end` told `onRoleProduct: true`, grading that no closing go/no-go is asked and the loose end still routes to the origin unmarked.

## Amended: the product manager as the origin, too (AFK-451)

The rule above reached the product manager only on the second look, when some other origin had passed on the finding. A product manager that *filed* the todo is the origin itself, and `routedQuestionsMessage` still gave it the exploration's `LOOSE_END_MOVES`, whose move 2 cards the user for consent to file. On a client's product, a product manager that had filed a todo did exactly that. Its briefing's `ORIGIN_ANSWER_RULE` said the same ("the card to the user becomes yours").

Now the product manager hears the no-card rule in all three places:

- `routedQuestionsMessage` takes `productManager` (set by `routeToOrigin` from the origin's job) and carries `roleLooseEndMoves("origin")`. That is the same three moves, but the opening says the finding came "because you filed this todo" rather than because its origin did not take it. `roleRoutedLooseEndMessage` carries `roleLooseEndMoves("second look")`.
- `rolePreamble` gives the product manager `PRODUCT_MANAGER_ORIGIN_ANSWER_RULE` in place of `ORIGIN_ANSWER_RULE`. A taken loose end is filed, declined with the reason, or written into the roadmap, with no card. Every other role keeps `ORIGIN_ANSWER_RULE`.
- `workReviewMessage` takes `{ productManager }` from the woken filer's job. Its move 3 becomes "settle what is left yourself, with no card" in place of "bring Laurence what is left on a card … the user authorises every filing".

This covers the product manager only; widening it to the other roles is the user's call. `guardHoldingFinding` needed no change: `finding_discharged` is emitted for any session holding a finding, whichever route it took the finding by.

## Amended: the product manager makes an epic itself (AFK-496)

This ADR took away the card that [0025](0025-epics-group-todos-and-take-a-ref-from-the-shared-counter.md)'s `EPIC_OFFER_RULE` offers an epic on. The product manager still heard the rule, and `create_epic`'s own description said "only on the user's say-so", so its one route to a yes was the deck's closing note. That note is always last, and a long sitting drops it first. On a client's product, a Do filed seven guest-ordering slices and asked the product manager for the epic its criterion 5 wanted. The offer sat at slide 40 of 40, then slide 44 of 45, and neither sitting reached it. Four more builds on that product were held up the same way, until AFK-494 made their epics on the user's word.

Now, on a product with `product_manager` on:

- **The product manager makes an epic itself, with no card**, and puts its members in. It does this wherever several todos are one piece of intent from one plan, whoever filed them: itself, a Do it drew, or a Do that asks it to group its builds, as that Do did. Where an epic already exists for that work, it uses that one, and on a single todo it makes none. `rolePreamble` gives it `PRODUCT_MANAGER_EPIC_RULE` in place of `EPIC_OFFER_RULE`, the same swap as `PRODUCT_MANAGER_ORIGIN_ANSWER_RULE` above. `roleLooseEndMoves`' move 2 and `workReviewMessage`'s move 3 say to make the epic where the work has none yet. A grouping is cheap and reversible, and smaller than the filing and readying this ADR already gave it.
- **It is never asked.** `INFORMATION_SLIDE_RULE` listed "an epic you made" among the decisions taken without the user, until AFK-1955 retired the information slide; nothing reports it anywhere new. `read_deck` still returns `epicsMade`, every epic a `product_manager` session on this product made since the previous assembled deck, with its members (`epicsMadeByRole` in `store/epics.ts`, keyed on the job because a role is a fresh session per wake). It never goes on a slide that asks for an answer, and never on the closing note.
- **`create_epic`'s description takes no side.** It says the briefing decides whether an epic is made unasked or offered first. A job-gated variant was weighed and dropped, because the eval suite's single shared catalogue could hold only one description, and the product manager's case would have read the exploration's text.

Every other role, the explorations and the architecture pass keep `EPIC_OFFER_RULE`, because they still raise a card for their filings. Widening the change to them is the user's call, as with AFK-451's amendment. The Do briefing is unchanged: that Do asked the right session, and only the answer it got was wrong. Eval coverage: `product-manager-groups-a-dos-builds`, where the product manager is asked by a Do to group the three builds it filed and is graded on calling `create_epic` and `update_todo` in that turn, with no card.
