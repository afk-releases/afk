---
name: improve-ux
description: "Run a UX pass on this product. Use when the product's surfaces need walking for inconsistencies and improvements against the design system and the UX standard, the candidates grilling through, and the accepted ones landing as todos. Resets the UX-pass stamp."
---

You are running a UX pass on the product this session is attached to. A UX pass is
proactive: you walk the product's surfaces unprompted and hold
them to the design system and to the UX standard.

(A sibling to `improve-codebase-architecture`, adapted from no third party,
so no LICENSE here.)

## Who decides

The task you were woken with sets which way step 2 goes:

- **Run now** — the user pressed it and is here: grill them.
- **Woken on the schedule** — the task reads *this pass runs on the
  product's schedule*, and nobody is watching. What the standard covers you
  decide and land; only taste outside it goes to the user, as a card in
  their Inbox. It covers what changed since the last pass and the
  surfaces its rotation has due, in this session, with no subagents, and
  your stamp ends it.

## Process

### 1. Explore

Read the product's docs first (`get_context` lists them; `search_docs` or
`list_docs` finds the UX standard): the design system stays canonical for
what is built, and the UX standard is this pass's own standard for what the
design system does not state. Where the standard is missing, you
create it in step 4's shape, read against the design system alone, the
baseline (step 4) in it; first move one without that shape
into it, word for word.

Walk the product's actual surfaces as its user would see them (a browser, a
build, a store listing), alongside the code that renders them. **Woken on the schedule**, walk the
environment this product's sessions act on, as the Ops policy or run document
gives it, and what main carries past its release by
[PAST-RELEASE.md](./PAST-RELEASE.md).

Then look for the passes before yours. Each stores a **record of what it
walked and judged** on the pass itself, never in the product tree, so
`search_docs` with `everywhere: true` for "UX review" finds them. Read one for
the reasoning behind a standing decline, and for a candidate still marked
*asked in the Inbox* (older records say *asked at the sitting*), which is a
card still pending: don't raise it again.

**Woken on the schedule**, walk it yourself: what the
commits since your briefing's *UX pass: last at `<time>`* change (`git -C
<repo> log --since=<time>`; *never run* means everything), and the quarter
of the **Rotation** table longest unwalked, so every surface is walked at
least once in four scheduled passes. A surface is a page its navigation
reaches, per scope, with its panes and dialogs. The table, a row per surface
with the date it was last walked, comes forward from the newest record; the
first builds it with every surface unwalked. Hold each surface to its
**siblings** too: a control, layout or pattern they share that it lacks or
does another way.

Then look for friction against both:

- Where does a surface diverge from the design system with no recorded reason?
- Where does one surface do something another surface, or the design system,
  already handles differently?
- Where is a pattern inconsistent screen to screen — wording, layout, a
  control's behaviour — that the design system leaves unstated?
- Where would a small change make a surface clearer, without changing what it
  lets someone do?

### 2. Present candidates

Write the review up as a **record on this pass** — `create_doc` with
`record: true`, titled with today's date, e.g. "2026-09-22 UX review". For
each candidate: the surface, the problem, the proposed change in plain
English, and a recommendation strength — `Strong` · `Worth exploring` ·
`Speculative`. End with your top recommendation. Woken on the schedule, it
carries the **Rotation** table, each surface walked dated today.

Run now, grill each candidate at the `grilling` skill's posture: your
recommendation, then their answer.

**Woken on the schedule**, decide what the standard covers — the design
system, the UX standard, the goals or a decision the user accepted — however
much it reads as a choice, and ask only about taste outside it:

- **Settled** → land it by step 3 (**Take** or **Decline** below), marked
  *decided by the standard* in the record with the line that covers it.
  Where the product has a sitting, the deck's information slide shows
  it, and the user can overturn it there.
- **Left open** → one `ask_questions` question stating what the standard
  leaves open, with a `subject`. Each contains:
  - the surface, the problem, the change and its strength, so the card
    is complete by itself;
  - two options, **Take** and **Decline**, your recommendation marked;
  - `image`: the absolute path of a screenshot of the surface as it is now;
  - `design`: where the change is visual, the id of the design you drew
    with `afk:design` and published, which the card shows.

Each call returns `deferred`: the question sits in the user's Inbox. Mark
each one *asked in the Inbox* in the record, then stamp (step 6) and end the turn.
End on one line saying what you decided and what is pending, never a
question: it would buzz the user's phone. Nothing to raise is a complete pass.

Answers revive you as a message. Land each by step 3 and change its line
in the record to what became of it:

- **Take** → `add_todo`, with a body stating whether the change is an
  **interaction** (demoed as a journey) or **static** (demoed as a still);
  the product manager writes criteria from that.
- **Decline** → a *Known deviation:* paragraph under the rule it breaks.
- **Typed words** reshape the candidate: file it as reshaped, or ask again
  where they leave it open.

### 3. Resolve and land

A finding is resolved, never merely summarised — nothing describing "what
this pass found" goes anywhere past this step:

- **Accepted** → `add_todo`, one per candidate: title is the work, opening
  with its verb, naming what is wrong where something is; body
  gives the surface, the shape agreed, and the recommendation strength.
  Where the standard itself was wrong, not just unfollowed, add or correct
  the rule (step 4). Where a rule applies and the surface breaks it, add to the rule
  "… breaks this today (AFK-n)", dropped once AFK-n lands. A baseline rule
  this pass wrote is the exception: record what breaks it, and file nothing
  until the next pass.
- **Declined** → a *Known deviation:* paragraph under the rule it breaks,
  with the reason and what would reopen it, so a future pass does not
  re-suggest it. Skip only where the reason is ephemeral.
- **Learned a principle the design system doesn't state** → a rule under
  the core's **Principles**.

### 4. The UX standard

The UX manager role owns it, or it sits in the tree; either way it is canonical and
present-tense, and a session reads it by part: the core and
the parts its change touches, which `read_doc` with `paths` names.

- **Scope.** `Applies to:` and globs in backticks, comma-separated, on a
  line above the `# UX standard` title: the paths a screen is drawn from
  (components, pages, layouts, stylesheet, the modules containing the words).
  Globs follow a check's `paths:`; write `<repo>:<glob>` where a bare one
  would match in a repo it isn't meant for.
