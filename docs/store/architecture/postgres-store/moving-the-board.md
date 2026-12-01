<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Moving the board" (e0569fc2-7673-466f-9f95-f9bdacd1b47f); change it there. -->

# Moving the board

## Moving the board (AFK-653)

The record of how the real board left SQLite. The scripts it names (`copy-to-postgres.mts`, `pg/copy-from-sqlite.ts`, `cutover-to-postgres.sh`, `carry-runner-seq.mts`) were deleted with the SQLite store (AFK-794) and are in git history before it. There is no way back to SQLite: no release from AFK-794 on carries it.

- **`scripts/copy-to-postgres.mts --from <board.db> --to <url>`** (`pg/copy-from-sqlite.ts`) copies a SQLite board into a migrated store in one transaction, by COPY:
  - tables and columns come from the target's catalog, so a table added since is copied without a change. A SQLite column Postgres lacks is left behind and named;
  - foreign keys are dropped and then re-added, which checks every reference;
  - `session_events` gets a partition for each month its rows fall in;
  - identity sequences move past the copied ids;
  - `''` in a time column becomes NULL;
  - SQLite's migration 65 time becomes the setting `sqlite_migration_65_at`, the cutoff `opsPolicyAcceptances` reads.

  It then verifies every table's count and 25 sampled rows per table, column by column, and exits 1 on any mismatch. A target that already holds a board is refused. `--empty-target` drops and remakes the target's schema first. The cutover passes it, after its guard against an existing `afk-pg.password`, because database `afk` still held the first cutover's copy. A database's non-superuser owner can drop and remake its `public`, checked on postgres:18. `search_path=<schema>` in the URL copies into a schema of its own, which is how a rehearsal goes into `afk_tier`.
- **Rehearsed** on a `VACUUM INTO` copy of the real board (4 GB, 10 Oct): 1.5M rows (1.47M of them `session_events`) in 47 s, verified in 6 s. On Postgres that is 3.5 GB, indexes included.
- **`scripts/cutover-to-postgres.sh`** is the user's own command, because stopping afk outside a release is theirs under the Ops policy. It stops `com.laurence79.afk`, copies, and only once the copy verifies writes `~/.afk/secrets/afk-pg.password` (0600). It renames `afk.db` to `afk.db.pre-postgres` and reinstalls the agent. A failure before that switch starts afk again on SQLite.
- **`install-launchd.sh` needs that file.** It renders `HARNESS_DB=postgres://afk@127.0.0.1:5442/afk` with `AFK_PG_PASSWORD_FILE`, and since AFK-794 refuses to install without the file rather than render a SQLite board. `driver.ts` reads the password from `AFK_PG_PASSWORD_FILE`, so the plist that every release diffs into its log carries none.
- **Run it in Terminal.app, never in one of afk's terminals.** Those shells are the server's children, so stopping afk kills the script before its failure path can bring afk back. It refuses wherever `AFK_URL` is set.

### The second cutover (11 Oct 2026, 22:15 UTC)

- **The user ran `cutover-to-postgres.sh` from a checkout of the installed release (e6d60cb), not the shared checkout.** The copy migrates database `afk` with its checkout's own migrations. Main was two Postgres migrations past the release, and the server must meet the schema it knows.
- It came after AFK-718's fixes and AFK-779's fences. The ops manager's conditions were all met:
  - database `afk` emptied by `--empty-target`;
  - afk-pg and its proxies Guaranteed;
  - the installed release rehearsed on an inert board copy ([*The load rehearsal*](the-load-rehearsal.md)).
- **The copy verified in 78 s,** and afk answered 2 s after the switch. Five minutes of real use answered every read in under 0.3 s, with no restarts. The first Postgres base backup of the board was `20261012T030000` (the 03:00 UTC nightly, done at 03:07:56).
- `afk.db.pre-postgres` is the way back until the user deletes it (AFK-793).

### The first cutover, and why it was undone (10 Oct 2026)

- **The board moved to Postgres at 21:30 UTC and back at 22:03.** 1,504,372 rows were copied and verified in 61 s. Under the real board's load, afk then ground to a halt and the UI was unusable. The user's own session found these, and the second cutover waited on fixing them:
  - `lastSaidIn` and `sessionWarmth` read `payload ->>` on `json`. The planner estimated one row and bitmap-scanned the session's whole event range, reparsing every payload: about 40 ms a call on a 9k-event session, against 0.6 ms for a backward scan of `(session_id, seq)`.
  - Every write's NOTIFY made the Inbox (mounted on every page) rebuild in every open tab, with a `lastSaidIn` per stuck session.
  - `product_repos`, `product_runs` and `product_roles` were read about 280 times a second, one product at a time, and `todos` was scanned whole about 38 times a second.
  - Payloads holding `\u0000` throw on `->>`.
