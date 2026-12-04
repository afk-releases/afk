<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0062 An unchanged read is answered from memory, and a tab that holds it gets a 304" (6f88b11b-2888-4db4-9f08-3d2061949b32); change it there. -->

# 0062 An unchanged read is answered from memory, and a tab that holds it gets a 304

**Accepted**, AFK-729, 2026-10-11. Builds on [ADR 0032](0032-the-browser-is-nudged-from-the-stores-write-seam-and-the-poll-is-a-fallback.md), which stays: a nudge still names nothing.

## The decision

A read the server has already answered, and whose inputs have not moved, is answered again without being recomputed. A tab that already holds the answer gets a 304 with no body.

Two layers make that true:

- **Every JSON GET the browser reads carries an ETag**, the sha1 of its body, and `Cache-Control: no-cache` (`readRoute`, `read-memo.ts`). `useDetail` and `useDoc` send it back as `If-None-Match`. A 304 keeps what is on screen; its `res.ok` is false, so it is a success there, never a failure and never missing. This saves bytes, parsing and re-rendering on every route.
- **A memoised route remembers its last answer per URL** (`readRoute(handler, { memo: true })`, `remember`). With the answer it keeps what computing it read:
  - **every table its statements named**, at the generation that table had when the computation first named it;
  - **whether it read the live map**, and if so the map's fingerprint;
  - **the hand-nudge counter** (`memoryVersion`, `live.ts`).

  While none of those has moved, the next request is answered from memory before any SQL runs, and requests that miss at the same moment share one computation.

## How the inputs are recorded

**Tables.** The store keeps a `Generations` (`store/reads.ts`): per table, a count of the writes seen. It is bumped in `connection.ts`, where `db.cached` has stood on it since AFK-653, a quiet write included. (The SQLite store, until AFK-794, bumped its own in `trackGenerations`.)

