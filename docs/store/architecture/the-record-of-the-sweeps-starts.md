<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The record of the sweep's starts" (c029b457-7890-4de7-b71d-a7ffc879a7af); change it there. -->

# The record of the sweep's starts

The ready sweep writes one row to `sweep_starts` for each fresh Do it starts, in the tick that starts it (AFK-4458, `src/lib/sweep-starts.ts`, written from `tryStart` in `ready-sweep.ts`). Revives, retries and a person's Start write no row, because the order didn't choose them. If a row fails to write, the sweep logs the error and the start goes ahead.

Each row holds the order as that tick read it:

| Column | What it holds |
|---|---|
| `todo_id`, `ref`, `product_id`, `session_id`, `at` | The start itself. |
| `release` | The afk version that made the start (`installedVersion`). Null on a dev server. |
| `lane` | `incident`, `item` or `upkeep`. An upkeep todo that a placed item pulls (AFK-2245) is `item`. |
| `item` | `{key, kind, ref, title, place}`: the item as Up next's card names it (`itemOfKey`), with its place on Plan. |
| `pulled_by` | The placed item pulling an upkeep todo, otherwise null. |
| `place`, `product_place` | The start's place, from 1, in the sweep's list of candidates across products, and in its own product's part of that list. Both leave out what the tick had already started. |
| `ahead` | Each placed item above the start's own item that still held work able to start, with those todos' refs. For an upkeep start, every placed item counts as above. |
| `passed` | What the tick tried ahead of this start and couldn't start: each ref with the hold's kind (`admission.ts`, or `threw`) and its line. |
| `upkeep` | `{share, item, upkeep}`: upkeep's share in percent, and each lane's starts on the product that day before this one. |
| `first`, `why` | The verdict, worked out at the start. |

How the verdict is worked out:
- An incident start always counts as first.
- An item start is first where no placed item above its own still held work able to start.
- An upkeep start is first where it headed its product's list (upkeep's turn at its share), or where no placed item held work able to start.
- Where a start isn't first, `why` names the first item it jumped and the holds that stopped that item's work in the same tick.

`roadmap_rows` keeps only each row's last move. So these rows are the only record of where an item stood when a start was made. `query_history`'s platform role reads the table. `startsReading` turns a day of rows into a reading for each start, plus each product's starts by lane against its share.

## Held stretches: the ticks between the starts

A tick that starts nothing writes no `sweep_starts` row, so a second table, `sweep_holds`, says why a product's ready work waited (AFK-5364, `src/lib/held-stretches.ts`, written at the end of `sweep` in `ready-sweep.ts`). Each tick, a product *waits* when it has work the sweep could start and no fresh Do starts on it. That work is its candidates, plus the work a spend ceiling kept out of them. Its hold is the first of these that applies:
- the first hold its work met in the tick, the one on its head: a kind from `admission.ts`, or `threw` where the start itself failed;
- `spend-ceiling`, where the product's ceiling kept its work out;
- the whole tick's hold (`slots`, `adoption`; `load` on rows written before the load line went with AFK-9801), where none of its work was tried;
- `untried`, where none of these applies.

