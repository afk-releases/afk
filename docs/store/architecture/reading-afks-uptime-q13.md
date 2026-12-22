<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Reading afk's uptime (Q13)" (f6ed3256-f297-4102-8b14-6d231152abf5); change it there. -->

# Reading afk's uptime (Q13)

The Quality register's Q13 asks that afk be up 99.9% of any 30 days, as seen from outside it: a minute in which afk gives no answer, or an error, counts as down, installs included. This is how that is read, and what the reading can't see.

## Where the minutes come from

- **The probe.** afk's accepted Ops policy carries `probe: hub GET https://afk.dev-squad.com/api/version 200` (trust AFK-6494, accepted 11 Nov 2026). Once a minute the probe clock (`probes.ts`, on the hub's leader) asks Dev Squad's cell, and the cell agent sends that GET through the Gateway to the door, so it reads afk from outside its servers. Only a 200 passes: anything else, a timeout (30 s) or no answer is a failed minute. `GET /api/version` answers without sign-in (AFK-2141).
- **Kept by the hour** in `place_readings` (product `afk`, target `hub`, `url` the line above), one row per hour, version and status: `requests` is the minutes asked and answered by the cell, `errors` those that failed. Kept 31 days (`KEEP_MS`), so any 30 days of whole hours is readable.
- **Up, down and unread.** Per whole hour, with every status and version row summed: up is `requests − errors`, down is `errors`, and unread is `greatest(0, 60 − requests)`, a minute nobody asked. A minute is unread where the cell didn't answer within 45 s (`ANSWER_WAIT_MS`), or where no hub server held the leader to tick.

## What the probe can't see

The probe clock runs in the hub's leader, so a minute in which no afk server runs, or none holds the lease, leaves no reading at all: it reads **unread, never down**. An install is such a minute: each `hub` delivery leaves about 2 minutes nobody asked (on 11 Nov 2026 delivery 1489fcf8, 11:28–11:36 UTC, left 2 in the 11:00 hour; on 12 Nov 3622fe36, 07:47–07:51 UTC, left 2 in the 07:00 hour). Q13 makes no exception for installs: a minute of one in which afk gives no answer, or an error, counts as down. So a figure from this probe alone is an upper bound. So is a minute the whole cluster was down, since the cell runs on the hub's cluster. An outside check is there to read those minutes: an `uptimerobot` alert source with place `hub` (AFK-6492), below, which read the door's sign-in redirect rather than afk until the `hub` delivery that carried AFK-11492's change at 00:16 UTC on 30 Nov 2026. Where none stands, the floor below, which counts every unread minute as down, is the lower bound.

## The outside check's 30 days

An UptimeRobot monitor of `https://afk.dev-squad.com/api/version`, in an account outside afk-devsquad on the Solo plan (asks AFK-8076 and AFK-9077), checks it every 5 minutes: the door has logged 12 of its requests an hour since the 13:00 UTC hour of 22 Nov 2026. It reads a 4xx, a 5xx or no answer as down, and a 2xx or 3xx as up, following a redirect: UptimeRobot's defaults, which those steps left as they are. Those defaults also send a HEAD. Until the `hub` delivery that carried AFK-11492's change at 00:16 UTC on 30 Nov 2026, the door's let-through without sign-in (AFK-2141) matched the GET alone, and afk's server held the route to GET too (`src/lib/sign-in.ts`), so the door answered each check with the board's sign-in redirect, a 302 from the door itself, whether or not any afk server ran (AFK-11492). From that delivery, the let-through and afk's server take the HEAD as well as the GET, so a HEAD reaches afk and answers 200 while a server leads and a 5xx while none runs. Until then, the monitor read up through an outage: its `down30dSeconds` read 0 after the hour of 28 Nov 2026 in which the hub's servers ran for about one minute in every five and a half (AFK-11490), and the figure below counts no minute of afk's own from before that delivery. afk's own probe sends a GET and never follows a redirect, so it would read a 302 there as down. Each poll of an `uptimerobot` source (`alert-collectors/uptimerobot.ts`) asks for every monitor's down time over the last 30 days and keeps it in that monitor's group in `alert_group_states` as `down30dSeconds` (AFK-6492). So Q13's down minutes over the 30 days ending at the last poll are `down30dSeconds / 60`, and its figure is `100 × (1 − down30dSeconds / 2,592,000)`, read beside the probe's. The source is *UptimeRobot's checks of the hub* (kind `uptimerobot`, place `hub`, filter `afk hub`), set on 22 Nov 2026 with the account's monitor `afk hub`. The query names it by kind, place and url rather than by its id, which changes whenever the source is removed and set again:

```sql
SELECT g.label, g.last_read_at, g.state,
  round((g.details::jsonb ->> 'down30dSeconds')::numeric / 60, 1) AS down_30d_minutes,
  round(100 * (1 - (g.details::jsonb ->> 'down30dSeconds')::numeric / 2592000), 3) AS uptime_30d_pct
FROM alert_group_states g JOIN alert_sources s ON s.id = g.source_id
  JOIN products p ON p.id = s.product_id
WHERE p.slug = 'afk' AND s.kind = 'uptimerobot' AND s.place = 'hub'
  AND g.group_key <> '__collector__'
  AND g.details::jsonb ->> 'url' = 'https://afk.dev-squad.com/api/version';
```

The monitor began on 22 Nov 2026, and the service counts the days before a monitor existed in the state of its first check: the hub's monitor read 0 seconds down, while the test monitor `afk hub test`, down from its start, read 2,592,000, the whole 30 days, within minutes. So a reading covers a full 30 days of checks from 22 Dec 2026, and one before then counts the days before 22 Nov as up.

