<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Test shape files list: the cheaper files" (81f211af-a467-4420-965c-031cb86cde34); change it there. -->

# Test shape files list: the cheaper files

Part of the [Test shape files list](test-shape-files-list.md): its rows under 0.0095 minutes a landing, in the list's own form, costliest first. Tech lead AFK-13107 put the rows of 0.005 or less here at the reading of 4 Dec 2026, when the list's 661 rows would have taken about 60,000 characters, past the 50,000 that one read returns, and tech lead AFK-14721 moved the bound to 0.0095 at the reading of 22 Dec 2026, when the list grew to 738 rows. Everything the list's opening says of its rows holds for these: a Verify ask reads this part with the list, since its title begins with the list's, a change that touches one of these files puts it right where the fix is small, and a codebase pass counts and sums these rows with the list's. A row that a sweep moves past 0.0095 stays here until the next reading.

## The files

| File | Minutes a landing | What breaks | Home |
|---|---|---|---|
| `src/lib/gateway/proof-driver.test.ts` | 0.009 | calls (8) | *when touched* |
| `src/lib/ask-close.test.ts` | 0.009 | edge (store) | *when touched* |
| `src/lib/delivery/release-check-search.global.test.ts` | 0.009 | edge (store, git) | *when touched* |
| `src/lib/cells/cells-view-reads.test.ts` | 0.009 | edge (store); loads (ready-sweep) | *when touched* |
| `src/lib/aws-reader.test.ts` | 0.009 | calls (3) | *when touched* |
| `src/lib/tools/title-echo.test.ts` | 0.009 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/environments/deploy.test.ts` | 0.009 | edge (store, git) | *when touched* |
| `src/lib/ready-sweep-nudge.test.ts` | 0.009 | edge (store) | *when touched* |
| `src/lib/tools/delivery-withdraw.test.ts` | 0.009 | loads (lander) | *when touched* |
| `src/lib/occurrence-wait.test.ts` | 0.009 | loads (ready-sweep) | *when touched* |
| `src/lib/person-state/person-state.test.ts` | 0.009 | loads (ready-sweep) | *when touched* |
| `src/lib/requests/ask-team.test.ts` | 0.009 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/unmanaged.test.ts` | 0.009 | loads (lander) | *when touched* |
| `src/lib/ops-reference.test.ts` | 0.009 | loads (lander, harness-mcp, ready-sweep); calls (1) | *when touched* |
| `src/lib/parked-across-briefing.test.ts` | 0.009 | edge (store); loads (all four) | *when touched* |
| `src/lib/session-manager-forward-kind.test.ts` | 0.009 | loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/delivery/terraform-device.test.ts` | 0.009 | loads (lander) | *when touched* |
| `src/lib/requests/team-issues.test.ts` | 0.009 | edge (store) | *when touched* |
| `src/lib/delivery-cards.test.ts` | 0.009 | loads (lander, ready-sweep) | *when touched* |
| `src/lib/rehearsal-recarry.test.ts` | 0.009 | edge (store) | *when touched* |
| `src/lib/await-sweep-carries.test.ts` | 0.009 | loads (ready-sweep) | *when touched* |
| `src/components/CellsCard.test.tsx` | 0.009 | calls (5) | *when touched* |
| `src/lib/tools/doc-descriptions.test.ts` | 0.009 | calls (1) | *when touched* |
| `src/lib/sign-in.test.ts` | 0.008 | calls (1) | *when touched* |
| `src/lib/environments/deploy-ended.test.ts` | 0.008 | edge (store, git) | *when touched* |
| `src/lib/by-eye.test.ts` | 0.008 | calls (1) | *when touched* |
| `src/lib/session-pinned-model.test.ts` | 0.008 | edge (store); loads (session-manager) | *when touched* |
| `src/app/git/[...path]/route.mirror.test.ts` | 0.008 | edge (store, git) | *when touched* |
| `src/lib/await-sweep.test.ts` | 0.008 | calls (2) | *when touched* |
| `src/lib/delivery/promote-claim.test.ts` | 0.008 | loads (lander) | *when touched* |
| `src/lib/do-disallowed-tools.test.ts` | 0.008 | edge (store); loads (all four) | *when touched* |
| `src/app/api/status/route.test.ts` | 0.008 | calls (2) | *when touched* |
| `src/components/MacsCard.test.tsx` | 0.008 | calls (3) | *when touched* |
| `src/lib/tools/delivery-received.test.ts` | 0.008 | edge (store, git) | *when touched* |
| `src/lib/ops-hub-briefing.test.ts` | 0.008 | loads (all four) | *when touched* |
| `src/lib/design-render.test.ts` | 0.008 | edge (process) | *when touched* |
| `src/components/AccountDialog.test.tsx` | 0.008 | calls (6) | *when touched* |
| `src/lib/tools/side-door-dates.test.ts` | 0.008 | edge (store); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/tools/rest-proving.test.ts` | 0.008 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/session-runner-apart.test.ts` | 0.008 | edge (store) | *when touched* |
| `src/lib/delivery/cluster-base-image-mirror.test.ts` | 0.008 | edge (process) | *when touched* |
| `src/app/api/inbox/route.test.ts` | 0.008 | edge (store); loads (ready-sweep) | *when touched* |
| `src/lib/tools/delivery-list-size.test.ts` | 0.008 | edge (store, git) | *when touched* |
| `src/app/api/todos/[id]/sessions/route.test.ts` | 0.008 | edge (store); calls (1) | *when touched* |
| `src/lib/ask-paste-retired.test.ts` | 0.008 | loads (ready-sweep) | *when touched* |
| `src/lib/cells/release.test.ts` | 0.008 | calls (18) | *when touched* |
| `src/lib/session-manager-gateway-readings.test.ts` | 0.008 | edge (store) | *when touched* |
| `src/app/api/products/[id]/stills/[stillId]/accept/route.test.ts` | 0.008 | edge (store) | *when touched* |
| `src/app/api/products/[id]/todos/steps-seal.test.ts` | 0.008 | loads (ready-sweep) | *when touched* |
| `src/app/api/teams/[id]/guests/route.test.ts` | 0.008 | loads (ready-sweep) | *when touched* |
| `src/lib/delivery/hub-take-down.test.ts` | 0.008 | edge (process) | *when touched* |
| `src/lib/proposal-tells.test.ts` | 0.008 | loads (ready-sweep) | *when touched* |
| `src/lib/message-route.test.ts` | 0.008 | loads (session-manager) | *when touched* |
| `src/lib/check-place/cell-pod-note.test.ts` | 0.008 | edge (git) | *when touched* |
| `src/app/api/vercel/integration/route.test.ts` | 0.008 | edge (store) | *when touched* |
| `src/lib/tools/stills.test.ts` | 0.008 | edge (store, git) | *when touched* |
| `src/lib/tools/delivery-confirming.test.ts` | 0.008 | edge (store, git) | *when touched* |
| `src/components/AskPane.test.tsx` | 0.008 | calls (17) | *when touched* |
| `src/lib/tools/delivery-unasked-races.test.ts` | 0.007 | edge (store, git) | *when touched* |
| `src/lib/plan-kept.global.test.ts` | 0.007 | edge (store) | *when touched* |
| `src/app/api/products/[id]/todos/route.test.ts` | 0.007 | edge (store) | *when touched* |
| `src/lib/gateway/staging-cluster.test.ts` | 0.007 | loads (lander); calls (3) | *when touched* |
| `src/app/api/accounts/proof-reads.test.ts` | 0.007 | edge (store) | *when touched* |
| `src/lib/await-sweep-first-tick.test.ts` | 0.007 | loads (ready-sweep) | *when touched* |
| `src/components/Explorations.test.tsx` | 0.007 | calls (3) | *when touched* |
| `src/lib/lapse-start-error.test.ts` | 0.007 | loads (session-manager, lander) | *when touched* |
| `src/lib/range-review-backoff.test.ts` | 0.007 | loads (lander) | *when touched* |
| `src/lib/unclean-end-words.test.ts` | 0.007 | calls (4) | *when touched* |
| `src/lib/release-train-dropped.test.ts` | 0.007 | edge (git) | *when touched* |
| `src/app/api/accounts/shares/route.test.ts` | 0.007 | edge (store) | *when touched* |
| `src/lib/projection-kept.test.ts` | 0.007 | edge (store) | *when touched* |
| `src/app/api/runner/[id]/events/route-parts.test.ts` | 0.007 | edge (store); loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/tools/role-briefing.test.ts` | 0.007 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/tools/security-lead.test.ts` | 0.007 | edge (store) | *when touched* |
| `src/lib/kill-switch-bundles.test.ts` | 0.007 | edge (store) | *when touched* |
| `src/lib/connections/vercel-binding.test.ts` | 0.007 | calls (1) | *when touched* |
| `src/lib/ready-sweep-verdict-room.test.ts` | 0.007 | edge (store) | *when touched* |
| `src/lib/tools/delivery-targets.test.ts` | 0.007 | edge (store, git) | *when touched* |
| `src/lib/credential-lapse.test.ts` | 0.007 | loads (session-manager) | *when touched* |
| `src/components/ArchitectCards.test.tsx` | 0.007 | calls (1) | *when touched* |
| `src/lib/start-error.test.ts` | 0.007 | loads (ready-sweep) | *when touched* |
| `src/lib/model-route-starting.test.ts` | 0.007 | edge (store); loads (session-manager) | *when touched* |
| `src/components/ProposalPane.test.tsx` | 0.007 | calls (1) | *when touched* |
| `src/lib/kick-off.test.ts` | 0.007 | calls (2) | *when touched* |
| `src/components/NewUnmanagedProduct.test.tsx` | 0.007 | calls (7) | *when touched* |
| `src/components/ConnectionDialog.test.tsx` | 0.007 | calls (2) | *when touched* |
| `src/lib/journey-declarations.test.ts` | 0.007 | edge (git) | *when touched* |
| `src/components/Stage.render.test.tsx` | 0.006 | calls (3) | *when touched* |
| `src/app/api/todos/[id]/needs/route.test.ts` | 0.006 | edge (store) | *when touched* |
| `src/lib/lander-roles.test.ts` | 0.006 | loads (lander) | *when touched* |
| `src/lib/stored-rewrite.test.ts` | 0.006 | calls (2) | *when touched* |
| `src/app/api/products/[id]/kick-offs/route.test.ts` | 0.006 | calls (5) | *when touched* |
| `src/lib/delivery/git-kept.global.test.ts` | 0.006 | loads (lander) | *when touched* |
| `src/components/PeopleCards.test.tsx` | 0.006 | calls (3) | *when touched* |
| `src/lib/session-boot-sweep.test.ts` | 0.006 | edge (store) | *when touched* |
| `src/lib/git-of-record.test.ts` | 0.006 | calls (1) | *when touched* |
| `src/app/api/todos/[id]/tools/route.test.ts` | 0.006 | loads (ready-sweep) | *when touched* |
| `src/components/ModelsCard.test.tsx` | 0.006 | calls (1) | *when touched* |
| `src/lib/a11y-check.test.ts` | 0.006 | calls (44) | *when touched* |
| `src/lib/cells/start-watch-restart.test.ts` | 0.006 | edge (store); calls (3) | *when touched* |
| `src/lib/tools/passes.test.ts` | 0.006 | edge (store, git) | *when touched* |
| `src/app/api/sessions/[id]/model/route.test.ts` | 0.006 | calls (1) | *when touched* |
| `src/lib/deployments-history.test.ts` | 0.006 | edge (store) | *when touched* |
| `src/components/KiroSignIn.test.tsx` | 0.006 | calls (8) | *when touched* |
| `src/lib/store/todos-creator-part.test.ts` | 0.006 | loads (lander) | *when touched* |
| `src/lib/runner-call-door.test.ts` | 0.006 | edge (store) | *when touched* |
| `src/components/ReachCards.test.tsx` | 0.006 | calls (3) | *when touched* |
| `src/lib/tools/delivery-places.test.ts` | 0.006 | calls (1) | *when touched* |
| `src/lib/journeys-read.test.ts` | 0.006 | calls (1) | *when touched* |
| `src/lib/releases-kept.test.ts` | 0.006 | calls (7) | *when touched* |
| `src/app/api/products/[id]/repos/steps-toolchain.test.ts` | 0.006 | loads (lander) | *when touched* |
| `src/app/api/todos/[id]/click-op/route.test.ts` | 0.006 | edge (store) | *when touched* |
| `src/components/PoolCard.test.tsx` | 0.006 | calls (6) | *when touched* |
| `src/lib/node-disk.test.ts` | 0.006 | calls (1) | *when touched* |
| `src/lib/gateway/dropped-slots.test.ts` | 0.006 | calls (2) | *when touched* |
| `src/lib/sessions-unwired.test.ts` | 0.006 | edge (store) | *when touched* |
| `src/lib/gateway/throwaway-routes.test.ts` | 0.006 | calls (7) | *when touched* |
| `src/lib/agent-images/build.test.ts` | 0.006 | edge (git) | *when touched* |
| `src/lib/gateway/roles-anywhere.test.ts` | 0.006 | edge (store, process) | *when touched* |
| `src/lib/gateway/fixture-writer.test.ts` | 0.006 | calls (9) | *when touched* |
| `src/app/api/epics/[id]/route.test.ts` | 0.006 | edge (store) | *when touched* |
| `src/lib/tools/delivery-probes.test.ts` | 0.005 | edge (store, git) | *when touched* |
| `src/lib/tools/alert-sources.test.ts` | 0.005 | calls (2) | *when touched* |
| `src/app/api/audit/route.test.ts` | 0.005 | edge (store) | *when touched* |
| `src/lib/verify-closed.test.ts` | 0.005 | edge (store, git) | *when touched* |
| `src/lib/ceiling-notify-sweep.test.ts` | 0.005 | calls (1) | *when touched* |
| `src/lib/afk-promotion-names.test.ts` | 0.005 | loads (lander) | *when touched* |
| `src/lib/shell-inputrc.test.ts` | 0.005 | edge (process) | *when touched* |
| `src/lib/verify-journeys.test.ts` | 0.005 | edge (store, git) | *when touched* |
| `src/lib/cells/join-token-domain.test.ts` | 0.005 | calls (2) | *when touched* |
| `src/lib/pace-read.global.test.ts` | 0.005 | edge (store) | *when touched* |
| `src/lib/tools/land-wakes.test.ts` | 0.005 | edge (git) | *when touched* |
| `src/lib/gateway/copy-driver.test.ts` | 0.005 | edge (store); calls (2) | *when touched* |
| `src/lib/session-manager-conversation.test.ts` | 0.005 | loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/cells/hub-build-failures.test.ts` | 0.005 | edge (store, git) | *when touched* |
| `src/lib/rehearsal-inert.test.ts` | 0.005 | edge (store) | *when touched* |
| `src/app/api/products/[id]/journeys/[ref]/retire/route.test.ts` | 0.005 | edge (store) | *when touched* |
| `src/lib/delivery/delivery-job.test.ts` | 0.005 | calls (2) | *when touched* |
| `src/components/Markdown.test.tsx` | 0.005 | calls (2) | *when touched* |
| `src/lib/tools/staging-steps-words.test.ts` | 0.005 | loads (lander) | *when touched* |
| `src/lib/tools/full-copy-call.test.ts` | 0.005 | loads (lander); calls (10) | *when touched* |
| `src/lib/home-files.test.ts` | 0.005 | edge (store, git) | *when touched* |
| `src/lib/gateway/staging-driver.test.ts` | 0.005 | calls (4) | *when touched* |
| `src/lib/tools/public-words.test.ts` | 0.005 | loads (lander) | *when touched* |
| `src/lib/tools/history.test.ts` | 0.005 | edge (store) | *when touched* |
| `src/lib/delivery/staging-proof.test.ts` | 0.005 | loads (lander) | *when touched* |
| `src/components/JourneyView.test.tsx` | 0.005 | calls (1) | *when touched* |
| `src/lib/releases-waiting.test.ts` | 0.005 | loads (lander) | *when touched* |
| `src/app/api/accounts/route.test.ts` | 0.005 | edge (store) | *when touched* |
| `src/lib/tool-call-view.test.ts` | 0.005 | edge (store) | *when touched* |
| `src/lib/mac-service/env-agent.test.ts` | 0.005 | edge (store) | *when touched* |
| `src/lib/connections/client-connections.test.ts` | 0.004 | calls (1) | *when touched* |
| `src/lib/todo-references.test.ts` | 0.004 | edge (store, git) | *when touched* |
| `src/lib/tools/hub-log.test.ts` | 0.004 | calls (2) | *when touched* |
| `src/app/api/vercel/callback/route.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/lib/redaction-rules.test.ts` | 0.004 | calls (1) | *when touched* |
| `src/lib/connections/app-move.global.test.ts` | 0.004 | edge (git) | *when touched* |
| `src/lib/carries-kept.global.test.ts` | 0.004 | edge (store, git) | *when touched* |
| `src/lib/tools/catalogue.test.ts` | 0.004 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/people.test.ts` | 0.004 | calls (1) | *when touched* |
| `src/components/ReleaseControl.test.tsx` | 0.004 | calls (7) | *when touched* |
| `src/lib/gateway/azure-reader.test.ts` | 0.004 | calls (7) | *when touched* |
| `src/components/Screens.test.tsx` | 0.004 | calls (6) | *when touched* |
| `src/components/ConnectionsCard.test.tsx` | 0.004 | calls (3) | *when touched* |
| `src/lib/cells/session-pods.test.ts` | 0.004 | calls (1) | *when touched* |
| `src/lib/surface-sweep.test.ts` | 0.004 | calls (5) | *when touched* |
| `src/components/GitHubApps.row.test.tsx` | 0.004 | calls (1) | *when touched* |
| `src/app/refused/[[...path]]/page.test.tsx` | 0.004 | edge (store) | *when touched* |
| `src/lib/tools/readings.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/lib/account-check-readings.test.ts` | 0.004 | calls (1) | *when touched* |
| `src/lib/environments/pool-room.test.ts` | 0.004 | calls (6) | *when touched* |
| `src/components/TodoMenu.test.tsx` | 0.004 | calls (1) | *when touched* |
| `src/components/QuestionCard.test.tsx` | 0.004 | calls (17) | *when touched* |
| `src/lib/hub-seed-probes.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/lib/scope-of.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/app/api/usage/route.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/lib/gateway/environment-sweep.test.ts` | 0.004 | edge (store); calls (2) | *when touched* |
| `src/components/ClientConnectionsCard.test.tsx` | 0.004 | calls (2) | *when touched* |
| `src/components/ProductSettings.test.tsx` | 0.004 | calls (2) | *when touched* |
| `src/lib/environments/last-landings.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/lib/tools/credential-reach-moved.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/app/api/alert-sources/route.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/lib/shell-kube-signin.test.ts` | 0.004 | edge (process) | *when touched* |
| `src/lib/limit-status.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/lib/tidying-spec.test.ts` | 0.004 | edge (store); loads (all four) | *when touched* |
| `src/lib/environments/own.test.ts` | 0.004 | edge (git); calls (1) | *when touched* |
| `src/lib/journey-keep.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/lib/delivery/context.test.ts` | 0.004 | loads (lander) | *when touched* |
| `src/lib/design-pdf-backfill.test.ts` | 0.004 | edge (store); calls (2) | *when touched* |
| `src/lib/explorations-waiting.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/components/SpendView.test.tsx` | 0.004 | calls (1) | *when touched* |
| `src/components/EpicPane.test.tsx` | 0.004 | calls (3) | *when touched* |
| `src/lib/cells/verdicts.test.ts` | 0.004 | calls (3) | *when touched* |
| `src/app/api/push/route.test.ts` | 0.004 | calls (3) | *when touched* |
| `src/lib/guardrails/standard-amendments.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/lib/shell-env.test.ts` | 0.004 | calls (2) | *when touched* |
| `src/lib/db.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/components/PullLanding.test.tsx` | 0.004 | calls (1) | *when touched* |
| `src/lib/first-draft-classify.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/lib/tab-title-server.test.ts` | 0.004 | edge (store) | *when touched* |
| `src/components/JourneyPane.test.tsx` | 0.004 | calls (1) | *when touched* |
| `src/app/api/sessions/[id]/attachments/[attachmentId]/route.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/components/LandingPage.test.tsx` | 0.003 | calls (4) | *when touched* |
| `src/app/api/clients/[id]/grants/route.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/lib/design-cards.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/lib/session-spend.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/lib/thread-share.test.ts` | 0.003 | calls (2) | *when touched* |
| `src/app/api/products/[id]/credentials/[credentialId]/route.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/lib/hub-sign-in.test.ts` | 0.003 | calls (2) | *when touched* |
| `src/lib/delivery/promote.global.test.ts` | 0.003 | edge (git) | *when touched* |
| `src/lib/soak-read-spend.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/app/api/connections/[connectionId]/give/route.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/lib/metrics-fill.test.ts` | 0.003 | calls (3) | *when touched* |
| `src/components/ClickOpRun.test.tsx` | 0.003 | calls (10) | *when touched* |
| `src/components/DesignShareDialog.test.tsx` | 0.003 | calls (1) | *when touched* |
| `src/components/PlaceNextPane.test.tsx` | 0.003 | calls (1) | *when touched* |
| `src/lib/history/pools.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/components/AccountHolder.test.tsx` | 0.003 | calls (2) | *when touched* |
| `src/app/api/clients/[id]/connections/[connectionId]/host-key/route.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/lib/check-place/progress-selection.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/components/RemoveAccountDialog.test.tsx` | 0.003 | calls (1) | *when touched* |
| `src/app/api/terminal/route.test.ts` | 0.003 | calls (20) | *when touched* |
| `src/lib/projection-pool-read.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/lib/agent-images/prune.test.ts` | 0.003 | calls (2) | *when touched* |
| `src/lib/simulators-clients.global.test.ts` | 0.003 | calls (1) | *when touched* |
| `src/components/AppsAndIntegrationsCard.test.tsx` | 0.003 | calls (1) | *when touched* |
| `src/app/api/designs/[id]/pdf/[version]/route.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/app/api/terminal/route.no-image.test.ts` | 0.003 | calls (3) | *when touched* |
| `src/lib/artefacts-apart.test.ts` | 0.003 | loads (lander, ready-sweep) | *when touched* |
| `src/components/ClickOpPane.test.tsx` | 0.003 | calls (4) | *when touched* |
| `src/components/ClientSettings.test.tsx` | 0.003 | calls (1) | *when touched* |
| `src/components/PlaceMenu.test.tsx` | 0.003 | calls (3) | *when touched* |
| `src/components/OwnerLine.test.tsx` | 0.003 | calls (1) | *when touched* |
| `src/components/AccountShares.test.tsx` | 0.003 | calls (1) | *when touched* |
| `src/lib/promote-profile.test.ts` | 0.003 | calls (1) | *when touched* |
| `src/app/api/click-ops/products/[id]/platforms/route.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/app/api/designs/[id]/stills/[version]/[...board]/route.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/components/UserMenu.test.tsx` | 0.003 | calls (5) | *when touched* |
| `src/lib/environments/full-copies.global.test.ts` | 0.003 | edge (git) | *when touched* |
| `src/lib/projection-reads.test.ts` | 0.003 | edge (store) | *when touched* |
| `src/components/YieldTable.test.tsx` | 0.003 | calls (2) | *when touched* |
| `src/lib/filing-spec.test.ts` | 0.002 | edge (store); loads (all four) | *when touched* |
| `src/components/DeliverySecrets.test.tsx` | 0.002 | calls (3) | *when touched* |
| `src/lib/peers-messaged.test.ts` | 0.002 | edge (store) | *when touched* |
| `src/lib/heap-sampled.test.ts` | 0.002 | calls (1) | *when touched* |
| `src/components/ClientConnectionsAppRow.test.tsx` | 0.002 | calls (2) | *when touched* |
| `src/lib/guardrails/approval.test.ts` | 0.002 | calls (2) | *when touched* |
| `src/components/StillPane.test.tsx` | 0.002 | calls (4) | *when touched* |
| `src/components/CommandCard.open-terminal.test.tsx` | 0.002 | calls (4) | *when touched* |
| `src/components/LandingRegion.test.tsx` | 0.002 | calls (2) | *when touched* |
| `src/components/ProductOverview.test.tsx` | 0.002 | calls (4) | *when touched* |
| `src/app/api/proof-session/records/route.test.ts` | 0.002 | edge (store) | *when touched* |
| `src/components/RunsOnLine.test.tsx` | 0.002 | calls (1) | *when touched* |
| `src/lib/browser-errors-sweep.test.ts` | 0.002 | edge (store) | *when touched* |
| `src/lib/landing-usual.test.ts` | 0.002 | calls (6) | *when touched* |
| `src/components/ManagerView.test.tsx` | 0.002 | calls (5) | *when touched* |
| `src/lib/environments/copy-maps.global.test.ts` | 0.002 | edge (git) | *when touched* |
| `src/lib/delivery/context.global.test.ts` | 0.002 | edge (git) | *when touched* |
| `src/lib/client-slug.test.ts` | 0.002 | edge (store) | *when touched* |
| `src/lib/tool-callers.test.ts` | 0.002 | calls (1) | *when touched* |
| `src/components/TeamDialogs.test.tsx` | 0.002 | calls (2) | *when touched* |
| `src/components/CredentialDialog.test.tsx` | 0.002 | calls (2) | *when touched* |
| `src/components/ConversationDialog.test.tsx` | 0.002 | calls (1) | *when touched* |
| `src/components/RepoGateChip.test.tsx` | 0.002 | calls (2) | *when touched* |
| `src/lib/projection-pool-read.global.test.ts` | 0.002 | edge (store) | *when touched* |
| `src/components/ActivitySession.test.tsx` | 0.002 | calls (1) | *when touched* |
| `src/lib/gateway/slot-versions.test.ts` | 0.002 | edge (process) | *when touched* |
| `src/components/ReadUseDialog.test.tsx` | 0.002 | calls (7) | *when touched* |
| `src/components/CommandCard.copied.test.tsx` | 0.002 | calls (3) | *when touched* |
| `src/components/DocTree.test.tsx` | 0.002 | calls (1) | *when touched* |
| `src/components/PassCards.test.tsx` | 0.002 | calls (9) | *when touched* |
| `src/lib/gateway/written-clear.test.ts` | 0.002 | calls (8) | *when touched* |
| `src/components/SessionComposer.test.tsx` | 0.002 | calls (5) | *when touched* |
| `src/lib/click-op-judge.global.test.ts` | 0.002 | loads (ready-sweep) | *when touched* |
| `src/components/SessionChrome.test.tsx` | 0.002 | calls (9) | *when touched* |
| `src/components/NoticePane.test.tsx` | 0.002 | calls (3) | *when touched* |
| `src/components/GitHubApps.fixture.test.tsx` | 0.002 | calls (2) | *when touched* |
| `src/components/ImageViewer.test.tsx` | 0.002 | calls (5) | *when touched* |
| `src/components/NewProductDialog.test.tsx` | 0.002 | calls (3) | *when touched* |
| `src/components/PlaceControls.test.tsx` | 0.002 | calls (5) | *when touched* |
| `src/components/WherePicker.test.tsx` | 0.002 | calls (1) | *when touched* |
| `src/components/AssetReference.test.tsx` | 0.001 | calls (1) | *when touched* |
| `src/components/CommandCard.hub.test.tsx` | 0.001 | calls (3) | *when touched* |
| `src/components/ClickOpSettings.test.tsx` | 0.001 | calls (5) | *when touched* |
| `src/components/RoleTab.stage-end.test.tsx` | 0.001 | calls (1) | *when touched* |
| `src/components/ToolsLine.test.tsx` | 0.001 | calls (1) | *when touched* |
| `src/components/ActivityCard.test.tsx` | 0.001 | calls (1) | *when touched* |
| `src/lib/releases-reader.test.ts` | 0.001 | loads (lander) | *when touched* |
| `src/components/TranscriptReviewCard.test.tsx` | 0.001 | calls (1) | *when touched* |
| `src/components/SessionsList.test.tsx` | 0.001 | calls (2) | *when touched* |
| `src/components/ResetsDialog.test.tsx` | 0.001 | calls (3) | *when touched* |
| `src/components/AmendmentAnswer.test.tsx` | 0.001 | calls (3) | *when touched* |
| `src/components/EpicPill.test.tsx` | 0.001 | calls (1) | *when touched* |
| `src/components/RedirectSheet.test.tsx` | 0.001 | calls (3) | *when touched* |
| `src/components/ClickOpsCard.test.tsx` | 0.001 | calls (1) | *when touched* |
| `src/components/AllConnectionsCard.test.tsx` | 0.001 | calls (1) | *when touched* |
| `src/components/MovedFilesCard.test.tsx` | 0.001 | calls (1) | *when touched* |
| `src/components/BudgetsDialog.test.tsx` | 0.001 | calls (2) | *when touched* |
| `src/components/SessionScreen.test.tsx` | 0.001 | calls (1) | *when touched* |
| `cell-agent/extra-poll.test.ts` | 0.001 | calls (1) | *when touched* |
| `src/lib/git-remote-calls.test.ts` | 0.001 | calls (1) | *when touched* |
| `src/components/TerminalView.test.tsx` | 0.001 | calls (17) | *when touched* |
| `src/lib/client-data.test.tsx` | 0.001 | calls (2) | *when touched* |
| `src/components/GitHubApps.reader.test.tsx` | 0.001 | calls (2) | *when touched* |
| `src/lib/cells/keeps.test.ts` | 0.001 | calls (5) | *when touched* |
| `src/lib/refetch-mark.test.tsx` | 0.001 | calls (1) | *when touched* |
| `src/lib/e2e-report-bodies.test.ts` | 0.001 | calls (3) | *when touched* |
| `src/components/NewClientDialog.test.tsx` | 0.001 | calls (2) | *when touched* |
| `src/lib/ready-sweep-resumed-rests.test.ts` | 0.001 | loads (ready-sweep) | *when touched* |
| `src/components/WaitLine.test.tsx` | 0.001 | calls (1) | *when touched* |
| `src/lib/mac-service/recordings.test.ts` | 0.001 | calls (5) | *when touched* |
| `src/components/ProductHeaderControls.test.tsx` | 0.001 | calls (2) | *when touched* |
| `src/components/AskReasonForm.test.tsx` | 0.001 | calls (2) | *when touched* |
| `src/lib/requests/team-press-removal.test.ts` | 0.001 | loads (ready-sweep) | *when touched* |
| `src/lib/door-log.test.ts` | 0.001 | calls (1) | *when touched* |
| `src/components/DocsView.gone.test.tsx` | 0.001 | calls (1) | *when touched* |
| `src/components/CodeCopy.test.tsx` | 0.001 | calls (1) | *when touched* |
| `cell-agent/pod-ends.test.ts` | 0.001 | calls (1) | *when touched* |
| `src/lib/agent-images/sweep.test.ts` | 0.001 | calls (4) | *when touched* |
| `src/components/ArtefactReviewDialog.test.tsx` | 0.001 | calls (1) | *when touched* |
| `src/components/WhoRunsIt.test.tsx` | under 0.001 | calls (1) | *when touched* |
| `src/lib/design-origin.test.ts` | under 0.001 | calls (1) | *when touched* |
| `src/components/ReadingWords.test.tsx` | under 0.001 | calls (4) | *when touched* |
| `src/lib/git-remote.global.test.ts` | under 0.001 | calls (1) | *when touched* |
| `src/lib/read-memo-settle.test.ts` | under 0.001 | calls (2) | *when touched* |
| `src/lib/kiro-signin.test.ts` | under 0.001 | calls (3) | *when touched* |
| `src/lib/moved-mark.test.ts` | under 0.001 | calls (2) | *when touched* |
| `src/lib/warm-up.test.ts` | under 0.001 | calls (3) | *when touched* |
| `src/components/useTodoActions.test.tsx` | under 0.001 | calls (4) | *when touched* |
| `src/lib/tools/queue.test.ts` | under 0.001 | loads (lander, ready-sweep); calls (5) | *when touched* |
| `src/lib/openbao-watch.test.ts` | under 0.001 | calls (8) | *when touched* |
| `src/lib/remove-tree.test.ts` | under 0.001 | calls (2) | *when touched* |
| `src/lib/quiet-stream.test.ts` | under 0.001 | calls (2) | *when touched* |
| `src/lib/mac-service/files.test.ts` | under 0.001 | calls (1) | *when touched* |
| `src/lib/cells/start-watch.test.ts` | under 0.001 | calls (7) | *when touched* |
| `src/components/hash-landing.test.tsx` | under 0.001 | calls (1) | *when touched* |
| `src/lib/back.test.ts` | under 0.001 | calls (2) | *when touched* |
| `src/components/journey-hold.test.tsx` | under 0.001 | calls (5) | *when touched* |
| `src/lib/cells/start-watch-replays.test.ts` | under 0.001 | calls (1) | *when touched* |
| `src/lib/runner-start.test.ts` | under 0.001 | calls (1) | *when touched* |
| `src/lib/sw.test.ts` | under 0.001 | calls (12) | *when touched* |
| `src/lib/mac-service/sim-ops.test.ts` | under 0.001 | calls (4) | *when touched* |
| `src/lib/verify-rounds.test.ts` | under 0.001 | calls (1) | *when touched* |
| `src/test-moved-clock.test.ts` | under 0.001 | calls (2) | *when touched* |
| `src/lib/afk-url.test.ts` | under 0.001 | calls (2) | *when touched* |
