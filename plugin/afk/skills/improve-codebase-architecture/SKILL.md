---
name: improve-codebase-architecture
description: "Run a codebase pass on this product. Use when the codebase needs scanning for deepening opportunities, the candidates grilling through with the user, and the accepted ones landing as todos. Resets the staleness meter."
---

You are running a codebase pass on the product this session is attached
to. Most of what lands here lands without review — fast direct edits into
main — and this pass is the counterweight: the mechanism that stops the
stream of sessions compacting into a ball of mud. The platform shows
commits-since-last-pass as a meter; completing this pass resets it.

(afk-adapted from mattpocock's skill of the same name — MIT, LICENSE sits in
this directory.)

The aim is **deepening opportunities** — refactors that turn shallow modules
into deep ones, for testability and AI-navigability. Use the `codebase-design`
vocabulary if the `domain-modeling` skill's `CONTEXT` doc exists: **module**,
**interface**, **depth**, **seam**, **adapter**, **leverage**, **locality**;
apply the deletion test ("would deleting this concentrate complexity, or just
move it?").

## Who decides

Read the task you were woken with before anything else: it sets which way
steps 2 and 3 go.

- **Run now, attended** — a person pressed it and is in this conversation.
  Present the candidates and grill them with that person, as written below.
- **Woken on the schedule** — the task reads *this pass runs on the
  product's schedule*, and nobody is watching. Nobody is here to grill and
  nothing is asked: you decide each candidate alone. It covers only what
  changed since the last pass, in this session, with no subagents, and your
  stamp ends it. Steps 1 to 3 show where this differs.

An unmanaged product? Read [UNMANAGED.md](./UNMANAGED.md) first.

## Process

### 1. Explore

Scope before you scan — YAGNI. Deepening pays off where change keeps
happening, so walk each repo's commit history (`git -C <repo> log --oneline`;
`get_context` lists them) for hot spots and let those paths pull your
attention first. The seams *between* repos are in scope too — a pass looks at
the whole product, not one layer of it. If the user named a
direction, take it and skip the inference.

**Woken on the schedule**, walk only each repo's commits since the briefing
line *Codebase pass: last at commit `<sha>`* for that repo (`git -C <repo> log
<sha>..HEAD`, and their diffs), and the seams those changes touch; *never
run* means the whole repo. Little change is a short pass. A scheduled pass
has no `Agent` tool: read it yourself.

Read the product's docs first (`get_context` lists them; `read_doc` reads
them) — a `CONTEXT` glossary and the canonical architecture docs list the
seams and record decisions this pass should not re-litigate.

Then look for the passes before yours. Their reviews are **not** in the tree:
each one is a record stored on the pass that wrote it, so
`search_docs` with `everywhere: true` for "codebase review", and again for
"architecture review" (their title before the rename), is what finds
them, and each hit shows which product the session ran on. Read them for
standing declines — a candidate rejected with a load-bearing reason, and the
condition that would reopen it — and treat everything else in them as evidence
of its own date. **Woken on the schedule**, never refile a standing decline
unless a commit you walk meets its reopen condition (name it in the record),
nor an open todo (`search_todos` first). The commit history and the
todo list, which are current, show what landed since; a report does not.

Then explore the code organically and note friction:

- Where does understanding one concept require bouncing between many small files?
- Where are modules shallow — interface nearly as complex as the implementation?
- Which parts are untested, or untestable through their current interface?
- Where do tightly-coupled modules leak across their seams?
- **Where is change expensive?** A slow fresh clone, slow landings and
  tests, changes that reach far, and files too long to read in one go.
  [EXPENSIVE.md](./EXPENSIVE.md) has the five looks and what each adds to
  the record; read it now.

### 2. Present candidates

