<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Where it is, the connection and the schema" (27bc612c-bb94-41a5-9008-b4e0e1c5ee3d); change it there. -->

# Where it is, the connection and the schema

## Where it is, the connection and the schema

afk's store is Postgres behind one asynchronous surface, and [The Postgres store](../the-postgres-store.md) is the index of its documents. What this document held is in four parts in `architecture/postgres-store/where-it-is-the-connection-and-the-schema`, each read whole in one `read_doc`, split along its four sections on 29 Nov 2026 (tech lead AFK-11738):

- [Where the store is: its modules, openStore and the bindings](where-it-is-the-connection-and-the-schema/where-the-store-is-its-modules-openstore-and-the-bindings.md): `src/lib/store/` and `storeOver`, what `openStore` opens, the connection apart from the surface, an open that fails tried again, the bindings over one connection kept on `globalThis`, and `HARNESS_DB`.
- [The store's connection: postgres.js, the suite's PGlite and the dispatcher](where-it-is-the-connection-and-the-schema/the-stores-connection-postgres-js-the-suites-pglite-and-the-dispatcher.md): postgres.js and afk's patch, the suite's PGlite and its pool of migrated schemas, the shapes values come back in, transactions and a stale prepared statement, the pools and afk-pg's sum of connections, LISTEN, statements counted in flight, the dispatcher and a person's statements first, timeouts and JIT.
- [The store's schema: the baseline, event partitions, the mention search and migrations](where-it-is-the-connection-and-the-schema/the-stores-schema-the-baseline-event-partitions-the-mention-search-and-migrations.md): the SQLite baseline as translated, `session_events` by month with its retention and index compaction, steps outside a transaction, the trigram mention search and `afk_prose`, migration files and writing SQL.
- [A todo's history: the store's triggers](where-it-is-the-connection-and-the-schema/a-todos-history-the-stores-triggers.md) (AFK-3142): `todo_history` and the triggers that write it, who acted, the writers' guard, how it is kept and read, the filing backfill and how fast it grows.