A paused monitor checks nothing, so its row is no figure. From the `hub` install that carried AFK-9062 at 10:35 UTC on 23 Nov 2026, the hub's source, being tied to a place, reads a paused monitor's group bad with a label ending "paused, not checked", so with every check paused each paused check's own group reads bad. Its `__no_checks__` group reads bad while no monitor matching `afk hub` is up, down or paused, as when the monitor is deleted or renamed. Either way the ops manager is told. Before that install the poll left a paused monitor out, and its row kept its last reading.

The figure is the service's own, at its check interval: a down spell shorter than the interval, the monitor's 5 minutes, may read as up. The account's plan allows no shorter interval and sets no HTTP method, a premium feature (Laurence's send-backs of ask AFK-11500 on 28 Nov 2026), though UptimeRobot's pricing page lists a minute for the Solo plan. Its down spells and their lengths are on the monitor's page in UptimeRobot's dashboard. Where that row and the probe disagree on a minute the probe reads unread, the outside check's reading stands, but only from the first hour in which `door_readings` shows the check's requests answered 200 rather than 302 (AFK-11492).

## The query

Run it with `query_history` (an afk session: the ops manager, the tech lead). Set `t0` and `t1` to whole hours, `t1` no later than the start of the current hour, so the hour in progress never reads as unread; 30 days is `t1 − interval '30 days'`. Hours with no row at all count 60 unread minutes.

```sql
WITH w AS (SELECT timestamptz '2026-11-11 11:00Z' AS t0, timestamptz '2026-11-12 11:00Z' AS t1,
                  'GET https://afk.dev-squad.com/api/version 200' AS url),
hours AS (SELECT generate_series(t0, t1 - interval '1 hour', interval '1 hour') AS hour FROM w),
r AS (SELECT pr.hour, sum(pr.requests) req, sum(pr.errors) err
      FROM place_readings pr JOIN products p ON p.id = pr.product_id, w
      WHERE p.slug = 'afk' AND pr.target = 'hub' AND pr.url = w.url
        AND pr.hour >= w.t0 AND pr.hour < w.t1
      GROUP BY pr.hour),
m AS (SELECT h.hour, coalesce(r.req,0) - coalesce(r.err,0) AS up, coalesce(r.err,0) AS down,
             greatest(0, 60 - coalesce(r.req,0)) AS unread
      FROM hours h LEFT JOIN r USING (hour))
SELECT sum(up) up, sum(down) down, sum(unread) unread,
  round(100.0 * sum(up) / nullif(sum(up) + sum(down), 0), 3) AS uptime_pct,
  round(100.0 * sum(up) / nullif(sum(up) + sum(down) + sum(unread), 0), 3) AS floor_pct,
  99.9 AS target_pct,
  string_agg(to_char(hour AT TIME ZONE 'UTC', 'DD Mon HH24:00') || ' ' || unread, ', ' ORDER BY hour)
    FILTER (WHERE unread > 0) AS hours_with_unread
FROM m;
```

- **Q13's figure** is `uptime_pct`, up / (up + down), held against `target_pct`. Give the `unread` minutes beside it, and `floor_pct`, the figure were every unread minute down.
- `hours_with_unread` names each hour with minutes nobody asked: match them against `list_deliveries` for `hub` to tell an install from a silent cell.
- To find the failed minutes themselves, read the hour's rows with their `status`; `place_probes` keeps only each URL's last outcome and its run of failed minutes, which the `place_down` alert source reads (AFK-2877).

## Readings

- **First whole day**, 11:00 UTC 11 Nov to 11:00 UTC 12 Nov 2026 (the line was accepted during the 10:00 hour): up 1,436 minutes, down 0, unread 4 (2 in the 11:00 hour of 11 Nov and 2 in the 07:00 hour of 12 Nov, the `hub` deliveries 1489fcf8 and 3622fe36). Q13's figure 100%, floor 99.722%. The floor is under 99.9% because a day allows 1.44 minutes down and two installs left 4 unread. Were an install's minutes down as seen from outside, installs alone would decide Q13. Q4's target is that no page or action fails for more than 5 s in an install, and AFK-6492's outside check will show whether installs meet it.
- **First 30 days**, 11:00 UTC 11 Nov to 11:00 UTC 11 Dec 2026, read at 11:05 UTC on 11 Dec (AFK-6805): up 43,123 minutes, down 0, unread 111. Q13's figure 100%, floor 99.743%, target 99.9%. The window's first hour still had its row, so the 31-day keep (AFK-4479) holds. The unread minutes: 59 in the 07:00 and 08:00 hours of 28 Nov, AFK-11490's outage; 28 in 22 hours with a `hub` or `hub-bundle` install; 17 in the 04:00 hours of Sunday 29 Nov (13) and Sunday 6 Dec (4), AKS's node-OS window, in which afk-pg's primary switched over and the hub's leader restarted (AFK-11678, AFK-5773); and 7 single minutes in five hours with no delivery (15 Nov 18:00, 18 Nov 07:00, 24 Nov 00:00, 26 Nov 13:00, and 3 at 26 Nov 21:00). So the floor is under 99.9% from the outage alone. Up and unread add to 43,234 rather than 43,200: 33 hours in which the hub's release changed hold 61 or 62 requests across their version rows, so a minute can be counted under both releases. The outside check read 0 s down over its 30 days (`down30dSeconds`, read 11:02 UTC), but counts afk's own minutes only from the 00:00 hour of 30 Nov, the first in which `door_readings` shows its checks answered 200 (9 against 3 302s; 01:00 the first with none): from then on it read no down spell, the probe's unread hours of 30 Nov 10:00, 4 Dec 20:00 and 6 Dec 04:00 included, at its 5-minute interval.
