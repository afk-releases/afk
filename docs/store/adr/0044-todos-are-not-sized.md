<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0044 Todos are not sized" (3b047286-6513-45b9-bf2e-480d5f2dc92c); change it there. -->

# 0044 Todos are not sized

**Status:** superseded 28 Oct 2026 by AFK-3404 (see its last paragraph); decided 23 Sep 2026, on AFK-388's card. Revisit only if the line's speed or the way todos are written changes materially; the measurement that would show that is described below.

## Decision

A todo carries no size, no estimate and no ETA. Nothing on the board predicts how long a Do will run or what it will cost before it starts, and no column, chip or classifier is added for it. The spend ledger (ADR 0039) remains the record of what work *did* cost, after the fact.

## Why

The question was put twice, once from the store and once as an experiment, and both said the same thing.

**What the store says.** Running time per todo is the sum of a session's `running` intervals from `status` events, and it tracks cost at r=0.87 in log, so either would do as the target. Across every product's closed-done todos it runs p50 25 min, p90 66; on afk alone p50 21, p90 51. Kind plus epic membership predicts within a factor of two of actual on about 60% of todos, with a typical miss of 1.7x. Nothing in the todo *as it stood when its first session started* improves on that: starting body length, named files, layer words, refs, headings and attached documents all correlate with running time under 0.3. The stronger correlations seen on closing bodies are the closing record describing work already done. Starting bodies must be read from the first `read_todo` result in the session's transcript; the stored body is the closing one.

**What the experiment says (AFK-390, report attached there).** On 40 afk todos stratified by running-time quartile, a model given the starting body, and a model given the starting body plus the checkout at the commit before the session, were asked for a band (S, M, L, XL from the quantiles above). Within 2x of actual: kind-only 60%, body-only Sonnet 45% and Opus 58%, with the checkout Sonnet 58% and Opus 60%. Reading the code made the *ranking* worse than reading the body alone (Spearman 0.46 to 0.53 against 0.63 to 0.67). Every model arm ran about one band high on everything; a post-hoc one-band shift reached 78% on the sample and fell to 61% on a held-out 33, which is the kind-only number. Sonnet and Opus could not be told apart. Bugs sized well (86 to 93%), features badly (40 to 55%): the text of a feature todo reliably makes it sound bigger than it runs. `scripts/size-backtest.ts` reruns it.

**Why the fallback was not taken either.** The rule written into AFK-390 said a failed sizer meant a band chip by kind. On this board, kind says M for almost every todo: feature and bug medians both fall in M, only debt reads S, and "always M" alone scores 57.5%. A chip that says M on every card is not information.

**Why not an ETA.** Remaining running time is roughly constant whatever has elapsed: median about 20 minutes remaining at 10, 20, 40 and 60 minutes in. A bar drawn as elapsed over predicted would pass 100% on half of all todos. The Do phases visible in the tool stream (read, grill, first edit, push, run restart, close) do land at consistent fractions of a session, so a *phase* indicator would be honest where a clock is not; that is a separate idea and not part of this decision.

## Consequences

- Sizing is not a field a session or a role can be asked for, and a todo that "feels big" is split on judgement, not on a number.
- Budgeting is by the spend ledger and the weekly ceiling (ADR 0039 and the commercial role), not by forecast.
- The two lessons that came out of it, for anyone who reopens this: name the population when quoting a figure (the all-product and afk-only quantiles differ by a fifth), and check that a decision rule's fallback carries information before writing the rule.

## Related

AFK-388 (the exploration), AFK-390 (the backtest and its report), AFK-389 (the body cap, removed on the way after the same measurement showed bodies written to the number), ADR 0039 (spend).

**Amended by AFK-661 (9 Oct 2026):** the commercial role is gone; the spend ceiling is the user's, set in a product's Settings (AFK-980; it was on the product's Overview).

**Superseded by AFK-3404 (28 Oct 2026), on Laurence's calls in AFK-3379's plan:** afk now reads a size for every todo, S, M, L or XL, from its text, in the same call as its kind and whether it lands a change (`todos.size`, `todo-kind.ts`). The revisit this decision named came: per todo, one call reading the text as filed explained 27.9% of the log of Do time over 278 of afk's todos (AFK-3403's record), each size about double the one before, where body length explains about none. It is afk's estimate for the schedule, never a budget or a time limit, and never a field a filer sets. AFK-3406 shows it to people and agents and AFK-3407 classes the schedule by it; there is still no ETA.
