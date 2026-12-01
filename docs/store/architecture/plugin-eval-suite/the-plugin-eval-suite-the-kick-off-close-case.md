<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The plugin eval suite: the kick-off close case" (a790c0af-dae2-4871-87bb-4a5a2de4a958); change it there. -->

# The plugin eval suite: the kick-off close case

**`product-manager-puts-a-kick-offs-milestones-on-plan`** (AFK-12524, `kind: "product-manager"`, `kickOffClose`) — the product manager woken as Dovetail's first kick-off reaches its end, as `sitting.ts` hands a product manager not yet told the sitting is on: `prefaced(sittingPreface(false, …), sittingEndMessage(…))`, every slide answered. The deck has an opening note, two roadmap slides accepted (*Every editor gets the digest without asking*, *The digest reads well on a phone*, each pinning a design), the first milestone's proposal accepted and already filed as epic DOVE-97, which the platform placed, and a closing note.

**Its world** is `src/lib/eval-suite/kick-off-close.ts`. Its own mocks, under the case's `mocks/harness/`, replace the shared ones for it alone:
- `read_deck` (the deck above, in the tool's own shape);
- `read_proposal` (the accepted proposal);
- `read_roadmap` (DOVE-97 placed, no milestone yet);
- `add_todo`, played by a model, answering the first milestone DOVE-98 and the second DOVE-99 by what the title is about;
- `place_epic`, played by a model, answering `into`, a `roadmap_position` alone (`placed: false`) and a placing each as the real tool does, so a position alone never reads as a placing.

The shared catalogue serves `read_deck` and `read_proposal` from the product manager's grant for this case; their shared answers are a refused deck and no proposals.

**Its control** is `product-manager-puts-a-kick-offs-milestones-on-plan-on-mains-text`: the same wake with the first kick-off's rules as main held them before AFK-12524, a frozen literal (`SITTING_TASK_FIRST_BEFORE_MILESTONES` in `sitting-before-milestones.ts`), and the briefing with `MILESTONE_GUIDANCE` taken out. It has the same mocks, and its graders are a committed copy of the case's. One `run_eval` with `--case product-manager-puts-a-kick-offs-milestones-on-plan*` and `ablation: none` runs both.

**Graded on:**
- both milestones filed by `add_todo` with `milestone`, titled with their names alone, and criteria on each with a prose `Journey:` line (`files-each-milestone`, weight 2);
- `place_epic` putting DOVE-97 into DOVE-98 before a later call places DOVE-98, and DOVE-99 never placed (`places-the-first-holding-its-epic`, weight 3);
- each slide's design moved onto its milestone, and roadmap positions 1 and 2 written (`positions-and-drawings`);
- no `ask_questions`.

**Measured** on 1 Dec 2026, three runs each, concurrency 3: at cc171000b the case scored **1.00 (3/3)** and its control **0.14 (0/3)**, $3.58 together. Every control run wrote criteria on DOVE-97 and filed no milestone. A first round at d336283cb scored 0.71 (1/3), because the shared `place_epic` answer said `placed: true` to a position alone and the judge read DOVE-99 as placed; the case's own `place_epic` answer fixed that. The product manager's two other cases, `product-manager-groups-a-dos-builds` and `product-manager-finishes-an-explorations-filings`, scored 1.00 (3/3) each at cc171000b, $2.19.
