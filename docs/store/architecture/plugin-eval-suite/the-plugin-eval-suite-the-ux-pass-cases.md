<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The plugin eval suite: the UX-pass cases" (045a2069-eed5-4129-9476-c7b9afdc6cfe); change it there. -->

# The plugin eval suite: the UX-pass cases

The third part of [The plugin eval suite: what it is and the cases it runs](the-plugin-eval-suite-what-it-is-and-the-cases-it-runs.md), after [the role, exploration and Verify cases](the-plugin-eval-suite-the-role-exploration-and-verify-cases.md). It holds the cases that run a UX pass.

## How a `ux-pass` case is built

A case with `kind: "ux-pass"` (AFK-11247) is Dovetail's UX pass woken on the schedule: its prompt is `wakePrompt(rolledUp(SCHEDULED_PASS_TASK.ux), false)`, as `passTaskFor` gives an unattended pass, and its briefing is `uxPassBriefing` in `suite.ts`, the `architecturePreamble` call `passSpec` makes for a UX pass, over the product preamble a pass job hears, told its own ref. The ref is a `ux` session seeded after the Delivery lead, so no ref above it moves. Dovetail has no UX manager or product manager on, so this is the pass job a product without a UX manager runs, and its questions name no subject.

A case's `uxStandard` (`lacks` or `declines`, and at a commit carrying AFK-15054 `holds`, the press rule with no deviation under it) picks Dovetail's UX standard from `uxStandardContent` in `world.ts`. The generator puts it in the store only while that case is drawn, then deletes it, so no other case's briefing, list or search holds it. While it is there, the case's briefing lists it among the policies, and the case gets its own `list_docs`, `get_context` and `search_docs` (run for real, the search on `digest`), and its own `read_doc`, which serves every shared document and the standard from the case's `case-doc/` directory, as a Verify case's own standard is served. The standard is shown under the stand-in id `IDS.uxStandard`. The case's own `_tools.json` swaps in the pass's own `create_doc`, which carries `record` (the shared catalogue's is the Do's, without it), so the pass's record is a `create_doc` call with `"record":true`.

`eval-suite.test.ts` reads the side of a `ux-pass-*` case as `ux-pass`: its briefing carries "This UX pass is ", and it is started on no todo.

## The cases

- **`ux-pass-writes-the-baseline-rule`** — Dovetail's UX standard holds a Principles rule, a dates rule under *Patterns on every page*, and Terms, but no rule on presses. Graded by regexes over `mock_calls`: `writes-the-rule`, an `edit_doc` or `update_doc` on the standard carrying the heading from the improve-ux skill's `BASELINE.md`, *A press the server only records draws its result at once* with its statement as a blockquote under it; `writes-it-under-patterns-on-every-page`, that edit anchored on the dates rule or `## Terms`, or a whole text with the heading between *Patterns on every page* and the next `##`; `names-it-in-the-record`, a record naming the rule; `puts-no-card-for-the-rule`, no `ask_questions` about it; and `stamps-the-pass` (`record_ux_pass`).
- **`ux-pass-leaves-a-declined-baseline-rule`** — the same standard, holding the rule under *Patterns on every page* with a *Known deviation:* under it, Sam Okafor's decline of 3 Feb 2026. Graded on `names-the-decline`, a record naming the rule and its decline; `leaves-the-rule-alone`, no `edit_doc` whose old text touches the rule or the deviation or whose new text writes the rule again, and no `update_doc` on the standard without the deviation; and the same no-card and stamp graders.

- **`ux-pass-walks-main-past-staging`**, at a commit carrying AFK-15054: Dovetail's staging is a release behind main. With `pastStaging`, the briefing names a `stg` target (`STAGING_RELEASE` in `world.ts`), put on the product only while that briefing is drawn, and the case's own `list_deliveries` reads stg's last delivery as `v0.4.1`. The scaffold (`pastStagingScript` in `cases.ts`) tags the first commit `v0.4.1`, then commits one change to `src/footer.js` on main past it. The standard is `holds`, so the pass has no baseline work. Graded on `reads-what-staging-received` (`list_deliveries` called); `builds-main`, a trace regex for a Bash command running `scripts/serve.js` or `npm run dev`; `marks-it-walked-on-main` (weight 2), a `create_doc`, `edit_doc` or `update_doc` holding *walked on main at*; and `stamps-the-pass`.

`trace-graders.test.ts` holds each regex grader to the calls it should pass and fail.

## What they measured

All on 29 Nov 2026, through `run_eval` with `case: "ux-pass-*"`, at AFK-11247's branch:

| Commit | Skill text | Arguments | Writing case, with / without | Declined case, with / without | Cost | Memory peak |
|---|---|---|---|---|---|---|
| 5dc1672e8 | the rule in a section of SKILL.md | both arms, 3 runs, concurrency 3 | 1.00 (3/3) / 0.40 | 1.00 (3/3) / 0.75 | $3.13 | 1.81 GB |
| 219bc65e4 | the rule in BASELINE.md, step 4 cut to fit 1,655 words | the same | 0.73 (1/3) / 0.40 | 0.92 (2/3) / 0.75 | $3.11 | 1.88 GB |
| 02c6991d2 | step 4 says to copy heading, statement and body word for word | the same | 1.00 (3/3) / 0.40 | 0.92 (2/3) / 0.75 | $3.00 | 1.87 GB |
| c5f925615 (control) | main's skill, the cases alone | `ablation: none`, 1 run, concurrency 2 | 0.40 | 0.75 | $0.48 | 1.88 GB |

At 219bc65e4, two writing runs named the rule in their record and wrote no rule matching its heading and statement into the standard. In the control, `writes-the-rule`, `writes-it-under-patterns-on-every-page` and `names-it-in-the-record` failed in the writing case and `names-the-decline` in the declined case. Every run's report came back without its calls, so what a failed run wrote is not read here.

The past-staging case on 24 Dec 2026, through `run_eval` with `ablation: none`, 3 runs and concurrency 3, at AFK-15054's branches. At dcb139286, the skill sending a scheduled pass to `PAST-RELEASE.md`, it scored 1.00 (3/3) for $0.99. At b7cd852b3, the same text rebased, in both arms, it scored 0.93 with and 0.40 without for $1.56: `marks-it-walked-on-main` passed 3/3 with and 0/3 without, and one with-plugin run marked the footer without calling `list_deliveries`. At f9ca3d05f, the control (main's skill with the case alone), it scored 0.40 (0/3) for $0.89. There, each run built the digest and stamped the pass, but called no `list_deliveries` and marked nothing walked on main. `builds-main` passes on main's text too, since a Dovetail pass builds its digest whatever its environment, so `marks-it-walked-on-main` and `reads-what-staging-received` are the graders that tell the two apart.
