<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The load rehearsal" (8b39f633-3b92-4286-afca-bd2727fdb33d); change it there. -->

# The load rehearsal

## The load rehearsal (AFK-718)

**The board.** `scripts/seed-scale.mts` makes a synthetic board in a schema of its own, which it drops and remakes. Since AFK-2076 it holds `REAL`, the real board's counts in `src/lib/real-board.ts` (since AFK-4526 the route budgets hold each list to `Q3`, the size the Quality register's Q3 names, rather than to `REAL`), built the same way as the fixture board's afk stand-in, which fills instead to `SEEDED`, `REAL` less the larger of 5% and 20, so a proof there raises no board-size row (AFK-2159). Its hub is the route budgets' own units (`addUnits`, `unitsForReal()` of them: as many as REAL's open todos on one product hold, 158 at its 950 since AFK-3805 raised it on 11 Nov 2026), each unit's shapes stopping where they would take a count past REAL (`BoardProduct.upTo`, AFK-2105). Then open and closed todos are added through the store until it holds REAL's open and closed todos on one product (950 and 5,800, the closed raised from 4,500 by AFK-7267 on 18 Nov 2026; 950 and 8,700 at a commit carrying AFK-10769's change, and 950 and 8,800 at one carrying AFK-15288's). At the `REAL` before that raise (500 open, 3,000 closed, 83 units) it took about 80 s at `--events 300000`, and held what follows; the counts now grow with `REAL`:
- 7 products. The hub has 500 open todos, about 380 of them the units' own, and 3,000 closed, the bulk ones with bodies of about 3 KB and 600 needs among them. It has 150 Activity cards (the units' resting ones beside their closed ones, until the Done sweep), 100 Inbox items (questions, asks and amendments at the real board's sizes), 83 placed Roadmap rows, an epic of 150 members each filed by a session of its own, and a hub todo needed by 50 and mentioned 166 times. The other six products have 30 todos each.
- About 3,750 sessions (the units' own, and an ended Do on every bulk todo), and 80 documents beside the units' own.
- `--events` session events (1.5M by default), spread over every session in one `INSERT … SELECT`: mostly stream deltas, an assistant message every 20th, a status every 50th.
- It leaves out Mac jobs and a delivery's range commits, which nothing the rehearsal drives reads.

**The board-size reading tells when the real board outgrows `REAL`** (AFK-2105, `board-size.ts`, Q3's production reading). The route budgets project each list to `Q3`, the board at the Quality register's Q3 size, which holds no count under `REAL`'s (AFK-4526), and the tier's seed holds `REAL`, so a board grown past `REAL` is one the tier no longer stands for. Hourly on the leader, it reads what the board holds of each of `REAL`'s counts, keeps each count held past `REAL` in `board_flags` for Overview's *Worth a look*, clears one no longer past it, and tells Q3's owner, the tech lead (the ops manager standing in), once per count and `REAL`'s value for it (`findings.ts`, AFK-2562). A landing that raises `REAL` makes the next outgrowing a new finding. It reads every count but range commits (AFK-3805): the store's in one statement (`boardCounts` in `store/board-flags.ts`), spent todos as Spend lists them for one account's seven days, one role's sessions by its tab's filter and one session's touches as its details pane lists them among them, and the Inbox's items, the explorations in Open and the live sessions from the platform.

AFK-2076 read each count through a production server's routes on it: `/api/activity` had 300 cards, `/api/inbox` 450 items, `/api/explorations` 151 and `/api/sessions` 300.

No account it makes has a token file, and the Do cap is 0, so nothing the server starts can spend. It prints the hub's id and four units' Dos on Activity with runner tokens, ready for `--product` and `--runners`. `HARNESS_DB` and `--db` carry no password: both scripts read it from the file `AFK_PG_PASSWORD_FILE` names, as the store does. Rehearsing on the board's own data is AFK-653's, under AFK-754's licence. The recipe for making such a copy inert is below.

**How to run one.** `scripts/rehearse-load.mts` drives a server on that board for `--minutes`. It brings:
- **Scripted runners,** one per session named in `--runners <id>=<token>,…`. Each speaks the runner protocol through a real runner's own channel (`runner-channel.ts`, AFK-1094): a hello every 2 s (the server adopts the session from it; the script calls `hello` at that pace itself, where a runner from the `hub` delivery that carried AFK-11118's change at 08:12 UTC on 30 Nov 2026 says one at most every 10 s), outbox batches of stream deltas (10 a second) and assistant messages, a tool call on the session's `harness` MCP server (a client session's too since AFK-8603) with a call id (so `saveRunnerCall` runs), and a memory exchange after each. No CLI runs, so nothing is spent. Each session's `runner_token_hash` must be the sha256 hex of its token before the server boots, and is cleared when its link retires, so set it again before each run.
- **Six headless tabs** on `/`, the product page, `/inbox`, `/activity` and `/explorations`, counting the live channel's `changed` frames. They need playwright-core: `AFK_PLAYWRIGHT_CORE` points at one in an `npx playwright` cache, and `AFK_CHROMIUM` at a cached headless shell when the module expects another build.
- **`--flood`** (AFK-726): the runners stream as fast as the server takes it, for a session's messages stored per second (below).
- **The writer,** `--writer <n>` session events a second, appended through the store from the script's own process as a second writer: the SDK's, which are quiet, with a status every tenth, which nudges. `--db` then names the server's schema in `search_path`.
- **A probe** timing `/api/products/<id>` and `/api/inbox` every 2 s. Only a 200 is timed, and anything else is counted under `probeFailures`.
- **A pool sampler** of `pg_stat_activity`.

**Serve a production build,** as the real board runs: `pnpm build` with `HARNESS_DB="pglite:"`, as `scripts/serve.sh` builds (the store is Postgres, so `:memory:` fails the build at page data: "HARNESS_DB must be a postgres:// URL or pglite:"). At a commit that carries AFK-12411's change (on main from 1 Dec 2026), that build skips Next's type check, which before it ran out of Node's default heap and failed the build; at a commit without it, give the build `AFK_BUILD_SKIP_TYPES=1`. Then copy `.next/standalone`, `.next/static` and `public` into a directory, as `scripts/serve.sh` does. Run `node server.js` there with `NODE_ENV=production`, `PORT`, `HOSTNAME=127.0.0.1` and an `AFK_PTY_PORT` of its own. In production the side port, which carries the live channel, defaults to 2352, the deployed instance's. Give it `AFK_HOME` and an empty `AFK_SECRETS_DIR` in a scratch directory, `AFK_IMAGES=0`, no `AFK_URL`, and `AFK_PG_PROFILE=60` for statements and database time. Then delete the clone's `.next`, or vitest also runs the copies of the tests under `.next/standalone/src`, against stale code.

`AFK_PLAYWRIGHT_CORE` must name the module's `index.mjs`, not `index.js`; the CommonJS entry has no named `chromium` export. Where the cached headless shell is an older build than the module expects, point `AFK_CHROMIUM` at `~/Library/Caches/ms-playwright/chromium_headless_shell-<n>/chrome-headless-shell-mac-arm64/chrome-headless-shell`. The tabs count their `/api/` GETs by status (`tabApiGets`).

Not `next dev`, for two reasons. The scan guard is on there, and on a board whose later months' partitions are empty, it refuses `/api/products/[id]`'s `measures` read, so the page answers 500. And the dev compile overhead swamps the latencies. Under `next dev` the store module also loads in several bundles, each logging its own profile, so add the non-zero lines per minute.

**Making a board copy inert** (AFK-653's rehearsal, under AFK-754), before any server boots on it. The Ops policy's *A load rehearsal on an inert copy of the board* licenses it (allow entries 791ca26a, 8ce7fcbe and fc3855b4):
- **The copy.** The source is a cluster the ops manager restores into `afk-rehearsal-<ref>`, reached by `kubectl exec`. (While the board was on SQLite, it was `sqlite3 -readonly ~/.afk/afk.db "VACUUM INTO …"`.)
- **The teardown.** An exit trap deletes the copy, the container and its volume, the namespace and the scratch home.

Then on the copy:
- null `sessions.cli_session_id`, `runner_token_hash`, `runner_pid` and `runner_port`;
- null `creator_session_id` on todos, epics and products;
- point every `accounts.token_path` at a file that does not exist, so any spawn fails before it spends;
- delete `push_subscriptions`, `alert_group_states` and `alert_sources`, and null `limits.collector`;
- set the Do cap to 0.

AFK-718's rehearsals ran in a throwaway `postgres:18` container on Colima, a schema for each run, the servers one after the other on the same port. A Postgres of your own in a Do's pod serves as well ([Cloning and running a checkout of your own](../checkout/cloning-and-running-a-checkout-of-your-own.md), *A Postgres of your own*), with a `DROP SCHEMA <schema> CASCADE` as the teardown. To time a memoised read, add a unique query parameter to each GET so the read memo computes every one (AFK-979).

A third, met by AFK-726: **a production build leaves `.next/standalone` in the checkout, a copy of `src` with its tests,** which vitest then runs beside the real ones (each file twice). Remove it before running the suite in that checkout.

Two traps, met by AFK-653's first runs:
- **`accounts.token_path` is unique,** so give each account its own dead path (`'<scratch>/no-such-' || id || '.token'`).
- **Start the server with `exec`, and kill each recorded PID's whole process tree in the trap.** Killing the subshell round `node server.js` left the server running, serving from a deleted directory. The next run's "server up" check then hit that orphan on the same port. Refuse to start while a rehearsal port is held, and count the server as up only when its own PID holds the port. Run the load in the background and `wait` on it, with traps on INT and TERM, so that stopping the script still runs the teardown. macOS's bash 3.2 has no `${a[-1]}`.

**A session's messages stored per second (AFK-726), 11 Oct.** `--flood` makes each scripted runner stream as fast as the server takes it: 200-entry batches (a real runner's largest), each sent the moment the last is acked, an assistant message closing each, and `runners.storedPerSecond` per session. Production builds of main at ab5df9e and of AFK-726's branch, each on its own seed of the synthetic board (1.5M events) in a throwaway `postgres:18` on Colima, 4 runners, no tabs, no writer, 4 minutes each. The after board was seeded by main's seeder, so the server built migration 13's index on it at boot.

| | Before | After |
|---|---|---|
| Messages stored per second, per session | 559–560 | 22,008–22,054 |
| Statements per minute | 412,000–420,000, then 184,000 and 15 as the pool choked | 45,000–62,000 |
| Statement timeouts | 7 by minute 4 (the ready, park, simulator, Mac and Inbox sweeps, a request) | none |

Before, every message was two awaited round trips (the INSERT, then `runner_seq`); after, a batch is one. Each batch leaves one row after the pump prunes its deltas (3,826 rows for 3,534 batches before, 105,767 for 105,475 after), which confirms the after server stored and took every entry. Paced at a real CLI's 10 deltas a second, both keep up; the flood is the headroom.

**Measured on the board's own data, 11 Oct (AFK-653, under the licence).** A `-readonly VACUUM INTO` of the board at 16:33 UTC was made inert, copied into a throwaway `postgres:18` (it verified, with 129 NUL characters cleaned), and served by a production build of main at 018756a, which carries AFK-718. The load was 4 scripted runners on sessions whose todos are on Activity, 6 tabs, and the writer at 5 events a second, for 10 minutes:

| Over the run | |
|---|---|
| Statements per minute | 14,100–14,800, flat |
| Database time per minute | 48–62 s, flat |
| Runner outbox entries applied | 23,498 (about 2,350 a minute); 760 tool calls and 760 memory exchanges; none refused |
| Live-channel broadcasts per tab per minute | 29.9 (the writer's statuses) |
| Product page API, p50 / p95 | 43 / 65 ms |
| Inbox API, p50 / p95 | 2 / 5 ms |
| Probe failures | 0 |
| Pool | never saturated; no lock waiters |

**Again on the installed release, e6d60cb (11 Oct, 19:52 UTC),** which adds AFK-729's per-URL memo, AFK-726's session write path and the fences (ff48f07), the same way:

| Over the run | |
|---|---|
| Statements per minute | 5,000–5,700, flat |
| Database time per minute | 19–28 s, flat |
| Runner outbox entries applied | 23,964; 776 tool calls and 776 memory exchanges; none refused |
| Tabs' API reads | 666 answered 200, 5,510 answered 304 |
| Live-channel broadcasts per tab per minute | 29.8 |
| Product page API, p50 / p95 | 2 / 4 ms |
| Inbox API, p50 / p95 | 32 / 60 ms |
| Probe failures | 0 |
| Pool | never saturated; no lock waiters |

The probe's per-minute buckets repeat minute numbers and often hold one sample, so read the run's overall percentiles above, not the per-minute lines. The trap's proofs read empty for the run's processes, `docker ps -a` and `docker volume ls` for `afk653-rehearsal`, and the run directory. Nothing of the board's content left the run.
- **Those proofs hold because the volume was named.** The run's Postgres kept its data on `afk653-rehearsal-vol` (`docker run -v "$NAME-vol:/var/lib/postgresql"`), and `docker volume ls --filter name=` matches part of a name.
- A plain `docker run` of `postgres` makes an anonymous volume instead, named by a hash. `docker rm -f` leaves that behind, and a check on the run's name can't see it. AFK-726's synthetic rehearsal left 15 GB that way on 11 Oct.

**Measured on the synthetic board, 11 Oct.** Production builds of main just before AFK-718 (46a754f) and of AFK-718's landing (eab06fc), on identical seeds. Load: 4 runners, 6 tabs, 10 minutes per run, with the writer at 5 events a second (one status in ten). The load average was 2–8.

| Per minute | Before | After |
|---|---|---|
| Live-channel broadcasts per tab | 60 (the cooldown's ceiling, one a second) | 30.4 (the writer's statuses, one every 2 s) |
| Statements | 15,400–22,000 | 10,300–16,200 |
| Database time | 43–61 s | 25–33 s |
| Runner outbox entries applied | 2,350 | 2,340 |
| Product page API, p50 / p95 | 4 / 10 ms | 7 / 26 ms |
| Inbox API, p50 / p95 | 25 / 67 ms | 14 / 44 ms |
| Probe failures | 0 | 0 |
| Pool | never saturated; no lock waiters | never saturated; no lock waiters |

**The runners alone,** 5 minutes each with no writer, isolate what AFK-718 changed:

| Per minute | Before | After |
|---|---|---|
| Live-channel broadcasts per tab | 60 | 2.4 |
| Statements | 14,900–21,700 | 6,800–12,400, about 7,000 once steady |
| Database time | 45–56 s | 9–20 s, about 10 s once steady |

- **The broadcasts were the multiplier.** Every outbox entry's `runner_seq` write, each tool call's `saveRunnerCall` and prune, and each memory exchange's import check nudged every tab. That pinned the live channel at its ceiling of one broadcast a second for as long as a session streamed. Each nudge refetched every mounted hook, and each refetch was a fresh read, because the same writes had evicted the sessions cache, and the prune's DELETE had cleared it all. After, streaming sessions nudge about twice a minute.
- **On a production build the latencies are small either way.** At this load the server is not the bottleneck it was under `next dev`. What AFK-718 removes is the work: half the statements and a fifth of the database time from the runners.
- **The pool sampler saw no saturation in any run.** `pg_stat_activity` shows a connection busy only while Postgres executes. The wait was in the server's Node process and postgres.js's queue, which is what the profile's database time counts.

**Measured earlier the same day on a board copy,** with the user's consent, on `next dev`. The copy was 4.2 GB; the runs were main at bd859d1 against AFK-718. Before ran twice: the first beside peers at a load average of about 30, the second starting near 4. After started near 4. Treat its latencies with care: the probe then timed every answer, failures included, and under `next dev` the scan guard can make `/api/products/[id]` answer 500 fast. Its broadcast and statement counts stand.

| Per minute | Before (2nd run) | After |
|---|---|---|
| Live-channel broadcasts per tab | 58.7 | 0.7 |
| Statements | 19,600–26,100 | 4,900–8,000 |
| Database time (as `AFK_PG_PROFILE` counts it, the client's wait included) | 296–1,813 s, climbing | 51 s falling to 10 s |
| Runner outbox entries applied | 1,270 | 2,060 |
| Product page API, p50 / p95 | 131 / 975 ms, 0.7–1 s / 3.6 s by minute 9 | 52 / 276 ms, 44 / 60 ms from minute 5 |
| Inbox API, p50 / p95 | 161 / 981 ms, 0.9 s / 1.3–1.5 s by minute 9 | 8 / 144 ms, 5 / 74 ms from minute 5 |
| Pool | never saturated; at most 1 lock waiter | never saturated; at most 1 lock waiter |

On `next dev`, after kept up with twice the runner traffic at about a quarter of the statements. The first run of main fell behind from minute 7.
