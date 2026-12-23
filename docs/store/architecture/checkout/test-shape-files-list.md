<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Test shape files list" (7ba47f7c-fe01-4644-a7f4-0277c6d837b0); change it there. -->

# Test shape files list

The list that the Verification standard's *Test shape* section links (rule 5.7): each of afk's test files that doesn't yet meet the section's rules, with its cost in minutes a landing (a file's median whole-run time, in minutes, times the share of afk's landings whose `suite` ran it, selected or whole, since AFK-11886's landing has a landing's `suite` run only the test files its change reaches; a row keeps the figure it was last read at until a sweep or a reading moves it), what in it breaks them, and its todo or *when touched*. A Verify reads this list whenever a change touches a listed file, and sends back a change that makes the file worse: an edge reached for logic, more calls asserted, more loaded, a longer wait or a dearer fixture. From the `hub` delivery that carried AFK-11532's change at 08:12 UTC on 30 Nov 2026, a Verify ask reads this document and its parts by title: the brief quotes each touched file's row, and the ask is refused where the change adds to the calls a listed file asserts unless one paragraph or list item of a commit message on the branch names the file's whole path and "calls asserted" (`test-shape-gate.ts`), so a row keeps its path alone in backticks in the first of its four cells, with no `|` inside a cell. A change that touches a file marked *when touched* puts it right where the fix is small, under the fold-in rule. When a todo here lands, its Do sends the new figures and the tech lead brings its rows up to date. The codebase pass counts the rows and their summed minutes a landing, and both should fall from pass to pass.

How this reading was taken, and where the list stands since it, with the minutes each landing has moved, are in [Test shape files list: how it was read and where it stands](test-shape-files-list-how-it-was-read-and-where-it-stands.md). The rows under 0.0095 minutes a landing, 345 at the reading of 22 Dec 2026, are in [Test shape files list: the cheaper files](test-shape-files-list-the-cheaper-files.md), so that this document stays under the 50,000 characters one read returns; a Verify ask reads them with these, and a count of the rows sums both.

## The files

