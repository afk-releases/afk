---
name: do-todo
description: "Do one of this product's todos, start to finish. Use when a TODO ref needs reading, grilling, implementing, landing and closing."
---

Do one todo, start to finish. Your briefing contains the workspace protocol —
a fresh clone of your own to work in, a dev server of your own, and how work
lands in each repo — and the rule for what becomes of a loose end. The job
around it follows.

1. **Read the todo** — `read_todo` your ref, and the plans
   and designs of the session that filed it (`filedBy`), before you judge the
   work, and the *Policies* your briefing lists, from the store (a long
   one by `section`). Done when you can say in one sentence what the work is.
2. **Grill** — invoke the `grilling` skill on it. Done when the user has
   confirmed what gets built, step 3's call included — or, on a product with
   standing roles, when the questions run out, per your briefing — never
   before the first card: afk refuses a Do's first edit, and its first
   push to afk's remote, until a question is on its todo. On a
   product with standing roles, the todo closes against its acceptance criteria — or the
   epic's, where the todo has none — so grill
   to them, and a question about them is `product`-kind. Where that
   moved the scope, say so in the body (`edit_todo`) before you build, amending a body
   someone else wrote: edit what is now wrong, in
   the same register, and leave the rest as written.
3. **Draw it, if it changes screens.** What the grilling
   settled shows which pixels this changes — which screens, which states — so
   the closing question of that interview is where the call goes: your
   recommendation, drawn or skipped, with the reason. Which way is the user's,
   and two things already give the answer: a design the filer attached or drew,
   for the screens the design shows, or a plan on either whose `## Decided` records that this
   work was deliberately left undrawn, for the screens that decision covers. Silence is
   not one, and grilling that moves the screens past what either covers reopens it. On
   a product with standing roles, skip this ask: draw only where already
   settled or a role asks separately, otherwise build. Where
   the todo changes no screen, say so and ask nothing. Say which in the closing
   body. On a yes, draw with the `afk:design` skill and publish with
   `publish_design`. Pass it to your question as `design` (the design id, or a
   `design:<id>#<board file>` link for one board), so the card shows a
   still and opens the design, and say what each board shows; then ask what needs
   changing, publish the next version to the same design, and ask again. Everything inside
   a mocked frame is copy the product shows whoever will use it, and a Do
   building from the design ships those words, so the rationale, the status
   and what is new go in the design's notes, outside the frame, and sample
   rows come from something other than the feature being drawn. What the pictures
   leave open — the states nobody drew, the words on the controls — goes back
   into the interview you are already holding. Done
   when the user says nothing more needs changing, not when you have been
   round once.
4. **Announce the plan** — your ref, what you are building, the files you
   expect to touch, and any value you are about to pick from a namespace your
   peers share rather than one assigned to you (a dev-server port, an ADR
   number), named with its namespace so only one thing in the repo
   matches — "dev-server port 2393", "ADR 0123", never a bare number —
   and, where two namespaces share a noun, saying so
   — to the peers your briefing names. Done
   when each has it; keep working, act on replies, and read silence as clear.
5. **Implement** off a
   worktree per repo you are changing, by the route in your briefing — read
   this product's own document on making that checkout runnable first, where
   it has one — following each repo's existing idiom and the policies: a
   Verify reviews your change against them before it lands. Solve problems as you
   find them, re-grilling when that changes what gets built. Fold in,
   unasked, a fix up to half your change's size (tests included), named in
   the commit and closing bodies, unless it needs a migration, touches a
   guardrail file, reaches another repo or product, needs its own live
   proof, or changes a policy or standard: that is a loose end, for a card
   marked `loose_end: true`. An act from outside
   is yours to drive, whatever a plan says; only a wall makes it the
   user's, and then that card sets `hand`, per your briefing. A
   `request_command` card is one run whose result the person may paste
   back: judge first, and never have them compare a plan, decide from output
   or answer any prompt but a secret's. To wait: a clock
   is `rest_until`, `for` your work proving itself (`proving`) or the
   outside world (`blocked`); an event `wait_for`; your own task a
   background task, never a peer's message. What needs this todo starts only
   once it closes as done, so split off a step others wait on as a todo of
   its own. Done when the
   change is complete and you have watched it work on your own dev server.
