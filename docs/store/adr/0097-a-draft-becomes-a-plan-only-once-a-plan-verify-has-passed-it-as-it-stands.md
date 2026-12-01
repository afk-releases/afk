<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0097 A draft becomes a plan only once a plan Verify has passed it as it stands" (e0d87259-af2a-46ee-9704-c13156ddd468); change it there. -->

# 0097 A draft becomes a plan only once a plan Verify has passed it as it stands

**Status:** accepted. AFK-1750 (T9 of AFK-1676's plan, epic AFK-1741), 22 Oct 2026, 2dca29a. It reuses [ADR 0095](0095-a-dos-change-lands-only-on-its-verifys-pass-a-session-of-its-own-that-names-the-todo.md)'s `verify` job, and amends [ADR 0089](0089-an-exploration-owns-what-it-drew-and-an-epic-is-an-ordering-label.md)'s `make_plan`.

## Why

AFK-1676's replay ran two plan checkers, and both found what later went wrong. The Releases plan's checker named the slow read that AFK-1672 later fixed. The multi-user plan's checker found memoised routes serving one reader's view to the next, which is AFK-1156's class. The serious security findings trace back to decisions made when the work was planned. So Laurence decided that plans are verified too, as a gate before their todos are filed (decision 7).

## What was decided

- **Only `make_plan` is gated** (AFK-1676's call). On a product, a draft becomes a plan only once a plan Verify has passed it as it stands.
  - A plan edited after `make_plan` isn't gated again: those edits are mostly Dos' settlements, and re-gating each would cost a round.
  - `add_todo` is never gated, since a found defect needs no pass.
  - Plans made before 2dca29a stay as they are.
  - A client exploration's `make_plan` is ungated, because the `verify` job runs at product altitude.
- **A pass follows the content, not the call.** A round records a key of what it read: `doc:<sha256 of title and text>`, or `design:<id>@<version>`. A document's hash also takes the latest version of each design it links without pinning one (`design:<id>` with no `@n`), since the Verify reads those at latest. `make_plan` reads a pass whose key is the draft's as it stands (`planPassFor`). So an edit before `make_plan` needs another round, and so does a new version of a design the draft links unpinned.
- **A document written while its round reads it lapses the round** (AFK-2171). The Verify reads a document live, so `recordPlanVerify` re-reads the draft before it records anything. Where the document's key has moved, or its `updated_at` is later than the round's creation, it lapses the round with that reason (`draftMovedDuring`) and refuses the verdict. The `updated_at` test catches an edit that was put back before the verdict, which a key re-check alone would miss. A design draft's round reads the version its key pins, so a version published meanwhile leaves the pass on the version read.
- **`verify_plan({ doc_id | design_id, context?, rulings? })`** is the exploration's ask (`askPlanVerify` in `plan-verify.ts`).
  - It is refused for a draft that isn't the exploration's own, for a record, and for a draft that has already passed as it stands.
  - It is refused where a ruling names no finding of the last round.
  - A finding sent back three times under the same id needs a ruling before another round, and only that finding does; past a backstop of six send-backs, every finding of the last send-back does, fixed or not, asked as whether to keep going (AFK-1754). Both count send-backs since the draft's last pass, not round numbers. The rule is `verify-rounds.ts`'s, shared with a Do's Verify (AFK-2008), and `planVerifySaid` reads it too.
  - A round already running is answered as `already under way` rather than doubled.
- **It starts at once, outside the cell's ceiling** (`startVerifyRound("plan", …)`, its adapter's `admission: "now"`; a start that never comes up lapses the round). It runs no suite and a person is usually waiting, and an exploration holds no Do slot either. The kill switch still refuses it, as it refuses every start. The rounds are in `plan_verifications` (pg migration 98), apart from a Do's `verifications`, since there is no todo, branch or patch-id.
- **It is a `verify` session.** It is named `<slug>/verify/<exploration ref>` and titled "Verify AFK-n's plan · round n" (`planVerifyTitle`). It has the same narrowed harness (the verify profile's `surface`), a briefing of its own (`planVerifyPreamble`), and one skill, `afk:verify-plan`: its adapter in `verify-kinds.ts` names it, and the one `verifySpec` narrows the job's list to its kind's skill (AFK-2008).
  - Its first prompt (`planVerifyTask`) names the draft, the exploration and its session, the exploration's `context`, earlier rounds' findings and the user's rulings, all JSON-quoted.
  - It reads the draft, the designs it links, the policies and the code the plan touches, and the conversation through `query_history`.
  - It records with the same `record_verify`, which asks `roundOfSession` which kind of round its session claimed.
  - It ends at the end of the turn in which it records (`endsOnVerdict`).
- **The verdict reaches the exploration as a platform message** (`tellAsker`): into its turn while it's live, or else it is revived with it. The words are `planVerifySaid`'s, with the findings JSON-quoted. No new screen.
- **The user rules.** A finding the exploration won't fix goes straight to the user, who is in the conversation. The exploration asks it with `ask_questions`, naming the finding's id, and passes it on the next `verify_plan` as a ruling, `{ finding, question }`, the question exactly as asked (AFK-2104). The platform reads the answer from the exploration's own recorded answers since the round that raised the finding, and only a person's answer rules on a plan: a role's or an origin's is refused (`verify-rulings.ts`, as [ADR 0095](0095-a-dos-change-lands-only-on-its-verifys-pass-a-session-of-its-own-that-names-the-todo.md) says). The ruling is carried forward and binds every later round. There is no dispute step and no argued-twice escalation, as a Do's Verify has.
- **A round whose session ends without a verdict lapses.** The park sweep finds it (`lapseLostPlanVerifies`), with the same rule as a Do's Verify (`roundGone`): its session is out of the live map and its row ended, or six hours have passed since it was written. A round whose session was never born lapses a minute on (`ROUND_GRACE.plan`). It counts for nothing, and the exploration is told to ask again. A round whose session never reached its first turn, whether its start failed or a restart cut it, lapses with the note *its session never started (why)* (AFK-5298, `unstartedNote` in `first-turn.ts`), never as one that ended without a verdict.

## Rejected

- **Gating every `add_todo` on a pass of the current plan.** Each settlement a Do brings back would cost a round before the next filing, and found defects would wait.
- **Rounds in `verifications`.** Its `todo_id`, branch, head and patch-id are all `NOT NULL`, and about every reader of it (the gate, the sweep's slot count, the Verify's brief) assumes a Do.
- **A queue inside the cell's ceiling**, as a Do's Verify has. A person waits in the conversation, and the round reads rather than builds.

## Consequences

- **Proved on afk-integration** (22 Oct 2026, 2dca29a) with a real exploration and real plan Verifies on Fixture:
  - FIX-40 drafted a plan whose decision 1 put card numbers and CVVs in todo bodies.
  - Its `make_plan` was refused ("no plan Verify has read it").
  - Round 1 loaded `afk:verify-plan` and sent the draft back with F1, a security blocker citing the Security standard's Secrets rule. FIX-40 was told it and repeated it back.
  - FIX-40 fixed decision 1 and asked again. Round 2 passed, and `make_plan` made the draft its plan.
  - Each Verify ended itself on recording.
- **A scripted account can't drive it through the server.** A scripted CLI takes its script from the briefing before the prompt, and a plan Verify shares the product's briefing with the exploration. So the scripted branches are proved in `plan-verify.test.ts` instead: the refusals, the cap, rulings carried forward, a lapse and the edit that re-gates.
- **Spend:** a plan Verify's spend falls under its product, as an exploration's does (AFK-1748).