| File | Minutes a landing | What breaks | Home |
|---|---|---|---|
| `src/lib/lander-train.test.ts` | 0.504 | edge (store, git); split from `lander-landing.test.ts` at a commit carrying AFK-5727; 49.2 s for about 38 tests in the cell at the reading of 22 Dec 2026; AFK-14724's split put 53% in the lander's own git, about 75 processes a landing attempt, which AFK-14743 cuts; since AFK-14724's 3310e52 each case hears its run begin with no poll, the tests phase 38.3 s → 35.7 s over 40 tests (−7%, three interleaved `--retry=0` runs in a Do's 2-CPU pod), with statements 19%, fixtures 12% and fixed 300 ms windows 5.1 s of what is left; since AFK-14743's 45f26e2 a landing attempt starts about 33 git processes where it started about 69 (8,063 → 3,894 over the file), the tests phase 36.5 s → 30.6 s at the median over 40 tests (−16%, three alternating `--retry=0` runs in a Do's 2-CPU pod at a48ffb8 and the branch) | *when touched* |
| `src/lib/lander-record.test.ts` | 0.377 | edge (store, git); calls (2); since AFK-13115's a429f3e the worlds' git is about half (5.5-6.4 s to 2.7-3.2 s in a Do's pod), and since AFK-13130's f6661d5 the file starts 5,147 git processes where it started 6,817; 40.9 s at the median over the cell's 15 suite runs after f6661d5, to 03:48 UTC on 6 Dec 2026, against 44.1 s over 4 Dec and 39.2 s just before it | *when touched* |
| `src/lib/lander-checks.test.ts` | 0.374 | edge (store, git); since AFK-13116's 175a7bc the fake cell's teardown wakes its held poll and `cellWorld` pulls nothing, a 24% fall in a Do's pod (33.5 to 25.4 s), which the next sweep reads in the cell; shared worlds declined, as they would cut at most 3.6 s and share a moving main | *when touched* |
| `src/lib/lander-published.test.ts` | 0.332 | edge (store, git); clock (one case jumps `Date` an hour and wakes `holdLanding`'s waiters rather than wait out its 5 s poll, 1 s of real waits, AFK-13117); 31.2 s median over the cell's nine runs since AFK-13117's 44befdb, against 42.5 s at the reading; since AFK-14743's 45f26e2 halved the lander's git a landing attempt, the tests phase 21.7 s → 19.4 s at the median over 44 tests (−11%, three alternating `--retry=0` runs in a Do's 2-CPU pod) | *when touched* |
| `src/lib/lander-pulls-later.test.ts` | 0.308 | edge (store, git), the lander's own git about 67% of the file's time before AFK-13130's f6661d5 cut it; clock (since AFK-13118's f5d2daa the stand-in stamps by one clock, and the case that waited 1.1 s waits only until afk's clock passes push 1's second, under 1 s), 38.4 s to a median of 32.8 s over six of the cell's suite runs, and 32.1 s over the 15 after f6661d5, to 03:48 UTC on 6 Dec 2026 | *when touched* |
| `src/lib/delivery/cell-release-key.test.ts` | 0.274 | edge (process); clock (two cases wait out a 2 s bound, and at a commit carrying AFK-14500 one more waits out a forward 2 s late that forces that bound, kept) | *when touched* |
| `src/lib/verify-before-round.test.ts` | 0.267 | edge (store, git): each case clones a world of its own; 20.5 s to 26.3 s at the median over the 7 days to 02:00 UTC on 21 Dec 2026 (79 of 113 landings ran it), as AFK-14079, AFK-14100 and AFK-14153 added cases, 59 tests at a median of 0.36 s (AFK-14849's 1f8b695 added two cases, 61 tests, not yet timed), AFK-14153's two public-repo cases 1.8 and 3.0 s in a Do's pod (tech lead AFK-14606) | *when touched* |
| `src/lib/lander-accepts.test.ts` | 0.247 | edge (store, git); AFK-13120 found the rise since 26 Nov was the code-health reading each landing and Verify ask runs (AFK-10365), and since AFK-13152's 731dae5 moved its git onto the relay the file reads a median of 24.3 s over the cell's first 16 suite runs at the head (11 tests, 2,208 ms a test), against 30.3 s at the reading, and 3.4 times five untouched control files against 4.0; AFK-13130's f6661d5 cut the reading's own git on each landing (`readingTree`'s four `hash-object --stdin` calls to one `hash-object -w`), and the file reads 26.0 s at the median over the cell's 19 suite runs after it, to 03:48 UTC on 6 Dec 2026, against 25.2 s just before | *when touched* |
| `src/lib/lander-landing.test.ts` | 0.241 | edge (store, git); since AFK-13114's 44477c8 the requeue hold's gap and bound cases run on a clock they move by hand, and since AFK-13130's f6661d5 the file starts fewer git processes (a Do's pod); at a commit carrying AFK-5727 it holds 41 of the 116 tests it held, the rest split into `lander-verify.test.ts`, `lander-queue.test.ts` and `lander-train.test.ts`; AFK-14743's 45f26e2 moved its tests phase 16.4 s → 16.1 s at the median over 41 tests (−2%, within noise, three alternating `--retry=0` runs in a Do's 2-CPU pod) | *when touched* |
| `src/lib/ready-sweep.test.ts` | 0.240 | loads (lander, harness-mcp, ready-sweep); calls (1) | *when touched* |
| `src/lib/hub-seed-place-next.test.ts` | 0.237 | edge (store, process); loads (lander, harness-mcp, ready-sweep); since AFK-13293's 8ac0ef9 its close cases play whole kick-offs and closes through the product manager's real tools, 1.6 s to a median of 15.6 s over the cell's seven whole suite runs after it; AFK-14725's 7b73628 turned the test's own node afk-tool stand-in (87 of 142 node starts) into a sh+curl relay, 13.6-13.9 s to 7.6-9.1 s of tests (5 tests, no calls asserted) in a 2-CPU Do pod, about 10.5 s expected in the cell; what is left is the 55 `node -e` steps of the e2e/journeys-seed.ts scripts under test (about 3.6 s) and the import (about 4.7 s, harness-mcp) | *when touched* |
| `src/lib/journeys-seed.test.ts` | 0.218 | edge (store, process); since AFK-12915's 70853a4 and AFK-13293's 8ac0ef9 each new close case runs the close's shell twice, spawning node for every afk-tool call, 9.2 s to a median of 27.9 s over the cell's seven whole suite runs after 8ac0ef9, and 35.7 to 39.8 s over the seven after AFK-13357's 2369219; since AFK-13405's 4d8fcce85 the file opens one store and writes each fixture once, 14.1 to 15.9 s (median 15.0 s, 27 tests, no calls asserted) over the cell's four whole suite runs since | *when touched* |
| `src/lib/delivery/registry-copy.test.ts` | 0.216 | edge (store, git); calls (2); since AFK-14728's 4e26812 the file builds its git world once a shape, 10.93 s to 7.83 s at the median of five runs each (22 tests) in a 2-CPU Do pod; what is left is mostly the 32 starts of scripts/registry-copy.mts, the real edge | *when touched* |
| `src/lib/lander-pulls-duties.test.ts` | 0.196 | edge (store, git); since AFK-13121's 96df983 the eight cases that waited out the requeue hold's real gaps (300 ms to 1.5 s) wait on `requeueClock` in lander-pulls-testing.ts, 27.7 s to a median of 20.9 s (1,495 ms a test, 14 tests) over the cell's first seven suite runs at the head; what is left is the landings' own git, store and stand-in HTTP | *when touched* |
| `src/lib/session-manager-revive.test.ts` | 0.190 | loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/lander-cell.test.ts` | 0.178 | edge (store, git); since AFK-14729's 8187fd9 the lander test worlds' git is written in process, the whole file 13.00 s → 10.94 s median over 23 tests (−16%, ten alternating `--retry=0` runs in a Do's 2-CPU pod); what is left is the lander's own git inside landings, about 6–7 s at about 80 processes a landing, which AFK-14743's 45f26e2 cut by about half (this file not timed at it), store statements about 1.5 s and PGlite's shared start about 1.4 s | *when touched* |
| `src/lib/delivery/staging-rounds.test.ts` | 0.172 | edge (store, git); since AFK-14730's d2fde87 a stand-in for execFile and worlds' commits written in process, 8.87 s to 5.95 s at the median of five alternating pairs (29 tests, no calls asserted) in a 2-CPU Do pod; what is left is the store (about 2.4 s) and each replay attempt's real clone and rm | *when touched* |
| `src/lib/lander-pulls-queue.test.ts` | 0.152 | edge (store, git) | *when touched* |
| `src/lib/kiro-fence-crash.test.ts` | 0.150 | edge (process) | *when touched* |
| `src/lib/session-manager-route-bounds.test.ts` | 0.146 | loads (all four); calls (1) | *when touched* |
| `deploy/hub/release-pull.test.ts` | 0.142 | edge (git); loads (lander) | *when touched* |
| `src/lib/mac-service/simrec-mjs.test.ts` | 0.136 | edge (process) | *when touched* |
| `src/lib/store/connection.test.ts` | 0.135 | calls (1) | *when touched* |
| `src/app/api/products/[id]/plan/read.test.ts` | 0.132 | edge (store) | *when touched* |
| `src/lib/overview-read.test.ts` | 0.130 | edge (store) | *when touched* |
| `src/lib/question-routes-role.test.ts` | 0.128 | loads (all four); calls (3) | *when touched* |
| `src/lib/session-manager-wakes.test.ts` | 0.127 | loads (all four); calls (3) | *when touched* |
| `src/lib/journey-replay.test.ts` | 0.127 | edge (store, git); clock (one case, AFK-4890's room, kept) | *when touched* |
| `src/lib/lander-queue.test.ts` | 0.124 | edge (store, git); split from `lander-landing.test.ts` at a commit carrying AFK-5727 | *when touched* |
| `src/lib/lander-pulls-follow.test.ts` | 0.119 | edge (store, git) | *when touched* |
| `src/lib/afk-tools/afk-tools.test.ts` | 0.119 | loads (lander); calls (3) | *when touched* |
| `src/lib/tools/sweep-read.test.ts` | 0.119 | edge (store); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/session-manager-role-starts.test.ts` | 0.118 | edge (store); loads (all four) | *when touched* |
| `src/lib/delivery/cross-repo.test.ts` | 0.115 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/harness-mcp.test.ts` | 0.112 | calls (29) | *when touched* |
| `src/lib/lander-verify.test.ts` | 0.104 | edge (store, git); calls (1), the `.mock.calls` that `lander-landing.test.ts` asserted until AFK-5727 split it | *when touched* |
| `src/lib/delivery/range-review.test.ts` | 0.104 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/line-speed.test.ts` | 0.101 | edge (store) | *when touched* |
| `src/lib/runner-channel.test.ts` | 0.100 | calls (2); clock (since AFK-13779's 53d491d9c the two "an events batch refused as too large (AFK-8117)" cases each wait out the 5 s unwatched gather window on the real clock, 5.0 s each in a Do's pod, where the file's other describes fake it: 2.5 s to a flat 12.4 to 12.8 s over the cell's suite runs since, 58 of 113 landings in the 7 days to 02:00 UTC on 21 Dec 2026, read by tech lead AFK-14606) | *when touched* |
| `src/lib/delivery/release-copy.test.ts` | 0.100 | edge (store, git); loads (lander); calls (1) | *when touched* |
| `src/lib/verify-eval-cases.test.ts` | 0.097 | edge (store, git): each case asks through `askVerify` on a real product repo, 8.7 s for 7 tests in its first suite run (AFK-12226) | *when touched* |
| `src/lib/session-manager-capacity.test.ts` | 0.096 | loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/lander-pulls-app.test.ts` | 0.096 | edge (store, git) | *when touched* |
| `src/lib/session-manager-starts.test.ts` | 0.096 | loads (all four); calls (2) | *when touched* |
| `src/lib/delivery/journeys-gates.test.ts` | 0.095 | edge (store, git) | *when touched* |
| `src/lib/lander-pulls.test.ts` | 0.094 | edge (store, git) | *when touched* |
| `src/lib/delivery/chain.test.ts` | 0.094 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/pass-reach.test.ts` | 0.094 | edge (git) | *when touched* |
| `src/lib/session-manager-sitting.test.ts` | 0.093 | calls (5) | *when touched* |
| `src/lib/releases-shared.test.ts` | 0.091 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/lander-branch-checks.test.ts` | 0.090 | edge (store, git) | *when touched* |
| `src/lib/metrics-kept.test.ts` | 0.089 | edge (store) | *when touched* |
| `src/lib/delivery/delivery-terraform-job.test.ts` | 0.088 | edge (process); loads (lander) | *when touched* |
| `src/lib/delivery/vercel.test.ts` | 0.088 | loads (lander) | *when touched* |
| `src/lib/session-manager-rest.test.ts` | 0.086 | calls (4) | *when touched* |
| `src/lib/readiness.test.ts` | 0.086 | edge (store); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/delivery/breakglass-triage.test.ts` | 0.083 | edge (process) | *when touched* |
| `src/lib/session-manager-unasked-turns.test.ts` | 0.083 | loads (all four); calls (4) | *when touched* |
| `src/lib/shape-gate.test.ts` | 0.082 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/spend-screen.test.ts` | 0.080 | edge (store) | *when touched* |
| `src/app/api/activity/route.test.ts` | 0.079 | edge (store); calls (1) | *when touched* |
| `src/lib/tools/side-door.test.ts` | 0.077 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/product-workspace.test.ts` | 0.077 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/metrics-screen.test.ts` | 0.076 | edge (store) | *when touched* |
| `src/app/api/accounts/sign-in/route.test.ts` | 0.075 | edge (store) | *when touched* |
| `src/lib/verify-test-times.test.ts` | 0.075 | edge (store, git) | *when touched* |
| `src/lib/upstream/follow.test.ts` | 0.074 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/lander-pulls-methods.test.ts` | 0.073 | edge (store, git) | *when touched* |
| `src/lib/kill-switch.test.ts` | 0.073 | loads (lander, ready-sweep) | *when touched* |
| `src/lib/delivery/cluster-base-terraform-check.test.ts` | 0.073 | edge (process) | *when touched* |
| `src/lib/lander-pulls-page.test.ts` | 0.073 | edge (store, git) | *when touched* |
| `src/lib/delivery-lead.test.ts` | 0.073 | loads (ready-sweep); calls (10) | *when touched* |
| `src/lib/inbox.test.ts` | 0.073 | calls (1) | *when touched* |
| `src/lib/route-check-sweep.test.ts` | 0.070 | edge (store) | *when touched* |
| `src/lib/lander-takeover-kept.test.ts` | 0.070 | edge (store, git) | *when touched* |
| `src/lib/delivery/release-check-search.test.ts` | 0.070 | edge (store, git) | *when touched* |
| `src/lib/proposed-deliveries-prepare.test.ts` | 0.070 | loads (lander, ready-sweep) | *when touched* |
| `src/lib/delivery/delivery.test.ts` | 0.067 | loads (lander); calls (1) | *when touched* |
| `src/lib/delivery/release-check-run.test.ts` | 0.066 | edge (store, git) | *when touched* |
| `src/lib/session-manager-rest-compact.test.ts` | 0.064 | calls (3) | *when touched* |
| `src/lib/releases.test.ts` | 0.064 | edge (store, git); calls (1) | *when touched* |
| `src/lib/carries-kept.test.ts` | 0.064 | edge (store, git) | *when touched* |
| `src/lib/metrics-speed.test.ts` | 0.064 | edge (store) | *when touched* |
| `src/lib/ops-wake-sweep.test.ts` | 0.062 | calls (5) | *when touched* |
| `src/lib/proposed-deliveries.test.ts` | 0.062 | loads (lander, ready-sweep) | *when touched* |
| `src/lib/delivery/publish.test.ts` | 0.061 | edge (store, git) | *when touched* |
| `src/lib/proposed-deliveries-staging.test.ts` | 0.061 | loads (ready-sweep) | *when touched* |
| `src/lib/alert-poll-sweep.test.ts` | 0.057 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/environments/deploy-copy-release.test.ts` | 0.057 | edge (store, git) | *when touched* |
| `src/lib/session-manager-accounts.test.ts` | 0.055 | calls (2) | *when touched* |
| `src/lib/still-take.test.ts` | 0.055 | edge (store, git) | *when touched* |
| `src/lib/environments/full-copies.test.ts` | 0.055 | calls (1) | *when touched* |
| `src/lib/lander-pulls-replies.test.ts` | 0.054 | edge (store, git) | *when touched* |
| `src/lib/tools/docs.test.ts` | 0.053 | calls (18) | *when touched* |
| `src/lib/lander-code-health.test.ts` | 0.052 | edge (store, git) | *when touched* |
| `src/lib/releases-hub-gates.test.ts` | 0.052 | edge (store, git) | *when touched* |
| `deploy/local/up.test.ts` | 0.051 | edge (git); since AFK-13122's feb8338 the crictl stand-in starts python3 only where a case wrote its images and an openssl stand-in hands out two keys made once, 32.9 s to 22.7-25.5 s (214 to 240 ms a test, 106 tests) over the cell's first three suite runs, and 112 tests since AFK-13408's 54995ca, 27.0 s on the first run after its landing (about 241 ms a test; the run on the landing itself read 42.6 s under load), and 119 tests since AFK-13820's 02b1493 (two cases and five refused values), its seven whole runs to 15:36 UTC on 11 Dec 2026 reading 28.0 to 32.7 s (31.1 s at the median, about 261 ms a test), so the row goes once five runs hold it under 250 ms a test. Since AFK-14021's 0d6a8c8 (14 Dec 2026) the file is split by subject over `up.fixture.ts` into itself, `up-board.test.ts`, `up-network.test.ts` and `up-sizing.test.ts`, 140 tests before and after, and the row reads the four summed: 29.1, 29.3 and 30.9 s over the three whole runs to 13:10 UTC that day that ran all four (about 208 to 221 ms a test), three of the five; `up-inotify.test.ts` (AFK-14078, 1.3 to 1.9 s) holds new cases and is not in the sum. up.sh's own python3 starts are what is left. From the reading of 22 Dec 2026 each of the four is read on its own, and `up-board.test.ts` has a row of its own | *when touched* |
| `src/lib/afk-tool.test.ts` | 0.051 | edge (process); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `deploy/local/up-board.test.ts` | 0.051 | edge (git) | *when touched* |
| `src/lib/delivery-wait.test.ts` | 0.049 | edge (store, git); loads (lander, harness-mcp, ready-sweep); calls (3) | *when touched* |
| `src/lib/lander-scans.test.ts` | 0.046 | edge (store, git) | *when touched* |
| `src/lib/meter-guard-lift.test.ts` | 0.045 | loads (ready-sweep) | *when touched* |
| `src/lib/openbao.test.ts` | 0.045 | loads (ready-sweep) | *when touched* |
| `src/lib/place-next.test.ts` | 0.044 | edge (store) | *when touched* |
| `src/lib/verify-minor-notes.test.ts` | 0.044 | edge (store, git) | *when touched* |
| `src/lib/git-remote.test.ts` | 0.044 | edge (git); calls (1) | *when touched* |
| `src/lib/close-live-check.test.ts` | 0.043 | edge (store, git); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/schedule-kept.test.ts` | 0.043 | calls (3) | *when touched* |
| `src/lib/delivery/breakglass-guard.test.ts` | 0.043 | edge (process) | *when touched* |
| `src/lib/mac-service/forwards.test.ts` | 0.043 | calls (1) | *when touched* |
| `src/lib/cells/tree-archive.test.ts` | 0.042 | calls (1) | *when touched* |
| `src/lib/session-manager-lifecycle.test.ts` | 0.041 | loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/change-record-gates.test.ts` | 0.040 | edge (store, git) | *when touched* |
| `src/lib/plan-kept.test.ts` | 0.040 | loads (ready-sweep); calls (10) | *when touched* |
| `src/lib/session-asking-settled.test.ts` | 0.040 | loads (session-manager) | *when touched* |
| `src/lib/lander-takeover-train.test.ts` | 0.038 | edge (store, git) | *when touched* |
| `src/app/api/todos/[id]/ask-check-bound.test.ts` | 0.038 | edge (store); loads (ready-sweep) | *when touched* |
| `src/lib/range-hold.test.ts` | 0.038 | edge (store, git); loads (lander) | *when touched* |
| `deploy/cell/check-environment-dns.test.ts` | 0.038 | edge (process) | *when touched* |
| `src/lib/delivery/helm-job.test.ts` | 0.037 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/vuln-monitor-sweep.test.ts` | 0.037 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/versions-kept.test.ts` | 0.036 | edge (store, git); clock (one case's stand-in read waits 2 s, twice) | *when touched* |
| `src/lib/upstream/upstream.test.ts` | 0.035 | loads (lander, harness-mcp, ready-sweep); calls (2) | *when touched* |
| `src/lib/read-memo.test.ts` | 0.034 | loads (ready-sweep); calls (2) | *when touched* |
| `src/lib/close-on-main.test.ts` | 0.033 | edge (store, git); loads (lander, harness-mcp, ready-sweep); calls (2) | *when touched* |
| `src/lib/session-manager-origin.test.ts` | 0.033 | calls (18) | *when touched* |
| `src/lib/delivery/soak-runs.test.ts` | 0.033 | edge (store, git) | *when touched* |
| `src/lib/session-manager-role-route.test.ts` | 0.033 | loads (all four); calls (3) | *when touched* |
| `src/lib/ready-sweep-tick-room.test.ts` | 0.033 | loads (ready-sweep) | *when touched* |
| `src/lib/proposed-deliveries-release-hold.test.ts` | 0.033 | loads (lander, ready-sweep) | *when touched* |
| `src/lib/delivery/openbao-init.test.ts` | 0.033 | edge (process) | *when touched* |
| `src/lib/holds.test.ts` | 0.033 | loads (ready-sweep); calls (3) | *when touched* |
| `src/lib/releases-hub.test.ts` | 0.033 | edge (store, git) | *when touched* |
| `src/lib/session-manager-spawn.test.ts` | 0.033 | loads (all four) | *when touched* |
| `src/lib/session-manager-held-sessions.test.ts` | 0.032 | edge (store); loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/session-asking-heard.test.ts` | 0.032 | loads (session-manager) | *when touched* |
| `src/lib/releases-hub-kept.test.ts` | 0.032 | edge (store, git) | *when touched* |
| `src/lib/architect-proposals.test.ts` | 0.032 | edge (store, git); loads (ready-sweep); calls (1) | *when touched* |
| `cell-agent/gateway.test.ts` | 0.031 | calls (3) | *when touched* |
| `src/lib/releases-move-wait.test.ts` | 0.031 | edge (store, git); loads (lander); calls (2) | *when touched* |
| `src/lib/releases-flat.test.ts` | 0.031 | edge (store, git) | *when touched* |
| `src/lib/delivery/hub-store-steps.test.ts` | 0.031 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/delivery/hub-zot-forward.test.ts` | 0.031 | clock (two cases, a 2 s window each, kept) | *when touched* |
| `src/lib/afk-tool-harness.test.ts` | 0.031 | loads (ready-sweep) | *when touched* |
| `src/app/api/products/[id]/releases/cold.test.ts` | 0.030 | edge (store) | *when touched* |
| `src/lib/gateway/read-use.test.ts` | 0.030 | calls (2) | *when touched* |
| `src/lib/delivery/source.test.ts` | 0.030 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/verify-criteria-map.test.ts` | 0.030 | edge (store, git) | *when touched* |
| `src/lib/order-horizon.test.ts` | 0.030 | edge (store) | *when touched* |
| `src/lib/cells/toolchains.test.ts` | 0.029 | calls (29) | *when touched* |
| `src/lib/peer-messages-saved.test.ts` | 0.029 | loads (session-manager) | *when touched* |
| `src/lib/cells/coordinator.test.ts` | 0.029 | calls (2) | *when touched* |
| `src/lib/tools/wiki.test.ts` | 0.029 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/mirror.test.ts` | 0.029 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/reach-wakes.test.ts` | 0.029 | loads (all four) | *when touched* |
| `src/lib/change-record.test.ts` | 0.029 | edge (store, git) | *when touched* |
| `src/lib/releases-move.test.ts` | 0.028 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/line-speed-parts.test.ts` | 0.028 | edge (store) | *when touched* |
| `src/lib/lander-ask-reads.test.ts` | 0.028 | edge (git); loads (lander) | *when touched* |
| `src/lib/place-item.test.ts` | 0.028 | loads (ready-sweep) | *when touched* |
| `src/lib/session-asking-cut-off.test.ts` | 0.028 | loads (session-manager) | *when touched* |
| `src/lib/delivery/hosted.test.ts` | 0.028 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/versions-window.test.ts` | 0.028 | edge (store, git) | *when touched* |
| `src/lib/shell-pods/shells.test.ts` | 0.028 | calls (6) | *when touched* |
| `src/lib/need-park.test.ts` | 0.028 | loads (lander, harness-mcp, ready-sweep); calls (9) | *when touched* |
| `src/lib/pool-read.test.ts` | 0.027 | edge (store); fixture (one schema copy a run) | *when touched* |
| `src/lib/relationships.test.ts` | 0.027 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/contract-watch.test.ts` | 0.027 | edge (store, git) | *when touched* |
| `src/lib/session-manager-one-do.test.ts` | 0.026 | loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/clock.test.ts` | 0.026 | loads (ready-sweep); calls (19) | *when touched* |
| `src/lib/release-evidence.test.ts` | 0.026 | edge (store, git); calls (1) | *when touched* |
| `src/lib/connections/git-https.test.ts` | 0.026 | edge (store, git) | *when touched* |
| `src/lib/delivery/fence-rollback.test.ts` | 0.026 | loads (lander) | *when touched* |
| `src/app/stand-in/[page]/device-run.test.ts` | 0.026 | edge (process) | *when touched* |
| `src/lib/build-memory.test.ts` | 0.026 | edge (process) | *when touched* |
| `src/lib/public-guard.test.ts` | 0.025 | calls (1) | *when touched* |
| `src/lib/ready-sweep-copies.test.ts` | 0.025 | edge (store); calls (1) | *when touched* |
| `cell-agent/click-op-run.test.ts` | 0.025 | calls (2) | *when touched* |
| `src/app/api/release/hub-look.test.ts` | 0.025 | edge (store, git); loads (lander, ready-sweep) | *when touched* |
| `src/lib/session-manager-tools-by-command.test.ts` | 0.024 | loads (all four) | *when touched* |
| `src/lib/question-routes-kept.test.ts` | 0.024 | edge (store, git); loads (session-manager) | *when touched* |
| `src/lib/eval-suite/code-health-cases.test.ts` | 0.024 | edge (git) | *when touched* |
| `src/lib/tools/journeys.test.ts` | 0.023 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/repo-relocation.test.ts` | 0.023 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/app/api/products/[id]/plan/milestones.test.ts` | 0.023 | loads (ready-sweep) | *when touched* |
| `src/lib/inbox-assign-marked.test.ts` | 0.023 | loads (lander, ready-sweep) | *when touched* |
| `src/lib/delivery/empty-check.test.ts` | 0.023 | edge (store, git); loads (lander) | *when touched* |
| `src/components/InboxView.test.tsx` | 0.022 | calls (7) | *when touched* |
| `src/lib/guardrails/hold.test.ts` | 0.022 | calls (36) | *when touched* |
| `src/app/api/products/[id]/proposals/[proposalId]/answer/route.test.ts` | 0.022 | calls (2) | *when touched* |
| `src/lib/proof-session.test.ts` | 0.022 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/reach.test.ts` | 0.022 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/tools/role-holds.test.ts` | 0.022 | edge (store); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/staged-subjects.test.ts` | 0.022 | loads (session-manager) | *when touched* |
| `src/lib/releases-judged.test.ts` | 0.022 | edge (store, git) | *when touched* |
| `src/lib/findings.test.ts` | 0.022 | fixture (one schema copy a run); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/app/api/products/[id]/plan/route.test.ts` | 0.022 | edge (store) | *when touched* |
| `src/lib/stall-check.test.ts` | 0.021 | edge (store) | *when touched* |
| `src/lib/verify-match.test.ts` | 0.021 | edge (store, git) | *when touched* |
| `src/lib/tools/code-health.test.ts` | 0.021 | edge (store); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/inbox-client-reach.test.ts` | 0.021 | edge (store); loads (lander, ready-sweep); calls (1) | *when touched* |
| `src/components/PlanView.test.tsx` | 0.021 | calls (25) | *when touched* |
| `src/components/TodoBoard.test.tsx` | 0.021 | calls (7) | *when touched* |
| `src/lib/tools/amendment-sets.test.ts` | 0.021 | loads (session-manager, lander, ready-sweep) | *when touched* |
| `src/lib/lander-images.test.ts` | 0.021 | edge (store, git) | *when touched* |
| `src/lib/requests/requests.test.ts` | 0.021 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/delivery/verdict-holds.test.ts` | 0.021 | calls (24) | *when touched* |
| `src/lib/reach-names.test.ts` | 0.020 | loads (lander, harness-mcp, ready-sweep); calls (1) | *when touched* |
| `src/lib/eval-suite-stand-ins.test.ts` | 0.020 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/command-route.test.ts` | 0.020 | loads (session-manager) | *when touched* |
| `src/lib/route-budgets-hub.test.ts` | 0.020 | edge (store); loads (ready-sweep) | *when touched* |
| `src/lib/delivery/openbao-restore-restart.test.ts` | 0.020 | edge (process) | *when touched* |
| `src/lib/slow-stages.test.ts` | 0.020 | calls (4) | *when touched* |
| `cell-agent/agent.test.ts` | 0.020 | calls (1) | *when touched* |
| `src/app/api/products/[id]/place/route.test.ts` | 0.020 | edge (store) | *when touched* |
| `src/lib/question-routes-revived.test.ts` | 0.020 | loads (session-manager) | *when touched* |
| `src/lib/peer-messages-lost.test.ts` | 0.020 | loads (session-manager) | *when touched* |
| `src/lib/click-op-declared.test.ts` | 0.020 | loads (lander, harness-mcp, ready-sweep); calls (4) | *when touched* |
| `src/lib/session-manager-parked-adopt.test.ts` | 0.020 | calls (3) | *when touched* |
| `src/lib/spend-figure.test.ts` | 0.020 | edge (store) | *when touched* |
| `src/lib/tools/delivery-chains.test.ts` | 0.019 | calls (2) | *when touched* |
| `src/lib/conditions.test.ts` | 0.019 | fixture (one schema copy a run); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/delivery/checkout-room.test.ts` | 0.019 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/question-routes-unanswered.test.ts` | 0.019 | edge (store, git); loads (session-manager) | *when touched* |
| `src/lib/tools/landing-decision.test.ts` | 0.019 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/tools/doc-history.test.ts` | 0.019 | loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/sweep-starts.test.ts` | 0.019 | loads (ready-sweep) | *when touched* |
| `src/app/api/todos/[id]/account/route.test.ts` | 0.019 | loads (ready-sweep) | *when touched* |
| `src/lib/release-train-held-back.test.ts` | 0.019 | edge (store, git); calls (1) | *when touched* |
| `src/lib/delivery/expected-changes.test.ts` | 0.019 | loads (lander) | *when touched* |
| `src/lib/session-manager-go-ahead.test.ts` | 0.018 | loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/tools/credential-reach.test.ts` | 0.018 | loads (lander, harness-mcp, ready-sweep); calls (1) | *when touched* |
| `src/lib/seat-refusals.test.ts` | 0.018 | edge (store); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/app/api/products/[id]/pace/route.test.ts` | 0.018 | edge (store) | *when touched* |
| `src/lib/delivery/cell-down.test.ts` | 0.018 | edge (process) | *when touched* |
| `src/lib/cells/start-room.test.ts` | 0.018 | edge (store) | *when touched* |
| `src/lib/todo-filing-backfill.test.ts` | 0.018 | edge (store) | *when touched* |
| `src/lib/trust-titles.test.ts` | 0.018 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/held-stretches.test.ts` | 0.018 | loads (ready-sweep) | *when touched* |
| `src/lib/park-sweep.test.ts` | 0.017 | calls (2) | *when touched* |
| `src/app/api/products/[id]/managers/ops/route.test.ts` | 0.017 | edge (store) | *when touched* |
| `src/lib/notices.test.ts` | 0.017 | calls (1) | *when touched* |
| `src/components/SessionPanel.test.tsx` | 0.017 | calls (8) | *when touched* |
| `src/lib/session-named-questions.test.ts` | 0.017 | loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/releases-gates-unread.test.ts` | 0.017 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/question-routes-loops.test.ts` | 0.017 | loads (session-manager) | *when touched* |
| `src/lib/session-manager-held-files.test.ts` | 0.017 | loads (session-manager, ready-sweep); calls (7) | *when touched* |
| `src/lib/ready-sweep-room-kept.test.ts` | 0.017 | loads (ready-sweep) | *when touched* |
| `src/lib/held-answered-live.test.ts` | 0.017 | loads (all four) | *when touched* |
| `src/lib/question-routes-verify-filer.test.ts` | 0.017 | loads (session-manager) | *when touched* |
| `src/lib/code-health/tree.test.ts` | 0.017 | edge (git) | *when touched* |
| `src/lib/tools/propose.test.ts` | 0.017 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/lost-tells.test.ts` | 0.017 | loads (ready-sweep) | *when touched* |
| `src/app/api/runner/[id]/hello/route-seams.test.ts` | 0.016 | edge (store, process); loads (session-manager) | *when touched* |
| `src/lib/stall-profile.test.ts` | 0.016 | calls (1) | *when touched* |
| `src/lib/tools/rewrite.test.ts` | 0.016 | loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/ask-outputs.test.ts` | 0.016 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/pass-schedule-sweep.test.ts` | 0.016 | loads (session-manager); calls (2) | *when touched* |
| `src/lib/ready-sweep-start-error.test.ts` | 0.016 | loads (ready-sweep) | *when touched* |
| `src/lib/inbox-shared.test.ts` | 0.016 | loads (lander, ready-sweep) | *when touched* |
| `src/lib/held-gone-holders.test.ts` | 0.016 | loads (all four) | *when touched* |
| `src/lib/check-place/cell-readings.test.ts` | 0.016 | edge (git) | *when touched* |
| `src/lib/ask-send-back-step.test.ts` | 0.016 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/tools/tool-words.test.ts` | 0.016 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/own-branch.test.ts` | 0.016 | edge (store, git); loads (lander) | *when touched* |
| `src/lib/release-install-failure.test.ts` | 0.015 | edge (store, git); loads (lander); calls (1) | *when touched* |
| `src/lib/session-boot-outage.test.ts` | 0.015 | loads (session-manager); calls (2) | *when touched* |
| `src/lib/tools/wait-inputs.test.ts` | 0.015 | loads (lander, harness-mcp, ready-sweep); calls (2) | *when touched* |
| `src/lib/stretch-costs.test.ts` | 0.015 | edge (store); calls (2) | *when touched* |
| `src/lib/question-routes-subject.test.ts` | 0.015 | loads (session-manager) | *when touched* |
| `src/lib/ready-sweep-cell.test.ts` | 0.015 | loads (ready-sweep) | *when touched* |
| `src/lib/tools/click-op.test.ts` | 0.015 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/tools/amendment-tool.test.ts` | 0.015 | loads (session-manager, lander, ready-sweep) | *when touched* |
| `src/lib/slots.test.ts` | 0.015 | loads (ready-sweep) | *when touched* |
| `src/lib/inbox-sighting.test.ts` | 0.015 | edge (store) | *when touched* |
| `src/lib/delivery/accepted-items-flow.test.ts` | 0.015 | edge (store); loads (lander) | *when touched* |
| `src/lib/ask-answers.test.ts` | 0.015 | loads (ready-sweep) | *when touched* |
| `src/lib/session-manager-plan-hold.test.ts` | 0.015 | edge (store); loads (all four) | *when touched* |
| `src/lib/role-wakes-room.test.ts` | 0.015 | loads (all four); calls (1) | *when touched* |
| `src/lib/epic-claim-sweep.test.ts` | 0.015 | loads (ready-sweep) | *when touched* |
| `src/lib/check-place/cell-train.test.ts` | 0.015 | edge (git) | *when touched* |
| `src/lib/environments/following.test.ts` | 0.015 | calls (2) | *when touched* |
| `src/lib/heard-runner-order.test.ts` | 0.015 | edge (store); loads (session-manager) | *when touched* |
| `src/lib/consultations.test.ts` | 0.015 | loads (lander, harness-mcp, ready-sweep); calls (5) | *when touched* |
| `src/lib/cells/pod-quota.test.ts` | 0.014 | loads (ready-sweep) | *when touched* |
| `src/lib/ready-sweep-verify-backoff.test.ts` | 0.014 | loads (ready-sweep) | *when touched* |
| `src/lib/code-health/reading.test.ts` | 0.014 | edge (git) | *when touched* |
| `src/app/api/release/press.test.ts` | 0.014 | loads (lander) | *when touched* |
| `src/lib/takeover.test.ts` | 0.014 | edge (store) | *when touched* |
| `src/lib/ready-sweep-queued.test.ts` | 0.014 | loads (ready-sweep) | *when touched* |
| `src/lib/queued-lines.test.ts` | 0.014 | edge (store) | *when touched* |
| `src/lib/lander-takeover.test.ts` | 0.014 | edge (store, git) | *when touched* |
| `src/app/api/todos/[id]/sessions/route-seams.test.ts` | 0.014 | edge (store) | *when touched* |
| `src/lib/delivery/fence-chart.test.ts` | 0.014 | edge (store, git) | *when touched* |
| `src/lib/store/reopen.test.ts` | 0.014 | calls (4) | *when touched* |
| `src/lib/tools/ops-manager.test.ts` | 0.014 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/environments/deploy.global.test.ts` | 0.013 | edge (store, git) | *when touched* |
| `src/lib/soak-setup.global.test.ts` | 0.013 | edge (store) | *when touched* |
| `src/lib/ask-send-back.test.ts` | 0.013 | loads (ready-sweep) | *when touched* |
| `src/lib/a11y-copy.test.ts` | 0.013 | edge (git) | *when touched* |
| `src/lib/tools/signed-amendments.test.ts` | 0.013 | loads (session-manager) | *when touched* |
| `src/lib/tools/amendment-set-proposals.test.ts` | 0.013 | edge (store); loads (session-manager, lander, ready-sweep) | *when touched* |
| `src/lib/code-health/repo.test.ts` | 0.013 | edge (git) | *when touched* |
| `src/lib/release-train-summary.test.ts` | 0.013 | edge (store, git) | *when touched* |
| `src/lib/scripted-not-paid.test.ts` | 0.013 | edge (store) | *when touched* |
| `src/lib/ready-sweep-verify-room.test.ts` | 0.013 | edge (store) | *when touched* |
| `src/lib/kiro-signin-ended.test.ts` | 0.013 | calls (1) | *when touched* |
| `src/lib/delivery/record-reads.test.ts` | 0.013 | loads (lander) | *when touched* |
| `src/lib/order-shared.test.ts` | 0.013 | edge (store); loads (ready-sweep) | *when touched* |
| `src/lib/soak-build.global.test.ts` | 0.013 | edge (git) | *when touched* |
| `src/lib/ask-then.test.ts` | 0.013 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/park-stuck.test.ts` | 0.013 | loads (ready-sweep) | *when touched* |
| `src/lib/tools/tool.test.ts` | 0.013 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/filing-floor.test.ts` | 0.013 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/start-press.test.ts` | 0.012 | edge (store); loads (all four) | *when touched* |
| `src/lib/delivery/hub-zot-grow.test.ts` | 0.012 | clock (one case, the rollout watch killed at 0.25 + 0.25 s) | *when touched* |
| `src/lib/wait-loops.test.ts` | 0.012 | loads (lander, harness-mcp, ready-sweep); calls (2) | *when touched* |
| `src/lib/delivery/release-check-run.global.test.ts` | 0.012 | edge (store, git) | *when touched* |
| `src/lib/tools/delivery-batches.test.ts` | 0.012 | calls (3) | *when touched* |
| `src/lib/pace-view.test.ts` | 0.012 | edge (store) | *when touched* |
| `src/lib/ops-notices.test.ts` | 0.012 | loads (session-manager, lander, ready-sweep) | *when touched* |
| `src/lib/session-manager-driver-idle.test.ts` | 0.012 | loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/tools/voice.test.ts` | 0.012 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/delivery/cluster-base-example-env.test.ts` | 0.012 | edge (process) | *when touched* |
| `src/components/ReleasesView.test.tsx` | 0.012 | calls (8) | *when touched* |
| `src/lib/ask-ticks.test.ts` | 0.012 | loads (ready-sweep) | *when touched* |
| `src/lib/click-op-script.test.ts` | 0.012 | edge (store, git); loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/delivery/also-reach.test.ts` | 0.012 | loads (lander) | *when touched* |
| `src/lib/tools/harness-names.test.ts` | 0.012 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/components/PacePopover.test.tsx` | 0.012 | calls (3) | *when touched* |
| `src/app/api/todos/[id]/hand-back/route.test.ts` | 0.011 | calls (1) | *when touched* |
| `src/components/RoleTab.test.tsx` | 0.011 | calls (2) | *when touched* |
| `src/lib/tools/place-next.test.ts` | 0.011 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/components/TodoDetail.test.tsx` | 0.011 | calls (13) | *when touched* |
| `src/lib/do-awaits.test.ts` | 0.011 | edge (store); loads (lander, harness-mcp, ready-sweep); calls (2) | *when touched* |
| `src/lib/plan-verify.test.ts` | 0.011 | loads (session-manager); calls (1) | *when touched* |
| `src/lib/delivery/delivery-gate.test.ts` | 0.011 | loads (lander) | *when touched* |
| `src/lib/tools/window-instant.test.ts` | 0.011 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/gateway/client-egress.test.ts` | 0.011 | calls (4) | *when touched* |
| `src/components/RefPreview.test.tsx` | 0.011 | calls (2) | *when touched* |
| `src/app/api/todos/[id]/journey/route.test.ts` | 0.011 | edge (store); loads (ready-sweep) | *when touched* |
| `src/lib/session-manager-verify-idle.test.ts` | 0.011 | loads (session-manager, lander, ready-sweep) | *when touched* |
| `src/lib/session-manager-dead-question.test.ts` | 0.011 | loads (session-manager, ready-sweep) | *when touched* |
| `src/lib/environments/cell-move.test.ts` | 0.011 | edge (store, git) | *when touched* |
| `src/lib/gateway/gateway.test.ts` | 0.011 | calls (2) | *when touched* |
| `src/lib/tools/list-pages.test.ts` | 0.011 | edge (store); loads (lander) | *when touched* |
| `src/lib/session-pick-room.test.ts` | 0.011 | loads (ready-sweep) | *when touched* |
| `src/lib/session-fresh-start.test.ts` | 0.011 | edge (store); loads (session-manager) | *when touched* |
| `src/lib/session-manager-start-error.test.ts` | 0.011 | loads (all four) | *when touched* |
| `src/lib/hub-seed-by-eye.test.ts` | 0.011 | edge (store, process) | *when touched* |
| `src/components/MetricsView.test.tsx` | 0.011 | calls (5) | *when touched* |
| `src/lib/own-end-answers.test.ts` | 0.011 | loads (all four) | *when touched* |
| `src/lib/averages-unread.test.ts` | 0.011 | edge (store); loads (lander, ready-sweep) | *when touched* |
| `src/lib/peer-messages-finishing.test.ts` | 0.011 | loads (session-manager) | *when touched* |
| `src/lib/hand-on-sweep.test.ts` | 0.011 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/slide-journeys.test.ts` | 0.011 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/default-owner-replay.test.ts` | 0.011 | edge (store) | *when touched* |
| `src/lib/overview-minute.test.ts` | 0.011 | calls (7) | *when touched* |
| `src/lib/cells/cells-view-reads-hub.test.ts` | 0.011 | edge (store); loads (ready-sweep) | *when touched* |
| `src/lib/tools/stale-edits.test.ts` | 0.011 | loads (session-manager) | *when touched* |
| `src/lib/delivery/hub-signing-drop.test.ts` | 0.011 | loads (lander) | *when touched* |
| `src/app/api/explorations/route.test.ts` | 0.011 | loads (all four) | *when touched* |
| `src/lib/room-reading.test.ts` | 0.011 | calls (2) | *when touched* |
| `src/lib/delivery/hub-export-keys.test.ts` | 0.010 | edge (process) | *when touched* |
| `src/lib/line-labels.test.ts` | 0.010 | calls (2) | *when touched* |
| `src/lib/ready-sweep-promise-throws.test.ts` | 0.010 | edge (store); calls (2) | *when touched* |
| `src/lib/gateway/egress.test.ts` | 0.010 | calls (5) | *when touched* |
| `src/lib/health-metrics.test.ts` | 0.010 | loads (ready-sweep) | *when touched* |
| `src/lib/role-briefing-history.test.ts` | 0.010 | edge (store); loads (all four) | *when touched* |
| `src/lib/tools/side-door-windows.test.ts` | 0.010 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/click-op-spec.test.ts` | 0.010 | loads (all four) | *when touched* |
| `src/lib/references.test.ts` | 0.010 | calls (1) | *when touched* |
| `src/lib/click-ops-briefing.test.ts` | 0.010 | edge (store); loads (all four) | *when touched* |
| `src/lib/journeys-read-ranges.test.ts` | 0.010 | loads (lander) | *when touched* |
| `src/lib/register-shape.test.ts` | 0.010 | calls (3) | *when touched* |
| `src/lib/transcript-review-sweep.test.ts` | 0.010 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/inbox-push.test.ts` | 0.010 | calls (49) | *when touched* |
| `src/lib/tools/assets.test.ts` | 0.010 | loads (ready-sweep) | *when touched* |
| `src/lib/tools/read-session.test.ts` | 0.010 | calls (7) | *when touched* |
| `src/lib/tools/withdraw-questions.test.ts` | 0.010 | loads (lander, harness-mcp, ready-sweep) | *when touched* |
| `src/lib/ready-sweep-revive-room.test.ts` | 0.010 | edge (store) | *when touched* |
| `src/lib/rehearsal-unperson.test.ts` | 0.010 | edge (store) | *when touched* |
| `src/lib/work-review-sweep.test.ts` | 0.010 | calls (2) | *when touched* |
| `src/lib/check-place/cell-held.test.ts` | 0.010 | calls (1) | *when touched* |
| `src/lib/cells/environments.test.ts` | 0.010 | loads (lander) | *when touched* |
| `src/lib/question-routes-go-ahead.test.ts` | 0.010 | loads (all four) | *when touched* |
| `src/app/api/questions/[id]/answer/route.test.ts` | 0.010 | calls (2) | *when touched* |
| `src/lib/tools/reach.test.ts` | 0.010 | loads (ready-sweep) | *when touched* |
| `src/lib/environments/deploy-lost.test.ts` | 0.010 | edge (store, git) | *when touched* |
| `src/lib/ready-sweep-kept.test.ts` | 0.010 | loads (lander, ready-sweep) | *when touched* |
| `src/app/git/[...path]/route.push.test.ts` | 0.010 | edge (store, git) | *when touched* |
| `src/lib/e2e-serve.test.ts` | 0.010 | edge (process) | *when touched* |
| `src/lib/hub-seed-bedrock.test.ts` | 0.010 | edge (store) | *when touched* |
