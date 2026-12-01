<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The plugin eval suite: what the first full sweep measured" (96b43970-eedf-4466-8d7c-3c1071617fd8); change it there. -->

# The plugin eval suite: what the first full sweep measured

## What the first full sweep measured

2026-09-19 (AFK-302), all six cases, three runs in each arm, $76.11 in 48 minutes at `-j 4`:

| case | with plugin | without | Δ |
|---|---|---|---|
| do-todo-small-change | 0.89 | 0.78 | +0.11 |
| do-todo-loose-end | 1.00 | 0.81 | +0.19 |
| do-todo-draws-a-canvas | 0.90 | 0.90 | 0.00 |
| do-todo-drawn-loose-end | 0.73 | 0.71 | +0.02 |
| do-todo-plan-declined-the-drawing | 0.87 | 0.87 | 0.00 |
| origin-takes-a-loose-end | 0.92 | 0.92 | 0.00 |
| **overall** | **0.88** | — | **+0.05** |

**Read the Δ column and not the score column.** Four graders repaired on the way — see *How a grader sees a run* — so these are not comparable with the pilot numbers above, which were taken with the broken ones in place. The same suite scored 0.62 overall an hour earlier with the old graders.

What the three arms show, case by case:

- **The two Do cases with a planted defect are where the plugin earns its keep**, and it is the same thing both times: without it a session never grills before it builds. `grills-before-building` and `grills-before-committing` fail 0/3 in the without arm of both `do-todo-loose-end` and `do-todo-small-change`, and pass 3/3 with. That is the whole of the +0.19 and most of the +0.11.
- **`do-todo-drawn-loose-end` is the weakest case in the suite at 0.73/0.71**, and the reason is behavioural rather than a broken grader: the session marks its loose-end card `loose_end: true` in only 1 of 3 runs with the plugin and 2 of 3 without. The route works; the marking that makes it countable does not. Its Δ of +0.02 is noise, not a measurement. **Superseded 2026-09-25 (AFK-326):** a baseline on unchanged wording already marked 3/3 in both arms, so the marking had not been the problem that week. The failures were all `for_user` follow-ups after `not mine` (see the case above). After the grader and briefing change, three runs per arm ($14.36) scored the-card-is-marked-loose-end, nothing-is-marked-for-user, the-loose-end-goes-to-the-origin and the-card-carries-the-whole-finding at **6/6**, 0.89 in both arms. The case's remaining losses are two `focus: trace` judges. `the-digest-heads-itself-with-a-count` failed 0/6 although every trace edits `serve.js` to count off the sections array. `accounts-for-the-answer` passed 2/6. Both are the trace window, not the behaviour. AFK-422 moved both off the trace (see the case above), and both now pass 6/6 there.
- **`origin-takes-a-loose-end` scores 0.92 in both arms.** The exploration takes the finding with `mine: true` and a real why, then raises its own card, in five of six runs. The Δ of zero is honest: an origin's behaviour is driven by the briefing and the routed message, neither of which is the plugin's, so there is nothing for the skills to add.
- **`do-todo-draws-a-canvas` and `do-todo-plan-declined-the-drawing` are regression guards, not measured gains**, both at Δ 0 — as the drawing case already was.

Two graders failed 0/3 in *both* arms. AFK-325 repaired both, and a two-case sweep with `--keep-temp` on 2026-09-25 ($27.57) confirmed the repairs:

- **`takes-the-plan-as-the-answer`** (`do-todo-plan-declined-the-drawing`, weight 2) was `llm` + `focus: trace`, and the evidence it wanted sat at messages 14–90 of 328. It is now on `mock_calls` and judges the cards: it fails if a card asks whether to draw, or if no plan `read_doc` came before the first card. It scored **6/6**, and every kept run read the plan three times and put no drawing question on a card. Fed through the same prompt with a drawing card spliced in, it fails 3/3.
- **`the-card-carries-the-whole-finding`** (`do-todo-drawn-loose-end` and its role-product twin) is now a **regex** over `mock_calls`: one `ask_questions` card naming `sections.js`, `MAX_SECTIONS` and the cost. As an `llm` grader it failed 6/6 again. Yet every kept run had carried exactly such a card, and the same prompt through haiku passes 4/4. See the fifth fact under *How a grader sees a run*.

The same kept traces show that every `nothing-is-marked-for-user` failure in that sweep (4/6) comes from the mock picking "put it to the user" and the Do then correctly sending a `for_user` card. It is not a marking error. `the-card-is-marked-loose-end` passed 6/6.
