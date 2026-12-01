<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0089 An exploration owns what it drew, and an epic is an ordering label" (438af780-37ce-45e0-9cca-16f7fe5d2432); change it there. -->

# 0089 An exploration owns what it drew, and an epic is an ordering label

**Status: accepted** · AFK-1315 (P1 of AFK-1294's plan, epic AFK-1314) · 2026-10-18

Supersedes [0025](0025-epics-group-todos-and-take-a-ref-from-the-shared-counter.md)'s *Documents on epics* and the notes that kept a plan there, and takes up the idea [0015](0015-an-exploration-owns-the-plans-it-draws-across-todos.md) began with: an exploration owns the plans it draws across todos. Amends [0038](0038-a-session-keeps-records-as-well-as-drafts.md): a session's own document is a draft, a plan or a record.

## Why

Since the Roadmap (AFK-1179) an epic is what you order, and what it delivers grows past the todos its creator first filed. On 18 Oct 2026, 284 of 814 members had been filed by a session other than the epic's creator. But new work avoided other sessions' epics: of 483 todos explorations filed in 21 days, 78 named another session's epic in their own body and only 12 joined it. Only 5 of the 64 documents on epics were written by anyone but the epic's creator.

The cause was in the Do's briefing. `epicClause` told every member's Do to work inside what the epic's body and documents settled, so joining someone else's epic bound a todo to a plan that never mentioned it. afk had already moved the epic's other jobs onto the session that filed the work: questions ([0022](0022-a-dos-questions-go-to-the-session-that-filed-its-todo-first.md), 0035) and reviews (AFK-305). Documents were the last.

## What was decided

- **An epic is a deliverable and the label it is ordered by.** It owns no documents and no designs. Its body stays as notes for people, on the epic pane and in `read_todo`, and is never handed to a Do.
- **Plans and designs belong to the exploration that drew them.** A session's own document is a **draft** (a proposal still being worked out), a **plan** (what the todos it files are worked from) or a **record** (an account of the pass, [0038](0038-a-session-keeps-records-as-well-as-drafts.md)). A session's own design is a draft or a plan. `documents.plan` and `designs.plan` hold it, beside `documents.record`, and a document is never both a plan and a record (a `CHECK`).
- **One act makes a draft the plan.** An exploration's `make_plan` takes one of its own drafts (`doc_id` or `design_id`) and makes it its plan where it is, at the moment it would have moved it to an epic: when the user says to file. A record, another session's draft and a tree's document are refused. A plan design is never deleted. Since AFK-1750 ([ADR 0097](0097-a-draft-becomes-a-plan-only-once-a-plan-verify-has-passed-it-as-it-stands.md)), on a product it also refuses a draft until a plan Verify (`verify_plan`) has passed it as it stands.
- **`epic_id` is refused on every doc and design tool**, on every surface: `create_doc`, `move_doc`, `list_docs`, `search_docs`, `publish_design` and `move_design`, the Do's and the HTTP door's included. It stays declared so that it can be refused, as `session_id` was after AFK-206, and the refusal says where a plan lives now. Since AFK-1318 no screen reads an epic's documents: the epic pane, its container and the hover card read who drew the epic, and `docsOwnedByEpics` and `/api/designs?epic=` are gone. Since AFK-1358 the store has no `epic_id` on `documents` or `designs` either (migration 163, Postgres 67): the owner `CHECK`s count four owners, and `DocOwner` and `DesignOwner` have no `{ epicId }` arm.
- **An exploration's own `list_docs`** returns `{ drafts, plans, records, product }` (or `client`), and its search covers all three.
- **`read_todo`** names the plans where they are:
  - on a todo, `epic` is `{ ref, title, label }`, and `filedBy` carries the filer's `plans` and `designs`;
  - on an epic, `drawnBy` replaces `documents`: each session that filed a member, with its plans and designs;
  - on an exploration, its `plans` and `designs`.
- **The Do's briefing** names its filer's plans and designs by id, to read before planning and work inside (`filerPlansClause`). It stands whether or not the filer can be woken, which `drawnOrigin` does not promise. `epicClause` shrinks to one line: "X is part of epic E: title. Only X's part is yours."
- **The work review message** no longer quotes the epic's body as the plan. It names the session's own documents and its todos' attachments, epic or none. AFK-1319 rebuilds the rest.

## The migration

Migration 160 (Postgres 64) moves every epic-owned document and design onto its epic's creator session as a plan. On the real store, counted on 18 Oct 2026, that is 64 documents across 6 products and 22 designs across 2, including the 18 designs and 3 documents a Do had written on an epic; it runs there at the install that carries it. Ids are unchanged, so every `doc:` and `design:` link survives. One whose epic has no creator the store still knows would have stayed where it was; there was none. Migration 163 (Postgres 67, AFK-1358) then drops both columns. A row it still finds on an epic moves to the epic's home product, in an `epics/<ref>` folder; the real board had none. On Postgres it first drops query_history's scoped policy on `documents`, which named the column, and `grantHistory` makes that policy again, without the column, at the end of the same boot.

## Rejected

- **Keeping the plan on the epic and letting others add theirs.** A Do would still be told to work inside every document on its epic, most of them about work that is not its.
- **A `kind` column in place of `record`.** Cleaner, but every reader of `record` would change in the same landing as the screens that P2 owns. Two flags with a `CHECK` hold the same three states.

## Consequences

- A later exploration adding to an epic writes its own plan, and never has to work inside someone else's.
- An epic's plans are found through who drew it: `drawnBy` in `read_todo`, and the epic pane's *Drawn by* (AFK-1318), which lists each session that filed a member with its plans, opening in place, and the designs it made plans. Its hover card ends its progress line with how many sessions drew it, and its progress line no longer counts documents.
- An exploration's own documents and designs read *draft*, *plan* or *record* · on this exploration, on its details pane and where a kept document opens on Explorations; a design's page reads *(plan)* or *(draft)* after its session (AFK-1318).
- The special cases for a plan with no epic go: a declined epic no longer sends the plan to "the todo it most concerns", and a plan never spans two epics' homes.