The table keeps only changes. A row is written when a product's work begins waiting, or when the **kind** of hold changes. The `line` is the one from the stretch's first tick, since the pace's dollars and a cell's queue change every tick. Another row ends the stretch: `hold` null, with `ended` as `started` (a fresh Do started) or `none-ready` (no work was left ready, an archived product's included; a deleted product's rows go with it). So a stretch runs from a row with a `hold` to the product's next row. A quiet tick writes nothing, and a stretch of any length is one row. The sweep keeps each product's open stretch in memory and reads the record once after a boot (`latestSweepHolds`), so a restart carries a stretch on rather than opening a new one. A tick the kill switch holds reads no orders: it turns each open stretch to `kill-switch`, and work that began waiting under the switch shows from the first tick after its release. A tick whose `sweep` throws (AFK-7148, `sweepOnce` in `ready-sweep.ts`, which the clock's tick calls) does the same with `sweep-failed`, its line `the ready sweep failed: ` and the error's first line, so an hour the sweep fails in reads as the fault rather than as the hold before it. The first tick that runs through records the hold it meets. A product with no stretch open when the sweep throws is left as it was, since the tick never read whether its work waited. Hours the server itself was down show in `server_readings`, not here. If a row fails to write, the sweep logs the error and carries on, and the next tick reads the record again.

| Column | What it holds |
|---|---|
| `product_id`, `at`, `release` | The product, the tick that saw the change, and the afk version that made it. |
| `hold`, `line` | The kind of hold, and the words Activity shows for a queued Do held so; null on a row that ends a stretch. |
| `ref` | The todo whose hold it is, where one was tried; null for a whole tick's hold or a spend ceiling. |
| `waiting` | How much of the product's work the tick could have started; 0 on a `none-ready` end. |
| `ended` | `started` or `none-ready` on a row that ends a stretch, otherwise null. |
| `seq` | The order rows were written in: rows at one instant are read by it, after `at`. |

Like `sweep_starts`, nothing deletes these rows (`retention.ts` doesn't name either table), and `query_history`'s platform role reads both. `sweepHoldsBetween` reads a window along with each product's last row before it, so a stretch open when the window starts is read from the window's start. `heldStretches` turns those rows into stretches, each with its hold, line, hours, and what ended it. From the `hub` delivery that carried AFK-14642's change at 09:27 UTC on 23 Dec 2026, `read_queue` reads one product's latest row (`latestSweepHoldOf`, one statement that `idx_sweep_holds_product_at` serves) for its `since`, taking the row's `hold` and `at` and never its `line`, and never reads every product's row ([read_queue](read-queue-why-a-products-work-waits-for-a-session.md)).

**Reading a day.** Each stretch with ready work and no start, on afk, for one day:

```sql
WITH p AS (SELECT id FROM products WHERE name = 'afk'),
     w AS (SELECT timestamptz '2026-11-18' AS f, timestamptz '2026-11-19' AS t),
     r AS (
       SELECT h.*, lead(h.at) OVER (ORDER BY h.at, h.seq) AS next_at
         FROM sweep_holds h, p WHERE h.product_id = p.id
     )
SELECT greatest(r.at, w.f) AS "from", least(coalesce(r.next_at, w.t), w.t) AS until,
       r.hold, r.line, r.ref,
       round(extract(epoch FROM least(coalesce(r.next_at, w.t), w.t) - greatest(r.at, w.f)) / 3600, 2) AS hours
  FROM r, w
 WHERE r.hold IS NOT NULL AND r.at < w.t AND coalesce(r.next_at, w.t) > w.f
 ORDER BY 1;
```

Grouping the same rows by `hold` and summing `hours` splits a day's waiting by cause.

**Reading a day hour by hour** (AFK-7148). Each hour of one day on afk, with the minutes each hold held its work, the fresh Dos the sweep started, and whether a leader server was up:

```sql
WITH p AS (SELECT id FROM products WHERE name = 'afk'),
     w AS (SELECT timestamptz '2026-11-18' AS f, timestamptz '2026-11-19' AS t),
     r AS (
       SELECT h.*, lead(h.at) OVER (ORDER BY h.at, h.seq) AS next_at
         FROM sweep_holds h, p WHERE h.product_id = p.id
     ),
     hrs AS (SELECT generate_series(w.f, w.t - interval '1 hour', interval '1 hour') AS h FROM w),
     s AS (
       SELECT hrs.h, r.hold,
              round(sum(extract(epoch FROM least(coalesce(r.next_at, w.t), hrs.h + interval '1 hour') - greatest(r.at, hrs.h))) / 60) AS mins
         FROM hrs, r, w
        WHERE r.hold IS NOT NULL AND r.at < hrs.h + interval '1 hour' AND coalesce(r.next_at, w.t) > hrs.h
        GROUP BY 1, 2
     ),
     st AS (SELECT date_trunc('hour', at) AS h, count(*) AS n FROM sweep_starts, p WHERE product_id = p.id GROUP BY 1),
     up AS (SELECT DISTINCT hour AS h FROM server_readings WHERE role = 'leader')
SELECT hrs.h AS hour,
       coalesce((SELECT string_agg(s.hold || ' ' || s.mins || 'm', ', ' ORDER BY s.mins DESC) FROM s WHERE s.h = hrs.h AND s.mins > 0), '') AS held,
       coalesce((SELECT n FROM st WHERE st.h = hrs.h), 0) AS starts,
       EXISTS (SELECT 1 FROM up WHERE up.h = hrs.h) AS server_up
  FROM hrs ORDER BY 1;
```

An idle hour is one with `starts` 0. Its `held` names what held its work: `sweep-failed` where the sweep threw. An hour with no `held` and no start had no ready work, or had something live on its work. An hour whose `server_up` is false had no leader server, and so no sweep at all. On 18 Nov 2026 it read 14:00 to 20:00 as `meter 60m` with no start, and 10:00 as `cell 35m, meter 24m` with one. Read them beside that day's `sweep_starts`: a stretch that ends `started` ends at a start recorded there, with the same product and the same `at`. Hours with no stretch and no start had no ready work, or had something live on it. The table begins with the install that carries AFK-5364, and nothing before that is recorded.
