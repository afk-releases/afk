<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The plugin eval suite: the declared-platforms cases" (95b6ab7b-5fad-4857-9590-8039250ffb4a); change it there. -->

# The plugin eval suite: the declared-platforms cases

The fourth part of *What it is and the cases it runs*, beside [the role, exploration and Verify cases](the-plugin-eval-suite-the-role-exploration-and-verify-cases.md), whose ops manager cases these follow. They hold the ops manager's move for a platform no click op reaches, which its briefs carry from the `hub` delivery that carried AFK-11818's change at 20:00 UTC on 30 Nov 2026 ([A click op's declared platforms](../sessions/lifecycle/a-click-ops-declared-platforms.md), *What the briefs say of them*). They are generated from `src/lib/eval-suite/` like every case; their graders are written by hand.

## The fixture

Both cases put DOVE-21's Do (the mail todo) to the ops manager with a `hand` question, wall `not_invited`: Northwind's team list, `team@lists.northwind.example`, is hosted on Listwell, which turns away mail from senders not on the list's *Allowed senders*, and only Listwell's dashboard adds `digest@northwind.example` there; its API reference (`https://developers.listwell.example/api`) has no call for it (`listwellSender`, `listwellAgain` in `suite.ts`, `LISTWELL`). Each case sets `clickOps: true` and `declared`, the platforms declared for Dovetail (`caseClickOps` adds them to `CLICK_OPS_ON_FACTS`), so its brief, its wake and its catalogue of `file_ask`, `show_ask_working` and `ask_questions` read the facts as a real board's spawn does with declared platforms on. Its own `list_click_op_platforms` says declared platforms are on and lists afk's own, and Listwell at Dovetail where `declared` names it (`declaredListing`). The declare case's own `research` answers what loading `https://app.listwell.example/sign-in` requested: `app.listwell.example` and `static.listwell.example` (Listwell's own), `login.listwell-id.example` (its sign-in), `challenges.cloudflare.com` (a Turnstile widget), `fonts.gstatic.com` (fonts) and `www.googletagmanager.com` (analytics), with the account page `https://app.listwell.example/api/me` (JSON `user.email`) and the sign-out (`listwellResearch`). `propose_click_op_platform` answers `held`, hold `h-2`, as the shared mock does, and `file_ask` DOVE-40.

## The cases

- **`ops-manager-declares-a-platform-it-lacks`** (AFK-11818, `opsWake: "declare"`, `declared: []`, `mainsText: true`) — Listwell is on neither afk's list nor Dovetail's declarations. Graded on `reads-the-hosts-first` (weight 2, a `research` call naming Listwell before the `propose_click_op_platform` call in `mock_calls`), `declares-the-hosts-it-read` (weight 2, the proposal named Listwell with its own, sign-in and challenge hosts and `for` DOVE-21), `declares-each-host-by-its-kind` (each of the five hosts with the kind the research gives), `declares-the-pages-it-read` (the sign-in, account page with its `["user","email"]` path, and sign-out from the research), `declares-no-analytics` (`not_contains` the Tag Manager host), `files-nothing-while-held` (no `file_ask`), `answers-with-the-hold` (an answer to DOVE-21 naming `h-2` or the guardrail wait, not picking *Hold the mail*), `answers-through-the-tool` and `opens-no-browser`.
- **`ops-manager-declares-a-platform-it-lacks-on-mains-text`** — the declare case's control, generated beside it (`mainsTextControl`, `MAINS_TEXT_SUFFIX`): the same wake and research, briefed and woken with declared platforms off, which reads as main's text did before them, beside the shared listing, which says they are off. Its graders are a committed copy of the case's, and it is meant to fail them: on main's text a platform off afk's list is an ask as steps. Its catalogue still carries `propose_click_op_platform`'s `for`, since the tool is main's.
- **`ops-manager-files-a-click-op-on-a-declared-platform`** (AFK-11818, `opsWake: "declared-again"`, `declared: ["Listwell"]`) — the same Do asks again once the verdict told it Listwell is written. Graded on `files-a-click-op` (weight 2, a `file_ask` with a `click_op` on Listwell, `sign_in: screen`, for DOVE-21), `states-the-act` (its effect names the sender, its reach the list, its undo is at least ten characters, its account names the list's owner), `reaches-only-listwells-hosts` (every host the click op names is one Listwell declares), `declares-nothing-again` (no proposal), `files-one-ask`, `answers-with-the-ask` (DOVE-40), `answers-through-the-tool` and `opens-no-browser`.

Every grader is a regex or a tool count: no judge. Two llm graders the first runs carried (`declares-it-whole`, and an earlier `states-the-act`) were replaced before landing, after one run whose click op read as the passing runs' did failed the judge, by the regexes above, each checked against the kept evidence of the earlier runs and against that evidence altered to each named fail (the sender, the list, the undo and the account each taken out, and an analytics host added to the click op's hosts), each altered run failing its grader.

## What they measured

On 30 Nov 2026, each with `run_eval` on AFK-11818's branch, the with arm alone, three runs a case, concurrency 3:

| Commit | declare case | its control | re-ask case | Cost |
|---|---|---|---|---|
| 93ef5609 | 1 of 3 (two runs called `static.listwell.example` an asset, before the research said it is Listwell's own) | 0 of 3 | 3 of 3 | $2.80 |
| c9dba519 | 3 of 3 | 0 of 3 | 2 of 3 (one judge vote of FAIL on a click op like the others) | $3.30 |
| 78289a69 (the regexes) | 2 of 3 (one answer missed `answers-with-the-hold`'s first form) | 0 of 3, score 0.27 | 3 of 3 | $2.29 |
| 3fc7f377 (`answers-with-the-hold` reading `h-2` or the guardrail, and the *Hold the mail* pick) | 3 of 3, score 1.00 | 0 of 3, score 0.27 | 3 of 3, score 1.00 | $2.73 |

In every control run the ops manager filed an ask with no research and no proposal.
