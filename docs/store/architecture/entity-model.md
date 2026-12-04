<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Entity model" (ebc3bc0a-bed1-474f-89de-a490fc1c4aa3); change it there. -->

# Entity model

The entities afk owns and how they hang together — the shape, and the
absences. What a field means lives in the slices under `src/lib/domain/`; what the tables are
lives in `src/lib/store/migrations.ts`. This document does not restate either,
so that it has nothing to disagree with them about.

This page is the index. The text lives in the parts below, in
`architecture/entities/`, each short enough to read whole. Read them in this
order, and edit the part, not this page.

- [The four nouns, and what hangs off them](entities/the-four-nouns-and-what-hangs-off-them.md): client, product, todo and epic; repos, runs, documents, assets, sessions, spend rows and relationships; the diagram.
- [Environments, deliveries, declared tools and runs](entities/environments-deliveries-declared-tools-and-runs.md): environments, delivery targets and chains, declared tools, and a run as a declaration.
- [The spend ledger and limit readings](entities/the-spend-ledger-and-limit-readings.md): the ledger's deltas, limit readings, the share rule, and the Spend screen.
- [Assets, designs and the switches on a repo](entities/assets-designs-and-the-switches-on-a-repo.md): assets against attachments, designs' owners and versions, `lander` and `autoPush`.
- [The fields on a todo: filing place, the mark, rest, day, waits, ice, account and order](entities/the-fields-on-a-todo-filing-place-the-mark-rest-day-waits-ice-account-and-order.md): the filing place, the Activity mark, a rest, a day, `awaits`, ice, the account a todo runs on, Roadmap rows and upkeep.
- [The fields on a todo, part 2: incident and milestone marks, needs and history](entities/the-fields-on-a-todo-part-2-incident-and-milestone-marks-needs-and-history.md): the incident mark, the milestone mark, needs between todos and `todo_history`.
- [Holds: asks and trust todos](entities/holds-asks-and-trust-todos.md): what a hold is and how one is filed, and the index of its four parts in `architecture/entities/holds`: amendments, stored questions and a deck's passes, linked todos, and an ask's working, hand-back, send-back and check.
- [Readiness, epics and acceptance criteria](entities/readiness-epics-and-acceptance-criteria.md): the readiness check, the epic a todo is in, and acceptance criteria.
- [Claude accounts, which a client runs on](entities/claude-accounts-which-a-client-runs-on.md): providers, a subscription's holder, cells, reach grants, how a spawn signs in, budgets and stops.
- [Credentials, which a product or a client hands its sessions by job](entities/credentials-which-a-product-or-a-client-hands-its-sessions-by-job.md): a credential's file and jobs, and how a spawn is handed them.
- [Connections, through which afk reaches an unmanaged product](entities/connections-which-a-client-owns-and-its-products-use.md): an unmanaged product's code host, tracker and wiki, the identity check, the adapters and their test stand-in, and where each key is kept.
- [Settings, which are not entities](entities/settings-which-are-not-entities.md): the model and effort chains.
- [Refs](entities/refs.md): what a ref names, how it is minted, and why it is unique across the store.
- [What is deliberately absent from the entity model](entities/what-is-deliberately-absent-from-the-entity-model.md): no board, no dispatcher, one edge, no sub-todos, and the rest.

## Where the rest of it lives

- [Session lifecycle](sessions/session-lifecycle.md) — a session's
  states, the two jobs a todo session can be started for, where the briefings
  are written, and how a Do moves its card.
- [Document scope and reach](document-scope-and-reach.md) — which
  documents a session may read and which it may write.
- Demotion record — what the
  demotion took, and where its history went.
- `src/lib/domain/` — every entity as a typed interface, one slice per area,
  with the reasoning for each field beside it.
- `src/lib/assets.ts` — the asset reference's spelling and the two refusals a
  file meets, shared by the browser and the server; `src/lib/asset-ingest.ts`
  is the server's own half, where the resize lives.
- `src/lib/standing.ts` — where an open todo stands, in one order of rules
  every surface words (AFK-2011): which column a card sits in and what it
  says about itself, and off Activity whether it is stopped, iced, scheduled,
  held, waiting, being checked, queued or not placed. Pure and browser-safe;
  `src/lib/standing-read.ts` gathers its facts for a list.
- `src/lib/activity.ts` — Activity's reads and its board: the chains of
  waits, due rests and owed answers a card's column reads, and when a Done
  card leaves.
- `src/lib/store/migrations.ts` — the store's shape as an ordered list of the
  steps that produce it, and the constraints that defend all of the above.
  Forward-only, one change per migration, never edited once applied.
  `src/lib/store/schema.ts` is what happens around it: pragmas, migrations,
  seed.
