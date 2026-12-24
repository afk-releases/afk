<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Code health files list" (471c043d-4620-4d04-95c6-9aff17c04f93); change it there. -->

# Code health files list

The list that the Verification standard's *Code health* section links in its last paragraph: each of afk's files that carries seven or more Code health findings, ranked by its findings times the landings that changed it in the four weeks before the reading, with its home, a todo or *when touched*. A Verify reads it whenever a change touches a listed file. Under rules 7.2 and 7.3 a change gets no function it touches worse, and splits one already past a limit before making it worse, and a change that touches a file marked *when touched* puts right what it touches where the fix fits the fold-in rule. The tech lead keeps the list: when a todo here lands, the tech lead reads its file again with `read_code_health` and brings the row up to date.

## How this reading was taken

Tech lead AFK-11099 took it on 27 Nov 2026, adopting the section (AFK-10368).

- **The reading.** `read_code_health` at afk main 9a77b57, whole: 4,607 files and 111,507 functions read, 4,563 functions past a limit, 855 files past a limit of a file's own (average complexity or assertion blocks), and 255 files not read, in languages the reading doesn't measure, which rule 7.6 has read by eye. A whole-repo reading lists no duplicated blocks; only a change's reading gives them.
- **Which files.** The reading lists findings a file at a time, the most first, and stops at 2,000 lines, so its rows were the 147 files with seven or more findings each, 1,835 findings in all. `deploy/local/replay.py`, new at AFK-2629's landing (afk a5a75ac8f, 27 Nov 2026), read seven findings at afk main 5997ce5 that day and joined as row 146; its commit body says why each stands (rule 7.5). The other 3,583 findings sit in files with six or fewer each. They are counted here, not listed, and each such file is *when touched*: `read_code_health` with `path` lists any file's findings.
- **Landings.** The distinct pairs of todo and session (the `Afk-Todo` and `Afk-Session` trailers) among the commits on main that changed the file from 08:00 UTC on 30 Oct to 27 Nov 2026. The docs export's commits carry no trailers and are left out.
- **Homes.** The six files whose findings times landings rank highest each have a todo at tier 5, filed with the adoption. The rest are *when touched*.
- **Rows read again once their todo landed.** Row 4, `src/lib/wakes.ts`: 16 functions at afk main 43b7306 on 29 Nov 2026, after AFK-11128 landed (afk 3e04f46), so it is *when touched* since; its rank holds. Row 3, `cell-agent/templates.mts`: 47 functions at afk main 4895d34 that day, after AFK-11127 landed (afk d4bd28c), so it is *when touched* since; its rank holds. `src/lib/proposed-deliveries.ts`: 23 functions at afk main fabc5de that day, after AFK-11129 landed there, so it is *when touched* since, and 23 times 40 moves it from row 5 to row 6. `src/lib/store/sessions.ts`: 13 functions at afk main 4895d34 that day, after AFK-11131 landed (afk f8ccef3), so it is *when touched* since, and 13 times 58 moves it from row 6 to row 14, between `src/lib/tools/ops-manager.ts` and `src/lib/check-place/cell.ts` (tech lead AFK-12068). Row 2, `src/lib/lander.ts`: 42 functions at afk main e715e9f that day, after AFK-11126 landed (afk 0c90015), so it is *when touched* since; its rank holds. Row 1, `cell-agent/agent.mts`: 123 functions at afk main 3edf3cf that day, after AFK-11125 landed (afk 2688ede), so it is *when touched* since; its rank holds (tech lead AFK-12215). `src/lib/delivery/deliver.ts`, which no todo homed: 12 functions at afk main d98e653 on 15 Dec 2026, after AFK-8753 split `confirmMarked` (afk 65e1b23 to 509ebd7), so 12 times 48 moves it from row 9 to row 19, between `src/lib/release-train.ts` and `src/lib/environments/full-copies.ts` (tech lead AFK-14178). `src/lib/tools/docs.ts`, row 21 and AFK-14555's home: 12 functions and no average complexity finding at afk main 6ab388e on 20 Dec 2026, after AFK-14555 moved parts into `docs-artefacts.ts`, `docs-owners.ts`, `docs-warnings.ts` and `docs-signed.ts` (afk cb86b97), so it is *when touched* since, and 12 times 24 moves it from row 21 to row 34, between `src/lib/delivery/gate.ts` and `src/components/AccountDialog.tsx`. The four new files read six findings or fewer each (`docs-owners.ts` five functions and an average complexity of 6.0, which the move commit explains under rule 7.5), so none joins (tech lead AFK-14569). `src/lib/check-place/cell.ts`, row 15 and *when touched*: 11 functions at afk main 2e374f5 on 24 Dec 2026, after AFK-15005 split `runPodCheck` and `runPodInCell` into named parts and moved two topics into `line-lost.ts` and `pod-ends.ts` (afk a9e9dab), so 11 times 47 moves it from row 15 to row 20, between `src/lib/environments/full-copies.ts` and `src/lib/a11y-check.ts`; neither new file reads a finding. `src/components/SessionPanel.tsx`, row 24 and *when touched*: 7 functions at the same commit, after AFK-7847 moved its tool rows into `SessionToolRows.tsx` and its timeline rows into `SessionTimelineRows.tsx` (afk 2e374f5), so 7 times 28 moves it from row 24 to row 47, between `src/lib/guardrails/hold.ts` and `src/lib/journey-steps.ts`. The two new files read six findings and four, so neither joins (tech lead AFK-15020).
- **Rows read again at the `hub` delivery that carried the fix of AFK-11802's done-when 5 at 20:00 UTC on 30 Nov 2026** (afk c1f921f). `read_code_health` runs the hub's own `code_health.py` (`readingTree` in `src/lib/code-health/tree.ts`), and until that delivery lizard's TSX tokenizer let a function there run past its end and swallow those after it ([The code-health reading](../the-code-health-reading.md)). Over main's 568 TSX files at afk dfd46c7, the fixed script read 486 functions past a limit where the hub's then read 464. Read again at afk main 047215d after the delivery: `src/components/InboxView.tsx` reads 21 functions where row 16 had 13, so 22 findings times 50 landings moves it to row 5; `src/components/Screens.tsx` reads 15 where it had 13, so 15 times 8 moves it from row 79 to row 71; and `src/components/PermissionBody.tsx` reads 7 functions and an average complexity of 7.3, so it joins as row 56, 8 times its 21 landings from 30 Oct to 27 Nov 2026. `CellsCard.tsx`, `MacsCard.tsx`, `PlanView.tsx`, `ProductOverview.tsx`, `ActivityView.test.tsx` and `ScopedScreen.test.tsx` stay under seven, and `MacsLead`, `AgeLine` and `TranscriptReviewCard` read no finding. Each new finding is *when touched*, since rule 7.4 leaves code a change doesn't touch alone (AFK-11802's terms; tech lead AFK-12475, from AFK-11802's loose end; read again by tech lead AFK-12507). The 149 rows' findings then summed to 1,813, and 1,807 once `deliver.ts` read 12 on 15 Dec 2026, beside the 1,835 the reading above took.

