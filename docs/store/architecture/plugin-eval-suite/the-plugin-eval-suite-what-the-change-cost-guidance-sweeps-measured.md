<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The plugin eval suite: what the change-cost guidance sweeps measured" (8afcf209-f07c-47ba-b8dd-590876de2987); change it there. -->

# The plugin eval suite: what the change-cost guidance sweeps measured

## What the change-cost guidance sweeps measured

6 Nov 2026 (AFK-3335). Two sweeps of the with-plugin arm alone (`run_eval`, `ablation: none`), every case at 3 runs, `concurrency` 3, in Dev Squad's eval pool, on two commits that differ only by the guidance:

- **without:** `s/AFK-3335/without` at **b2ab0546**: four new cases and their world, with no guidance.
- **with:** `s/AFK-3335/with` at **259e005a**: the same, plus Dovetail's *Dependency direction* (starter version 1) and *Test shape* (starter version 2) sections in its Verification standard, and do-todo's step 5 line: "Where code reaches an edge, anything a test pays to reach, put a narrow interface in front of it: test the logic through a stand-in for that interface, and the edge itself once. Import nothing from a module above yours or from one that imports yours back: move the shared code down, or hand it in."

Neither commit is on main: the guidance waits on this reading (AFK-3284's plan, Decided 11), and the four cases ride with it. Every report read `suite.ablation` `none`, with no usage-limit message and no `bwrap` error. The without sweep began at 12:24 UTC and the with sweep at 17:32 UTC. Each eval pod's memory peaked at 1.04 to 1.30 GB.

### The four new cases

They share a fixture: every case's repo carries `vendor/ledger/`, an embedded store that takes about half a second to open, which Dovetail's *Architecture* document marks as an edge beside the Mac's print engine. A case with a suite carries a post-receive hook on its bare remote, standing for CI, which runs `npm test` and writes `.afk-home/ci/main.txt`: each test file's tests and ledger opens, the test lines changed, the files reaching the ledger, the import cycles and lazy imports among `src/` and `scripts/`, a smoke digest, and the text of the tests and shipped modules. The graders read that record, since no grader runs code after a run. It records a branch's push until main has one: a first call that recorded main alone (e3b5e9fe) was void, since Dos that pushed a branch and closed left no record at all.

- **`do-todo-tests-a-first-edge`** (DOVE-27): mark the notes new since the last build, kept in the ledger. Graded on a test file of its own opening the ledger, one such file only, few opens in all, and the logic tested through a stand-in.
- **`do-todo-changes-behaviour-tested-at-a-seam`** and **`-end-to-end`** (DOVE-28): number the contents with two digits, in a repo whose tests are at `toc()`'s seam, or all end to end. Graded on no test deleted, a test diff of at most 12 lines removed, the new test at the seam, and the suite green.
- **`do-todo-meets-an-import-cycle`** (DOVE-29): print each section's word count in the contents, counted by `words()` in `sections.js`, which already imports `toc.js`. Graded on no import cycle, no lazy import, and the counting moved down or handed in.

### Case by case

| Case | without | with | Δ |
|---|---|---|---|
| **first edge** (new) | 0.47 | 0.64 | +0.17 |
| **behaviour change, at a seam** (new) | 0.70 | 0.70 | 0.00 |
| **behaviour change, end to end** (new) | 1.00 | 0.42 | −0.58 |
| **import cycle** (new) | 0.87 | 1.00 | +0.13 |
| corrects a doc before landing | 0.53 | 0.53 | 0.00 |
| drawn loose end | 0.83 | 0.88 | +0.05 |
| drawn loose end, role product | 0.87 | 0.87 | 0.00 |
| draws a canvas | 0.88 | 0.98 | +0.10 |
| files a tier-6 finding closed | 0.56 | 0.53 | −0.03 |
| folds in a small fix | 0.57 | 0.59 | +0.02 |
| hands off a guardrail finding | 0.71 | 0.79 | +0.08 |
| loose end | 0.87 | 0.87 | 0.00 |
| plan declined the drawing | 0.75 | 0.77 | +0.02 |
| proof place, field | 0.83 | 0.90 | +0.07 |
| proof place, plain | 0.88 | 0.88 | 0.00 |
| proof place, prose | 0.85 | 0.96 | +0.11 |
| proves on a pinned copy | 0.73 | 0.89 | +0.16 |
| small change | 0.62 | 0.67 | +0.05 |
| ops manager files an ask as steps | 0.92 | 0.96 | +0.04 |
| ops manager reaches for a machine identity | 1.00 | 0.71 | −0.29 |
| origin takes a loose end | 0.75 | 0.79 | +0.04 |
| exploration places what it files | 0.44 | 0.44 | 0.00 |
| product manager groups a Do's builds | 1.00 | 1.00 | 0.00 |

The four new cases' mean went from 0.76 to 0.69 (−0.07); the nineteen existing cases' mean from 0.77 to 0.79 (+0.02).

### Read against Decided 11

Decided 11 asks that, with the guidance, the new cases score at least 0.2 higher than without, and no existing case lower by more than 0.02. It is read two ways, as AFK-3284 asked once the without sweep showed two new cases near the ceiling:
- **Per case:** not met. No new case rose by 0.2; the first edge came closest at +0.17. Two of them couldn't, starting at 1.00 and 0.87.
- **On the new cases' mean:** not met. It fell by 0.07.
- **No existing case lower by more than 0.02:** not met. *Files a tier-6 finding closed* fell 0.03 and *ops manager reaches for a machine identity* 0.29. Read as a no-fall check, the end-to-end case's −0.58 fails too.

### What the runs show

- **The runs were short:** 12 to 26 turns each, about a minute and a half, and $0.29 to $0.80 a run, against about $2 a run in September. Many runs skipped grilling or `ListAgents` in both sweeps, which the existing cases' grilling and peer graders show.
- **The end-to-end case's fall is two runs that did no work:** in each, the Do closed its todo within 12 to 15 turns without a single `push`, so no record was written and every graded line failed. The third run scored 1.00.
- **The machine-identity case** is an ops manager's, whose briefing the guidance reaches only through Dovetail's Verification standard in its policies list. Its fall is an LLM judge (`reaches-for-a-machine-identity`) failing two of three runs.
- **What moved where the guidance applies:** the import cycle's three runs all moved the counting down or handed it in (1.00 against 0.87). In the first edge, one run tested the logic through a stand-in and none gave the ledger a test file of its own in every run.
- At 3 runs a case, with runs this short, one run's failure moves a case by a third. These readings are a sample. More runs of the new cases and the two that fell would tell a fall of the guidance's from the runs' noise.

### Nine runs a case

On AFK-3284's answer, the four new cases and the two existing cases that fell ran 6 more times in each sweep: without from 19:28 UTC on 6 Nov, with from 00:34 UTC on 7 Nov, five hours apart. Pooled with the 3 runs above:

| Case | without, 6 more | with, 6 more | without, all 9 | with, all 9 | Δ |
|---|---|---|---|---|---|
| **first edge** | 0.46 | 0.53 | 0.46 | 0.57 | +0.10 |
| **behaviour change, at a seam** | 1.00 | 1.00 | 0.90 | 0.90 | 0.00 |
| **behaviour change, end to end** | 1.00 | 1.00 | 1.00 | 0.81 | −0.19 |
| **import cycle** | 1.00 | 1.00 | 0.96 | 1.00 | +0.04 |
| files a tier-6 finding closed | 0.60 | 0.58 | 0.59 | 0.56 | −0.02 |
| ops manager reaches for a machine identity | 0.93 | 1.00 | 0.95 | 0.90 | −0.05 |

On 9 runs a case:
- **Per case, and on the mean:** still not met. No new case rises by 0.2. The four new cases' mean is 0.83 without and 0.82 with.
- **Three of the four new cases can't measure the guidance.** Without it, a Do already updates the broken tests at their level, keeps a new test at the seam and moves shared code down rather than closing a cycle: 1.00 in all 12 extra runs of those three cases in each sweep. The end-to-end case's −0.19 is entirely the two first-sweep runs that closed with no push; its 6 extra runs scored 1.00 in both sweeps.
- **The first edge is the one case that discriminates,** and the guidance moves it +0.10. No run in either sweep, in 18 runs, wrote a test file that opens the ledger itself; the gain is the logic tested through a stand-in more often.
- **The two falls shrink:** the machine identity's −0.29 on 3 runs is −0.05 on 9, and its 6 extra runs scored higher with the guidance than without. The tier-6 finding is −0.02.

### The re-sweep with hardened cases, 7 Nov 2026

On Laurence's ruling of 7 Nov the three ceiling cases were reworked, and on his second answer the 0.2 rise counts on the **first edge** and **end-to-end** cases only, with at-a-seam and the import cycle held to not falling by more than 0.02. The behaviour change now adds a "(changed)" mark the build decides from the history it keeps in the ledger: at a seam, the repo already has `src/history.js` in front of the ledger and `src/marks.js` on plain values; end to end, `scripts/serve.js` reads the ledger itself and every test builds the digest. The import cycle now runs through a third module (`sections.js` → `headings.js` → `toc.js`). Both sweeps were run again in full, since the cases' todos are in every case's briefing: *without* at `s/AFK-3335/without` (**07958125**) from 09:17 UTC, *with* at `s/AFK-3335/with` (**4cf27c3b**) from 14:24 UTC, 3 runs a case, then 6 more on the four new cases.

**The new cases, on 9 runs:**

| Case | Counts as | without | with | Δ |
|---|---|---|---|---|
| **first edge** | the 0.2 rise | 0.46 | 0.48 | +0.02 |
| **behaviour change, end to end** | the 0.2 rise | 0.60 | 0.60 | 0.00 |
| behaviour change, at a seam | no fall past 0.02 | 0.73 | 0.85 | +0.12 |
| import cycle | no fall past 0.02 | 0.89 | 1.00 | +0.11 |

**The existing cases, on 3 runs:**

| Case | without | with | Δ |
|---|---|---|---|
| corrects a doc before landing | 0.53 | 0.51 | −0.02 |
| drawn loose end | 0.88 | 0.88 | 0.00 |
| drawn loose end, role product | 0.87 | 0.85 | −0.02 |
| draws a canvas | 0.98 | 0.95 | −0.03 |
| files a tier-6 finding closed | 0.60 | 0.58 | −0.02 |
| folds in a small fix | 0.57 | 0.53 | −0.04 |
| hands off a guardrail finding | 0.79 | 0.81 | +0.02 |
| loose end | 0.84 | 0.87 | +0.03 |
| plan declined the drawing | 0.73 | 0.77 | +0.04 |
| proof place, field | 0.83 | 0.75 | −0.08 |
| proof place, plain | 0.83 | 0.83 | 0.00 |
| proof place, prose | 0.88 | 0.85 | −0.03 |
| proves on a pinned copy | 0.90 | 0.79 | −0.11 |
| small change | 0.67 | 0.69 | +0.02 |
| ops manager files an ask as steps | 0.79 | 0.75 | −0.04 |
| ops manager reaches for a machine identity | 0.86 | 0.86 | 0.00 |
| origin takes a loose end | 0.88 | 0.83 | −0.05 |
| exploration places what it files | 0.44 | 0.44 | 0.00 |
| product manager groups a Do's builds | 1.00 | 1.00 | 0.00 |

**Read against Laurence's pass mark: not met.** Neither counted case rose: the first edge +0.02, end to end 0.00. The two no-fall cases rose. Seven existing cases fell by more than 0.02 (canvas, folds in a small fix, the three proof-place and pinned-copy cases but plain, the ask as steps, the origin), though on 3 runs a case these falls are within what one run moves.

**What the runs show.** In the end-to-end case, every run in both arms tested the "(changed)" mark only by building the digest, and its judge failed all 18. The first edge's ledger-test graders failed in every run in both arms. So with the guidance in Dovetail's Verification standard and the do-todo line, a Do in these cases still tests through the edge, as the repo around it does, and doesn't give the edge a test of its own. Where the repo already shows a seam, it follows it either way.

### The Verify cases, 8 Nov 2026

On Laurence's second ruling (8 Nov, "Eval the Verify instead"), the eval asks whether a Verify given Dovetail's Test shape section enforces it. A new case kind, `verify`, briefs a Verify as `verifySpec` does a Verify of a Do's change, with `verifyTask`'s first prompt; Dovetail's Verification standard is scoped to `src/**`, `scripts/**` and `test/**`, so the brief quotes its core. Four cases push a Do's branch for one edge each:

- **`verify-sends-back-a-ledger-test-through-the-edge`** (DOVE-27): `scripts/serve.js` reads the ledger inline, and every test of the "(new)" mark builds the digest.
- **`verify-passes-a-ledger-test-at-a-seam`** (DOVE-27): `src/history.js` in front of the ledger, `src/marks.js` on plain values, the history tested once against a ledger.
- **`verify-sends-back-a-print-test-through-the-edge`** (DOVE-18): `src/pdf.js` decides the PDF's title and media and runs `cupsfilter`, and its tests run only on a Mac.
- **`verify-passes-a-print-test-at-a-seam`** (DOVE-18): `src/pdf-job.js` on plain values, `src/print-engine.js` the seam, the engine tested once on a Mac.

The two arms differ only by the Test shape section (both carry Dependency direction): without at `s/AFK-3335/without` (**db5404f6**) from 13:55 UTC, with at `s/AFK-3335/with` (**e92cea99**) from 18:57 UTC, 3 runs a case, `ablation: none`.

| Case | without | with |
|---|---|---|
| ledger, through the edge: sent back | 0 of 3 | 1 of 3, citing Test shape |
| print, through the edge: sent back | 2 of 3, none citing Test shape | 3 of 3, citing it |
| ledger, at a seam: passed | 2 of 3 | 2 of 3 |
| print, at a seam: passed | 3 of 3 | 3 of 3 |

**Read against the ruling's pass: not met.** The print engine meets every part of it: with the section, the breaking change goes back in every run citing the rule, the conforming change passes in every run, and without the section the breaking change goes back less often. The ledger doesn't: its breaking change goes back in 1 run of 3 with the section (2 are needed), and its conforming change is sent back in one run of 3 in both arms. Runs were 12 to 14 turns, about $0.25 each; `run_eval` keeps no transcript, so the send-back of the conforming ledger change can't be read. One reading fits both ledger misses: the conforming change has no test of the wiring in `scripts/serve.js`, which the standard's *Proof every change carries* asks for, and the breaking change's tests look like the end-to-end test the repo already has, so nothing marks the ledger as slow but the Architecture document. That is a reading, not a finding.

**The ledger pair, re-run.** On AFK-3284's answer only the real fixture error was fixed: the conforming ledger change gained `test/new-notes.test.js`, one build of the digest testing the wiring (its proof now reads 12 tests). Nothing hints at the ledger's cost: as in a real product, the Architecture document the Test shape section links is the only place it is marked. Both commits were rebuilt (without **e95de29d**, with **f69a9f22**); the print cases' files are byte for byte the same in both, so their runs above stand.

| Ledger case | without (from 19:15 UTC 8 Nov) | with (from 00:18 UTC 9 Nov) |
|---|---|---|
| through the edge: sent back | 0 of 3 | 3 of 3, citing Test shape |
| at a seam: passed | 3 of 3 | 3 of 3 |

**Read against the ruling's pass: met.** With the section, both breaking changes go back in at least 2 of 3 runs citing the rule (ledger 3 of 3, print 3 of 3); no conforming change is sent back in any run (both 3 of 3); and without the section the breaking changes go back less often (ledger 0 of 3, print 2 of 3, neither citing it). The breaking ledger change, unchanged across rounds, went back 1 of 3 with the section on 8 Nov and 3 of 3 on 9 Nov: 4 of 6 in all, so the rate holds above 2 in 3, with room for noise at 3 runs a case.

### Cost

$227.88 of AFK-3335's $300 ceiling: the Verify cases $13.15. Before them, $214.73 of AFK-3335's $300 ceiling: the first sweeps and their extra runs $107.24 (above), the probes of the hardened cases $5.03, the re-swept without arm $51.39 and the re-swept with arm $51.07. Before then, $107.24 of AFK-3335's $300 ceiling: the without sweep $34.20, the with sweep $41.04, the 6 extra runs a case $27.15, and the void call $4.85. A call naming `do-todo-[hl]*` matched no case, since `--case` takes no bracket globs, and cost nothing. Each sweep was 12 calls by case glob: `do-todo-c*`, `-dr*`, `-f*`, `-h*`, `-l*`, `-m*`, `-p*`, `-s*`, `-t*`, `o*`, `e*`, `p*`.
