<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Test shape files list" (7ba47f7c-fe01-4644-a7f4-0277c6d837b0); change it there. -->

# Test shape files list

The list that the Verification standard's *Test shape* section links (rule 5.7): each of afk's test files that doesn't yet meet the section's rules, with its cost in minutes a landing (a file's median whole-run time, in minutes, times the share of afk's landings whose `suite` ran it, selected or whole, since AFK-11886's landing has a landing's `suite` run only the test files its change reaches; a row keeps the figure it was last read at until a sweep or a reading moves it), what in it breaks them, and its todo or *when touched*. A Verify reads this list whenever a change touches a listed file, and sends back a change that makes the file worse: an edge reached for logic, more calls asserted, more loaded, a longer wait or a dearer fixture. From the `hub` delivery that carried AFK-11532's change at 08:12 UTC on 30 Nov 2026, a Verify ask reads this document and its parts by title: the brief quotes each touched file's row, and the ask is refused where the change adds to the calls a listed file asserts unless one paragraph or list item of a commit message on the branch names the file's whole path and "calls asserted" (`test-shape-gate.ts`), so a row keeps its path alone in backticks in the first of its four cells, with no `|` inside a cell. A change that touches a file marked *when touched* puts it right where the fix is small, under the fold-in rule. When a todo here lands, its Do sends the new figures and the tech lead brings its rows up to date. The codebase pass counts the rows and their summed minutes a landing, and both should fall from pass to pass.

How this reading was taken, and where the list stands since it, with the minutes each landing has moved, are in [Test shape files list: how it was read and where it stands](test-shape-files-list-how-it-was-read-and-where-it-stands.md).

## The files

