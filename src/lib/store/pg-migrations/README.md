# The store's migration steps

A change to the store's shape is one new file here (AFK-2025):

```
<YYYYMMDDHHMMSS>_<slug>.sql      e.g. 20261025143012_todos-probe.sql
```

- **The stamp is the UTC second you write it** (`date -u +%Y%m%d%H%M%S`). It is the step's version, recorded in `schema_migrations`, so pick it fresh rather than copying a neighbour's. No number is reserved or announced: two branches' files never conflict.
- **The slug** is lower-case letters, digits and hyphens. The file's base name is the step's recorded name, and the runner refuses to open a store where that version is recorded under another name, so never rename a file once it has landed.
- **The SQL** is Postgres's dialect, run in one transaction with the step's record. Comments say why, as the legacy steps' did.
- **A step that takes away something an earlier release reads or writes** (a column, a table, a value a CHECK allows) waits until every place, the hub's standby and a rollback's release included, runs past the commit that stopped reading and writing it (Verification standard rule 2.3). The landing that stops the writes never carries the drop: that is a step of its own, landed once every place has moved on. Only then does it carry AFK-2024's mark, on a line of its own: `-- contracts: <oldest step's version> <why>`. The mark satisfies the suite's guard, and afk's own prepare of a hub's release reads it (`contractingSteps` in `../../delivery/store-steps.ts`, called by `afkPrepareDue` in `../../proposed-deliveries-prepare.ts`, AFK-9441): a build adding a marked step whose named step the release `hub` or `stg-hub` runs lacks goes to the ops manager's prepare wake. A hub delivery reads it too (`storeSteps` in `../../delivery/store-steps.ts`, AFK-2607): its `store` evidence line warns where the delivered release lacks the named step of a step any release the hub delivered carries, so the hub breaks until it moves forward, and `store:roll` where the running release lacks the named step of one it adds, so the running pods break for the roll. On `hub`, the production rung, the first puts the delivery to the user, and afk's own rollback is refused past it. A line starting `-- contracts:` that doesn't read so fails the suite.
- **A step that adds a table names it in `k8s/afk-pg/history-grants.sql`**, one name to a line, in `readable`, `scoped`, `filtered` or `withheld`: `withheld` where it holds a credential. query_history's grants stop on a table the file doesn't name, and `../migrations.test.ts` fails with their message, so the store's own tests catch it (AFK-2046).
- **Work SQL can't carry** (a `seed` needing a value from TypeScript, an `outside` build such as `CREATE INDEX CONCURRENTLY`) is registered in `STEP_CODE` in `../migrations.ts`, keyed by the file's version.

The runner runs every step a store lacks, in order: the legacy steps 1 to `LAST_LEGACY_VERSION` in `../migrations.ts`, then these files by version. A step stamped before one it depends on, as one written before a branch it rebased onto can be, fails on a fresh store, which the suite catches at landing: give it a new stamp. Only `*.sql` files are read; this README keeps the directory in git.
