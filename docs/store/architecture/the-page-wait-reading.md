<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The page-wait reading" (b2d2735e-459b-451d-98b3-451416f610a7); change it there. -->

# The page-wait reading

The reading the Quality register's Q1 (a session's newest rows show) and Q2 (a key shows in the message box) are read against, in people's own browsers (AFK-14906). No screen shows it.

## What the page times

At a commit carrying AFK-14906, `usePageWaits` (`src/components/usePageWaits.ts`), called once in `SessionPanelView`, times two things wherever a session's panel is drawn (Explorations, a role's tab, a session's own page, Activity, the Inbox's pane):

- **An opening:** from the panel's first render for a session to the first frame where the newest item's row, found by its id, is in the DOM and the transcript's scroller is at its end. Each row group carries `data-row`, the id of the last item it draws (`TimelineGroup`, `PeopleRun`, and a `display: contents` box around each `SoloRow`), so the reading holds however many rows are mounted. A panel handed another session starts the clock again. An opening never drawn within a minute is dropped.
- **Each key in the message box:** from the `timeStamp` on its keydown to the frame after it, or the `duration` of the Event Timing entry the browser reports for that key, where it reports one. A browser reports an entry only for an event of 16 ms or more, so a quicker key keeps the reading taken at the frame.

A wait the page was hidden through is dropped. One queue a page sends at most one report every 10 s, arms a timer only while a value waits, and sends nothing while the page is idle.

A report carries the engine (`webkit`, `blink`, `gecko`, read from the user agent, every iOS browser as WebKit), the viewport (`phone` or `desktop`, as `viewportClass` reads it) and, for each group of waits, the measure (`open` or `key`) and the transcript's band of rows (`under-500`, `500-2000`, `over-2000`). It carries no person, session or words. What a report may carry, and its caps (16 KB a body, 500 waits a report, 60 s a wait), are in `src/lib/domain/page-waits.ts`.

On an iOS simulator, keys that idb injects through the hardware keyboard carry stamps 1 to 11 s older than their handler, so a simulator's WebKit key figures read in seconds. That is idb's queue, not the page.

## Where it is kept and read

From the `hub` delivery that carries AFK-14906's change:
- `POST /api/page-waits` keeps a report as rows of `page_waits` (`at`, `measure`, `engine`, `viewport`, `band`, `ms`), one row a wait, stamped by the server. It answers software's reports (`isAutomated`) as any other and keeps none of them, as `/api/usage` does. A malformed report is refused with 400, a body past 16 KB with 413.
- `GET /api/page-waits?from=&to=` (ISO instants, both optional) answers `{ waits: [{ day, measure, engine, band, count, p50, p95 }] }`, by UTC day, to an Admin at All clients (`adminAll`, ALL, in `route-manifest.ts`). A session can't reach it on the hub, since the proxy holds a machine at its own gate.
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