| File | Minutes a landing | What breaks | Home |
|---|---|---|---|
| `src/lib/lander-landing.test.ts` | 1.848 | edge (store, git); clock (two cases, the requeue hold's gaps, kept); calls (1) | *when touched* |
| `src/lib/delivery/cell-release-key.test.ts` | 0.240 | edge (process); clock (two cases wait out a 2 s bound, kept) | *when touched* |
| `src/lib/lander-checks.test.ts` | 0.716 | edge (store, git) | *when touched* |
| `src/lib/lander-published.test.ts` | 0.672 | edge (store, git); clock (one case, past `holdLanding`'s 5 s poll, kept) | *when touched* |
| `src/lib/lander-record.test.ts` | 0.571 | edge (store, git); calls (1) | *when touched* |
| `deploy/local/up.test.ts` | 0.508 | edge (process) | *when touched* |
| `src/lib/lander-accepts.test.ts` | 0.396 | edge (store, git) | *when touched* |
| `src/lib/delivery/hub-zot-forward.test.ts` | 0.393 | clock (two cases, a 2 s window each, kept) | *when touched* |
| `src/lib/journey-replay.test.ts` | 0.371 | edge (store, git); clock (one case, AFK-4890's room, kept) | *when touched* |
| `src/lib/ready-sweep.test.ts` | 0.351 | loads (lander, harness-mcp, ready-sweep); calls (1) | *when touched* |
| `src/lib/lander-cell.test.ts` | 0.300 | edge (store, git) | *when touched* |
| `src/lib/environments/deploy-copy-release.test.ts` | 0.194 | edge (store, git) | *when touched* |
| `src/lib/delivery/cross-repo.test.ts` | 0.246 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/shell-pods/shells.test.ts` | 0.266 | calls (6) | *when touched* |
| `src/lib/delivery/staging-rounds.test.ts` | 0.224 | edge (store, git) | *when touched* |
| `src/lib/releases-hub-gates.test.ts` | 0.216 | edge (store, git) | *when touched* |
| `src/app/api/products/[id]/plan/read.test.ts` | 0.215 | edge (store) | *when touched* |
| `src/lib/delivery/range-review.test.ts` | 0.212 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/delivery/journeys-gates.test.ts` | 0.196 | edge (store, git) | *when touched* |
| `src/lib/metrics-kept.test.ts` | 0.193 | edge (store) | *when touched* |
| `src/lib/proposed-deliveries.test.ts` | 0.079 | loads (ready-sweep) | *when touched* |
| `src/lib/proposed-deliveries-staging.test.ts` | 0.050 | loads (ready-sweep) | *when touched* |
| `src/lib/proposed-deliveries-release-hold.test.ts` | 0.034 | loads (ready-sweep) | *when touched* |
| `src/lib/proposed-deliveries-prepare.test.ts` | 0.030 | loads (ready-sweep) | *when touched* |
| `src/lib/delivery/vercel.test.ts` | 0.234 | loads (lander) | *when touched* |
| `src/lib/git-remote.test.ts` | 0.179 | edge (git) | *when touched* |
| `src/lib/overview-read.test.ts` | 0.177 | edge (store) | *when touched* |
| `src/lib/releases-shared.test.ts` | 0.175 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/lander-takeover-kept.test.ts` | 0.161 | edge (store, git) | *when touched* |
| `src/lib/shape-gate.test.ts` | 0.160 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/session-manager-wakes.test.ts` | 0.158 | loads (all four); calls (3) | *when touched* |
| `src/lib/metrics-screen.test.ts` | 0.153 | edge (store) | *when touched* |
| `src/lib/verify-before-round.test.ts` | 0.435 | edge (store, git) | *when touched* |
| `src/lib/mac-service/simrec-mjs.test.ts` | 0.147 | edge (process) | *when touched* |
| `src/lib/session-manager-route-bounds.test.ts` | 0.147 | loads (all four); calls (1) | *when touched* |
| `src/lib/spend-screen.test.ts` | 0.146 | edge (store) | *when touched* |
| `src/lib/delivery/chain.test.ts` | 0.285 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/environments/taken-images.test.ts` | 0.144 | edge (git) | *when touched* |
| `src/lib/versions-kept.test.ts` | 0.140 | edge (store, git); clock (one case's stand-in read waits 2 s, twice) | *when touched* |
| `src/lib/session-manager-revive.test.ts` | 0.233 | loads (all four) | *when touched* |
| `src/lib/session-manager-one-do.test.ts` | 0.022 | loads (all four) | *when touched* |
| `src/lib/product-workspace.test.ts` | 0.135 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/runner-channel.test.ts` | 0.039 | loads (session-manager); calls (2) | *when touched* |
| `src/lib/afk-tools/afk-tools.test.ts` | 0.129 | loads (lander); calls (3) | *when touched* |
| `src/lib/releases.test.ts` | 0.124 | edge (store, git); calls (1) | *when touched* |
| `src/lib/session-manager-capacity.test.ts` | 0.122 | loads (all four) | *when touched* |
| `src/lib/cells/toolchains.test.ts` | 0.106 | edge (store, git); calls (29) | *when touched* |
| `src/lib/question-routes-role.test.ts` | 0.168 | loads (all four); calls (3) | *when touched* |
| `src/lib/harness-mcp.test.ts` | 0.137 | calls (29) | *when touched* |
| `src/lib/readiness.test.ts` | 0.117 | edge (store); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/delivery/publish.test.ts` | 0.117 | edge (store, git) | *when touched* |
| `src/lib/session-manager-starts.test.ts` | 0.115 | loads (all four); calls (2) | *when touched* |
| `src/app/api/accounts/sign-in/route.test.ts` | 0.114 | edge (store) | *when touched* |
| `src/lib/delivery-lead.test.ts` | 0.107 | loads (ready-sweep); calls (10) | *when touched* |
| `src/lib/session-manager-unasked-turns.test.ts` | 0.105 | loads (all four); calls (4) | *when touched* |
| `src/lib/kill-switch.test.ts` | 0.115 | loads (lander, ready-sweep) | *when touched* |
| `src/lib/environments/following.test.ts` | 0.104 | calls (2) | *when touched* |
| `src/lib/session-manager-sitting.test.ts` | 0.103 | loads (all four); calls (4) | *when touched* |
| `src/lib/tools/side-door.test.ts` | 0.112 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/delivery/breakglass-triage.test.ts` | 0.095 | edge (process) | *when touched* |
| `src/lib/inbox.test.ts` | 0.094 | calls (1) | *when touched* |
| `src/lib/change-record-gates.test.ts` | 0.093 | edge (store, git) | *when touched* |
| `src/lib/delivery/release-copy.test.ts` | 0.089 | edge (store, git); loads (lander); calls (1) | *when touched* |
| `src/lib/session-manager-rest.test.ts` | 0.087 | loads (all four); calls (4) | *when touched* |
| `src/lib/build-memory.test.ts` | 0.086 | edge (process) | *when touched* |
| `src/lib/session-manager-rest-compact.test.ts` | 0.086 | loads (all four); calls (3) | *when touched* |
| `src/lib/lander-scans.test.ts` | 0.082 | edge (store, git) | *when touched* |
| `src/lib/pass-reach.test.ts` | 0.082 | edge (git) | *when touched* |
| `src/lib/still-take.test.ts` | 0.082 | edge (store, git) | *when touched* |
| `src/lib/close-live-check.test.ts` | 0.079 | edge (store, git); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/session-manager-accounts.test.ts` | 0.077 | loads (all four); calls (2) | *when touched* |
| `src/lib/lander-takeover-train.test.ts` | 0.076 | edge (store, git) | *when touched* |
| `src/components/PlanView.test.tsx` | 0.071 | calls (25) | *when touched* |
| `src/lib/delivery-wait.test.ts` | 0.080 | edge (store, git); loads (lander, harness-mcp, ready-sweep); calls (3) | *when touched* |
| `src/lib/gateway/proof-driver.test.ts` | 0.022 | calls (8) | *when touched* |
| `src/lib/tools/docs.test.ts` | 0.073 | calls (18) | *when touched* |
| `src/lib/range-hold.test.ts` | 0.067 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/ops-wake-sweep.test.ts` | 0.066 | calls (5) | *when touched* |
| `src/lib/line-speed-parts.test.ts` | 0.066 | edge (store) | *when touched* |
| `src/lib/mac-service/forwards.test.ts` | 0.064 | calls (1) | *when touched* |
| `src/components/TodoBoard.test.tsx` | 0.063 | calls (7) | *when touched* |
| `src/app/api/activity/route.test.ts` | 0.062 | edge (store) | *when touched* |
| `src/lib/alert-poll-sweep.test.ts` | 0.062 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/schedule-kept.test.ts` | 0.061 | edge (store); calls (3) | *when touched* |
| `src/lib/delivery/openbao-restore-restart.test.ts` | 0.060 | edge (process) | *when touched* |
| `src/lib/afk-tools/throwaway.test.ts` | 0.060 | edge (git) | *when touched* |
| `src/app/api/todos/[id]/ask-check-bound.test.ts` | 0.058 | edge (store); loads (ready-sweep) | *when touched* |
| `src/lib/environments/stuck-sweep.test.ts` | 0.057 | edge (git) | *when touched* |
| `cell-agent/gateway.test.ts` | 0.057 | calls (3) | *when touched* |
| `src/lib/afk-tool.test.ts` | 0.057 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/contract-watch.test.ts` | 0.057 | edge (store, git) | *when touched* |
| `src/lib/order-horizon.test.ts` | 0.057 | edge (store) | *when touched* |
| `src/lib/versions-window.test.ts` | 0.056 | edge (store, git) | *when touched* |
| `src/lib/plan-kept.test.ts` | 0.055 | loads (ready-sweep); calls (10) | *when touched* |
| `src/lib/releases-move-wait.test.ts` | 0.054 | edge (store, git); loads (lander); calls (3) | *when touched* |
| `src/lib/delivery/hub-zot-grow.test.ts` | 0.054 | clock (one case, the rollout watch killed at 0.25 + 0.25 s) | *when touched* |
| `src/components/SessionPanel.test.tsx` | 0.053 | calls (8) | *when touched* |
| `src/lib/release-evidence.test.ts` | 0.053 | edge (store, git); calls (1) | *when touched* |
| `src/lib/architect-proposals.test.ts` | 0.053 | edge (store, git); loads (ready-sweep); calls (1) | *when touched* |
| `src/lib/delivery/hosted.test.ts` | 0.052 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/session-manager-lifecycle.test.ts` | 0.058 | loads (all four) | *when touched* |
| `src/lib/delivery/helm-job.test.ts` | 0.052 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/read-memo.test.ts` | 0.052 | loads (ready-sweep); calls (2) | *when touched* |
| `src/lib/close-on-main.test.ts` | 0.051 | edge (store, git); loads (lander, harness-mcp, ready-sweep); calls (2) | *when touched* |
| `src/lib/upstream/follow.test.ts` | 0.102 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/up-next.test.ts` | 0.051 | edge (store) | *when touched* |
| `src/lib/delivery/empty-check.test.ts` | 0.050 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/delivery/source.test.ts` | 0.049 | edge (store, git); loads (lander) | *when touched* |
| `src/app/api/products/[id]/releases/cold.test.ts` | 0.049 | edge (store) | *when touched* |
| `src/lib/cells/coordinator.test.ts` | 0.053 | calls (2) | *when touched* |
| `src/lib/mirror.test.ts` | 0.048 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/stall-profile.test.ts` | 0.048 | calls (1) | *when touched* |
| `src/lib/journeys-seed.test.ts` | 0.046 | edge (store) | *when touched* |
| `src/lib/session-manager-origin.test.ts` | 0.045 | loads (all four); calls (18) | *when touched* |
| `deploy/cell/check-environment-dns.test.ts` | 0.045 | edge (process) | *when touched* |
| `src/app/api/release/hub-look.test.ts` | 0.045 | edge (store, git); loads (lander, ready-sweep) | *when touched* |
| `src/lib/session-manager-held-sessions.test.ts` | 0.045 | loads (all four) | *when touched* |
| `src/lib/holds.test.ts` | 0.044 | loads (ready-sweep); calls (3) | *when touched* |
| `src/lib/metrics-speed.test.ts` | 0.044 | edge (store) | *when touched* |
| `src/lib/releases-move.test.ts` | 0.044 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/releases-hub.test.ts` | 0.044 | edge (store, git) | *when touched* |
| `src/lib/e2e-serve.test.ts` | 0.043 | edge (process) | *when touched* |
| `src/components/InboxView.test.tsx` | 0.065 | calls (7) | *when touched* |
| `src/lib/need-park.test.ts` | 0.043 | loads (lander, harness-mcp, ready-sweep); calls (9) | *when touched* |
| `src/lib/pool-read.test.ts` | 0.042 | edge (store); fixture (one schema copy a run) | *when touched* |
| `src/lib/session-manager-spawn.test.ts` | 0.042 | loads (all four) | *when touched* |
| `src/lib/reach-wakes.test.ts` | 0.042 | loads (all four) | *when touched* |
| `src/lib/verify-match.test.ts` | 0.042 | edge (store, git) | *when touched* |
| `src/lib/upstream/upstream.test.ts` | 0.041 | loads (lander, harness-mcp, ready-sweep); calls (2) | *when touched* |
| `src/lib/relationships.test.ts` | 0.040 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/todo-filing-backfill.test.ts` | 0.040 | edge (store) | *when touched* |
| `src/lib/stall-check.test.ts` | 0.040 | edge (store) | *when touched* |
| `src/lib/delivery/openbao-init.test.ts` | 0.039 | edge (process) | *when touched* |
| `src/lib/repo-relocation.test.ts` | 0.039 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/app/api/products/[id]/plan/milestones.test.ts` | 0.039 | edge (store) | *when touched* |
| `src/lib/delivery/soak-runs.test.ts` | 0.038 | edge (store, git) | *when touched* |
| `src/lib/overview-minute.test.ts` | 0.038 | calls (7) | *when touched* |
| `src/lib/change-record.test.ts` | 0.038 | edge (store, git) | *when touched* |
| `src/lib/delivery/checkout-room.test.ts` | 0.038 | edge (store, git); loads (lander) | *when touched* |
| `src/components/PacePopover.test.tsx` | 0.038 | calls (3) | *when touched* |
| `src/lib/staged-subjects.test.ts` | 0.037 | loads (session-manager) | *when touched* |
| `src/components/MetricsView.test.tsx` | 0.036 | calls (5) | *when touched* |
| `src/app/api/products/[id]/proposals/[proposalId]/answer/route.test.ts` | 0.036 | calls (2) | *when touched* |
| `src/lib/guardrails/hold.test.ts` | 0.036 | calls (36) | *when touched* |
| `src/lib/tools/delivery-chains.test.ts` | 0.035 | edge (store, git); calls (2) | *when touched* |
| `src/lib/session-manager-tools-by-command.test.ts` | 0.034 | loads (all four) | *when touched* |
| `src/lib/session-asking-settled.test.ts` | 0.034 | loads (all four) | *when touched* |
| `src/lib/environments/cell-move.test.ts` | 0.033 | edge (store, git) | *when touched* |
| `src/lib/releases-gates-unread.test.ts` | 0.032 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/reach.test.ts` | 0.031 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/question-routes-kept.test.ts` | 0.031 | edge (store); loads (all four) | *when touched* |
| `src/lib/ready-sweep-copies.test.ts` | 0.030 | edge (store); calls (1) | *when touched* |
| `src/lib/check-place/cell-train.test.ts` | 0.030 | edge (git) | *when touched* |
| `src/lib/store/reopen.test.ts` | 0.030 | calls (4) | *when touched* |
| `src/lib/command-route.test.ts` | 0.030 | loads (all four) | *when touched* |
| `src/app/api/products/[id]/plan/route.test.ts` | 0.029 | edge (store) | *when touched* |
| `src/lib/reach-names.test.ts` | 0.029 | loads (lander, harness-mcp, ready-sweep); calls (1) | *when touched* |
| `src/lib/releases-hub-kept.test.ts` | 0.028 | edge (store, git) | *when touched* |
| `src/lib/sweep-starts.test.ts` | 0.028 | loads (ready-sweep) | *when touched* |
| `src/lib/clock.test.ts` | 0.028 | loads (ready-sweep); calls (19) | *when touched* |
| `src/lib/session-manager-role-route.test.ts` | 0.052 | loads (all four); calls (3) | *when touched* |
| `src/components/AccountDialog.test.tsx` | 0.028 | calls (6) | *when touched* |
| `src/lib/notices.test.ts` | 0.027 | calls (1) | *when touched* |
| `src/components/RefPreview.test.tsx` | 0.044 | calls (2) | *when touched* |
| `src/lib/inbox-client-reach.test.ts` | 0.027 | edge (store); calls (1) | *when touched* |
| `src/lib/route-budgets-hub.test.ts` | 0.027 | edge (store); loads (ready-sweep) | *when touched* |
| `src/lib/cells/start-room.test.ts` | 0.027 | edge (store) | *when touched* |
| `src/lib/delivery/fence-rollback.test.ts` | 0.027 | loads (lander) | *when touched* |
| `src/lib/inbox-sighting.test.ts` | 0.027 | edge (store) | *when touched* |
| `src/lib/eval-suite-stand-ins.test.ts` | 0.027 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/gateway/gateway.test.ts` | 0.026 | calls (2) | *when touched* |
| `src/lib/peer-messages-saved.test.ts` | 0.026 | loads (all four) | *when touched* |
| `src/lib/tools/propose.test.ts` | 0.026 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/a11y-copy.test.ts` | 0.026 | edge (git) | *when touched* |
| `src/lib/start-again.test.ts` | 0.026 | loads (all four) | *when touched* |
| `src/lib/question-routes-revived.test.ts` | 0.025 | loads (all four) | *when touched* |
| `src/lib/tools/credential-reach.test.ts` | 0.025 | loads (lander, harness-mcp, ready-sweep); calls (1) | *when touched* |
| `src/lib/cells/pod-quota.test.ts` | 0.025 | loads (ready-sweep) | *when touched* |
| `src/lib/tools/read-session.test.ts` | 0.025 | calls (7) | *when touched* |
| `src/lib/conditions.test.ts` | 0.028 | fixture (one schema copy a run); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/components/ReleasesView.test.tsx` | 0.025 | calls (8) | *when touched* |
| `src/lib/pass-schedule-sweep.test.ts` | 0.025 | loads (all four); calls (2) | *when touched* |
| `src/lib/own-branch.test.ts` | 0.025 | edge (store, git); loads (lander) | *when touched* |
| `src/app/git/[...path]/route.mirror.test.ts` | 0.025 | edge (store, git) | *when touched* |
| `src/lib/tools/journeys.test.ts` | 0.025 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/cells/session-pods.test.ts` | 0.011 | calls (1) | *when touched* |
| `src/lib/session-manager-parked-adopt.test.ts` | 0.024 | loads (all four); calls (3) | *when touched* |
| `src/lib/release-install-failure.test.ts` | 0.024 | edge (store, git); loads (lander); calls (1) | *when touched* |
| `src/lib/tools/landing-decision.test.ts` | 0.024 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/delivery/also-reach.test.ts` | 0.024 | loads (lander) | *when touched* |
| `src/lib/runner-link.test.ts` | 0.024 | loads (session-manager) | *when touched* |
| `src/lib/tools/rewrite.test.ts` | 0.024 | loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/epic-claim-sweep.test.ts` | 0.024 | loads (ready-sweep) | *when touched* |
| `src/lib/health-metrics.test.ts` | 0.024 | loads (ready-sweep) | *when touched* |
| `src/lib/held-stretches.test.ts` | 0.024 | loads (ready-sweep) | *when touched* |
| `src/lib/scripted-not-paid.test.ts` | 0.024 | edge (store) | *when touched* |
| `src/lib/delivery/hub-signing-drop.test.ts` | 0.024 | loads (lander) | *when touched* |
| `src/lib/rehearsal-unperson.test.ts` | 0.023 | edge (store) | *when touched* |
| `src/lib/consultations.test.ts` | 0.023 | loads (lander, harness-mcp, ready-sweep); calls (5) | *when touched* |
| `src/lib/cells/agent-gap.test.ts` | 0.023 | loads (session-manager) | *when touched* |
| `src/lib/vuln-monitor-sweep.test.ts` | 0.039 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/lander-takeover.test.ts` | 0.023 | edge (store, git) | *when touched* |
| `src/lib/park-sweep.test.ts` | 0.027 | calls (2) | *when touched* |
| `src/app/api/release/press.test.ts` | 0.023 | edge (store); loads (lander) | *when touched* |
| `src/app/api/products/[id]/place/route.test.ts` | 0.023 | edge (store) | *when touched* |
| `src/lib/slots.test.ts` | 0.022 | loads (ready-sweep) | *when touched* |
| `src/lib/ready-sweep-cell.test.ts` | 0.022 | edge (store) | *when touched* |
| `src/components/KiroSignIn.test.tsx` | 0.022 | calls (8) | *when touched* |
| `src/lib/pace-view.test.ts` | 0.022 | edge (store) | *when touched* |
| `src/lib/session-manager-plan-hold.test.ts` | 0.022 | edge (store); loads (all four) | *when touched* |
| `src/lib/findings.test.ts` | 0.022 | fixture (one schema copy a run); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/delivery/cell-down.test.ts` | 0.021 | edge (process) | *when touched* |
| `src/lib/start-press.test.ts` | 0.021 | edge (store); loads (all four) | *when touched* |
| `src/lib/slow-stages.test.ts` | 0.021 | calls (2) | *when touched* |
| `src/lib/delivery/record-reads.test.ts` | 0.021 | loads (lander) | *when touched* |
| `src/lib/hub-seed-bedrock.test.ts` | 0.021 | edge (store) | *when touched* |
| `src/app/api/products/[id]/managers/ops/route.test.ts` | 0.021 | edge (store) | *when touched* |
| `src/lib/queued-lines.test.ts` | 0.021 | edge (store) | *when touched* |
| `src/lib/rehearsal-recarry.test.ts` | 0.021 | edge (store) | *when touched* |
| `src/lib/ready-sweep-queued.test.ts` | 0.021 | edge (store) | *when touched* |
| `src/lib/environments/deploy.test.ts` | 0.021 | edge (store, git) | *when touched* |
| `src/lib/seat-refusals.test.ts` | 0.023 | edge (store); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/tools/delivery-batches.test.ts` | 0.021 | calls (3) | *when touched* |
| `src/components/Explorations.test.tsx` | 0.020 | calls (3) | *when touched* |
| `src/lib/account-reads.test.ts` | 0.020 | edge (store) | *when touched* |
| `src/app/git/[...path]/route.push.test.ts` | 0.020 | edge (store, git) | *when touched* |
| `src/lib/versions-read.test.ts` | 0.125 | edge (store, git) | *when touched* |
| `src/lib/tools/product-manager.test.ts` | 0.020 | edge (store) | *when touched* |
| `src/lib/tools/list-pages.test.ts` | 0.020 | edge (store); loads (lander) | *when touched* |
| `src/lib/question-routes-subject.test.ts` | 0.020 | loads (all four) | *when touched* |
| `src/lib/delivery/cell-state-read.test.ts` | 0.020 | edge (process) | *when touched* |
| `src/lib/order-shared.test.ts` | 0.020 | edge (store); loads (ready-sweep) | *when touched* |
| `src/lib/tools/signed-amendments.test.ts` | 0.020 | loads (session-manager) | *when touched* |
| `src/lib/work-review-sweep.test.ts` | 0.020 | calls (2) | *when touched* |
| `src/components/TodoDetail.test.tsx` | 0.039 | calls (13) | *when touched* |
| `src/lib/gateway/egress.test.ts` | 0.019 | calls (5) | *when touched* |
| `src/lib/wait-loops.test.ts` | 0.019 | loads (lander, harness-mcp, ready-sweep); calls (2) | *when touched* |
| `src/lib/ask-send-back.test.ts` | 0.019 | loads (ready-sweep) | *when touched* |
| `src/components/PoolCard.test.tsx` | 0.019 | calls (6) | *when touched* |
| `src/app/api/runner/[id]/hello/route-seams.test.ts` | 0.019 | edge (store, process); loads (all four) | *when touched* |
| `src/components/CellsCard.test.tsx` | 0.033 | calls (5) | *when touched* |
| `src/lib/park-stuck.test.ts` | 0.018 | loads (ready-sweep) | *when touched* |
| `src/lib/plan-verify.test.ts` | 0.018 | loads (session-manager); calls (1) | *when touched* |
| `src/lib/home-files.test.ts` | 0.018 | edge (store, git) | *when touched* |
| `src/lib/cells/cells-view-reads-hub.test.ts` | 0.018 | edge (store); loads (ready-sweep) | *when touched* |
| `src/lib/takeover.test.ts` | 0.018 | edge (store) | *when touched* |
| `src/app/api/todos/[id]/journey/route.test.ts` | 0.018 | edge (store); loads (ready-sweep) | *when touched* |
| `src/lib/cells/dispatch.test.ts` | 0.018 | calls (1) | *when touched* |
| `src/lib/filing-floor.test.ts` | 0.018 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/register-shape.test.ts` | 0.018 | calls (3) | *when touched* |
| `src/lib/cells/release.test.ts` | 0.018 | calls (18) | *when touched* |
| `src/app/api/vercel/integration/route.test.ts` | 0.017 | edge (store) | *when touched* |
| `src/lib/lost-tells.test.ts` | 0.017 | loads (ready-sweep) | *when touched* |
| `src/lib/shell-kube-signin.test.ts` | 0.017 | edge (process) | *when touched* |
| `src/lib/unmanaged.test.ts` | 0.017 | loads (lander) | *when touched* |
| `src/app/api/products/[id]/pace/route.test.ts` | 0.017 | edge (store) | *when touched* |
| `src/lib/connections/vercel-binding.test.ts` | 0.017 | calls (1) | *when touched* |
| `src/lib/runner-call-door.test.ts` | 0.017 | edge (store); loads (session-manager) | *when touched* |
| `src/lib/projection-kept.test.ts` | 0.017 | edge (store) | *when touched* |
| `src/lib/tools/tool.test.ts` | 0.017 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/ready-sweep-nudge.test.ts` | 0.017 | edge (store) | *when touched* |
| `src/lib/environments/deploy-lost.test.ts` | 0.017 | edge (store, git) | *when touched* |
| `src/lib/tools/voice.test.ts` | 0.017 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/app/api/products/[id]/todos/route.test.ts` | 0.017 | edge (store) | *when touched* |
| `src/lib/inbox-push.test.ts` | 0.016 | calls (49) | *when touched* |
| `src/app/api/todos/[id]/hand-back/route.test.ts` | 0.016 | edge (store); calls (1) | *when touched* |
| `src/app/api/todos/[id]/sessions/route-seams.test.ts` | 0.016 | edge (store); loads (all four) | *when touched* |
| `src/components/Markdown.test.tsx` | 0.016 | calls (1) | *when touched* |
| `src/lib/tools/place-next.test.ts` | 0.016 | edge (store); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/averages-unread.test.ts` | 0.016 | edge (store); loads (lander, ready-sweep) | *when touched* |
| `src/lib/line-labels.test.ts` | 0.016 | calls (2) | *when touched* |
| `src/lib/tools/stills.test.ts` | 0.016 | edge (store, git) | *when touched* |
| `src/lib/tools/wait-inputs.test.ts` | 0.018 | loads (lander, harness-mcp, ready-sweep); calls (2) | *when touched* |
| `src/lib/exploration-details.test.ts` | 0.016 | edge (store) | *when touched* |
| `src/lib/pace-read.global.test.ts` | 0.016 | edge (store) | *when touched* |
| `src/lib/tools/assets.test.ts` | 0.016 | loads (ready-sweep) | *when touched* |
| `src/lib/plan-kept.global.test.ts` | 0.016 | edge (store) | *when touched* |
| `src/lib/ask-close.test.ts` | 0.016 | edge (store) | *when touched* |
| `src/lib/tools/withdraw-questions.test.ts` | 0.016 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/cells/cells-view-reads.test.ts` | 0.016 | edge (store); loads (ready-sweep) | *when touched* |
| `src/lib/check-place/cell-pod-note.test.ts` | 0.016 | edge (git) | *when touched* |
| `src/lib/delivery-cards.test.ts` | 0.016 | loads (lander, ready-sweep) | *when touched* |
| `src/lib/gateway/dropped-slots.test.ts` | 0.015 | calls (2) | *when touched* |
| `src/lib/releases-kept.test.ts` | 0.015 | calls (7) | *when touched* |
| `src/lib/kick-off.test.ts` | 0.015 | calls (2) | *when touched* |
| `src/lib/stored-rewrite.test.ts` | 0.015 | calls (2) | *when touched* |
| `src/lib/peer-messages-finishing.test.ts` | 0.015 | loads (all four) | *when touched* |
| `src/lib/shell-env.test.ts` | 0.015 | calls (2) | *when touched* |
| `src/lib/transcript-review-sweep.test.ts` | 0.015 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/tools/reach.test.ts` | 0.015 | loads (ready-sweep) | *when touched* |
| `src/lib/capped-body.test.ts` | 0.015 | loads (session-manager) | *when touched* |
| `src/lib/kill-switch-bundles.test.ts` | 0.015 | edge (store) | *when touched* |
| `src/app/api/questions/[id]/answer/route.test.ts` | 0.014 | edge (store); calls (2) | *when touched* |
| `src/app/api/doc-purge/route.test.ts` | 0.014 | edge (store) | *when touched* |
| `src/app/api/products/[id]/stills/[stillId]/accept/route.test.ts` | 0.014 | edge (store) | *when touched* |
| `src/lib/delivery/cluster-base-staging-reader.test.ts` | 0.014 | edge (process) | *when touched* |
| `src/lib/session-boot-outage.test.ts` | 0.014 | loads (all four); calls (2) | *when touched* |
| `src/lib/gateway/throwaway-routes.test.ts` | 0.014 | calls (7) | *when touched* |
| `src/app/api/products/[id]/managers/sessions/route.test.ts` | 0.014 | edge (store) | *when touched* |
| `src/lib/tools/doc-descriptions.test.ts` | 0.014 | calls (1) | *when touched* |
| `src/app/api/products/[id]/vulnerabilities/route.test.ts` | 0.014 | edge (store) | *when touched* |
| `src/lib/journeys-read.test.ts` | 0.014 | calls (1) | *when touched* |
| `src/lib/by-eye.test.ts` | 0.017 | calls (1) | *when touched* |
| `src/lib/delivery/hub-export-keys.test.ts` | 0.014 | edge (process) | *when touched* |
| `src/app/api/audit/route.test.ts` | 0.014 | edge (store) | *when touched* |
| `src/app/api/accounts/proof-reads.test.ts` | 0.014 | edge (store) | *when touched* |
| `src/lib/references.test.ts` | 0.014 | calls (1) | *when touched* |
| `src/lib/git-of-record.test.ts` | 0.013 | calls (1) | *when touched* |
| `src/lib/verify-journeys.test.ts` | 0.013 | edge (store, git) | *when touched* |
| `src/lib/cells/keeps.test.ts` | 0.013 | calls (5) | *when touched* |
| `src/app/api/accounts/route.test.ts` | 0.013 | edge (store) | *when touched* |
| `src/lib/do-awaits.test.ts` | 0.013 | edge (store); loads (lander, harness-mcp, ready-sweep); calls (2) | *when touched* |
| `src/lib/gateway/staging-cluster.test.ts` | 0.013 | calls (3) | *when touched* |
| `src/lib/tools/delivery-unasked-races.test.ts` | 0.013 | edge (store, git) | *when touched* |
| `src/lib/ready-sweep-promise-throws.test.ts` | 0.013 | edge (store); calls (2) | *when touched* |
| `src/lib/ready-sweep-revive-room.test.ts` | 0.013 | edge (store) | *when touched* |
| `src/app/api/docs/doc/route.test.ts` | 0.013 | edge (store) | *when touched* |
| `src/app/api/products/[id]/journeys/[ref]/retire/route.test.ts` | 0.013 | edge (store) | *when touched* |
| `src/app/api/accounts/shares/route.test.ts` | 0.013 | edge (store) | *when touched* |
| `src/components/TodoMenu.test.tsx` | 0.013 | calls (1) | *when touched* |
| `src/lib/release-train-summary.test.ts` | 0.013 | edge (store, git) | *when touched* |
| `src/lib/gateway/roles-anywhere.test.ts` | 0.013 | edge (store, process) | *when touched* |
| `src/lib/tools/rest-proving.test.ts` | 0.013 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/rehearsal-inert.test.ts` | 0.013 | edge (store) | *when touched* |
| `src/lib/tools/delivery-confirming.test.ts` | 0.013 | edge (store, git) | *when touched* |
| `src/app/api/clients/[id]/grants/route.test.ts` | 0.013 | edge (store) | *when touched* |
| `src/lib/session-pinned-model.test.ts` | 0.013 | edge (store); loads (all four) | *when touched* |
| `src/lib/await-sweep.test.ts` | 0.013 | calls (2) | *when touched* |
| `src/app/api/todos/[id]/sessions/route.test.ts` | 0.012 | edge (store); calls (1) | *when touched* |
| `src/lib/tools/delivery-targets.test.ts` | 0.012 | edge (store, git) | *when touched* |
| `src/lib/ops-reference.test.ts` | 0.012 | loads (lander, harness-mcp, ready-sweep); calls (1) | *when touched* |
| `src/lib/people.test.ts` | 0.012 | calls (1) | *when touched* |
| `src/app/api/todos/[id]/activity/route.test.ts` | 0.012 | edge (store) | *when touched* |
| `src/lib/tools/side-door-dates.test.ts` | 0.012 | edge (store); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/app/api/inbox/route.test.ts` | 0.012 | edge (store) | *when touched* |
| `src/components/ReleaseControl.test.tsx` | 0.012 | calls (7) | *when touched* |
| `src/lib/hub-sign-in.test.ts` | 0.012 | calls (2) | *when touched* |
| `src/lib/tools/history.test.ts` | 0.012 | edge (store) | *when touched* |
| `src/lib/session-manager-gateway-readings.test.ts` | 0.012 | edge (store); loads (all four) | *when touched* |
| `src/components/UserMenu.test.tsx` | 0.012 | calls (5) | *when touched* |
| `src/app/api/todos/[id]/needs/route.test.ts` | 0.012 | edge (store) | *when touched* |
| `src/lib/scope-of.test.ts` | 0.012 | edge (store) | *when touched* |
| `src/lib/tools/title-echo.test.ts` | 0.012 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/tools/hub-log.test.ts` | 0.012 | calls (2) | *when touched* |
| `src/components/LandingPage.test.tsx` | 0.012 | calls (4) | *when touched* |
| `src/lib/db.test.ts` | 0.012 | edge (store) | *when touched* |
| `src/lib/delivery/cluster-base-image-mirror.test.ts` | 0.012 | edge (process) | *when touched* |
| `src/lib/gateway/copy-driver.test.ts` | 0.012 | edge (store); calls (2) | *when touched* |
| `src/app/api/products/[id]/kick-offs/route.test.ts` | 0.011 | calls (4) | *when touched* |
| `src/lib/message-route.test.ts` | 0.011 | loads (all four) | *when touched* |
| `src/lib/limit-status.test.ts` | 0.011 | edge (store) | *when touched* |
| `src/app/api/epics/[id]/route.test.ts` | 0.011 | edge (store) | *when touched* |
| `src/components/PlaceMenu.test.tsx` | 0.011 | calls (3) | *when touched* |
| `src/lib/cells/transcripts.test.ts` | 0.011 | loads (session-manager) | *when touched* |
| `src/app/api/sessions/[id]/attachments/[attachmentId]/route.test.ts` | 0.011 | edge (store) | *when touched* |
| `src/lib/surface-sweep.test.ts` | 0.011 | calls (5) | *when touched* |
| `src/lib/release-train-dropped.test.ts` | 0.011 | edge (git) | *when touched* |
| `src/lib/peers-messaged.test.ts` | 0.011 | edge (store) | *when touched* |
| `src/lib/session-boot-sweep.test.ts` | 0.011 | edge (store) | *when touched* |
| `src/lib/account-check-readings.test.ts` | 0.011 | calls (1) | *when touched* |
| `src/lib/browser-errors-sweep.test.ts` | 0.011 | edge (store) | *when touched* |
| `src/lib/store/todos-creator-part.test.ts` | 0.011 | loads (lander) | *when touched* |
| `src/lib/explorations-waiting.test.ts` | 0.011 | edge (store) | *when touched* |
| `src/lib/tools/delivery-places.test.ts` | 0.011 | calls (1) | *when touched* |
| `src/lib/ceiling-notify-sweep.test.ts` | 0.011 | calls (1) | *when touched* |
| `src/lib/tools/harness-names.test.ts` | 0.011 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/session-spend.test.ts` | 0.011 | edge (store) | *when touched* |
| `src/lib/deployments-history.test.ts` | 0.011 | edge (store) | *when touched* |
| `src/lib/gateway/staging-driver.test.ts` | 0.011 | edge (store); calls (2) | *when touched* |
| `src/lib/spend-meter.test.ts` | 0.011 | edge (store) | *when touched* |
| `src/lib/cells/join-token-domain.test.ts` | 0.011 | calls (2) | *when touched* |
| `src/lib/cells/start-watch-restart.test.ts` | 0.011 | edge (store); calls (3) | *when touched* |
| `src/app/api/vercel/callback/route.test.ts` | 0.011 | edge (store) | *when touched* |
| `src/lib/todo-references.test.ts` | 0.011 | edge (store, git) | *when touched* |
| `src/lib/a11y-check.test.ts` | 0.011 | calls (44) | *when touched* |
| `src/lib/cells/hub-build-failures.test.ts` | 0.011 | edge (store, git) | *when touched* |
| `src/app/api/status/route.test.ts` | 0.011 | edge (store, git); calls (2) | *when touched* |
| `src/lib/hub-seed-probes.test.ts` | 0.011 | edge (store) | *when touched* |
| `src/lib/tools/delivery-probes.test.ts` | 0.010 | edge (store, git) | *when touched* |
| `src/lib/first-draft-classify.test.ts` | 0.010 | edge (store) | *when touched* |
| `src/lib/tool-call-view.test.ts` | 0.010 | edge (store) | *when touched* |
| `src/app/api/alert-sources/route.test.ts` | 0.010 | edge (store) | *when touched* |
| `src/lib/gateway/azure-reader.test.ts` | 0.010 | calls (3) | *when touched* |
| `src/lib/tools/alert-sources.test.ts` | 0.010 | calls (2) | *when touched* |
| `src/lib/check-place/cell-held.test.ts` | 0.010 | calls (1) | *when touched* |
| `src/lib/landing-usual.test.ts` | 0.010 | calls (6) | *when touched* |
| `src/app/api/usage/route.test.ts` | 0.010 | edge (store) | *when touched* |
| `src/lib/range-review-backoff.test.ts` | 0.010 | loads (lander) | *when touched* |
| `src/lib/design-pdf-backfill.test.ts` | 0.010 | edge (store); calls (2) | *when touched* |
| `src/lib/tools/passes.test.ts` | 0.010 | edge (store, git) | *when touched* |
| `src/lib/tab-title-server.test.ts` | 0.010 | edge (store) | *when touched* |
| `src/components/NewUnmanagedProduct.test.tsx` | 0.010 | calls (7) | *when touched* |
| `src/lib/client-slug.test.ts` | 0.010 | edge (store) | *when touched* |
| `src/components/DeliverySecrets.test.tsx` | 0.010 | calls (3) | *when touched* |
| `src/lib/metrics-fill.test.ts` | 0.010 | calls (3) | *when touched* |
| `src/lib/guardrails/standard-amendments.test.ts` | 0.010 | edge (store) | *when touched* |
| `src/lib/tools/role-briefing.test.ts` | 0.010 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/simulators-clients.global.test.ts` | 0.010 | calls (1) | *when touched* |
| `src/lib/delivery/hub-take-down.test.ts` | 0.010 | edge (process) | *when touched* |
| `src/lib/environments/pool-room.test.ts` | 0.010 | calls (6) | *when touched* |
| `src/lib/agent-images/prune.test.ts` | 0.010 | calls (2) | *when touched* |
| `src/lib/check-place/cell-keep-settle.test.ts` | 0.009 | edge (git) | *when touched* |
| `src/lib/environments/last-landings.test.ts` | 0.009 | edge (store) | *when touched* |
| `src/lib/verify-closed.test.ts` | 0.009 | edge (store, git) | *when touched* |
| `src/app/api/terminal/route.test.ts` | 0.009 | calls (20) | *when touched* |
| `src/lib/mac-service/env-agent.test.ts` | 0.009 | edge (store) | *when touched* |
| `src/components/ImageViewer.test.tsx` | 0.009 | calls (5) | *when touched* |
| `src/components/LandingRegion.test.tsx` | 0.009 | calls (2) | *when touched* |
| `src/components/ConnectionsCard.test.tsx` | 0.009 | calls (2) | *when touched* |
| `src/lib/sessions-unwired.test.ts` | 0.009 | edge (store); loads (session-manager) | *when touched* |
| `src/lib/ops-wakes.test.ts` | 0.009 | edge (git) | *when touched* |
| `src/components/SpendView.test.tsx` | 0.009 | calls (1) | *when touched* |
| `src/lib/cells/verdicts.test.ts` | 0.008 | calls (3) | *when touched* |
| `src/lib/delivery/cluster-base-hub-deliverer-volumes.test.ts` | 0.009 | edge (process) | *when touched* |
| `src/components/ProductSettings.test.tsx` | 0.014 | calls (2) | *when touched* |
| `src/lib/environments/view.test.ts` | 0.009 | edge (git) | *when touched* |
| `src/lib/tools/public-words.test.ts` | 0.009 | loads (lander) | *when touched* |
| `src/lib/gateway/written-clear.test.ts` | 0.009 | calls (8) | *when touched* |
| `src/app/api/products/[id]/egress/route.test.ts` | 0.009 | edge (store) | *when touched* |
| `src/components/WherePicker.test.tsx` | 0.009 | calls (1) | *when touched* |
| `src/components/YieldTable.test.tsx` | 0.009 | calls (2) | *when touched* |
| `src/components/CommandCard.open-terminal.test.tsx` | 0.008 | calls (4) | *when touched* |
| `src/app/api/sessions/[id]/model/route.test.ts` | 0.008 | calls (1) | *when touched* |
| `src/lib/environments/hub.test.ts` | 0.008 | edge (git) | *when touched* |
| `src/lib/environments/own.test.ts` | 0.008 | edge (git); calls (1) | *when touched* |
| `src/app/api/designs/[id]/pdf/[version]/route.test.ts` | 0.008 | edge (store) | *when touched* |
| `src/app/api/designs/[id]/stills/[version]/[...board]/route.test.ts` | 0.008 | edge (store) | *when touched* |
| `src/components/C4Frame.test.tsx` | 0.008 | calls (1) | *when touched* |
| `src/components/DocTree.test.tsx` | 0.008 | calls (1) | *when touched* |
| `src/lib/guardrails/approval.test.ts` | 0.008 | calls (2) | *when touched* |
| `src/components/NewProductDialog.test.tsx` | 0.007 | calls (3) | *when touched* |
| `src/lib/cells/tree-archive.test.ts` | 0.007 | calls (1) | *when touched* |
| `src/components/CommandCard.copied.test.tsx` | 0.007 | calls (3) | *when touched* |
| `src/app/api/terminal/route.no-image.test.ts` | 0.007 | calls (3) | *when touched* |
| `src/components/PassCards.test.tsx` | 0.007 | calls (9) | *when touched* |
| `src/components/AskPane.test.tsx` | 0.030 | calls (17) | *when touched* |
| `src/components/SessionComposer.test.tsx` | 0.006 | calls (5) | *when touched* |
| `src/components/EpicPane.test.tsx` | 0.006 | calls (3) | *when touched* |
| `src/lib/tools/catalogue.test.ts` | 0.006 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/components/NoticePane.test.tsx` | 0.006 | calls (3) | *when touched* |
| `src/components/PlaceControls.test.tsx` | 0.005 | calls (5) | *when touched* |
| `src/components/AmendmentAnswer.test.tsx` | 0.005 | calls (3) | *when touched* |
| `src/components/TerminalView.test.tsx` | 0.005 | calls (17) | *when touched* |
| `src/components/CommandCard.hub.test.tsx` | 0.005 | calls (3) | *when touched* |
| `src/lib/delivery/context.global.test.ts` | 0.005 | edge (git) | *when touched* |
| `src/components/ActivityCard.test.tsx` | 0.005 | calls (1) | *when touched* |
| `src/lib/client-data.test.tsx` | 0.004 | calls (2) | *when touched* |
| `src/components/RedirectSheet.test.tsx` | 0.004 | calls (3) | *when touched* |
| `src/components/AssetReference.test.tsx` | 0.004 | calls (1) | *when touched* |
| `src/components/SessionChrome.test.tsx` | 0.004 | calls (9) | *when touched* |
| `src/lib/thread-share.test.ts` | 0.006 | calls (2) | *when touched* |
| `src/lib/git-remote-calls.test.ts` | 0.004 | calls (1) | *when touched* |
| `src/lib/door-log.test.ts` | 0.003 | calls (1) | *when touched* |
| `src/lib/design-origin.test.ts` | 0.003 | calls (1) | *when touched* |
| `src/lib/refetch-mark.test.tsx` | 0.003 | calls (1) | *when touched* |
| `src/components/GitHubApps.reader.test.tsx` | 0.003 | calls (2) | *when touched* |
| `src/components/WhoRunsIt.test.tsx` | 0.003 | calls (1) | *when touched* |
| `src/components/DocsView.gone.test.tsx` | 0.003 | calls (1) | *when touched* |
| `src/components/ReadingWords.test.tsx` | 0.002 | calls (4) | *when touched* |
| `src/lib/mac-service/recordings.test.ts` | 0.002 | calls (5) | *when touched* |
| `src/lib/sign-in.test.ts` | 0.011 | calls (1) | *when touched* |
| `src/lib/agent-images/sweep.test.ts` | 0.001 | calls (4) | *when touched* |
| `src/lib/read-memo-settle.test.ts` | 0.001 | calls (2) | *when touched* |
| `src/lib/warm-up.test.ts` | 0.001 | calls (2) | *when touched* |
| `src/lib/moved-mark.test.ts` | 0.001 | calls (2) | *when touched* |
| `src/lib/kiro-signin.test.ts` | 0.001 | calls (1) | *when touched* |
| `src/components/useTodoActions.test.tsx` | 0.001 | calls (4) | *when touched* |
| `src/lib/cells/start-watch-replays.test.ts` | under 0.001 | calls (1) | *when touched* |
| `src/lib/quiet-stream.test.ts` | under 0.001 | calls (2) | *when touched* |
| `src/lib/back.test.ts` | under 0.001 | calls (2) | *when touched* |
| `src/components/hash-landing.test.tsx` | under 0.001 | calls (1) | *when touched* |
| `src/lib/cells/start-watch.test.ts` | under 0.001 | calls (7) | *when touched* |
| `src/lib/remove-tree.test.ts` | under 0.001 | calls (2) | *when touched* |
| `src/components/journey-hold.test.tsx` | under 0.001 | calls (5) | *when touched* |
| `src/lib/sw.test.ts` | under 0.001 | calls (12) | *when touched* |
| `src/lib/runner-start.test.ts` | under 0.001 | calls (1) | *when touched* |
| `src/lib/openbao-watch.test.ts` | under 0.001 | calls (8) | *when touched* |
| `src/lib/verify-rounds.test.ts` | under 0.001 | calls (1) | *when touched* |
| `src/test-moved-clock.test.ts` | under 0.001 | calls (2) | *when touched* |
| `src/lib/mac-service/sim-ops.test.ts` | under 0.001 | calls (4) | *when touched* |
| `src/lib/afk-url.test.ts` | under 0.001 | calls (2) | *when touched* |
