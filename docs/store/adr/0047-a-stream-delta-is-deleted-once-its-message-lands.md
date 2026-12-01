<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0047 A stream delta is deleted once its message lands" (ae5f1c42-5124-42ca-8ba8-ad7720e300be); change it there. -->

# 0047 A stream delta is deleted once its message lands

**Accepted**, AFK-503, 2026-10-01. Amends [ADR 0011](0011-a-viewer-is-sent-the-fold-not-the-log.md): `session_events` is still what a viewer's fold is read from, but it no longer holds every token a session streamed.

## The decision

**A session's SDK `stream_event` deltas are deleted as soon as the transcript fold can no longer read them. A one-time background sweep does the same to every delta written before this landed.**

- **The rule is the fold's** (`DeltaPruner`, `src/lib/delta-prune.ts`). A delta is dead once an `assistant` message follows it with no `result` in between, because an `assistant` makes `Transcript` drop every streaming placeholder. At a `result`, the deltas after the last `assistant` are dead too, but only up to the first `content_block_start`. From there on they belong to a message that was cut off (an interrupt, an abort, a crash), and the fold keeps that message's partial text, marked finished. Those rows are kept for good.
- **Live, per message.** `LiveSession.pump` feeds every stored SDK message to the session's pruner and deletes what it returns there and then. That is one message's deltas at a time: a few hundred primary-key deletes, never a whole hour-long turn at once. A viewer joining mid-message still gets that message's deltas, because they are not dead yet.
- **Historic, once** (`src/lib/delta-sweep.ts`, started from `instrumentation.ts` a minute after boot). It walks every session in rowid order on the `(session_id, seq)` index, through the same pruner. A step is at most 1,000 rows. It is halved when one takes longer than 50ms and doubled when one takes under 12.5ms, with a 25ms rest between steps. A settings cursor (`delta_sweep_cursor`) lets a restart carry on, and `delta_sweep_done` stops it for good. It is never a migration: a 6.6M-row delete in one transaction would stall boot for minutes and grow the WAL by gigabytes.
- **Quiet.** The deletes and the sweep's cursor go through `prepareQuietly` (`src/lib/store/quiet.ts`), the one named way past the write seam ([ADR 0032](0032-the-browser-is-nudged-from-the-stores-write-seam-and-the-poll-is-a-fallback.md)). Nothing a nudge refreshes reads a delta, and the newest row of a session, which `lastEventAtBySession` reads, is never one the pruner deletes. Only the done flag nudges.
- **The fold drops half-built tool inputs with their placeholders** (`toolJsonBuffers` is cleared at `assistant` and at `result`). Before, a cut-off tool call's buffer waited for the next `content_block_stop` on the same index, possibly turns later, and would complete onto whatever tool placeholder was streaming then. Pruning deletes those later stops, so without this the pruned and full folds differed in five real sessions.

## Why delete rather than never store

Storing no deltas would break the mid-message join: they are what a joiner's fold shows for the message in progress, and the SSE relay carries their `seq`. Holding them in memory instead would be a second path that has to agree with the fold, which is the reason ADR 0011 gives for not caching it.

## What it was measured to do

Measured on 2026-10-01 against copies of the live board (`~/.afk/afk.db`, 5.7 GB):

- **Rows:** 7.68M → 1.02M; 6.67M deltas deleted from 1,054 sessions. `session_events` pages went from 5.2 GB to 2.75 GB, since deltas are small and were ~46% of payload bytes.
- **Fold equivalence:** all 1,054 sessions fold to an identical snapshot with and without the deleted rows, private maps included. That covers 742 sessions with subagent traffic and 2 that ended mid-message. The fold change above leaves every real session's items unchanged.
- **Sweep cost:** 8,281 steps; p50 4.9ms, p99 24ms, 2 steps over 50ms (max 81ms, a disk stall). About five minutes of wall-clock with its rests.
- **Live, on a dev server:** a viewer joined mid-message saw it streaming. A viewer held open across a turn saw 196 deltas and then the final text. A fresh join afterwards got the identical transcript with no delta rows left for the session.

## What it does not do: a full scan is slower until a VACUUM

Freed pages are not returned, and the surviving rows are scattered across the whole file, so a full scan of `session_events` loses sequential read-ahead. On a page-for-page copy of the live board (freelist 0), `SELECT count(*) FROM session_events WHERE payload LIKE '%needs_you%'`:

| | Scan |
|---|---|
| Before | 10–14.5s |
| After the sweep | ~19.6s |
| After the sweep and a `VACUUM` | 2.7s, file 5.7 GB → 2.7 GB |

The VACUUM took 36s on the copy. That is longer than the server's 10s `busy_timeout`, so it can only run with afk stopped, and only once the sweep has logged `delta sweep done`. Nothing in the platform runs it: when to stop afk and run it is the user's call.

What wins without the VACUUM is every read by session (the fold, catch-up counts, a backfill per session), which now reads about one row in seven. The server itself never full-scans `session_events` ([ADR 0048](0048-the-server-never-scans-session-events-and-the-store-refuses-a-statement-that-would.md) guards that).

## What is lost

Token-level timing of finished messages. Nothing reads it: only `transcript.ts` touches `stream_event`, and nothing in `scripts/`, `plugin/` or the spend and limit backfills does.
