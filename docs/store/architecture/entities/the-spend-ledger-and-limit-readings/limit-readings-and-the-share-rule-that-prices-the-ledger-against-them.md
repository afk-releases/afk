<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Limit readings, and the share rule that prices the ledger against them" (eaa5db00-4574-4a27-aa6a-72105d29f9e3); change it there. -->

# Limit readings, and the share rule that prices the ledger against them

### Limit readings, and the share rule that prices the ledger against them

`limit_readings` hangs off none of the four nouns. It is a fact about a
Claude **account**, not about a client, a product or a todo (AFK-316; per
account since AFK-429). One row per reading of
`rate_limit_event.unifiedWindows`: which account's session reported it, which
window (`five_hour` or `seven_day`), what it reset at, what it read, and
when. A Kiro seat's one window is `monthly_credits` (AFK-6742): read on
afk's server from Kiro's GetUsageLimits (`readKiroUsage`), its utilisation
the credits used over the allowance, with both kept on the row as
`credits_used` and `credits_limit` for the reconciliation in [the spend ledger](the-spend-ledger-a-delta-row-per-cost-its-todos-and-its-checks.md). It runs a
calendar month in UTC to the reset Kiro names (`monthStart`, `monthNow` in
`limit-share.ts`). The gauge draws it in the `week` slot with its own
`startsAt`, so its pace runs through the month, and no five-hour window; a
pool member's `week` carries it marked `monthly`, which the pick rolls a
month at a time (`weekNow`). At 100% the account is stamped until the reset
(`usage_limit_until`), and under 100% the stamp is lifted. A seat with no cap
(AFK-7193) answers an allowance of 999999 (`KIRO_NO_CAP`), which kiro-cli
3.x's engine reads as `hasLimit: false`, so `kiroUsageOf` reads 999999 or
more as no allowance (`limit: null`). Its reading is stored at 0 with
`credits_used` and a null `credits_limit`, the seat is never stamped on its
credits (`creditsUsedUp`), and the reconciliation reads its credits used as
any seat's. The newest reading carries its credits, so the gauge window of
a seat with no cap carries `uncapped: { used }` (null on a rolled month), and
the status bar gauge, its card, Settings' account row, the pool rows and the
pace popover show its credits used this month, "no cap" and the reset in
place of a share. From the `hub` delivery that carried AFK-10873's change at 03:30 UTC on 27 Nov 2026, the gauge reads a stored `credits_limit` of 999999 or 0 as no cap too, as the guard does (`creditsCapped`). A reading is written only where it differs from the newest stored row
of its account and window, in `resets_at`, `utilization`, `credits_used` or
`credits_limit` (`SAME_AS_NEWEST`; the credits since AFK-8161, compared with
`IS NOT DISTINCT FROM` since a Claude window leaves both null, so a seat with
no cap, always at 0, stores each move of its credits). Since 16:58 UTC on 27 Nov 2026 (AFK-10905), a credits reading also keeps the seat's plan, overage and grants as `kiro_seat` (`KiroSeatFacts`, never `userInfo`), which `SAME_AS_NEWEST` compares; [Kiro credits](../kiro-credits-what-a-reading-keeps-and-what-kiro-fills.md) has what they hold and what Kiro fills. Most stored
events repeat the last value exactly. A value the window passed earlier is
still a change (AFK-852): after a provider-side reset that keeps `resets_at`,
the gauge, `/api/status` and the sweep's stop read the post-reset figure.
Both the live write in `pump()` and the backfill (`backfillLimitReadings`)
stamp `at` with the event's own `created_at`. The backfill keeps the same
changes run by run, and `UNIQUE(account_id, window, at, resets_at,
utilization)` with `ON CONFLICT DO NOTHING` (migration 87) makes running it
again write nothing. From the `hub` delivery that carried AFK-10638's change at 22:24 UTC on 26 Nov 2026, the reading refresh's own turn is the exception: `readUsage` records its readings with `by_refresh` set, each stored even where it repeats the newest row (`insertRefreshReadings`), so the newest row's `at` can then be such a turn's read rather than a change ([Claude resets in hand](../claude-resets-in-hand.md)).

