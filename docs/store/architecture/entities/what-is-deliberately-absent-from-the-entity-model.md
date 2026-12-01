<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "What is deliberately absent from the entity model" (66330b0a-00bd-46f9-932a-8c8b117c7c42); change it there. -->

# What is deliberately absent from the entity model

## What is deliberately absent

The part of the model that code cannot state, because code cannot say what it
does not contain. All of this existed once and was removed on purpose:

- **No board — and Activity is not one.** A todo is `open` or `closed`, and a
  closed one carries an outcome saying which — delivered, or decided against.
  There are still no columns and no statuses between those two.

  AFK-85 narrowed this absence rather than reversing it. The mark above says a
  human has this todo moving, and says nothing about the work's condition;
  Activity's six columns (since AFK-1747) are **derived** from who a todo waits on, and are
  never stored on it, so there is still nothing between open and closed for a
  card to sit in. The product's ranked master list remains the board, and that
  word does not move: Activity is the other surface.

  AFK-119 narrowed it again, letting a `do` session record its own stage on
  its **session** row ([ADR 0007](../../adr/0007-do-is-on-the-board-and-places-its-own-card.md)).
  That is undone: since AFK-573 the stage picks no column, and AFK-574 retired
  `set_stage` and stopped writing the stage columns, which stay on `sessions`
  only because migrations go forward.
- **No dispatcher, and nothing that claims.** Nothing is pulled, and nothing
  starts but on a press: no pool of unstarted work, no selection, no queue. The
  line had a supervisor that started each pass after the one before it, under a
  concurrency ceiling, and all of it went with the line
  ([ADR 0014](../../adr/0014-the-line-is-retired-and-start-runs-do.md)). A Do moves its own
  card, and a card nobody is working sits parked until somebody presses Start.

  AFK-241 narrowed this once. An epic a human started was swept, and its startable
  members started as their needs were met, under a cap on live Do sessions
  (AFK-256 retired the epic's half in favour of the Ready mark below). That
  was still a press, one per epic. It creates no queue, no waiting state and no
  claim: the sweep reads todo state and the live map, never retries a parked
  member, and never refuses or delays a hand Start
  ([ADR 0028](../../adr/0028-a-running-epic-is-advanced-by-a-sweep-over-todo-state-up-to-a-cap-on-live-do-sessions.md)).

  AFK-253 narrowed it further, and in doing so it made a queue: a todo a
  human marked **Ready** was swept the same way
  ([ADR 0029](../../adr/0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md)). AFK-1184 replaced
  the mark with each product's order, placed by hand as Roadmap rows
  ([ADR 0084](../../adr/0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md)). The order stores
  only what a person did to a row; everything else is derived at read. There
  is still no waiting state and no claim, and nothing retries a parked card,
  and a person's stop holds a todo out until they start it. The one retry is
  a start that never came up (AFK-548), which goes back where the order had
  it on a backoff.
- **One edge between todos, and no blocked.** Until AFK-170 a todo could not
  need another at all. It now can, through exactly one kind of edge — see **The
  needs between todos**, above — and that narrowed this absence rather than
  removing it: there is no status for a todo whose need is unmet (it is open,
  in its place), no second kind of edge, and nothing that acts when a need
  lands. Within a Roadmap row, filing time is the whole of the ordering,
  oldest first ([ADR 0101](../../adr/0101-a-todos-place-is-when-it-was-filed-and-rank-retires.md))
  ([ADR 0019](../../adr/0019-a-todo-can-need-another-and-start-is-held-back-until-it-is-done.md)).
- **No sub-todos.** Flat at product scale; a hierarchy is what the demoted
  board was. An epic does not reverse this. It groups todos, but it closes
  nothing, chains no context, has no filing place, and no session works it
  (its pane readies its members, [ADR 0029](../../adr/0029-a-ready-mark-on-todos-queues-them-for-the-sweep.md))
  ([ADR 0025](../../adr/0025-epics-group-todos-and-take-a-ref-from-the-shared-counter.md)).
- **No per-todo model, and no per-todo effort.** The defaults above stop at
  the job, both of them. Whether a single todo ever needs to name its own is a
  question to answer after living with per-job values, and nothing is
  half-built for it. Inferring effort from the todo the way `todo-kind.ts`
  infers a kind was considered and refused with the same reasoning: a kind is
  a fact about the todo, where effort is a preference about what to spend.
- **No model on a session row.** What a session ran on is answerable from its
  transcript and is not a queryable field; the column was considered and
  rejected ([ADR 0006](../../adr/0006-a-sessions-model-is-resolved-from-its-job-not-recorded-on-the-session.md)).
- **No PR state on a todo.** No session holds a pull request: a repo
  lands direct (AFK-742), or, where its client sets the mode, through a
  pull request afk's server opens and records on the landing's row
  (AFK-10411, [ADR 0059's part](../../adr/0059/a-repo-that-lands-through-pull-requests-on-the-clients-github.md)).
- **No deleting a repo.** A repo is retired by archiving it (AFK-147), which
  keeps the row and the checkout. Removing one was refused twice for the same
  reason: it is `rm -rf` plus a row, and a button for it would be a footgun,
  while everything a retired repo should stop doing — being briefed, being
  run, being counted — archiving already stops. A repo registered by mistake
  is archived like any other.
- **No composite run, and no second URL on one.** A run is one command with
  zero or one URL. "One run with several components" was refused because it
  invents a lifecycle and buys nothing — you genuinely want to bounce the API
  without rebuilding the iOS app.
- **No product-wide asset pool, and no content addressing.** An asset belongs
  to the prose that points at it; two todos pasting the same screenshot are
  two facts, and one of them deleting it must not blank the other.
- **No initiatives, features, tasks, bugs, decisions or prototypes.** The
  demotion of 2026-08-25 also took an epic table. Epics came back in AFK-205
  in a different shape, as a group of todos rather than a level of a
  hierarchy (see **The epic a todo is in**). The rest went in the demotion
  of 2026-08-25 (see the
  Demotion record); the prototype
  went in the pivot to products on 2026-08-29, which `scripts/pivot-to-products.ts`
  records. Their tables are gone, not deprecated — this code cannot read a
  database that still has them.
