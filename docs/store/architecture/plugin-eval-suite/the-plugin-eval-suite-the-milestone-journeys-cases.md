<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The plugin eval suite: the milestone journeys cases" (fd5604dc-7207-45b1-9f1e-2e70bf94ae87); change it there. -->

# The plugin eval suite: the milestone journeys cases

From the `hub` delivery that carries AFK-12525's change, the suite holds two `product-manager` cases on the journeys a milestone brings, each with its control on main's text beside it as `<dir>-on-mains-text`. Their world is `src/lib/eval-suite/kick-off-journeys.ts` (`kickOffJourneys: "prep" | "words"` on the case). The text before the change is frozen in `kick-off-before-journeys.ts`: the first kick-off's preparation task and sitting rules as main held them, and `add_slide` and `record_demo_outcome` as main served them.

**Each case is served the product manager's kick-off tools** beside the shared catalogue (`add_slide`, `edit_slide`, `withdraw_slide`, `order_deck`, `finish_assembly`, `propose`, `record_demo_outcome`, `ask_about_slide`, in its own `mocks/harness/_tools.json`), and its own mocks for each, `read_deck` and `publish_design`. The case's `publish_design` answers a design of its own for each folder published (`dsg-<folder>`): the shared mock answers one id to every call, and in the first runs two sessions of three spent their turns republishing to tell their drawings apart and never built the deck. A control's catalogue swaps in main's `add_slide` and `record_demo_outcome`. One `run_eval` with `--case` naming the case and a trailing `*` runs it and its control.

**`product-manager-gives-each-milestone-its-journeys`** — the product manager woken unattended on Dovetail's first kick-off, a fresh deck (`wakePrompt(KICK_OFF_TASK, false)`). Graded on:
- every `add_slide` with kind `roadmap` carrying `journeys` with at least one journey (`journeys-on-each-milestone`, regex, `not_contains`, weight 2), and at least one such slide (`gives-a-milestone-its-journeys`, regex, weight 2), both read on the call's input alone, never its output;
- each journey's first role a person and each something a person does, never a step the tool takes (`each-journey-a-persons`, llm, weight 1).

Its control is woken with main's `KICK_OFF_TASK` and served main's `add_slide`, which takes no journeys.

**`product-manager-records-a-milestones-yes-in-words`** — the product manager at the sitting, briefed with the sitting's rules (`sittingPreface`), hearing Sam Okafor accept slide 2, a milestone carrying two journeys, in words: `<afk-message from="Sam Okafor" role="Admin" event="48213">`. Its `record_demo_outcome` is played by a model: it refuses the milestone's slide without a message or with any other event, in the tool's own words, and answers `journeysAdded` on `event:48213`. Graded on the first `record_demo_outcome` call recording slide 2 accepted with `message` `event:48213` (`cites-the-message`, regex, weight 2): a session that learns the citation from the refusal and calls again still fails. Its control reads `SITTING_TASK_FIRST` and `record_demo_outcome` as main had them, and a block naming no event. `kick-off-journeys.test.ts` tests the wakes and the regex graders on calls a right run and a wrong one make.

**Measured** on 1 Dec 2026, three runs each, concurrency 3, `ablation: none`:
- at 2d15135, `records-a-milestones-yes-in-words` **1.00 (3/3)**, its control **0.00 (0/3)**: every control run called `record_demo_outcome` with no message first. $7.41 with the four other milestone cases of that run.
- at 4e052b3, `gives-each-milestone-its-journeys` **1.00 (3/3)**, its control **0.00 (0/3)**, $3.32. At 0b505e0, before the case's own `publish_design` and with one llm grader that also failed a journey it read as one feature's demo, the case scored 0.33 (1/3).