**When a window was last read is kept apart** (AFK-2692, `limit_last_reads`).
Because the log stores only changes, its newest `at` is when the figure last
changed, not when it was last seen. So every reading `recordLimitReadings`
takes, changed or not, also stamps `limit_last_reads` (one row per account
and window, `GREATEST` on conflict). It writes at most once a minute per
account and window, holding the last stamp in memory between writes, and
one stamp per window per batch. `latestReading` and the gauge carry `readAt`,
the later of that stamp and the newest row, and `/api/status` `limits[].week`
and `fiveHour` carry it as `LimitWindowStatus.readAt`. It is what a meter's
age is read from (`reading-age.ts`): the status bar's figure says "· 2d old"
past an hour, and the card's reset line, each pool member in Settings and each
account's headline in All clients' Model accounts say "Read 2 days ago" past
15 minutes. An account nothing on the board runs on keeps its last figure
indefinitely, so its age is what says so.

**In a cell, the gateway reads the windows, not the pod** (AFK-6151). A
session's `rate_limit_event` reaches the hub through its runner's outbox,
and the pod's own code holds the runner's token, so it could post a low
reading, or a reset already past, which reads as an empty window. So the
cell gateway's meter reads both windows off each 200 the limiter ran on
(`anthropic-ratelimit-unified-5h-utilization` and `-5h-reset`, `-7d-utilization`
and `-7d-reset`, on the `model-in` line's `meter.limits`), and the gateway
log's route writes them as the token's account's `five_hour` and `seven_day`
readings (`recordGatewayLimitReadings`:
only each window's changes in time order), stamping
`limit_last_reads.gateway_at` at most once a minute. A reading a pod posts
(`recordLimitReadings(…, { pod: true })`, from session-runner's
`rate_limit_event` branch) is dropped for an account and window the gateway
read in the last hour (`GATEWAY_HOLDS_MS`), so the pick, the meter guard and
the week's stop read the gateway's figures. Check's and the ready sweep's
turns run on the hub and are stored as ever, and so are a Mac's sessions'
readings and a cell's whose agent predates the headers.

**Pooled subscriptions with work are kept fresh** (AFK-2755,
`reading-refresh.ts`). Readings come from a cell gateway's meter (*In a
cell, the gateway reads the week*, above), from a session's `pump()`, from Check's
turn (`checkAccount`, a stored account only, never a draft) and from the
ready sweep's short usage turns. Both a session's turn and Check's parse a
`rate_limit_event` through `rateLimitReadings` (`rate-limit-readings.ts`).
Each ready-sweep tick reads every window's last read (`lastReads`, the whole
of `limit_last_reads`) and finds the subscriptions in the pool, own or used,
of a product with work that could start (a candidate or a due rest), a todo
session live or a product session live, and, from the `hub` delivery that carried AFK-10638's change at 22:24 UTC on 26 Nov 2026, each subscription whose holder the Inbox asks to use a reset now, held or not (`keptResetAsks`). Those whose window was last read
more than `CARD_AGE_MS` (15 minutes) ago, or never, get one turn of
`readUsage`: Check's probe on the cheapest model the account maps, with no
catalogue or model rows, its readings recorded. At most one turn is in flight
per account, and none starts within 15 minutes of the last began, whatever
came of it. The throttle is held on `globalThis`, so a restart forgets it.
The tick never awaits a turn, so the pick uses the newest reading it has. A
refused credential is stamped (`markTokenRefused`). A turn that succeeds on a
subscription stamped out of usage, with every window its own reading names
under 100%, lifts the stamp and frees the sessions waiting on it
(`liftEarlyReset`, AFK-6299): Anthropic reset the window before the stamp
said. Paid accounts, and
accounts already refused or unreadable (which the credential recheck takes),
get none. Every Kiro seat whose key isn't refused or unreadable is read on
the same tick and the same throttle, pooled or not and whether or not work
waits (`staleKiroSeats`, AFK-6742): its read is one GetUsageLimits call from
afk's server, taking no turn, and one ListAvailableModels call beside it,
whose list moves the account's aliases up to the seat's newest (AFK-7346).
Through the 15 minutes before a seat's month resets, its throttle is 2
minutes rather than 15 (`seatReadEveryMs`, AFK-8169).