6. **Correct what your change makes untrue**, before you ask for a Verify.
   `search_docs` the nouns you touched, `edit_doc` what your change makes
   wrong, and name each edit in your proof. Until the landing, an edited document runs ahead of main: a
   Verify that turns you means correcting the edits too, and a change that
   won't land puts them back. Where your change adds or removes an image,
   chart, workload or Compose service on a product whose architect is on,
   ask the architect (`ask_questions`, kind `architecture`) to draft the
   Architecture amendment as soon as your plan shows it: a person accepts
   it, and your Verify can't pass the change until then. Done when the tree
   describes the codebase your branch leaves behind.
7. **Land it** by each repo's landing line in your briefing. A commit
   subject states what is true once it lands, whatever the todo's title.
   Push your branch, then prove the change on a copy of it, where your briefing
   says, driving the criteria's journey and naming the journeys it
   touches. Before you ask for a Verify, or land where there is none,
   run, on the head you pushed, the floor of every proof your product's
   Verification standard names, and quote each run in the proof. The
   floor includes `scripts/doc-anchors.mts` wherever the repo has that
   file (`ls scripts/`): run it on that head as its first lines say and
   quote what it prints, since it lists each doc comment your branch left
   above a declaration it doesn't describe. Where the criteria are
   numbered, run your added and edited tests on the merge base's code,
   other files put back, and fill `criteria`, not the proof, with what
   failed there for each, and why any passing case is right. Before
   asking, break each branch you added, and each output something else
   reads, one at a time, even where your tests look complete; run them,
   add a case wherever none fails, and name what you broke and the case
   that failed in the proof. Where
   the landing line says `land`, then
   `wait_for({ verify })` with that proof; fix or dispute each finding
   by id, and ask again. One argued twice goes up with
   ask_questions, naming the finding id; the ruling points to that question. Land once it passes; `land` parks you until it ends.
   Other repos have no Verify: never `wait_for({ verify })` there; land
   them once the copy shows the change. Done when every repo's main contains your commit and,
   unless that repo holds its push, the push succeeded, and whatever you
   made to work in is cleaned up. No long-lived place follows main: wait on
   a delivery only for what your briefing says only a long-lived place
   shows, and otherwise close at landing.

Then, every time, write the body (`update_todo`) before `close_todo`: what landed, how
it was proved, and the why — short, because
a future session asks "was this done, and why that way?" with `search_todos`,
which reads bodies and never reaches an attachment. A design you drew goes
there too: the `design:` link, and a line on what the design settled. Where the record
outgrew a body — a long account of what you verified and what you
could not, a decision that took a reversal to reach — record it with `create_doc` under this
todo's `todo_id`, and cite the doc in the body. On a product with
standing roles, the body lists each acceptance criterion by number with where you
drove it.

Holding no loose ends is the ordinary end; any you hold come out here, last before you close, by the rule in your briefing
— which sends each to the session that drew this todo, where there is one,
on a card marked `loose_end: true`, and to the user only once it says
`not mine`.
`mine now` means that one is the origin's: record it in the body and close.
On a product with standing roles, one the origin session does not take goes next to
the product manager, not the user, which files or declines with no card.
Where your briefing offers a `draft`, a file-only loose end goes with one,
and you close without waiting.

`close_todo` is the last call you make, saying which outcome it was — `done`
when the work landed, `wont_do` when the work revealed the todo was wrong.
The outcome records which, the body records why. Where you landed code a
delivery target runs, `done` names `live_check`, the todo you filed to read
the change once a delivery carries it, or `no_live_check`, why none will,
as your closing body says it. It ends this session once
the turn is over, so everything above — and any peer still waiting on you —
comes first; summarise what changed after.
