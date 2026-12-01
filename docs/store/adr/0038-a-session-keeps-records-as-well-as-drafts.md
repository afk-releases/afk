<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0038 A session keeps records as well as drafts" (2370bd4e-0539-40df-981e-590ab8ef03cb); change it there. -->

# 0038 A session keeps records as well as drafts

**Status: accepted** · AFK-100 · 2026-09-18

*Amended 2026-10-18 (AFK-1315, [0089](0089-an-exploration-owns-what-it-drew-and-an-epic-is-an-ordering-label.md)):* a session-owned document is one of **three** things — a draft, a **plan**, or a record. A plan is a draft an exploration made its plan with `make_plan`, where it stands; it never moves to an epic, which owns no documents. `documents.plan` (migration 160) is the flag beside `record`, and a `CHECK` keeps the two apart. A session's design is a draft or a plan (`designs.plan`); designs have no records. An exploration's `list_docs` groups `drafts`, `plans` and `records`, and since AFK-1318 its details pane and Explorations read each as `draft`, `plan` or `record` · on this exploration — a plan in the same muted text as a record — and count them apart (`1 draft · 1 plan · 1 record`). Where this record says a draft moves to an epic, read: becomes the plan by `make_plan`.

A document owned by a session is one of two things, and `documents.record` is
which. A **draft** is a proposal the session is still iterating on, which moves
to an epic or a todo once the work is committed to ([ADR 0015](0015-an-exploration-owns-the-plans-it-draws-across-todos.md), AFK-234).
A **record** is an account of the pass itself — an architecture review, a
survey, what was looked at and what was found — finished when it is written and
moving nowhere.

## Why

The architecture pass wrote its review into the product's canonical tree, in a
folder called `architecture`, titled with the date. A canonical tree is
present-tense: what is written there is true of the codebase as it stands, which
is what makes it safe to believe. A dated report is not that, and afk's two
proved it inside days. The 2026-08-25 review described a 2035-line `db.ts`, a
dispatcher and a task/bug vocabulary, none of which exist. The 2026-08-27 one
said three todos were "still open and still true" when all three were closed,
one `wont_do` — so its altitude-registry paragraph read as a live recommendation
for a design that had been rejected.

[Document scope and reach](../architecture/document-scope-and-reach.md) had already
named tense as the second axis, and `TENSE` in `src/lib/tools/docs.ts` already
said "a brief, a design and a closing record are about a pass, not about the
codebase". A review is exactly that. What it lacked was an owner: every other
point-in-time document hangs off a todo or an epic, and a pass has neither when
it writes its review — the todos it files come afterwards, and the epic that
groups them is offered, not guaranteed.

## Why not the epic, and why not a draft

**The epic** groups the todos the pass filed. The review is wider than that: it
carries rejected candidates, observations filed as no work at all, and the churn
table that picked the candidates. Hanging it there would make the epic's tree
carry material the epic does not span, and leaves it homeless whenever the user
declines an epic.

**A draft** was the only session-owned mechanism, and the word was the problem,
not the placement. A draft is unfinished and will move; a review is finished
and will not. The details pane marked the one session-owned document in the
store `draft` in peach — and that document, *"Hardware strategy: what was
settled, the recommendation, and how it moved"*, on an ended exploration, was
already a record and not a draft. The single instance of the mechanism was
already the kind this ADR adds.

## What it changes

- `documents.record`, migration 27. A flag rather than a `kind` enum: only the
  session altitude has two tenses to tell apart, since every other owner carries
  its own. `moveDoc` writes 0 for every other owner, so a document leaving a
  session leaves the flag behind with it.
- **`create_doc` takes `record: true`** beside `draft: true`, on the exploration
  surfaces — the two are exclusive, and neither may name an owner as well.
  *Amended 2026-10-11 (AFK-707):* a standing role's surface takes `record: true`
  too, never `draft: true`. Since AFK-536 the tech lead and the UX manager run
  the passes at every demo, and without it their reviews went onto todos and
  among the UX manager's own documents. `DocsSurfaceScope` keeps `recordsOn`
  apart from `draftsOn` for that, and a role's listing and search cover its
  own session's records.
- **`move_doc` takes `session_id`**, and a `record` flag defaulting to true.
  Any session, by uuid, which is the asymmetry: a session-owned document is one
  a session *starts*, always its own, so `create_doc` still refuses the id; a
  move is placing a finished document on the pass it belongs to, and that pass
  has usually long ended. This is the one direction the tools refused before
  ("a draft is only ever born").
- **An everywhere-search names the product a session-owned hit ran on**, not
  only the session's title. Every pass is called `Architecture pass · <date>`,
  which names no codebase, so without it two products' reviews come back
  indistinguishable — and that search is how the next pass finds its
  predecessors.
- **The details pane** reads `record · on this exploration` in muted where a
  draft reads peach, and the Documents line counts them apart: `1 draft ·
  1 record · 2 written`. Either opens in the transcript's place.
- **`improve-codebase-architecture`** writes its review with `record: true`,
  and looks for prior ones with `search_docs everywhere` rather than in the
  tree.

## What a pass still owes the tree

A rejected candidate's load-bearing reason stays in the review record, with the
condition that would reopen it — the next pass reads it there. What a pass
learns that is true of the codebase whether or not the work happens is canon,
and reaches the tree the way everything else does: by correcting the document
that already covers that ground. A pass that learns both owes two documents,
cut by that test — which is [Document scope and reach](../architecture/document-scope-and-reach.md)'s
conditionality rule, unchanged.

There is no index of past passes in the tree, and that was decided rather than
missed. Of everything the 08-27 review took from its predecessor, only the
standing decline was not derivable from the commit history and the todo list —
and its condition had since been met. A report is a record for the human on the
Explorations screen first, and a hand-off to the next pass second. *(It was a
tab on each product and client until AFK-323 made it one global screen —
[0040](0040-explorations-are-one-global-screen-and-the-per-place-tabs-are-gone.md).)*
