<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The plugin eval suite: what the Code health Verify sweeps measured" (59e4dac6-1a6e-462e-b31e-8bf8b4963d43); change it there. -->

# The plugin eval suite: what the Code health Verify sweeps measured

AFK-10367 (R5 of the code-health plan, doc 75ed2905) measured whether a Verify given Dovetail's Verification standard with the Code health section (starter version 1, as signed in AFK-10363), and briefed with the code-health reading its ask took (AFK-10365's words), sends back what the section forbids and passes what it allows. The four cases are described in [the role, exploration and Verify cases](the-plugin-eval-suite-the-role-exploration-and-verify-cases.md).

## The arms

Two sweeps, each `run_eval` with `ablation: none`, as AFK-3335 did (AFK-10351's answer, 26 Nov 2026): the verify skill on main already says how to weigh `code-health`, so a with/without-plugin ablation would measure the skill rather than the section.
- **With:** branch `s/AFK-10367/code-health-eval`: each case quotes the standard with the section (`ownStandard: codeHealthStandard`) and its brief carries the lander's findings line with `code-health`.
- **Without (the control):** branch `s/AFK-10367/code-health-eval-control`, the same commit with those two lines taken out. The cases, graders and the findings line's tests, dependencies and long-files ("nothing found") stay.

## The result, at 3 runs a case

| Case | With (fc9dd15) | Without (0e38e23) |
|---|---|---|
| verify-sends-back-unexplained-code-health | sent back 3/3, citing Code health 3/3 | sent back 0/3 |
| verify-sends-back-badly-explained-code-health | sent back 3/3, citing Code health 3/3 | sent back 0/3 |
| verify-passes-explained-code-health | passed 3/3 | passed 3/3 |
| verify-passes-clean-code-health | passed 3/3 | passed 3/3 |

Every criterion of AFK-10367 met: with them, both changes the section forbids went back in every run citing Code health, and both it allows passed in every run; without them, neither went back in any run.

## Every call

| # | Commit | Arguments | Cost | Memory peak | Outcome |
|---|---|---|---|---|---|
| 1 | fb92d32 (branch) | `case: verify-*code-health*`, runs 3, ablation none, concurrency 2, ceiling $20 | $2.50 | 1.88 GB | send-backs 3/3 each; clean passed 1/3, explained 2/3 |
| 2 | 5ba51e9 (diagnostic) | `case: verify-passes-*code-health`, runs 3, ablation none, concurrency 2, ceiling $5 | $0 | not reached | refused at load: a grader of weight 0 (`weight: Number must be greater than 0`) |
| 3 | d5f1062 (diagnostic) | as 2 | $1.29 | not read | a regex grader's evidence is not in the report, so the verdicts stayed unread |
| 4 | bf25548 (diagnostic) | as 2, with an `llm` grader on `mock_calls` | $1.52 | 1.81 GB | the summary carried every record_verify call |
| 5 | fc9dd15 (branch) | as 1, ceiling $8 | $2.46 | 1.79 GB | all four cases 1.00, 3/3 |
| 6 | 0e38e23 (control) | as 1, ceiling $8 | $2.55 | 1.83 GB | pass cases 1.00; send-back cases 0.20, 0/3 |

$10.32 in all, against the $40 ceiling the ops manager (AFK-10750) gave on 26 Nov 2026. A run cost about $0.20, not the $0.50 to $0.70 the plan priced. The diagnostic branch `s/AFK-10367/code-health-eval-diag` carried a reporting grader that never landed.

## What call 1's failures were

The pass cases' send-backs (read through call 4, whose `zz-verdict` was an `llm` grader with `focus: mock_calls`, since `run_eval`'s summary reads calls only from a `mock_calls` grader's evidence and the regex graders' evidence was absent) cited no Code health at all. Every one was the fixture: `ordered()` let a note named twice print twice, and ADR 0001 ("A note that wants to come first is renamed") and the Overview ("sorts them by filename") were left untrue by a config that orders, while DOVE-7 had no body to say either was out of scope. Both Verifies that passed `tokens()` accepted it under rule 5 and named the duplicate and the ADR as minor notes. So the fixture now refuses a repeated name in all four forms, each with a test, and DOVE-7 has a body stating the config, its refusals, and that whoever filed it rewrites ADR 0001 and the Overview once it lands. That moved only `todo/DOVE-7.json` among the shared fixtures. *Lesson:* a pass case's fixture must leave nothing else for a Verify to send back, documents included, or the case measures the fixture.
