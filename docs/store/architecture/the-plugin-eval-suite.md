<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The plugin eval suite" (14082def-c7bc-4283-aad2-8c9310a7dcee); change it there. -->

# The plugin eval suite

The afk plugin ships an eval suite under `plugin/afk/evals/`, run with `npm run eval`. It measures whether a `do-todo` session follows the doctrine it was handed, on fixtures, in a sandbox — the counterpart to grading real sessions, which is a different piece of work.

The rest of the account is in eleven parts in `architecture/plugin-eval-suite`. The first nine are the headings this document held until 5 Nov 2026, each moved there word for word (AFK-4097). *Above* and *below* in a part refer to the order of this list.

1. [What it is and the cases it runs](plugin-eval-suite/the-plugin-eval-suite-what-it-is-and-the-cases-it-runs.md): what the suite is, and the `do-todo-*` cases one by one, with what each grades and the scores of its pilots and sweeps. Its second part, [the role, exploration and Verify cases](plugin-eval-suite/the-plugin-eval-suite-the-role-exploration-and-verify-cases.md), takes the origin, product manager, ops manager, exploration, Verify and unmanaged-product cases the same way, its third, [the UX-pass cases](plugin-eval-suite/the-plugin-eval-suite-the-ux-pass-cases.md), the cases that run a UX pass, and its fourth, [the declared-platforms cases](plugin-eval-suite/the-plugin-eval-suite-the-declared-platforms-cases.md), the ops manager's cases on a platform no click op reaches, and its fifth, [the kick-off close case](plugin-eval-suite/the-plugin-eval-suite-the-kick-off-close-case.md), the product manager's close of a first kick-off and its control on main's sitting rules.
2. [Why it is generated](plugin-eval-suite/the-plugin-eval-suite-why-it-is-generated.md): the real briefing, stand-ins for the harness tools, `npm run eval:gen` and its staleness guard, the lander's `copies` check, and which product a case stands for.
3. [Fixtures must be clean](plugin-eval-suite/the-plugin-eval-suite-fixtures-must-be-clean.md): one planted defect per fixture, Dovetail's *How a change is verified*, and how the fixture exploration, epic and refs are seeded.
4. [What it cannot reach](plugin-eval-suite/the-plugin-eval-suite-what-it-cannot-reach.md): what no case can test.
5. [How a grader sees a run](plugin-eval-suite/the-plugin-eval-suite-how-a-grader-sees-a-run.md): five facts about how the runner grades, worth knowing before writing a grader.
6. [Running it](plugin-eval-suite/the-plugin-eval-suite-running-it.md): the commands, which account a run draws on, a run in a cell pod, the eval pod in a cell (`run_eval`: where it runs, what text it scores, room, what is not adopted), the wrapper and its spend row, what runs cost, kept sandboxes and the ceiling.
7. [What the pilot measured](plugin-eval-suite/the-plugin-eval-suite-what-the-pilot-measured.md): the pilots of 16 and 17 Sep 2026, and the first runs of `do-todo-loose-end` in an eval pod, on 5 Nov 2026.
8. [What the first full sweep measured](plugin-eval-suite/the-plugin-eval-suite-what-the-first-full-sweep-measured.md): 19 Sep 2026, case by case, and the two graders AFK-325 repaired.
9. [A precondition worth knowing about](plugin-eval-suite/the-plugin-eval-suite-a-precondition-worth-knowing-about.md): on a Mac, symbolic links under `~/.docker` and a named Claude token.
10. [What the change-cost guidance sweeps measured](plugin-eval-suite/the-plugin-eval-suite-what-the-change-cost-guidance-sweeps-measured.md): AFK-3335's two with-plugin sweeps of 6 Nov 2026, with and without the Test shape and Dependency direction guidance, case by case against Decided 11.
11. [What the Code health Verify sweeps measured](plugin-eval-suite/the-plugin-eval-suite-what-the-code-health-verify-sweeps-measured.md): AFK-10367's sweeps of 26 Nov 2026, four Verify cases with and without the Code health section and the reading, and every call's commit, arguments, cost and memory peak.

A new fact or score goes into the part it belongs to, not this index.