- **Fixed in 2e60248, and proved under load.** A copy of the board, with six headless tabs open on its busiest screens and 5 session events a second, was run before and after. Statements fell from 360,000 a minute to 40,000, and database time from 7,158 s to 380 s a minute. The product page's API went from 4 s climbing to 29 s, to about 1 s and flat (SQLite serves it in 0.6–1.1 s). The Inbox went from 0.5 s climbing to 6 s, to 0.2–0.4 s. With a NOTIFY on every event, about 50 times the board's real rate, it slowed but stayed bounded and writes stayed under 1 s; there the limit was the server's Node process, not Postgres. What changed:
  - **The cause was statement count, not slow statements.** Loops of one-row lookups (a product is four statements: the row, its repos, runs and roles) ran about 4,000 a second. They cost microseconds in-process on SQLite and a round trip each on Postgres, so the 10-connection pool saturated and everything, session starts included, queued behind them.
  - **`db.cached(tables, key, read)`** (`connection.ts`) remembers a read until a write to any of `tables`. Every write the store runs bumps the tables it names, again once its transaction commits. A DELETE bumps its own table and every table its ON DELETE CASCADE and SET NULL keys reach (AFK-718). The connection reads that reach from `pg_constraint` once the migrations have run (`db.tablesWritten`, AFK-1091), so a migration that adds a foreign key needs no second edit; where that read fails it logs it and every DELETE clears everything. Only a statement whose tables cannot be read otherwise clears everything. A write that changed no rows, or one prepared with `{ evicts: false }`, bumps nothing. Misses on one key while a read of it is on its way share that read, unless a table it read was written since it began. An entry lasts at most 2 s (`CACHE_MS`) and is cloned out, and a read inside a transaction always goes to the database. `getProduct`, `getTodo`, `getSession`, `getEpic`, `getClient`, `getSetting`/`getSettings`, `listProductNames` and the open stored questions use it.

**The generations are a `Generations` (`store/reads.ts`), and the read memo stands on them too** (AFK-729, [ADR 0062](../../adr/0062-an-unchanged-read-is-answered-from-memory-and-a-tab-that-holds-it-gets-a-304.md)). Another process's writes bump them through the NOTIFY's payload, which names the tables written.
  - **Batched maps:** `docsOwnedByTodos` for the product page. AFK-721 took the rest; see [*Batched lookups*](batched-lookups-the-tools-and-lists-that-dont-grow.md).
  - **`lastSaidIn` and `sessionWarmth`** read the session's newest 2,000 events first, backwards through `(session_id, seq)`, and read on back only where those hold no turn (AFK-8984): `sessionWarmth` a page of 2,000 at a time, `lastSaidBySession` the main-thread turns alone on `idx_events_session_type`.
  - **Migration 7** makes payload `\u0000` escapes U+FFFD, as `appendSessionEvent` and the copy now write them, and indexes the todos on Activity. An index over `payload ->>` cannot be built in the same transaction as that UPDATE, because it also indexes the rows' old versions.
- **`AFK_PG_PROFILE=<seconds>`** makes a server log, every interval, the statements that took the most database time, with calls, mean, worst and sampled callers. It is how the above was found. Run it on a rehearsal before any change to how the board is read.
- **The night's stopgap, `ALTER ROLE afk SET enable_bitmapscan = off`, was reset** on 10 Oct at 23:35 UTC, after the fixes landed. Left on, it would have kept document search off its GIN index, which only a bitmap scan reads.
- **That rehearsal used synthetic events,** with no runners and no MCP tool calls, so it could not see the writes that scale with streaming. AFK-718's could; see [*The load rehearsal*](the-load-rehearsal.md).
- **The way back was `scripts/cutover-to-postgres.sh --back`** (d73091e until AFK-794). It did the steps below and carried the runner state across with `scripts/carry-runner-seq.mts`. Rehearsed on a scratch home. By hand:
  1. `launchctl bootout gui/501/com.laurence79.afk`;
  2. remove `~/.afk/secrets/afk-pg.password`;
  3. rename `afk.db.pre-postgres` (and its `-wal` and `-shm`) back to `afk.db`;
  4. `scripts/install-launchd.sh`.

  It was the user's act, and worked only while the installed release still carried SQLite. Carrying each live session's `sessions.runner_seq` from Postgres across is no longer needed to keep sessions answering (AFK-711): a runner acked past the restored value has dropped what lies between, and `RunnerLink.deliver` now moves past that gap, writing a `runner_gap` line ("N messages lost") in the session's transcript. The messages themselves were applied by the newer store and are in its `session_events`, so only moving the window's writes back brings them into the transcript; `carry-runner-seq.mts` then keeps the restored board from also calling them lost. AFK-708's restore at 22:28 UTC did both by hand, before AFK-711.