**Per account, stamped when written** (AFK-429, migration 55). A reading
carries the account its session was spawned on, and so does a Claude `spend`
row (session, classifier or eval). On a hub, while a client's gateway
holds one Claude slot for it (AFK-2754's per-client rule), a
session's readings and rows carry the account that slot was written from
(`Written.account`) instead, since its calls go out on it
(`perClientSlotAccount`). A cell whose agent reports `accountSlots: true`
gives each account its own slot (AFK-2758), so its clients' sessions carry
their spawn account. The stamp is kept
whatever the pools do later. A row with no stamp takes the first account of
its product's pool as it stands when read, else its client's, else All
clients' (`RESOLVED` in `spend.ts`). Every read below is per account: its own windows,
and its own rate, priced only from its own rows (`spendTotal({accountId})`). `spendShare` with no account named
prices each account's rows on that account's rate and adds them together. An
account with no readings still contributes its dollars, with no points. The
backfills resolve an account through `accountOfSessionRecord` when they run
(the session's spawn account, else the first of its pool), because the log
never recorded one.

**The window is derived, never stored.** A row names only the reading; the
account's own seven-day boundary — `[resets_at − 7 days, resets_at)`, never
a calendar week — and the five-hour one are both struck at read time in
`limit-share.ts`, striding by exactly that width from whichever `resets_at`
was observed first, in both directions. A window nothing was ever read in
is generated in the same stride rather than left a gap.

**The share rule turns a ledger dollar into a slice of the limit**, so every
figure the ledger draws reads twice: `$` and `%`, without either number
being fitted. A window's rate is `Δ$` between its first and last reading
`÷` the points its readings rose by, `Σ max(0, uᵢ − uᵢ₋₁)` in time order
(AFK-852). A drop is a reset, not negative usage, so a week priced across one
can rise by more than 100 points, and is left unclamped. It is not the window's whole `$` divided by one
reading, which overprices a window whose readings do not cover it start to
end, and a window whose readings the ledger saw no spend across has no rate at
all (a $0 rate would make every dollar borrowed from it infinitely many
points). A row's points are `cost ÷ its window's rate`; a window with no
readings to price its own rate borrows the chronologically nearest one that
has one, and the figure is marked `≈`. `limitWindows` and `spendShare` are
the two reads: the first hands back priced windows over a range, the second
`rollupSpend`'s own buckets for a query, each carrying its `points` and
whether they are `approx`.

**Every read prices off a rate book** (AFK-722, `spend-pricing.ts`): per
account, every seven-day window it reported, priced on its own readings with
gaps filled from the nearest (the earlier of two equally near). From the `hub` delivery that carried AFK-12487's change at 03:04 UTC on 1 Dec 2026, a book takes a kind: a book of five-hour windows (`rateBooksFor(ids, "five_hour")`) is built and priced by the same share rule over the account's five-hour readings and its own dollars between them, its closed windows kept in `ClosedRates` under their kind so a week and five hours ending at the same instant stay apart. Five hours are on no stride, since each starts at the first call after the last lapsed, so `windowAt` finds the reported window holding a time, or prices the five hours from it on the nearest rated window. `fiveHourWindowsAt` prices every account's at once, and `usdPerFiveHourPointOf` (`projection-pool-read.ts`) keeps each subscription's five-hour dollars a point for an hour beside `usdPerPointOf`'s week; on 20 to 30 Nov 2026 a five-hour point cost about $7.70 at list against about $31 for a week's. Until the `hub` delivery that carried AFK-12491's change at 08:05 UTC on 2 Dec 2026 nothing in the pick read either; from it `roomAsk` in `room-reading.ts` reads both (`usdPerPointOf`, `usdPerFiveHourPointOf`) to price each window of the fit. A closed
window's rate is kept for the store's life (`ClosedRates`) and dropped by a
reading for it, a ledger row written inside it, or a backfill in-process;
only the week now running is read again, so a book costs a fixed few
statements however many weeks have run. **Every account's book is read at
once** (AFK-2126, `rateBooksFor`): one statement for the windows each
reported, one for the readings of every window not kept, and one for the
dollars between them (`spendTotals`, whose spans each name an account),
however many accounts there are. From the `hub` delivery that carried
AFK-11001's change at 08:12 UTC on 30 Nov 2026, it and the gauges' week and day (`gaugesOf`) are
`accountSpendCosts`: a stamped row summed straight off `spend`, and only an
unstamped one carried through `RESOLVED` to find its account. A backfill a script runs in another
process is not heard until the server restarts. `sharedLedger` reads the rows
a query asks about first (`spendLines`): with none it reads no book and
answers no weeks, so work with nothing spent costs that one statement. Else
it builds books only for the accounts its rows name, reads every account's
running week from one statement (what `thisWeek` checks each row against),
and prices each row on its own window;
`spendShare` is that read added up by its cuts (`shareRollup`). `RESOLVED`
takes its filters on `spend`'s own columns first (`filtersFor`), so a todo,
an epic, a session, a week or an account is read by index. A product is
derived in `RESOLVED`, so `filtersFor` keeps a superset of its rows and
`where` keeps the product exactly. A read with a start (`from`) is driven by
`idx_spend_at`, and each row in the window is tested on its own columns and
its session's (the session's todo through `sessionTodo`) before it is
resolved: stamped with the product, on a product-altitude session of the
product, its todo on the product, or shared onto one of its todos; a row
stamped with another product is dropped outright (AFK-3224). So such a read
costs every product's rows in the window, and nothing of the product's
history. Only a read with no start takes the product's id set, built from its
whole history. On a tier at the board's size on 10 Nov 2026, a role page's
today read took 8 ms to execute in place of 53, a week's ceiling read 65 in
place of 96, and a small product over 30 days 28 in place of 21.
`spendLines` orders a shared row's lines by todo, and `rollupSpend` breaks a
tie on cost by its cuts, so neither answer depends on the plan.

**The panes read it through one function** (AFK-318): `spendFigure` in
`spend-figure.ts` reads the work's own rows once through `sharedLedger`, over
its whole life, so a todo older than the week now running is priced on each
week it was spent in, and hands back `{costUsd, percent, approx, sessions, thisWeek}`,
or null with nothing recorded. The todo pane, the epic pane and an
exploration's Vitals all draw that one shape, and since AFK-914 show only its
dollars and sessions (`spendRest`), never its `percent`.
A session's own figure (`withSessionSpend`) is `rollupSpend` by session with
`source = 'session'`, so an eval a session started is in its todo's total and
not on the session's row. It names the listed sessions as `sessionIds`
(AFK-2961), which `filtersFor` reads by `idx_spend_session` in place of
either of the product's supersets above. `where` still keeps
the product exactly, so a list costs what it lists, and an empty list makes no
statement. A role's Sessions tab prices every role's page in one such read
(`listRolesSessions`). `sessions` is a distinct count over the whole range
(AFK-317), so a session whose turns straddle a weekly reset is one, not two.

**The Spend screen reads it one window at a time** (AFK-317, `/spend`), and
one account at a time (AFK-429). `?account=` picks the account and defaults to
the default account, and the switcher lists every account with Claude spend: a
subscription once it has reported a window, a paid account once its ledger
holds a row (AFK-840, every paid account's first row read in one statement by
`firstSpendAtOf`, AFK-2126), showing once there are two. A paid account has no
window, so its windows are London's calendar months (`period: "month"`): its
view is the month in dollars against its budgets, by day as a row a day with the daily
budget's tick on each, in columns across Spend's width (AFK-10449), with guessed-rate dollars (`guessedUsd`) named apart. That is
Spend at All. At a client or a product (AFK-830,
`/c/<client>/spend`, `/p/<product>/spend`; `/api/spend?client=` or
`?product=`, resolved by `readScope` in `scope-server.ts`) the switcher lists
the level's pool's accounts in the rule's order, then any other listed account
with a ledger row on the scope's products in the last seven days (one
`listSpend` per such account), and opens on the one `?account=` names, else
the one its pool's pick gives new work now (AFK-2757). The window's priced lines are cut
in memory to the scope's rows. At a product that is its own rows. At a client
it is its products' rows and its own client-wide sessions' (AFK-914): a line
with no product counts where its session's row is at client altitude on that
client, read in the one batch of `sessionsByIds` that names the window's
explorations (AFK-3558), so the ledger's resolved read is unchanged and a
client costs All's statements. Other rows with no
product (classifier calls with none, another client's explorations) count only
at All, and at a client its own sit on a by-product row named
"<client>, client-wide". Metrics' Unit cost cuts its overhead the same way.

**Sessions read it with `read_spend`** (AFK-10241, `tools/spend.ts`), from the `hub` delivery that carried AFK-10241's change at 12:12 UTC on 26 Nov 2026. It is served to explorations and roles alone, on every product, afk's own included (`readsByDate` in `history/reach.ts`), so no Do, Verify or pass reads what its own work cost (AFK-1030). For a product and a window of at most 31 days it reads `spendLines` with the product, the same resolved rows the screen cuts to a product, across every account, and adds them up with `shareRollup` into the total, each todo largest first, and the spend on no todo: explorations by ref, roles by role (`job`), passes (a session whose job is `architecture` or `ux`), plan and release Verifies, evals and afk's own readings (classifier and seat rows). With `todo` it reads `spendLines` by the todo, by session and job. A figure equals the screen's for a product that spent on one account in the window. On a copy at 6ef042e on 26 Nov 2026, the seeded afk product's week on the default account read $10,140.28, $7,368.80 of it on todos, as Spend did.

**Spend is dollars only** (AFK-914). Every figure is a bucket's `costUsd` at
API list price, ranked by dollars; nothing on the screen is a share of a
Claude limit. A subscription's share lives in three places only: each account's
headline on Settings › Model accounts (7-day % and its reset, the 5-hour
window beside it, for every account that has reported a window), each member
of a pool card in Settings at every level (AFK-2757), and the status bar's
meter. `buildSpendScreen` in `spend-screen.ts` takes that account's window
by its `resets_at` (`/api/spend?resets=`, the stepper's previous and next) and cuts
it by kind, day, product and by what it went on. It reads the window's rows once and
every cut is `shareRollup` over them, its names batched (AFK-722), and the
screen keeps only each bucket's dollars. **It starts each read once what it
needs has answered** (AFK-3558): the accounts, their readings and, at a scope,
the pool and the week's spenders at once; then the shown account's first row
beside the weeks it reported (`reportedWeeks`); then the window's lines and its
evals beside the account's one book (`rateBooksOf`, built from those weeks);
then the names, and the products after them. The stepper's windows are the
reported weeks' bounds alone (`accountWindows`), with no dollars, so a warm
look sums only the running window, for the book, beside the lines of the one
it shows. `/api/spend` is remembered per URL (`memo`, within its minute), so
an open tab's nudges are answered from memory until a table it read moves. **Its tabs are cuts of
the same rows, not a partition of the week**: a todo's figure there is its
sessions' turns plus an eval one started — the pane's own total — so an eval is
under Todos and under Other, and the Todos tab can sum to a little more than
the Todos legend. Spend's weeks are still the account's own windows, so a
board where the account has never reported a window has no week to show.

**The status bar shows one gauge per account that has reported**
(`limitGaugeStatuses`, `/api/status` `limits[]`), every account's read in
the same statements (AFK-2126): the books, the newest reading of both windows,
the five-hour windows of any account whose reading has rolled, and every
week's and day's dollars, one statement each. Every paid account's three
budget periods are one statement too (`budgetStatusesOf`), and so is
Overview's minute's spend: one rollup over every account's periods
(`rollupSpendIn`), each the period Spend counts it by (AFK-5269): a
subscription's last six weeks, a paid account's running London month once
its ledger holds a row (`firstSpendAtOf`), and a Kiro seat's running month
of credits from the reset it last reported (`latestReadingsOf`, every
seat's in one statement). Overview reads each scope's spend on the account
`leadAccountAt` gives at the scope's own level, the one Spend opens on
there. The gauges sit side by side,
each labelled "Week" until a second account reports and with the account's
name after that. A paid account's meter beside them is in dollars
(`/api/status` `budgets[]`, AFK-840): the budget nearest its limit, or
today's dollars where none is set, its popover listing all three with their
resets. **One thing here feeds the ready sweep**: the global stop
(AFK-342, per account since AFK-429, paid accounts' budgets and provider
stop since AFK-840, per pool since AFK-2754). An account at 100% of its
seven-day window, past a budget or stopped by its provider is passed over by
its pools' picks. A candidate is skipped only while every account in its
level's pool is held, while work on pools with room carries on, and
`global_spend_stop_fired_count` only goes up on a tick that actually held a
start back. Nothing here feeds the Do cap.
