<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0043 A role owns its documents, off the tree" (98d49e9a-9ab4-4ebe-8f53-054f8faa6564); change it there. -->

# 0043 A role owns its documents, off the tree

Status: accepted

AFK-372's *Documents a role owns*, built by AFK-374.

## What changed

A document can now be owned by a standing role: `documents.role_job`, a
column that rides beside `product_id` (or `client_id`, for the client-altitude
`commercial` role) rather than replacing it — a role-owned document is still
a specific product's or client's, it is simply not part of that tree. It is
a sixth owner in the sense that matters (a distinct write scope), but not a
seventh member of the five-owner `CHECK` that keeps `product_id`, `client_id`,
`todo_id`, `session_id` and `epic_id` mutually exclusive: `role_job` is
orthogonal to that sum, and the widened `CHECK` only adds that a role-owned
row is never also a todo's, a session's or an epic's.

`ROLE_DOCS`/`CLIENT_ROLE_DOCS` (`src/lib/domain.ts`) already named which
documents each role answers from, by title; they used to be filed under a
`roles/` folder in the owning tree by convention alone, nothing in the store
enforced it, and nothing stopped any session anywhere from rewriting one.
`roleDocsTools` (`src/lib/tools/docs.ts`) is the surface a standing role's
session gets instead of an exploration's: its `list_docs` groups its own
documents apart from the tree, and its `create_doc` lands there by default.

## The write gate

`requireWritable` (`src/lib/tools/docs-owners.ts`) is the one scope check any doc
tool makes, and it is silent for every document `role_job` is null on — which
is every document but a role's own. `update_doc`, `edit_doc`, `move_doc` and
`delete_doc` all call it on the document they are about to touch: a session
may write a role's document only doing that job, on the product or client the
document is on, checked fresh against the session row on every call. No
public tool argument lets a session *name* `role_job` — the only place a
document arrives at one is a role's own surface defaulting to it — so there
is no way to create a role-owned document at the wrong role by mistake, only
a write to police afterwards.

The refusal names where to go instead (AFK-437): ask the owning role with an `ask_questions` question of its kind, or a loose end. For the ops manager's Ops policy, the refusal adds that the ops manager brings the request to the user as a recommendation. One document is held tighter than its own role: every write to the Ops policy, the ops manager's included, also waits on a person's accept and stamps `accepted_at`: on their card in a turn they started, otherwise as an amendment in the Inbox (AFK-687), and a first draft always in the Inbox (AFK-3547, ADR 0103) ([ADR 0046](0046-the-ops-policy-changes-only-on-the-users-card-and-acceptance-is-a-stamp.md)). Migration 65 renamed the Mandate to Ops policy, so the titles named below are as they were at migration 46.

## Reads stay whole

`list_docs`, `search_docs` and `read_doc` reach a role's documents from any
session, unrestricted — the same rule [ADR 0012](0012-a-session-reads-every-todo-list-and-writes-only-its-own.md)
states for the todo list, read across to documents here. What changes is only
where a role's documents show up by default: the product tree's listing
(`listDocsForProduct`, and `listDocsFor` naming a plain `productId`/`clientId`
with no `roleJob`) excludes them, so a document owned by a role is reachable
by id and by search from anywhere, but does not clutter — or get mistaken
for part of — the canonical tree it no longer sits in.

One listing names role documents on purpose: a product briefing's
`### Policies` block (AFK-1742, `policiesBlock` in `policies.ts`, read by the
store's `policyDocsFor`). It names the Security, Verification and UX
standards, the Quality register and the design system by title and id, whether
a role owns each or it sits in the tree, because a change is judged against
them and a session that writes the code has to see them. The Ops policy and the
Balance standard stay out of it: they license acts and order upkeep. A policy
with a shape (AFK-3345) is listed by what it applies to, its core's headings and
each part with its globs, and read by part (from the `hub` delivery that
carried AFK-13515's change at 19:33 UTC on 9 Dec 2026, each part by heading alone, and `read_doc` with
`paths` names the parts a set of paths meets); one with no shape too long to read
whole is listed with its headings. Either way `read_doc`'s `section` reads one,
and no line states a size.

## The four documents moved

Migration 46 moved one client product's `Roadmap`, `UX standard`, `Verification
standard` and `Mandate`, and another client product's `Mandate` — every document
that existed at `folder = 'roles'` under a title `ROLE_DOCS` still names — onto
role ownership, and cleared their folder (the `roles/` convention is retired,
so a role-owned document sitting in an empty folder is nothing to preserve).
`roles/Acceptance criteria` was deliberately left alone: it stays a plain
product document, dropped only from `ROLE_DOCS.product_manager`, until
AFK-383 dissolves it (acceptance criteria are a nullable column on todos and
epics now, [ADR 0042](0042-acceptance-criteria-are-a-nullable-column-the-product-managers-contract.md)).

## What this supersedes

The plan on AFK-335 (doc:a7919cc3-0ef9-43ea-93fe-c27fe1ae3812) said a role's
documents were "in the product's tree, canonical and present-tense" — true
when it was written, and wrong now. That plan belongs to a closed epic and is
not corrected; this ADR is the record of what replaced it. [Document scope
and reach](../architecture/document-scope-and-reach.md) and the [Entity
model](../architecture/entity-model.md) are corrected directly,
since they describe the codebase as it stands rather than one pass's
reasoning.

**Amended by AFK-661 (9 Oct 2026):** the client-altitude `commercial` role is gone, with `CLIENT_ROLE_DOCS` and `client_roles`; a role-owned document is now always a product's (`roleJob` is a `RoleJob`), so `role_job` rides beside `product_id` only and the write gate checks the product alone.