- **A write bumps what `tablesWritten` names:** its INSERT or UPDATE table, for a DELETE every table its cascades reach, and every table the triggers on those tables write, read from each trigger function's source once the migrations have run (AFK-8570): `todo_history` and `journeys` from `todos`, `exploration_standings` and `role_standings` (AFK-10422) from `sessions` and `session_events`, and `exploration_latest` and `exploration_prompts` from both (AFK-8839), which the `sdk` append fires too but, evicting nothing (below), bumps no generation for. Where the trigger reach can't be read, every write bumps `*`. A write that changed no rows bumps nothing. A statement whose tables cannot be read, and `exec`, bump `*`, which every read depends on.
- **A read is recorded by every identifier its text names, not only its FROM and JOIN clauses.** `FROM a, b`, a CTE's body and a subquery's would otherwise be missed. An identifier that is a column or a keyword is never written, so its generation never moves; it costs a lookup.
- **A table is kept at its generation when first named**, so a write before the read is in what was read, and one after it leaves the answer standing on a generation that has since moved. No check is needed for writes that land while it computes.
- **A `db.cached` hit records its tables too**, since it sends no statement.
- **An answer used inside another passes on what it read**, and stands no longer than it.
- **The chrome's `/api/status` does not use the Inbox's answer** (AFK-1806). Every read of the shared Inbox rewrites a kept summary: the open items' keys, their products, who each is for, the stuck sessions, and the todos with a question card or stuck row, which the cells' schedule reads in place of the Inbox (AFK-1814). It also holds each open item's kind, its `at`, the sessions it is from and whether it is addressed, which Overview's Needs you counts (AFK-2107, `needsYouItems` in `overview-read.ts`). It never holds a snippet, an unread mark or a live status, since every move of the summary nudges every tab. `/api/status` and `/api/overview` read that summary (`chromeInbox`, `inbox-summary.ts`, below the Inbox since AFK-6495: it is kept from a read of the shared Inbox that `inbox-wire.ts` hands in at boot). Its memo depends on the summary's own generation, a `Generations` of its own that moves only when the summary changes, rather than on the Inbox's tables. Each `/api/status` or `/api/overview` request, whether the memo answers it or not, first starts a refresh without waiting for it (`freshenInboxSummary`). A refresh runs where a write has happened since the summary was read or `INBOX_KEEP_MS` has passed, and it is single-flight. A refresh that moves the summary nudges once, so the badge follows a write by one Inbox read. Only the first request a process serves waits for a read.
- **The Roadmap at a product's own pace is a reading kept off the request path** (AFK-1832, `roadmap-kept.ts`), per product and reader's sight, with the orders it was worked out from. The Roadmap's GET and an unstarted todo's journey read it as it stands: the journey's projected start from its page, and its standing, where the order decides it, from its orders (`keptOrders`). A reading is judged as a memoised answer is (`keepRead`, `keptMoved` in `read-memo.ts`): outdated once a table it read is written, the live map it read moves or a hand nudge comes, or at the end of the orders' 10 s bucket (`ROADMAP_KEEP_MS`). A look at an outdated one starts a refresh outside counts and doesn't wait for it. It joins a refresh only while nothing has moved since that one began (`readStamp`); otherwise it shares the one that starts next. Only a product's first look waits. *10 Nov 2026, AFK-4090:* a refresh that fails leaves the reading it had, and Plan's GET sends `readAt`, when it was worked out, so the page says its age once it is past `KEPT_MAX_MS` (15 minutes); only a product with no reading answers the failure, and each failed refresh logs once, inside the refresh. *20 Nov 2026, AFK-7156:* a look at a reading past `KEPT_MAX_MS`, which a quarter hour with no look leaves as surely as a failing refresh, is answered with it at once while its refresh goes on, where it had waited for that refresh up to 10 s; `STALE_WAIT_MS` is now only the wait of Plan's `?fresh` (`planCaughtUp`, AFK-5854). *21 Nov 2026, AFK-8781:* that first look waits `PLAN_COLD_WAIT_MS` (300 ms) at most where it asks with `reading=say` (`PLAN_SAYS_READING`), as Plan's page and Up next's region do (`planLook`): past it, the GET answers `{ reading: true }`, which the memo keeps on the reading's own generation, and the refresh the look gave up on nudges once it ends. A cold read that fails is the answer to every reader with nothing kept for `PLAN_FAILED_MS`, a minute, and bumps that generation, so the page's look answers `{ unread: true, retryAt }`; no reader starts it again before then. A look that doesn't ask, as a tab on the release before, still waits for the reading. A refresh that moves the reading bumps a `Generations` of its own, the one table the GET's per-person memo stands on, and nudges once: on any change but its instant where something it read moved, and only on a change of rows, refs or todo states where only its time ran out. One that replaces a reading past `KEPT_MAX_MS` bumps and nudges whatever moved, so a page drawn with the old reading's age reads the new one (AFK-7156). The GET freshens before its memo, as `/api/status` does. A move on the Roadmap and a pace's PUT work a reading out after their write (`roadmapAfterWrite`), and the move answers from it. `?pace=` still works its own Roadmap out in the request, and the route budgets hold it there (`roadmap#pace`). *31 Oct 2026, AFK-3828:* this is Plan's reading now. The files and names are `plan-kept.ts`, `PLAN_KEEP_MS`, `planAfterWrite` and `plan#pace`, read by Plan's GET at `/api/products/[id]/plan`; the Roadmap's route has gone. *17 Nov 2026, AFK-3494:* a todo pane's own acts work no reading out in the request, since `planAfterWrite` ran p50 3 s on the hub against Q2's 2 s. The journey answers `readAt`, when the kept reading its standing and start came from began, never later than the look; the routes the pane's acts call (the todo's PATCH, its place, needs and activity routes, and a product's place) answer `writtenAt`, the server's time after the write. Until a journey read at or after it lands, the pane's line draws no start and no standing the order gave, only what its own read of the todo says, else *Plan · updating…*, and asks again each second for 15 s at most (`journey-hold.ts`).

**The live map.** `session-manager.ts`'s map is a `LiveMap`, whose every read marks the computation. Its version is a fingerprint of what a board reads of it: each session's id, status, rest, whether a route woke it, and whose turn it is.