Write the review up as a **record on this pass** — `create_doc` with
`record: true`, titled with today's date, e.g. "2026-08-25 codebase
review". Not a product doc: a product's tree is canonical, meaning what is
written there is true of the codebase as it stands, and the first thing that lands
after a dated report makes it false. A record stays on the pass, shows in
the details pane, and is what the next pass's everywhere-search
finds. For each candidate: the files involved, the problem (the friction it causes), the
proposed change in plain English, the expected payoff, and a recommendation
strength — `Strong` · `Worth exploring` · `Speculative`. End with your top
recommendation. A mermaid diagram is worth adding only when the relationship
is genuinely graph-shaped.

Then present the candidates to the user compactly and ask which to take.

**Woken on the schedule**, there is no one to present to. Skip
straight to step 3 and decide each candidate yourself.

### 3. Grill and land

For each candidate the user engages with, run the `grilling` skill's posture
at small scale — surface the decision, give your recommendation, take their
answer. Then land the outcome:

- **Accepted** → `add_todo`, one per candidate: title is the work, opening
  with its verb, naming what is wrong where something is; body
  gives the files, the shape agreed, and the recommendation strength. A
  todo in no item is upkeep, which the Delivery lead orders; an epic or a
  milestone is placed on Plan.
- **Rejected with a load-bearing reason** → write it into the review record,
  with the condition that would reopen it, so a future pass doesn't re-suggest
  it until that condition holds. Skip ephemeral reasons.
- **Learned something true of the codebase whether or not the work happens** →
  that is canon, and it goes in the tree: correct the document that already
  covers that ground with `edit_doc`. A pass that learns both writes two
  documents, split by that test.
- Vocabulary sharpened along the way goes to the `CONTEXT` doc via the
  `domain-modeling` skill.

**Woken on the schedule**, you are the one who decides, so
your call replaces the grilling:

- **What you would recommend** → `add_todo`, one per candidate, with a body
  giving the files, the shape, the strength and why — the product manager
  readies the todo from that body alone, so it must be complete without you.
  There is no strength threshold: file what you would have urged the user to
  take had they been here.
- **Everything else** → declined into the review record, each with the
  condition that would reopen it.
- **Nothing worth doing** → a pass that finds nothing is a complete pass.
  Write a short record saying what you walked and that nothing merited a
  todo, and stamp.

Ask nothing — no `ask_questions` card for a candidate. A finding that only
the user can settle is not a candidate here: decline it into the record with
what would reopen it.

The todos are this pass's entire output; `/do-todo` sessions are the delivery
mechanism, and the code is theirs to change.

### 4. Documents

Where you are served `lint_docs`, keep the tree sound: [DOCUMENTS.md](./DOCUMENTS.md)
says what to fix and how, and the record names each document you changed.

### 5. The Verification standard

Every Verify reads a change against the Verification standard before it
lands: what a change here is held to and what proves it. Where a finding
recurs, or a Verify should have caught it and the standard is silent,
propose the rule with its evidence, written into the standard
(`edit_doc`). Where there is none, say so in the record: the tech lead
drafts it. Never narrate a pass there.

### 6. Which rules Verifies cited

Where you are served `read_rule_use`, it counts which rules of the
Verification standard change Verifies cited since the last pass, and each
rule's growth. For each rule none cited, the record states a decision and
why: a guard (todo filed), retired (number never reused), or kept for what
it prevents and costs. A grown rule's dated cases, commit ids and "until"
lines go to the record its section links. Each `unstated` rule gets its
statement, a blockquote first under its heading saying in one sentence
what the rule requires: all a Verify is quoted of it. Each statement in
`longStatements` is trimmed to one sentence, the rest moved into the
rule's body. A Verify is quoted none of a section's prose, so a
requirement belongs in a rule with its statement, never in prose: move
any found there (`proseGrew` shows where prose grew) into a rule.

### 7. Stamp the meter

When the pass is complete (doc written, todos landed), call
`record_architecture_pass` — as your last act. Woken on the schedule, the
stamp ends this session, so stamp whatever the pass found, nothing
included, and end the turn after it. It stamps every repo at its
current HEAD in one act and resets the staleness meter — skipping it means
every future session gets nagged about a pass that already happened.
