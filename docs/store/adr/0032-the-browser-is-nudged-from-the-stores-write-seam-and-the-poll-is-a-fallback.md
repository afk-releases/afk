<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0032 The browser is nudged from the store's write seam, and the poll is a fallback" (2f59cc0e-fc87-4193-a076-375eb60d76cb); change it there. -->

# 0032 The browser is nudged from the store's write seam, and the poll is a fallback

**Accepted**, AFK-274, 2026-09-18. Builds on [ADR 0031](0031-the-terminal-is-a-loopback-websocket-on-a-side-port-opened-with-a-one-time-ticket.md), which owns the side port this uses.

## The decision

The platform tells an open page *that* something changed, over `/live` on the side port. The page then refetches whatever it is showing, through the endpoints it already had.

Three things follow from that sentence, and they are the decision:

- **A nudge names nothing.** No table, no id, no product. Every hook refetches on every nudge.
- **It comes from the store's write seam.** `openStore` is handed an `onWrite`, and the database decides what counts as a write (on SQLite, `sqlite3_stmt_readonly`; on Postgres since AFK-794 alone, the statement's own kind, below), so no table module announces anything. Some things call `nudge()` by hand, being state a view reads that is in memory and not in a row. Among them are a hub's release train in `release-train.ts`, the set of todos being classified in `todo-kind.ts`, and, until AFK-2282's part 4 (afk 5301557, 10 Nov 2026) removed a Mac's own terminal, the live shells in `terminal.ts` (AFK-288, added after this was accepted). The shells are the case that shows what the gap costs rather than what it saves: the command card had to know when a placement reached the prompt, and there was nothing to tell it.
- **The poll survives, at sixty seconds**, dropping to five the moment the channel is down.

## On Postgres: NOTIFY

The Postgres store (AFK-654, [The Postgres store](../architecture/the-postgres-store.md)) keeps the decision and moves the seam:

- **A write sends `NOTIFY afk_write`.** A statement Postgres runs as an INSERT, UPDATE or DELETE sends it, and the store with `onWrite` LISTENs and calls it.
- **Inside a transaction it is sent once, after the commit, and only where a write changed rows** (AFK-727). A browser never refetches a write that rolled back, since a rolled-back transaction sends nothing, and the global lock is not held while it goes. Under better-sqlite3 the synchronous stack gave that guarantee; here the order of commit and send does.
- **It reaches every server on the database,** not only the one that wrote, which is what replicas need.
- **`prepareQuietly` is still the one way past it,** by name.

The channel is per schema, so the tier and its rehearsals do not nudge each other.

**This process hears its own write at once** (AFK-723). The NOTIFY comes back through LISTEN a round trip after the write returns, so the store also takes an `onChange`, called the moment a nudging write of this process commits. The platform passes `noteChange` from `live.ts`, which with every nudge bumps `changeCount()`.

**The NOTIFY names the tables written** (AFK-729, [ADR 0062](0062-an-unchanged-read-is-answered-from-memory-and-a-tab-that-holds-it-gets-a-304.md)), as `{ from, tables }`, so a server hearing another process's write bumps those tables' generations. The browser is still told nothing but *that* something changed.

**What the server keeps for its callers stands on table generations** (ADR 0062). The read memo, which the shared Inbox is now part of, recomputes an answer only once a table it read has been written. Generations are bumped as the write runs, so a page that refetches after its own write is never served the read from before it.

**The two nudges are two functions.** `nudge()` is the hand nudge, for state in memory, and also bumps `memoryVersion()`, which every memoised read holds. The store's seam calls `nudgeForWrite()` (`live.ts`), which leaves `memoryVersion()` alone.

## Why the nudge carries no topic

A nudge that named what it touched would have to be kept in step with every write in the store — several hundred statements across nine table modules — and the failure mode of getting it wrong is a view that silently stops updating. That is the worst failure this codebase produces: nothing is thrown, nothing is logged, and it looks like the data was simply the same.

The cost of being coarse is a handful of fetches per change. A page mounts perhaps five hooks, so one write costs five reads that would have happened anyway within five seconds. Topics by table are the next step if the bursts ever matter, and would be their own todo.

## Why one seam and not a call per write

There is exactly one place every store module's statements pass through: the connection `openStore` opens (`connection.ts`). Standing there means a write added next month nudges without its author knowing the channel exists, which is the property worth having.

It is an injection slot rather than an import, in the idiom the repo already had for `repoStat`: the store keeps no opinion about who is watching, and a store opened by a test, a script or `next build` is left alone.

**One named way past it** (AFK-503, [ADR 0047](0047-a-stream-delta-is-deleted-once-its-message-lands.md)). `prepareQuietly(db, sql)` in `store/connection.ts` prepares a statement whose writes send no NOTIFY, so they do not nudge. It is for writes no nudge-driven view reads that run often enough for the nudge itself to cost: stream-delta deletes, the delta sweep's cursor, and (AFK-504) every `sdk` event `appendSessionEvent` writes. It is per statement and by name, so `grep prepareQuietly` lists every exempt write.

**The runner's bookkeeping is quiet too** (AFK-718, 2026-10-11): `runner_seq` once per outbox entry, the runner's hello and token, and each tool call's kept result, along with a Mac's poll unless it was offline, and the Mac job prune. On the Postgres store they also take `{ evicts: false }`, leaving `db.cached` alone. Before this, a session streaming nudged every open tab about once a second through `runner_seq` alone. On the load rehearsal's synthetic board, four streaming runners kept the channel at its ceiling of 60 broadcasts a minute per tab, against 2.4 after ([The Postgres store](../architecture/postgres-store/the-load-rehearsal.md), *The load rehearsal*).