## How a home's done-when is read

The tech lead settled these for the six homes' Dos on 29 Nov 2026 (AFK-11700 for AFK-11128; AFK-11879 for AFK-11125, AFK-11126, AFK-11127, AFK-11129 and AFK-11131), and a Verify of a home reads them so:
- **The five functions.** A tie at fifth place in `git log -L`'s count is taken whole, since the count can't tell tied functions apart; a tied function already clean needs nothing. `git log -L :<name>:<file>` takes a function nested in another for the outer one (every function inside `makeSessions` in AFK-11131's file), so the count reads each function's own lines, `git log -L <first>,<last>:<file>`.
- **The reading.** A Do has no `read_code_health`, so it reads done-when 1 and 3 with the vendored `src/lib/code-health/code_health.py` run over its files at the branch's head, beside the lander's `code-health` run on its landing, and the tech lead reads main again for the row.
- **Arguments.** Each of them lands at 4 arguments or fewer (a constructor's 5), through an options object or grouped parameters. A signature kept so its tests need no rewrite is no inherent shape (rule 7.5).
- **Tests unchanged.** Done-when 2's tests keep every assertion and fixture. A test may change only how it calls a function whose signature changed, best in a commit of its own whose body says how the rewrite was made, and the closing names those test files.
- **Where the parts go.** A part split out may stay in its file, as AFK-11128's did. One moved into a new module brings whatever that module must join: `.afk/guardrails.yaml` beside a guardrail file, a part's `Applies to:` line, the prose corpus (rule 2.10). `lander.ts`'s module moves are AFK-3755's seams.

## The files

| # | File | Findings | Landings in four weeks | Home |
|---|---|---|---|---|
| 1 | `cell-agent/agent.mts` | 123 functions | 140 | *when touched* |
| 2 | `src/lib/lander.ts` | 42 functions | 88 | *when touched* |
| 3 | `cell-agent/templates.mts` | 47 functions | 59 | *when touched* |
| 4 | `src/lib/wakes.ts` | 16 functions | 123 | *when touched* |
| 5 | `src/components/InboxView.tsx` | 14 functions; average complexity 4.6 (limit 3.9), read at afk fa2001a after AFK-8066's split | 50 | *when touched* |
| 6 | `src/lib/store/products.ts` | 20 functions | 53 | *when touched* |
| 7 | `src/lib/proposed-deliveries.ts` | 17 functions, read at afk 914b2ba after AFK-14389 moved six into `proposed-deliveries-prepare.ts` (its rank is read again at the next pass) | 40 | *when touched* |
| 8 | `mac-agent/agent.mts` | 70 functions | 13 | *when touched* |
| 9 | `src/lib/tools/side-door.ts` | 18 functions; average complexity 4.0 (limit 3.9) | 45 | *when touched* |
| 10 | `src/lib/releases-read.ts` | 12 functions, read at a commit carrying AFK-14614, which moved `shortLabel`, `soakShort` and `floorShort` into `releases-gates.ts` (three functions, with file complexity 205 and average complexity 6.5, below this list's seven) | 54 | *when touched* |
| 11 | `src/lib/transcript.ts` | 18 functions; average complexity 7.7 (limit 3.9) | 42 | *when touched* |
| 12 | `src/lib/ready-sweep.ts` | 14 functions | 56 | *when touched* |
| 13 | `src/lib/tools/ops-manager.ts` | 12 functions | 63 | *when touched* |
| 14 | `src/lib/store/sessions.ts` | 13 functions | 58 | *when touched* |
| 15 | `cell-agent/gateway.mts` | 22 functions | 30 | *when touched* |
| 16 | `src/lib/agent-prose.corpus.ts` | 8 functions; average complexity 4.0 (limit 3.9) | 72 | *when touched* |
| 17 | `src/lib/release-train.ts` | 15 functions | 42 | *when touched* |
| 18 | `src/lib/delivery/deliver.ts` | 12 functions, read at afk d98e653 after AFK-8753's split | 48 | *when touched* |
| 19 | `src/lib/environments/full-copies.ts` | 28 functions | 20 | *when touched* |
| 20 | `src/lib/check-place/cell.ts` | 11 functions, read at afk 2e374f5 after AFK-15005's split | 47 | *when touched* |
| 21 | `src/lib/a11y-check.ts` | 14 functions | 35 | *when touched* |
| 22 | `src/lib/gateway/orders.ts` | 13 functions; average complexity 4.0 (limit 3.9) | 34 | *when touched* |
| 23 | `src/lib/session-asking.ts` | 21 functions | 22 | *when touched* |
| 24 | `src/lib/delivery/helm.ts` | 14 functions | 29 | *when touched* |
| 25 | `src/lib/checks.ts` | 14 functions; average complexity 5.1 (limit 3.9) | 26 | *when touched* |
| 26 | `src/lib/session-runner.ts` | 9 functions, read at a commit carrying AFK-14707, which added `opening` (complexity 10) and left the file's average under its limit | 43 | *when touched* |
| 27 | `src/lib/cells/checks.ts` | 13 functions; average complexity 4.1 (limit 3.9) | 27 | *when touched* |
| 28 | `src/lib/session-revives.ts` | 18 functions; average complexity 4.2 (limit 3.9) | 18 | *when touched* |
| 29 | `src/lib/kiro-engine.ts` | 15 functions | 22 | *when touched* |
| 30 | `src/lib/tools/land.ts` | 6 functions; average complexity 4.2 (limit 3.9) | 46 | *when touched* |
| 31 | `src/lib/journey-replay.ts` | 9 functions | 34 | *when touched* |
| 32 | `src/lib/delivery/gate.ts` | 15 functions | 20 | *when touched* |
| 33 | `src/lib/tools/docs.ts` | 12 functions, read at afk 6ab388e after AFK-14555's split | 24 | *when touched* |
| 34 | `src/components/AccountDialog.tsx` | 11 functions; average complexity 4.5 (limit 3.9) | 22 | *when touched* |
| 35 | `src/lib/runner-link.ts` | 10 functions | 26 | *when touched* |
| 36 | `src/lib/vuln-monitor-sweep.ts` | 11 functions | 23 | *when touched* |
| 37 | `src/lib/git-of-record.ts` | 14 functions | 18 | *when touched* |
| 38 | `src/lib/cells/release.ts` | 7 functions | 34 | *when touched* |
| 39 | `src/lib/sign-in.ts` | 12 functions; average complexity 6.1 (limit 3.9) | 18 | *when touched* |
| 40 | `src/components/ReleaseControl.tsx` | 7 functions; average complexity 4.6 (limit 3.9) | 29 | *when touched* |
| 41 | `src/lib/tools/product-manager.ts` | 14 functions; average complexity 4.2 (limit 3.9) | 15 | *when touched* |
| 42 | `src/lib/public-guard.ts` | 14 functions | 15 | *when touched* |
| 43 | `src/lib/landing-speed.ts` | 10 functions | 21 | *when touched* |
| 44 | `src/lib/tools/delivery.ts` | 7 functions | 29 | *when touched* |
| 45 | `src/lib/live-session.ts` | 10 functions | 20 | *when touched* |
| 46 | `src/lib/guardrails/hold.ts` | 11 functions | 18 | *when touched* |
| 47 | `src/components/SessionPanel.tsx` | 7 functions, read at afk 2e374f5 after AFK-7847 moved its rows out | 28 | *when touched* |
| 48 | `src/lib/journey-steps.ts` | 9 functions; average complexity 6.7 (limit 3.9) | 19 | *when touched* |
| 49 | `src/components/RoleTab.tsx` | 9 functions | 21 | *when touched* |
| 50 | `src/lib/environments/full-copies.test.ts` | 10 functions; 16 assertion blocks (limit 3) | 17 | *when touched* |
| 51 | `src/lib/delivery/chain.ts` | 10 functions | 18 | *when touched* |
| 52 | `src/lib/lander-sweep.ts` | 8 functions | 22 | *when touched* |
| 53 | `src/lib/session-turn-ends.ts` | 9 functions | 19 | *when touched* |
| 54 | `src/lib/order.ts` | 12 functions | 14 | *when touched* |
| 55 | `src/lib/git-remote.ts` | 7 functions | 24 | *when touched* |
| 56 | `src/components/PermissionBody.tsx` | 7 functions; average complexity 7.3 (limit 3.9) | 21 | *when touched* |
| 57 | `src/lib/plan-read.ts` | 10 functions | 16 | *when touched* |
| 58 | `src/lib/verify.ts` | 8 functions | 20 | *when touched* |
| 59 | `src/lib/account-check.ts` | 7 functions | 22 | *when touched* |
| 60 | `src/lib/tools/repos.ts` | 7 functions; average complexity 5.0 (limit 3.9) | 19 | *when touched* |
| 61 | `src/lib/role-wakes.ts` | 8 functions | 19 | *when touched* |
| 62 | `src/lib/connections/connect.ts` | 10 functions | 15 | *when touched* |
| 63 | `src/lib/line-speed.ts` | 9 functions | 16 | *when touched* |
| 64 | `src/lib/projection.ts` | 13 functions | 11 | *when touched* |
| 65 | `src/lib/held-answers.ts` | 11 functions | 13 | *when touched* |
| 66 | `src/lib/client-data.ts` | 9 functions | 15 | *when touched* |
| 67 | `src/lib/store/deferred-questions.ts` | 7 functions | 19 | *when touched* |
| 68 | `src/lib/question-routes.ts` | 9 functions | 14 | *when touched* |
| 69 | `src/lib/releases.ts` | 9 functions | 14 | *when touched* |
| 70 | `src/lib/peer-messages.ts` | 11 functions | 11 | *when touched* |
| 71 | `src/components/Screens.tsx` | 15 functions | 8 | *when touched* |
| 72 | `src/lib/action-budgets/page-writes.ts` | 18 functions; average complexity 4.8 (limit 3.9) | 6 | *when touched* |
| 73 | `src/components/CommandCard.tsx` | 7 functions | 16 | *when touched* |
| 74 | `src/lib/environments/copies.ts` | 7 functions | 16 | *when touched* |
| 75 | `src/lib/leader.ts` | 7 functions | 16 | *when touched* |
| 76 | `src/lib/inbox/stuck.ts` | 9 functions; average complexity 4.2 (limit 3.9) | 11 | *when touched* |
| 77 | `src/lib/git-hosts.ts` | 10 functions | 11 | *when touched* |
| 78 | `src/lib/delivery/vercel.ts` | 9 functions | 12 | *when touched* |
| 79 | `src/components/MetricsView.tsx` | 7 functions | 15 | *when touched* |
| 80 | `src/lib/delivery/journeys-gates.ts` | 7 functions | 15 | *when touched* |
| 81 | `src/components/ExplorationDetails.tsx` | 9 functions | 11 | *when touched* |
| 82 | `src/lib/delivery-lead.ts` | 9 functions | 11 | *when touched* |
| 83 | `src/lib/store/amendments.ts` | 9 functions | 11 | *when touched* |
| 84 | `runner/scripted-acp.mts` | 6 functions; average complexity 4.0 (limit 3.9) | 14 | *when touched* |
| 85 | `src/components/PoolCard.tsx` | 6 functions; average complexity 4.2 (limit 3.9) | 14 | *when touched* |
| 86 | `src/lib/connections/test-adapter.ts` | 8 functions | 12 | *when touched* |
| 87 | `src/components/Stage.tsx` | 7 functions | 13 | *when touched* |
| 88 | `src/lib/cells/start-watch.ts` | 7 functions | 13 | *when touched* |
| 89 | `src/lib/pull-requests/watch.ts` | 8 functions; average complexity 4.3 (limit 3.9) | 10 | *when touched* |
| 90 | `scripts/github-stand-in/model.ts` | 9 functions | 10 | *when touched* |
| 91 | `src/lib/account-token.ts` | 7 functions; average complexity 4.5 (limit 3.9) | 11 | *when touched* |
| 92 | `src/lib/proposals.ts` | 7 functions; average complexity 4.1 (limit 3.9) | 11 | *when touched* |
| 93 | `src/lib/environments/pool-room.ts` | 8 functions | 11 | *when touched* |
| 94 | `src/lib/mac-service/coordinator.ts` | 8 functions | 11 | *when touched* |
| 95 | `src/lib/delivery/targets.ts` | 6 functions; average complexity 6.9 (limit 3.9) | 12 | *when touched* |
| 96 | `src/components/TerminalDrawer.tsx` | 7 functions | 12 | *when touched* |
| 97 | `src/lib/import-structure.ts` | 9 functions | 9 | *when touched* |
| 98 | `src/lib/todo-accepts.ts` | 9 functions | 9 | *when touched* |
| 99 | `src/lib/kiro-signin.ts` | 10 functions | 8 | *when touched* |
| 100 | `src/lib/holds.ts` | 7 functions; average complexity 4.0 (limit 3.9) | 10 | *when touched* |
| 101 | `scripts/github-stand-in/server.ts` | 8 functions | 10 | *when touched* |
| 102 | `src/lib/delivery/kubernetes.ts` | 8 functions | 10 | *when touched* |
| 103 | `src/lib/amendments.ts` | 6 functions; average complexity 4.5 (limit 3.9) | 11 | *when touched* |
| 104 | `src/lib/deployments-read.ts` | 7 functions | 11 | *when touched* |
| 105 | `src/lib/sitting.ts` | 7 functions | 11 | *when touched* |
| 106 | `src/lib/cells/session-queue.ts` | 11 functions; average complexity 4.7 (limit 3.9) | 6 | *when touched* |
| 107 | `src/lib/journey-blob.ts` | 12 functions | 6 | *when touched* |
| 108 | `src/lib/environments/spec.ts` | 8 functions; average complexity 5.6 (limit 3.9) | 8 | *when touched* |
| 109 | `src/lib/place.ts` | 9 functions | 8 | *when touched* |
| 110 | `src/lib/cells/session-dispatch.ts` | 7 functions | 10 | *when touched* |
| 111 | `src/lib/click-op-driver.ts` | 11 functions | 6 | *when touched* |
| 112 | `src/lib/simulators.ts` | 11 functions | 6 | *when touched* |
| 113 | `src/lib/cells/session-room.ts` | 7 functions; average complexity 5.1 (limit 3.9) | 8 | *when touched* |
| 114 | `src/components/QuestionCard.tsx` | 7 functions | 9 | *when touched* |
| 115 | `src/lib/store/docs.ts` | 7 functions | 9 | *when touched* |
| 116 | `src/lib/cells/gateway-applied.ts` | 7 functions; average complexity 4.7 (limit 3.9) | 7 | *when touched* |
| 117 | `src/lib/landing-page-words.ts` | 7 functions; average complexity 4.5 (limit 3.9) | 7 | *when touched* |
| 118 | `src/lib/session-accounts.ts` | 6 functions; average complexity 4.9 (limit 3.9) | 8 | *when touched* |
| 119 | `src/components/LandingPage.tsx` | 7 functions | 8 | *when touched* |
| 120 | `src/lib/store/spend.ts` | 11 functions | 5 | *when touched* |
| 121 | `deploy/breakglass/triage.py` | 12 functions; average complexity 6.9 (limit 3.9) | 4 | *when touched* |
| 122 | `src/lib/rest-holds.ts` | 6 functions; average complexity 9.9 (limit 3.9) | 7 | *when touched* |
| 123 | `src/lib/standing.ts` | 6 functions; average complexity 7.5 (limit 3.9) | 7 | *when touched* |
| 124 | `src/lib/upstream/file.ts` | 7 functions | 7 | *when touched* |
| 125 | `runner/afk-tool.mjs` | 6 functions; average complexity 4.3 (limit 3.9) | 6 | *when touched* |
| 126 | `src/lib/hub-backups.ts` | 6 functions; average complexity 4.0 (limit 3.9) | 6 | *when touched* |
| 127 | `src/lib/siem-export.ts` | 8 functions | 5 | *when touched* |
| 128 | `src/lib/held-settings.ts` | 11 functions; average complexity 6.5 (limit 3.9) | 3 | *when touched* |
| 129 | `mac-agent/vm-runner.mts` | 9 functions | 4 | *when touched* |
| 130 | `src/lib/kiro-convert.ts` | 6 functions; average complexity 6.0 (limit 3.9) | 5 | *when touched* |
| 131 | `src/lib/door-log.ts` | 7 functions | 5 | *when touched* |
| 132 | `src/lib/code-health/code_health.py` | 10 functions; average complexity 4.9 (limit 3.9) | 3 | *when touched* |
| 133 | `scripts/replay-rest-verdict.ts` | 11 functions | 3 | *when touched* |
| 134 | `src/components/C4Frame.tsx` | 11 functions | 3 | *when touched* |
| 135 | `src/lib/thread-hold.guard.ts` | 7 functions; average complexity 7.8 (limit 3.9) | 3 | *when touched* |
| 136 | `src/lib/module-state.test.ts` | 20 functions; average complexity 5.5 (limit 3.9) | 1 | *when touched* |
| 137 | `scripts/move-check.mts` | 6 functions; average complexity 4.2 (limit 3.9) | 3 | *when touched* |
| 138 | `src/lib/test-report.ts` | 6 functions; average complexity 5.0 (limit 3.9) | 3 | *when touched* |
| 139 | `mac-agent/helper.mts` | 7 functions | 3 | *when touched* |
| 140 | `src/lib/connections/confluence-storage.ts` | 9 functions; average complexity 4.4 (limit 3.9) | 2 | *when touched* |
| 141 | `scripts/clock-skew.mts` | 8 functions | 2 | *when touched* |
| 142 | `src/lib/move-archive.ts` | 6 functions; average complexity 4.1 (limit 3.9) | 2 | *when touched* |
| 143 | `src/lib/pull-landing.ts` | 10 functions; average complexity 4.6 (limit 3.9) | 1 | *when touched* |
| 144 | `src/lib/exec-relay.ts` | 9 functions | 1 | *when touched* |
| 145 | `deploy/local/matrix.py` | 6 functions; average complexity 8.8 (limit 3.9) | 1 | *when touched* |
| 146 | `src/lib/working-agreement.ts` | 6 functions; average complexity 5.1 (limit 3.9) | 1 | *when touched* |
| 147 | `deploy/local/replay.py` | 6 functions; average complexity 5.1 (limit 3.9) | 1 | *when touched* |
| 148 | `scripts/bedrock-survey.py` | 10 functions; average complexity 6.6 (limit 3.9) | 0 | *when touched* |
| 149 | `src/lib/delivery/throwaway-checks.ts` | 6 functions; average complexity 6.8 (limit 3.9) | 0 | *when touched* |
