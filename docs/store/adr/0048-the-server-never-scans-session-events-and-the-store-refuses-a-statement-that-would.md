<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0048 The server never scans session_events, and the store refuses a statement that would" (5a15634d-d2da-4774-880c-1454b1d08d02); change it there. -->

# 0048 The server never scans session_events, and the store refuses a statement that would

**Accepted**, AFK-505, 2026-10-01. The store is Postgres alone since AFK-794 (19 Oct 2026): *On Postgres*, below, is how the rule is held, and the SQLite guard the decision first describes went with that store.

## The decision

**The server never scans `session_events`. Outside production, the store refuses to prepare a statement whose plan would walk the table. One `(type, created_at)` index lets reads by event type seek instead.**

- **Why it is a rule and not a fix.** `session_events` is every session's whole transcript, about a million rows and gigabytes on the live board. The store is better-sqlite3, which is synchronous, on the server's one thread, and the harness MCP server runs in the same process. A statement that walks the table blocks every page, every session's transcript write and every harness tool call until it returns. A full scan took 10–15s on 2026-10-01. Each scan so far was found by someone noticing a stall (AFK-368's cards-per-week, AFK-462's Managers tab) and was fixed with one more partial index. The guard catches the next one before it ships.
- **The guard** (`refuseScans`, `src/lib/store/scan-guard.ts`) wraps the connection's `prepare` in `openStore`, before the write seam ([ADR 0032](0032-the-browser-is-nudged-from-the-stores-write-seam-and-the-poll-is-a-fallback.md)) wraps it. So `prepareQuietly`'s way past the seam is no way past the guard. For any statement whose source names `session_events`, it asks SQLite for `EXPLAIN QUERY PLAN` and throws if any line is a `SCAN` of the table, under its name or its alias. That includes `SCAN … USING COVERING INDEX`, which still visits every row. It binds parameters to null as SQLite asks for them, because a plan does not depend on their values. Each distinct source is checked once per connection.
- **One `SEARCH` counts as a scan too: a seek on `type = 'sdk'` through `idx_events_type_at`.** `sdk` rows are nearly the whole table, so that seek walks it. And the planner does take it: `DELETE … WHERE seq IN (…) AND type = 'sdk'` chose it over the primary key once the index existed. Writing `+type` keeps a statement off the index. A plan shows `type=?` and not the value, so the guard reads this case off the source. It cannot tell any other broad `SEARCH` from a narrow one.
- **Off in production** (`NODE_ENV === "production"`). The suite and a dev server prepare the same statements the deployed server does, and meet a scanning one on first use. The deployed server pays nothing.
- **One named way past it: `prepareScanning`.** It is for a statement that walks the table by design and never runs in the server. Today those are the spend and limit backfills (`loggedTurns` in `spend.ts`, `loggedRateLimitEvents` in `limit-readings.ts`), which run from scripts. Exempt by name, not by pattern, so `grep prepareScanning` lists every exemption. Migrations run in `openDatabase`, before the guard goes on.

## On Postgres: EXPLAIN

The Postgres store (AFK-654) keeps the rule. A statement naming `session_events` is first planned with `EXPLAIN (GENERIC_PLAN, FORMAT JSON)` and `enable_seqscan` off, so the plan holds for any parameters and a table small enough to read whole is still planned through an index where one serves. It is refused on:
- a `Seq Scan` of the table or any of its monthly partitions;
- an index scan with no `Index Cond`;
- a seek on `type = 'sdk'` read off the source. `(type || '') = 'sdk'` takes the place of `+type`.

A node on a relation Postgres has analyzed and found empty (`pg_class.reltuples = 0`) is let through, whatever its plan (AFK-718). Scanning an empty partition costs nothing. On such a board the planner picks freely among plans that all cost nothing, so the guard was refusing reads that cannot cost anything. On a dev server at the real board's scale, with next month's partitions still empty, it refused `/api/products/[id]`'s cards-reached-you read (`measures.ts`) on every request. A relation never analyzed reads -1, so a fresh store, which is every one in the suite, is still held to its plan.

The store keeps the same `prepareScanning` exemption. The index is the same `(type, created_at)`, on the partitioned table. See [The Postgres store](../architecture/the-postgres-store.md).

## The index

Migration 69 adds `idx_events_type_at ON session_events(type, created_at)` and drops the three partial indexes it replaces: `idx_events_permission_at` (migration 43), and `idx_events_origin_answered_at` and `idx_events_todo_readied_at` (migration 58). Each partial index was a `(type = X, created_at)` prefix of the new one. The three statements that used them now seek on it with `(type=? AND created_at>?)`. `managers.test.ts` and `measures.test.ts` checked their plans on SQLite until AFK-794; on Postgres the guard itself refuses a plan that walks the table, wherever the suite prepares the statement.

- **Full, not partial.** An index `WHERE type <> 'sdk'` would hold only the ~35k non-`sdk` rows. But SQLite takes a partial index only when the query restates its condition, and `type = 'rest'` alone does not imply `type <> 'sdk'` to the planner. An ad-hoc read would scan anyway.
- **It waited for [ADR 0047](0047-a-stream-delta-is-deleted-once-its-message-lands.md).** The migration builds the index synchronously at boot. It took 10.2s on the 7.7M rows from before the stream deltas were deleted, against 2.9s on the ~1M rows the sweep leaves. So this landed only once `delta_sweep_done` was set on the live board, at 2026-10-01T19:22Z (6.71M deltas from 1,060 sessions, 1,022,510 rows left).

## Measured

On 2026-10-01, against a `VACUUM INTO` copy of the live board:

- **Every store statement over `session_events`** (18 distinct sources, all the ones the suite prepares) plans as a `SEARCH`, apart from the two exempt backfills. The `(session_id, seq)` reads keep `idx_events_session`. The three that used the partial indexes seek `idx_events_type_at (type=? AND created_at>?)`. `awaitingCompactStmt` (`decks.ts`) now seeks the rare `assembly_compacted` type instead of walking its session's transcript.
- **The migration:** 10.2s at boot on the 7.69M rows before the delta sweep, 2.9s on the 1.02M after it.
- **The delta sweep ([ADR 0047](0047-a-stream-delta-is-deleted-once-its-message-lands.md)) ran with the guard on and the index in place:** 6.67M deltas deleted in 8,286 steps, slowest 98ms.
- **`SELECT count(*) FROM session_events WHERE type = 'rest' AND payload LIKE '%needs_you%'`:** 10.7s on the live board without the index, 5ms with it on the swept copy.

## What it does not do

- It is no read model. A dashboard that counts events over time can read through `idx_events_type_at` or keep its own totals at write time, as the spend ledger does ([ADR 0039](0039-spend-is-a-ledger-of-deltas-written-at-the-turn-boundary.md)). That choice belongs to the dashboard.
- It does not reach sessions' own reads. A session reads the board with `query_history` (AFK-652), which runs on afk-pg's replica rather than the primary. That read is bounded by its 10 s statement timeout and its row and byte caps, not by this guard. A script opens its own connection. [Diagnosing a slow afk](../architecture/diagnosing-a-slow-afk.md) says how to read the live board without hurting it.