**A write that changed no rows does not nudge** (AFK-718): an `ON CONFLICT DO NOTHING` that met its row, an UPDATE that matched none, a prune with nothing to prune.

**The `sdk` append is quiet** (AFK-504, 2026-10-02). The SDK's own messages, deltas included, are almost every row `session_events` gets. They reach their viewers over the session's SSE stream, and nothing a nudged view fetches changes with them, so nudging for them had every open board refetch `/api/backlog`, `/api/explorations` and the rest once a second, about 150ms of the server's one thread per tab, for as long as anything was working. Every other event type still nudges. The audit found nothing a board must see at once that only an `sdk` event changes. Background tasks are read only server-side, compacting goes through `setStatus`, and Explorations' "· 3m ago" may lag up to a minute. Measured on a dev server, one 22-second streamed answer cost 29 broadcasts before and 10 after. The 10 were status, result, rest and session-row writes, and none came while the text streamed.

**A nudge inside a transaction cannot show a browser a torn read.** On SQLite it fired on the transaction's first write, but the synchronous stack kept the refetch out until the commit; on Postgres the NOTIFY is sent after the commit (*On Postgres*, above).

## Why leading edge and a one-second cooldown

A running session writes to the store often: its status, a permission request, a todo it closes, a doc, spend at the turn's end. (Its transcript lines did too, several a second, until AFK-504 made the `sdk` append quiet.) A plain debounce would therefore broadcast continuously for as long as anything is working, and each broadcast is a refetch per mounted hook — **more traffic than the polling it replaces**.

So the first write after a quiet moment goes out at once, which is the case the change is for, and the rest of a burst collapses into one trailing broadcast. At worst that is about what a page cost when every hook polled at five seconds; at rest it is nothing.

## Why a session needs no nudge of its own

Every change to a live session's state — status, a permission request and its resolution, a grill, a model change, the end — goes through `LiveSession.emit()`, which calls `appendSessionEvent`. That is a write, so the seam already carries it. `emit()` says so in a comment, because a session state that stops being written is a state the browser stops hearing about. The `sdk` events `pump` emits are the exception: they are written quietly, so a state that only an SDK message changes reaches a board at its next poll. Anything a board must see at once gets its own event.

## Why the poll stays

It is the net for whatever nobody wired. Every memory-only state a view reads today does nudge, but nothing enforces that: the next one added will be missed, and some future process may touch the database from outside this one. A minute is short enough that neither goes stale in a way a person notices, and cheap enough to be invisible.

**Anyone deleting the poll should first establish that nothing but the socket ever delivered a change.** That is the question AFK-274 left open, and this paragraph is where it will be answered.

## What was left alone

- **The session transcript's SSE stream.** It resumes from `Last-Event-ID` and reconnects by itself.
- **Writes.** `mutate()` and the MCP route are request and response.
- **`ReleaseBanner.tsx`'s version poll** was left alone here, being about the running binary rather than the store. Since AFK-723 there is no such poll: the build rides `/api/status` as `version`, refetched on every nudge, on the socket's reopen after a restart and on return to the page.
- **A hook that fetches once** (`pollMs: null`) does not join the channel at all: a dialog's list of clients means what it says.

## What it costs when it is not there

Nothing is shown. A browser that cannot make the socket — a proxy that will not upgrade, a side port that never bound — polls at five seconds, which is what every view did at every moment before this. There is nothing for a person to do about it, and a mark that stayed lit wherever the upgrade fails would only train them to ignore it.

Every hook also refetches when the socket reopens and when the page becomes visible. The second is what makes a backgrounded PWA current: iOS ends websockets when the app goes away and does not tell the page. It is also how a hidden tab catches up: a nudge or a reopen while the page is hidden refetches nothing (AFK-718).

**An idle page is treated as a hidden one** (AFK-2328, `idle-client.ts`). A page with no input for five minutes is idle. Input is a key, a press, a touch, a wheel, a pointer that moved, or focus, and never a scroll event alone. While the page is idle, a nudge or a reopen refetches nothing, and every poll slows to once a minute, channel up or down: `useDetail`'s entries, the views that time their own poll (`usePollCadence`), and a session's screens list. The first input, or the tab being shown, catches every hook up once. So a tab left open on a desk, or in a session's browser after its last call, is a minute behind at most and says nothing about it, which is the UX standard's rule. Pushes are untouched. The Inbox badge and the tab count ride `/api/status`, so on an idle page they lag by up to a minute.

**One fetch per change** (AFK-718, AFK-729). `useDetail` and `useDoc` keep one request in flight and at most one after it (`singleFlight`, `client-data.ts`). However many nudges land while a fetch is on its way, they cost one more fetch.

Every `useDetail` on a URL shares one entry, which fetches once per nudge however many of them hear it. The entry sends its ETag as `If-None-Match`, and a 304 keeps what is on screen ([ADR 0062](0062-an-unchanged-read-is-answered-from-memory-and-a-tab-that-holds-it-gets-a-304.md)). A response for an endpoint the hook has since left is dropped. One whose JSON is what the last one said is not set, so nothing below it re-renders. One that did change is shared with what the hook holds (`shareEqual`, `share-equal.ts`, AFK-725): every part deep-equal to the last answer keeps its old object, array items matched by `id` (or a Backlog row's `todo.id`) before position, so a memoised row whose data did not move skips the render the rest of the page gets. Only a 404 marks a view missing, cleared on the next success: a 5xx leaves what is on screen standing. `StatusProvider` and `InboxProvider` hand their readers the same context object until the data changes.
