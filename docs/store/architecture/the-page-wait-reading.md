<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The page-wait reading" (b2d2735e-459b-451d-98b3-451416f610a7); change it there. -->

# The page-wait reading

The reading the Quality register's Q1 (a session's newest rows show) and Q2 (a key shows in the message box) are read against, in people's own browsers (AFK-14906). No screen shows it.

## What the page times

From the `hub` delivery that carried AFK-14906's change at 15:28 UTC on 23 Dec 2026, a session's page on the hub times two things wherever its panel is drawn (Explorations, a role's tab, a session's own page, Activity, the Inbox's pane), through `usePageWaits` (`src/components/usePageWaits.ts`), which `SessionPanelView` calls once:

- **An opening**, in the pages the hub serves from that delivery: from the panel's first render for a session to the first frame where the newest item's row, found by its id in the `data-row` its row group carries (`TimelineGroup`, `PeopleRun`, and a `display: contents` box around each `SoloRow`; from the `hub` delivery that carried AFK-14903's change at 00:48 UTC on 24 Dec 2026, the box round each timeline row in place of `TimelineGroup`, since the window draws a stretch's rows one by one), is in the DOM and the transcript's scroller is at its end, so it holds however many rows are mounted; from AFK-14906's delivery a panel handed another session starts the clock again, and an opening never drawn within a minute is dropped.
  From the `hub` delivery that carried AFK-15279's change at 04:02 UTC on 1 Jan 2027, a long session whose fold isn't kept under the current redaction rules is sent its newest rows ahead of its whole transcript, and its opening ends at the frame that draws the newest of those. The page reports it only once the whole transcript has come, which gives the band. So openings past 500 rows from before that delivery and after it aren't like for like: before, they waited for the whole transcript.
- **Each key in the message box**, in the pages the hub serves from that delivery: from the `timeStamp` on its keydown to the frame after it, or the `duration` of the Event Timing entry the browser reports for that key, which a browser reports only for an event of 16 ms or more, so from that delivery a quicker key keeps the reading taken at the frame.

From that delivery the page drops a wait it was hidden through, and its one queue sends at most one report every 10 s, arms a timer only while a value waits, and sends nothing while the page is idle.

From that delivery a report carries the engine (`webkit`, `blink`, `gecko`, read from the user agent, every iOS browser as WebKit), the viewport (`phone` or `desktop`, as `viewportClass` reads it) and, for each group of waits, the measure (`open` or `key`) and the transcript's band of rows (`under-500`, `500-2000`, `over-2000`), and no person, session or words. At a commit carrying AFK-14906, what a report may carry, and its caps (16 KB a body, 500 waits a report, 60 s a wait), are in `src/lib/domain/page-waits.ts`.

On an iOS simulator, keys that idb injects through the hardware keyboard carry stamps 1 to 11 s older than their handler, so on a copy at a commit carrying AFK-14906 a simulator's WebKit key figures read in seconds: idb's queue, not the page.

## Where it is kept and read

From the `hub` delivery that carried AFK-14906's change at 15:28 UTC on 23 Dec 2026:
- `POST /api/page-waits` keeps a report as rows of `page_waits` (`at`, `measure`, `engine`, `viewport`, `band`, `ms`), one row a wait, stamped by the server. It answers software's reports (`isAutomated`) as any other and keeps none of them, as `/api/usage` does. A malformed report is refused with 400, a body past 16 KB with 413.
- `GET /api/page-waits?from=&to=` (ISO instants, both optional) answers `{ waits: [{ day, measure, engine, band, count, p50, p95 }] }`, by UTC day, to an Admin at All clients (`adminAll`, ALL, in `route-manifest.ts`). A session can't reach it on the hub, since the proxy holds a machine at its own gate. From the `hub` delivery that carried AFK-14930's change at 17:45 UTC on 23 Dec 2026, a GET with no `from` reads the 7 days before `to`, or before now where `to` is left out too, so it never reads the table whole.
- From the `hub` delivery that carried AFK-14930's change at 17:45 UTC on 23 Dec 2026, the browser errors' hourly clock (`browser-errors-sweep.ts`) deletes every wait recorded over 90 days ago (`sweepPageWaits`), one DELETE on `idx_page_waits_at`, so a reading reaches back 90 days at most.
- Sessions read the table with `query_history`, which `history-grants.sql` lets read `page_waits`. The figures by day, engine and band over a week:

```sql
SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, measure, engine, band,
       COUNT(*)::int AS count,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) AS p50,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95
  FROM page_waits
 WHERE at >= now() - interval '7 days'
 GROUP BY 1, measure, engine, band
 ORDER BY 1, measure, engine, band
```

Nothing gates on these figures: the register's `targets:` line doesn't name them, since `parseTargetsLine` would read a Q2 figure as the bound for every non-GET route.