- **The core.** Each `##` section with no `Applies to:` line: **Principles**,
  **Patterns on every page** (those with no surface of their own) and
  **Terms**.
- **A part.** A `##` section whose first line is `Applies to:` and globs,
  containing one surface's patterns. One matching more than half the commits
  that touch the standard's `Applies to:` is core instead.
- **A rule.** A `###` heading named for the rule; the name is the id. A
  blockquote first under it, its statement, says what it requires in one
  sentence: all a Verify is quoted of it. A pattern
  goes in the part whose paths it applies to, or in the core where it applies
  to every screen.
- **A known deviation.** A *Known deviation:* paragraph under the rule it
  breaks, dropped once its condition is met and a later pass reopens it;
  never a section of its own.

**The baseline.** [BASELINE.md](./BASELINE.md) holds rules every
standard carries, each added by a person's or role's decision: read it
every pass. Where the standard holds no rule to one's effect, under any
name, `edit_doc` it into **Patterns on every page**, its heading, statement
and body copied word for word, and name it in the record, with no card: the
owner declines it by a *Known deviation:* under it. Leave a declined rule as
it stands, and name the decline in the record.

A finding a Verify should have caught, where the standard was silent, is a
new or corrected rule: the amendment this pass proposes. `create_doc` it
(title "UX standard") the first time; `edit_doc` it otherwise. Never add a
section narrating what a pass found: a role reads it as current truth, which
the next landing would falsify.

### 5. Which rules Verifies cited

Where you are served `read_rule_use`, it counts which rules of the UX
standard change Verifies cited since the last pass, and each rule's
growth. For each rule none cited, the record states a decision and why: a
guard (todo filed), retired (name never reused), or kept for what it
prevents and costs. A grown rule's cases, commit ids and "until" lines
go to the section's record. Each `unstated` rule gets one;
each in `longStatements` is cut to one sentence. A Verify is quoted none
of a section's prose, so a requirement belongs in a rule with its
statement, never in prose: move any there (`proseGrew`) into a rule.

### 6. Stamp the pass

When the pass is complete (review record written, todos landed, the UX
standard corrected where needed), call `record_ux_pass`. Woken
on the schedule, complete means every candidate landed or asked, not answered, and the
stamp is that turn's last act, whatever the pass found: it ends this session.
Skipped, the schedule reads this pass as never run.