**Everything else held in memory is one counter.** Run state, the release, the todos being classified, the terminals, the Macs, the queue status and the repo index all call `nudge()` by hand, because nothing in a table says they moved. The repo index only started to (AFK-729), on a refresh that changed it. Every hand nudge bumps `memoryVersion`, and every memoised answer holds it. The store's own nudge (`nudgeForWrite`, `live.ts`) does not, since its writes are already in the generations.

This is coarser than recording which in-memory source a route read: a run starting recomputes every memoised URL once. It was chosen so that a source added later is covered the moment it nudges, which it must do anyway for the browser to hear of it, with nothing else to wire.

## Why the ETag is the hash, not the vector

The generations and counters are per process and start at zero with it. After a restart, which every install and every tier restart is, a vector could repeat for data that changed across it, and a tab would be told 304 for something it does not hold. A hash cannot match different content. So the vector decides only whether the server may answer from memory, and the hash decides whether the tab already has it.

## The net, and time

- **Nothing stands longer than 30 s** (`MEMO_KEEP_MS`), whatever its vector says. This is the backstop for a dependency no vector records. The product header's per-request git reads (`/api/products/[id]`) (unpushed commits, commits since the architecture pass) rely on it. 30 s is half the fallback poll, so a missed dependency never outlives what ADR 0032's poll promises. The memo keeps at most 2,000 answers, the oldest stored going first (`MAX_ENTRIES`). From the `hub` delivery that carried AFK-12742's change at 05:47 UTC on 2 Dec 2026, a minute clock also drops every answer whose `at` + `MEMO_KEEP_MS` has passed, since no request can be served it any more (`sweepDead`), bar one with a recompute still armed for the end of its settle, so a key asked once and never again, as each shared orders reading's `cell schedules <uuid> …` is, no longer stands until 2,000 newer answers push it out; and the memo counts its answers and the sizes they noted by kind of key, for the hub's heap reading (`memoKeeps`, [The hub's server readings](../architecture/the-hubs-server-readings-memory-lease-reads-and-unclean-ends.md)).
- **A time-dependent answer adds a bucket.** The Inbox's is 10 s (`INBOX_KEEP_MS`), for a demo turning late and a stuck session's last words, which change without a write that nudges.
- **A caller may take the last read where only its time has run out** (AFK-3914, `remember`'s `lastRead`). Within `MEMO_KEEP_MS` of when it was read, and only where nothing it read has moved, the answer is given as it was while one computation runs behind it, outside the request, and the next look reads that. `/api/inbox` asks for it (`sharedInbox({ lastRead: true })`), so a look in a quiet hour doesn't wait for a whole fresh read; the chrome's summary and the push tick don't, and a write still reads afresh, a person's press at once and the line's past the settle below, so an answered card leaves the Inbox at once. An answer used inside another passes its `until` on, so the outer one keeps nothing of its own until the read behind lands.
- **The Inbox and status settle for 5 s while only the line moves** (AFK-9105, `remember`'s `settleMs`, `INBOX_SETTLE_MS` in `inbox-summary.ts`). While sessions work, the live map and their tables move every second, and the shared Inbox, `/api/inbox` and `/api/status` were worked out again at nearly every move, mostly to what the tabs already held. Each now stands for 5 s after it began even where a table it read, the live map or a hand nudge has moved, within its bucket, unless a person's press came since it began. A press is a write or a hand nudge committed inside a person's own request that is not a GET (`inPress`, `notePress` in `request-note.ts`): marked at the write outside a transaction and at the commit inside one, in `store/connection.ts`, and at `nudge()` in `live.ts`. A session's tool calls and event posts are POSTs whose notes read `source: "line"`, so they are never one, nor is a person's GET that writes. Each answer keeps the presses so far when it began, as it keeps `memoryVersion`, so a press while it computes is caught by the next look. A move of the Inbox's summary read by a read begun after a person's press counts as a press too (`noteFollowingPress` in `keepSummary`), which status alone reads (`follows`), since it reads the summary as a table and the summary moves a moment after the press. A look answered from a settled answer whose reads have moved arms one recompute at the end of its settle (`settleBehind`), nobody's request, counted as `settled` in the memo's lines, and it nudges with `nudgeForWrite()` where the answer changed (an ETag, on a route), so the last move of a burst never waits for the fallback poll; nothing runs with no look. A decision on the read takes `fresh`, past the settle: the push tick reads the Inbox so before it sends a window's push (`readFresh`, `inbox-push.ts`), so a push never names an item that left inside it. The Working pill, the Ready queue and the meters on status are a settle behind at most, ending in a nudge. A person's act that sends no request that is not a GET, such as closing a session's pane opened from the Inbox (its viewers come from the GET stream), shows within the settle.
- **From the `hub` delivery that carried AFK-12538's change at 22:58 UTC on 4 Dec 2026, Activity's board settles to the net** (`settlesToNet`, `ACTIVITY_SETTLE_MS` in `src/app/api/activity/route.ts`). The whole board (`activity board`) stands on two memos of its own: the cards (`activity cards`: the todos, live sessions, waits and products, sorted in line order before they are kept) and Up next (`activity up next`: the kept schedule and the orders' cells), so a refresh of the kept schedule works out Up next alone. With `settlesToNet` a settled answer stands not 5 s but the whole `MEMO_KEEP_MS` from when it began, past its bucket too, while only the line has moved; a look past the 5 s settle arms its recompute at once, and the look after it reads the new board, nudged where its ETag changed. A person's press since it began and `fresh` still read afresh, and it never stands past a time an answer names afk reading something again (`stand`, beside `until` on an entry, AFK-11787's rule). A look that finds no board within the net still works it out cold.
- **The memo says what it computed afresh for** (AFK-3914). Each fresh computation is counted against what dropped the last answer: the table written, `the live map`, `a hand nudge`, `every table`, `time`, or `first` where nothing was remembered. Every 10 minutes (`FRESH_LOG_MS`) the server logs one line per memoised read, the eight most computed, as `read-memo: inbox computed 41 times: the live map 22, time 9, sessions 6, first 4`, routes by path whoever asked, and counts again. `read_hub_log` with `grep: "read-memo"` reads which writer drops a read on the hub.

## What evicts nothing

`prepareQuietly(db, sql, { evicts: false })` (ADR 0032's one way past the seam) now means: bumps no generation, on either store. It covers the runner's bookkeeping, as since AFK-718, and two more:

- **the `sdk` append;**
- **the stream-delta deletes.**

The `sdk` append is nearly every row `session_events` gets. Left evicting, every route reading `session_events` (the Inbox's last words, Explorations' last activity) would recompute at every delta while anything streams, which is more than the shared Inbox it replaced cost. Its readers show a stuck or idle session's words, or an age, and the bucket and the net bound them.

## Which routes are memoised

Only a route whose reads are the store, the live map and hand-nudged state takes `memo`. Those are Backlog, Activity, the Inbox, status, Explorations, the products index, the product read (`/api/products/[id]`) and its todos, docs, decks and todo-sessions reads (the product page's tabs until AFK-834), its role sessions (`…/managers/sessions`) and credentials, the todo pane, its references (AFK-784), the epic pane, and the Roadmap at its own pace, per person, standing on its kept reading (AFK-1832).

A todo pane's references read the repo index too, which nudges by hand when a refresh moves it. A refresh starts only when the read is computed, so a commit naming the todo shows within the net, or sooner if a store write recomputes it first.

Every other JSON GET the browser reads gets the hash ETag only, and is computed every time. That includes:

- a session's details, screens and stream, which read a live session's inner state;
- `…/managers/ops`, which asks stg and prd for their commits;
- anything else reading the filesystem or the network per request.

A route added to the list must read nothing else, or lean on the net knowingly.

## In the browser: one entry per URL

`useDetail` is a store keyed by URL. One entry per URL, however many components show it, is ref-counted. Each entry:

- fetches once per nudge, however many of its hooks hear it (`nudged`);
- keeps one request in flight (`singleFlight`, AFK-718);
- holds the ETag;
- shares the data with every hook on the URL, including an optimistic `setData`, which also forgets the ETag so the next answer is set whatever it says.

The decks on the product manager's stage and a todo pane's spend and references were each fetched several times per change before this.

**A page's last answer is kept for 5 minutes after its last reader unmounts** (AFK-3083, `KEEP_MS`), for at most 20 URLs (`KEEP_MAX`), and the URL left longest ago goes first. Before this an entry was dropped at its last unmount, so going back to Backlog, the Inbox or a todo always waited on a fresh request. Now a page you go back to draws its last answer in its first render:

- **A mount always refetches,** with the entry's ETag, so a kept answer is never drawn without a fetch behind it. What changed swaps in, and an unchanged answer is a 304.
- **A kept entry polls nothing and hears no nudge.**
- **The keep empties on the person's own write** (`mutate`), so going back just after one never shows the page as it was before, which would read as the write undone. A page still shown hears the write's nudge as before.
- **It empties when the person signed in changes** (`keepFor`, which `YouProvider` calls with your person's id), since each person is sent only their own scopes' rows ([ADR 0077](0077-what-each-person-can-reach-is-one-route-manifest-checked-at-the-gate-at-the-scope-each-route-touches.md)).

The ref card keeps its own fetch (`useTodoPreview`): it is fetched when it opens and dropped when it closes, since a card that answers with an old state is wrong about the one fact it shows. `useDoc` keeps nothing either.

## A second writer

Today the server is the board's one writer, but AFK-718's load rehearsal appends from its own process, and so can any script while the server runs. So **the NOTIFY carries what was written**: `{ from, tables }`, the transaction's written tables (`context.wrote`) after a commit, or the statement's outside one.

- A server hearing another's NOTIFY bumps those tables (`heard`). That moves `db.cached` too, which until now relied on its 2 s limit.
- A person's press says so in its NOTIFY (`press: true`, AFK-9105), and the server hearing it counts the press, so a look at the other replica, such as the new leader's in a handover's drain, is not settled past it. A payload from the release before has no `press`, and reads as none.
- Its own NOTIFY coming back bumps nothing more.
- A payload it cannot read, or none (an older server's bare NOTIFY), bumps everything.
- A quiet write sends no NOTIFY, so another process's quiet writes reach this one only by the net. They never nudged either.

The SQLite store, until AFK-794, had no NOTIFY, and nothing but the server wrote the real board while it ran on it.

## What this makes small

URL-scoped nudges, a later step and not this one: the server now knows each URL's tables, so it could tell a tab which URLs moved. The user's call on 11 Oct was that this saves only small in-memory requests, since the database already does no work for an unchanged one.

## Measuring it

Set `AFK_PG_PROFILE=<seconds>`, and a server logs, every interval:

`[afk] read-memo: N computed, N answered from memory, N joined a computation, N unmemoised GETs, N answered 304`

`rehearse-load.mts` counts its tabs' `/api/` GETs by status (`tabApiGets`).

**Measured** on 11 Oct on AFK-718's rehearsal harness, a synthetic board (seed-scale, 300k events) in a throwaway `postgres:18`. Production builds of main at ab5df9e (before) and of this change (after) ran for 5 minutes each with 4 scripted runners, 6 tabs and the writer at 5 events a second. The writer's statuses are about 31 broadcasts a minute per tab, and each one is a related write: it changes `sessions` and `session_events`, which every board reads.

"First" is the memo without the product page's role sessions and credentials. "After" adds them, which is how it landed.

| Per broadcast, across the 6 tabs | Before | First | After |
|---|---|---|---|
| Tab GETs of `/api/` | 20.8 | 20.8 | 20.7 |
| …answered 304 | 0 | 19.9 | 19.6 (95%) |
| Requests that reached the database | 20.8 | 12.3 (5.2 memo computations, 7.1 unmemoised GETs) | 8.5 (5.4 memo computations, 3.1 unmemoised GETs) |

| Per minute | Before | First | After |
|---|---|---|---|
| Statements | 10,460–18,080 | 8,710–16,250 | 8,360–16,290 |
| Database time | 26–34 s | 16–27 s | 13–25 s |

Each broadcast here is a related write, so every memoised URL a tab shows is computed again, but once, however many tabs show it. The 5.4 computations are about one per memoised URL on screen. An unrelated write costs none (`read-memo.test.ts`). What still reaches the database on every nudge is the routes left on the hash alone.
