<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0015 An exploration owns the plans it draws across todos" (64842c4a-fb7c-4b4c-809b-1f79c1917a2b); change it there. -->

# 0015 An exploration owns the plans it draws across todos

Status: superseded by [0025](0025-epics-group-todos-and-take-a-ref-from-the-shared-counter.md) (AFK-206): an epic owns the plan drawn across its todos, on `documents.epic_id`, and `session_id` is a retired owner nothing writes. **Its idea is taken up again by [0089](0089-an-exploration-owns-what-it-drew-and-an-epic-is-an-ordering-label.md) (AFK-1315, 18 Oct 2026):** an exploration owns the plans and designs it draws, as plans on `documents.session_id` made with `make_plan`, and an epic owns none. AFK-234 brought the owner back for an exploration's *drafts* alone, asked for with the boolean `draft: true` on its own surface; this record rejected that boolean below, and see 0025's note for why it was chosen then.

A document has a fourth owner: an **exploration**, a product's or a client's session (AFK-148). `documents.session_id` sits beside `product_id`, `client_id` and `todo_id`, and the exactly-one `CHECK` covers all four (AFK-156).

## Why

The docs rule said a proposal "lives on its todo until then", which presumed one todo per proposal. A design that decomposes into seven todos across four repos has none until it is agreed, so explorations borrowed one: one client product's cutover plan hung on an existing phase todo, and another's tap-to-pay design on a todo filed only to hold it. An umbrella is a todo Start cannot run Do on, and sub-todos and epics were refused on purpose. The exploration was already the container for what it drew — its filed todos are its yield — in everything but documents.

`PRODUCT_DOCS_RULE` and `TENSE` now say a proposal lives on its todo, *or on the exploration that drew it*.

## What was decided

- **Explorations only.** `session_id` naming a todo's session is refused, pointing at `todo_id`: a Do session's canvas still attaches to its todo.
- **No default flip.** On an exploration's surface a `create_doc` naming nobody lands in the product's or client's tree, because quick explorations writing canon are the common case. The rule routes proposals; the tool does not guess. The surface states the session's own id on `session_id`, so naming itself costs nothing.
- **Its own listing includes them.** `list_docs` returns `{ exploration, product }` / `{ exploration, client }` and `search_docs` covers both — the todo surface's shape.
- **They are shown as yield.** The Explorations row names each document after the refs, three before a count, and opens one in the transcript's place (`?session=&doc=`); Activity's exploration detail expands them in place and counts them in its yield. A `doc:` link resolves through `/sessions/<id>`, a redirect to the session's page — there is still no session page.
- **Ownership, not attribution.** A document an exploration wrote into a tree or onto a todo is not credited to it.

## Rejected

- **A table rebuild for the `CHECK`.** SQLite cannot alter a `CHECK`, and the usual rebuild's `DROP TABLE documents` fires `assets.doc_id`'s cascade, deleting every document's pictures; foreign keys cannot be switched off inside the transaction each migration runs in. Migration 8 adds the column in place and rewrites the `CHECK` text in `sqlite_schema` under `writable_schema`, which leaves rowids, FTS triggers and indexes untouched. It refuses a `CHECK` it does not recognise.
- **Keeping an ended exploration on Activity while its plan's todos are open.** [0013](0013-explorations-are-on-activity-and-leave-it-at-read.md)'s day holds; the Explorations tab lists ended explorations with their yield, documents included. *Reversed by [0020](0020-an-ended-exploration-stays-on-activity-while-its-yield-is-open.md) (AFK-176): an ended exploration now stays in Explore while any todo it filed is open.* *(And the tab named here is gone: that list is the global `/explorations` screen — [0040](0040-explorations-are-one-global-screen-and-the-per-place-tabs-are-gone.md), AFK-323.)*
- **A `"this"` sentinel or a boolean for naming oneself.** The field is always an id, the same on every surface, the HTTP one included.

## Consequences

- A session on a product now gets the exploration surface (`explorationDocsTools`), replacing the single-owner product surface; an in-app client session gets its client counterpart.
- `ON DELETE CASCADE` from `sessions` matches the other owners. Nothing deletes a session today; anything that ever does takes its plans with it.
