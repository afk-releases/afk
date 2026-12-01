<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The Postgres store" (5fe82238-17cc-4a30-9c0c-21e01e021067); change it there. -->

# The Postgres store

afk's store is Postgres, behind one asynchronous surface: the real board, a hub, a seeded tier such as a copy, and the suite all run on it. AFK-654 (P10 of AFK-634's plan) wrote it as a translation of the SQLite store afk began on. AFK-653 moved the real board onto it at 22:15 UTC on 11 Oct 2026, and AFK-794 deleted the SQLite store on 19 Oct 2026, once AFK-793 had let the rollback copies go.

This page is the index. The text lives in the parts below, in `architecture/postgres-store/`, each short enough to read whole. Edit the part, not this page.

- [Where it is, the connection and the schema](postgres-store/where-it-is-the-connection-and-the-schema.md), the index of four parts in `architecture/postgres-store/where-it-is-the-connection-and-the-schema`: where it is; the connection (`connection.ts`, `driver.ts`); the schema (`baseline.ts`, `migrations.ts`); a todo's history, which the store's triggers write (AFK-3142).
- [NOTIFY, two servers, the scan guard and races](postgres-store/notify-two-servers-the-scan-guard-and-races.md): browser updates by NOTIFY (ADR 0032); two servers on one board (AFK-1066, ADR 0088); the scan guard, EXPLAIN (ADR 0048); races, and what Postgres made live.
- [Tests](postgres-store/tests.md): how the suite runs on the store.
- [Document versions](postgres-store/document-versions.md): how every write to a document keeps a version, and how a version is read (AFK-1969).
- [Moving the board](postgres-store/moving-the-board.md): AFK-653's move, the second cutover (11 Oct 2026) and the first, and why it was undone (10 Oct 2026).
- [The load rehearsal](postgres-store/the-load-rehearsal.md): AFK-718's rehearsal on an inert copy of the board.
- [Batched lookups, the tools and lists that don't grow](postgres-store/batched-lookups-the-tools-and-lists-that-dont-grow.md): batched lookups (AFK-721); the tools and the briefing (AFK-728); lists that don't grow with history (AFK-724); the fixture board's store.
