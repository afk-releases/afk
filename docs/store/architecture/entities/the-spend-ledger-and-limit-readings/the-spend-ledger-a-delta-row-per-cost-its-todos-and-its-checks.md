<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The spend ledger: a delta row per cost, its todos and its checks" (1e20dd6d-5e41-4359-9416-aa1040b61759); change it there. -->

# The spend ledger: a delta row per cost, its todos and its checks

### The spend ledger

`spend` is one row per thing that cost money (AFK-315). It hangs off the nouns
the way nothing else does — by reference rather than by copy — and that is the
whole of its shape.

**A row holds a delta.** The CLI's `total_cost_usd` is cumulative for the life
of its process, so the field on a stored `result` cannot be summed: over the
log it gives $21,103 for $8,880 of work. `cost_usd` is the difference one turn
made, `cum_usd` is the raw figure it came from — which is what lets the *next*
delta be computed from the table alone, with nothing held in memory — and
`cli_process` is the CLI process that reported it, so a revive's fresh zero is
told from a turn that simply cost nothing
([ADR 0039](../../../adr/0039-spend-is-a-ledger-of-deltas-written-at-the-turn-boundary.md)).

**A session row carries no product.** It is attributed at read time through
its `sessions` row, or through the todo it is stamped with, so a todo that
moves product takes its spend with it. `product_id` is written only on a row
that is not a session's turn.

**A manager's turn is stamped with the todo it served** (AFK-1945). This
applies to a session with no todo of its own: a role, a pass, an exploration
or a chat. Its charging writer reads the turn's subject with `turnSubject`
(`turn-subject.ts`). That function reads the events logged since the
session's last charged turn, and the `result`'s `origin`:
- a routed batch's `todo` (`questions_routed`, loose ends and held
  deliveries among them);
- a revived peer message's `todo`;
- a readiness list's `todos` (`readiness_asked`, which a cold wake through
  `tell` now writes before its first prompt too);
- a Do's message, by a sender named `…/do/<ref>`.

A turn a person typed into serves none. A wake's own first prompt is marked
`wake: true`, so it isn't read as typed. Refs resolve to todos on the
session's own client only, and a ref naming a session names none.

One todo is written on the row's `todo_id`. Several share the row equally in
`spend_shares` `(spend_id, todo_id, share)`, with `todo_id` left null. The
row is stamped once, as it is written, by `recordTurnSpend`,
`backfillSessionSpend` and `backfillSpend`. The migration that made
`spend_shares` stamped the rows already written through the same function
(`stampSpendHistory` in `spend-history.ts`). A Do's turns, and its Verify's,
stay on its own todo.

**A Do's Verify spends on its todo** (AFK-1748). A Verify session sits at
product altitude, but `sessionTodo` in `store/session-todo.ts` ties it to the
todo it verified through the round it ran (`verifications.session_id`), so
its turns are on that todo wherever a todo's spend is read: Spend, the todo
pane, pace and the projection's record. A release or plan
Verify ran no such round and stays on its product.

**One seam reads a row's todos** (AFK-1945). `spendTodos` in
`store/session-todo.ts` gives each row's `(todo_id, share, own)`, taking the
first of these that applies:
- its shares;
- its stamped `todo_id`;
- its session's own todo (`sessionTodo`), with share 1;
- none.

`own` is true where the todo is the session's own, and false for a manager's
stamped turn. `spendOfTodo` is the same seam read from a todo's side. Every
reader goes through them:
- `resolved()`, which makes a shared row one line per todo at its share, and
  through it Spend, the todo pane, an epic's spend, Metrics and Overview;
- `filtersFor`;
- pace (`paceTodoStmt`);
- the projection's record.

The Roadmap's Spent / left read it too until AFK-3828; Plan draws no cost,
and its todos' read (`planTodos`) reads no spend.

A filer's drawing share is its spend on no todo.

**The seam asks once a statement whether a row is shared** (AFK-2940): `sp.id NOT IN (SELECT spend_id FROM spend_shares)`, which Postgres hashes once. A correlated `NOT EXISTS` there was planned as a scan of `spend_shares` for every spend row read. With a week of about 21,000 rows, that kept afk-pg's primary at its 1-CPU limit from 01a5ec7f's install. `spend.test.ts` holds the plan to one probe a row. It relies on `spend_id` being NOT NULL, and on `spend_shares` fitting in hash memory: 643 rows on 26 Oct 2026, growing by about 15 a day.

**Kind is derived and never stored.** A row spent on a todo — a todo's own
session's, a Do's Verify's, or a manager's turn stamped with it — is
*todos*; any other session at product or client altitude —
a codebase pass included — is *explorations*; anything else — a classifier call, an eval run — is
*other*. It is `source` and not `session_id` that makes a row *other*, so an
eval run a todo's session started is *other* on the Spend screen **and** part
of that todo's total: kind and todo are two cuts of the same rows.

**Spend is the model's alone** (AFK-925). `source` is `session`, `classifier`,
`eval`, or `seat`: a Kiro seat's credits that its reading counted and no
session of afk's reported (AFK-6742, below), under no session or product, so
*other*. AFK-347's external sources — `github_actions`, `ovh`, `subscription`,
collected daily and idempotent on a `provider_ref` — were removed with their
rows, the column and the clients' *Spend sources* documents on 14 Oct 2026;
[ADR 0039](../../../adr/0039-spend-is-a-ledger-of-deltas-written-at-the-turn-boundary.md) says why.

**A classifier row names a product and nothing else** (AFK-319). `todo-kind`
and `rest-verdict` are what the platform costs to run rather than what any
piece of work cost, so their rows carry no `todo_id` — and no `session_id`
either, which is the same decision rather than a second one: attribution
derives a todo from any row naming a todo-altitude session, so a rest verdict
carrying the session whose turn it judged would reach that todo's total by the
back door. The session is resolved to its product at write time and dropped.
Which model ran lives in the `label` — `todo-kind · sonnet` — because the model
is what sets the price and a tier change should split the line rather than
blend two rates.

**The log is the record, and the table is derived from it.** `event_seq` is
the `session_events.seq` a row came from, UNIQUE so the same stored `result`
cannot be charged twice — which is what makes re-deriving the ledger the
repair (`npm run spend:backfill`) rather than a new migration. Deliberately
not a foreign key: the ledger is meant to outlive the log, so pruning
`session_events` one day takes no money with it.

**The pod's report is checked against the gateway's meter** (AFK-5730). Every figure a session's turn writes comes from its pod, through the runner's outbox, and the pod's own code holds the runner's token and its gateway token. So in a cell the egress gateway meters each model response outside the pod (`meterLua` in `cell-agent/gateway.mts`, on the model listener's own leg, and on a Claude account's inspected Bedrock host). The hub keeps one `model_meter` row per metered request, by its log line's ref, priced at list by `model-prices.ts` (`meterRowOf` in `gateway/meter.ts`). An error is not charged. A stream that ended with no stop reason is marked `estimated` and charged what its usage had reported, with its output read by how the log line says the stream ended (`cutOutputTokens`, AFK-7169). A stream the gateway itself cut, for a reason `GATEWAY_CUTS` lists that nothing in the pod can cause (so far only `downstream_local_disconnect(filter_chain_is_being_removed)`, the gateway replacing its listeners), is charged the bytes it passed down at four bytes a token. A stream the pod's side closed (`downstream_remote_disconnect`, `POD_CUT`) that ended within 10 s after the scheduler preempted the pod (`PREEMPT_WINDOW_MS`, the Security lead's ruling on AFK-7292) is charged by `preemptedCutOutputTokens`: the more of its bytes passed down at four a token and its time (`ms`, as the gateway counted it) at the top output rate for its model, never past its `max_tokens`. Its row keeps no reported output, so the re-price hands the function none (`store/meter-preempted.ts`). Only a model `TOP_OUTPUT_RATES` names has a rate: `claude-opus-5-5` at 200 tokens a second, above the 158.7 no completed call passed from 9 to 20 Nov 2026; and, from the `hub` delivery that carried AFK-8850's change at 00:18 UTC on 31 Dec 2026, `claude-opus-5-6` at 200, `claude-sonnet-5-5` at 280 and `claude-haiku-5-5` at 460, each about a quarter above the 156.9, 222.1 and 366.2 completed calls topped from 15 to 29 Dec 2026, on the Security lead's ruling, with that delivery's store step re-pricing their cuts since 9 Nov 2026. Any other model keeps its ceiling. Only a call on `/v1/messages` itself that the model listener read as not fast takes it (from the `hub` delivery that carried AFK-15174's change at 00:18 UTC on 31 Dec 2026, in a cell once its agent has upgraded itself to the chart the hub names, the listener meters POSTs under `/v1/messages/` too, such as a thread's, and a cut one keeps its ceiling, since the rate was read on no other path): the Lua's `fast` reads 1 where the request's `anthropic-beta` header names a beta containing "fast" or its body names `"speed"`, and an agent from before it sends none, which keeps the ceiling. The preemption is the DisruptionTarget on the pod as the cell agent reads it, recorded as a `pod_ended` event with reason `preempted` on the session, which nothing in the pod can write; an OOM kill, an eviction or a pod's own exit keeps the ceiling. Two more acts of afk's take the same floor, on the Security lead's ruling on AFK-8849 (`HubAct` in `store/meter-preempted.ts`): the hub taking the session's process, its `process_taken` event, with the cut 0 to 10 s after it (`TAKEN_WINDOW_MS`); and a hub restart, a `runner_lost` event with cause `runner_died` written 0 to 5 min after a hub server started as leader (`server_readings.started`, `RESTART_LOST_MS`), with the cut 0 to 120 s after it (`RESTART_CUT_MS`). A runner read as dead with no such start keeps the ceiling, since a pod can fall silent by itself. Each row priced for one of these keeps the act that chose it, `model_meter.floored_by` (the event's type: `pod_ended`, `process_taken` or `runner_lost`) and `floored_at` (its time); the rows AFK-7292's migration lowered keep none. Since the preemption often reaches the hub after the cut's line, `repricePreemptedCuts` (`store/meter-preempted.ts`) prices such rows again from the last hour, once a batch with a pod-side cut is stored (the gateway-log route) and once a preempted end is recorded (`recordPodEnds`), from `model_meter`'s `asked_model` (the dearest Claude model the body named, on a row whose response named none) and `fast`. It never raises a row. Any other is charged its request's `max_tokens`: a pod that hangs up mid-thinking was passed less than it was billed for, since thinking streams as an empty block. Where the gateway read no `max_tokens`, it is charged the documented maximum output of the model its response named (`maxOutputOf` in `model-prices.ts`, `MODEL_MAX_OUTPUT`, sourced to Anthropic's models overview on 24 Nov 2026: 128,000 for every priced family but `claude-haiku-4-5`'s 64,000), and the largest of them where the response named none or a model the table can't place, on the Security lead's ruling on AFK-8997. A request is priced on the model its response named, and, where the response named none, a stream the gateway itself cut at the dearest of the Claude models its body named anywhere (the meter's `asked`, up to 8, read as the body streams up). Any other request with no model in its response is priced at the dearest rate of each kind, since the pod writes the body and a read of it can be steered: a cheaper name first, names past the read's cap, an escaped key, which a model the table can't place gets too. The migration `20261115085440_meter-cut-streams` re-priced the rows from 9 Nov 2026 by that rule (`repriceCutStreams` in `store/meter-reprice.ts`), pricing each row that named no model on the model of the next request metered for the same session. It also took the difference off `model_meter_hours`, and cut each session's `metered at the gateway` rows, by one share, to what its ledger was then short of. The migration `20261120231057_meter-preempted-cuts` re-prices the preempted cuts from 9 Nov 2026 by the preemption rule, at the first boot of a release carrying it (AFK-8848 reads it on the hub), reading a row with no `fast` as not fast and a row with no model on the next one, as the Security lead allowed, and lowers the metered rows the same way (`takeOffMeter`, shared with the live re-price). That step runs the preemption alone, as it ran before the other acts counted (`records: "preemptions"`); the migration `20261121211856_meter-hub-act-cuts` adds `floored_by` and `floored_at` and re-prices the rows since 9 Nov 2026 by every act, by the same reading. A research pod's rows count as its parent's, through `research_runs.pod_id`. The same statement adds each request to its session's hour on its account in `model_meter_hours`, which every read below sums instead of the requests: about 1,000 session-hours a day where the requests are about 36,000.
- **Live,** the spend ceiling and paid accounts' budgets add each session's metered dollars past its ledger rows over the same span (`meteredExcess`, one statement for every span, each span seeking its product's or account's hours). An hour that began in the hour before a span counts whole, so the excess reads high at the edge, never low. On an account's span a session's ledger rows on that account alone stand against it.
- **Written,** the spend meter sweep (`spend-meter.ts`, every five minutes) writes a quiet session's whole shortfall as a `session` row labelled `metered at the gateway`, with no `event_seq`: quiet is a status of `idle`, `ended` or `error` and nothing metered for three minutes. It weighs only the session's ledger rows since the meter first counted it and dated no later than now, since an eval's row takes its date from the pod, and writes nothing under a cent. Since 16:58 UTC on 27 Nov 2026 (AFK-10960), each tick first cuts these rows to what the ledger still lacks (`cutCoveredMeterRows`).

A Mac's sessions pass no gateway, so nothing meters them.

**A Kiro seat's ledger is checked against Kiro's own count** (AFK-6742, `kiro-credits.ts`). The gateway meters nothing on a Kiro host, and a Kiro session's rows come from its pod: the converter's credits times the account's price per credit (`creditPriceOf`, 0.04 by default). Each read of the seat's credits (`readKiroCredits`: the sweep's, a failed turn's, and a stored account's Check) stores them as its `monthly_credits` reading and reconciles the month so far, cumulatively from its baseline (`monthBaseline`, AFK-8169): zero credits at the reset that began the month, where afk read the seat the month before (`creditsEnds` names that month's reset as `previousReset`, counted where it falls within 32 days before this month's), and afk's first reading of the month otherwise, so a seat afk first reads mid-month isn't charged what its holder used before:
- expected is (credits now − credits at the baseline) × the price; recorded is every ledger row on the account since the baseline, earlier reconciliation rows included;
- a gap over a cent is written only while no session spawned on the account is mid-turn (`busyOnAccount`), so a turn's row still to come isn't booked as missing, and the next reading's sum corrects anything early;
- it goes first to the sessions that lost a turn mid-turn since the account's newest reconciliation row or the baseline, whichever is later (AFK-9101): split by the requests each sent Kiro's runtime in those turns, from the newest `init` before its mid-turn `runner_lost` to that loss with no `result` between, as the cell gateway logged them in `gateway_requests` (`kiroLostTurnRequests`). kiro-cli's server reports a turn's credits once, in its `turn_completion` at the turn's end, so a pod that goes mid-turn reports nothing the turn used, and on Dev Squad Kiro on 22 Nov 2026 three such turns left about 21 credits of a 70-minute gap of the same size;
- with no turn lost, it is split over the account's sessions by the requests each sent Kiro's runtime (`runtime.<region>.kiro.dev`), as the cell gateway counted them in `gateway_request_days` (`kiroRuntimeRequests`), each part a `session` row on the product and todo the session sits on; with none counted, as for a Mac's sessions or the seat's holder using Kiro outside afk, one `seat` row on the account alone. Every such row is labelled `counted from Kiro's credits reading`.

**The turn of the month** (AFK-8169). Through the 15 minutes before a seat's reset the sweep reads it every 2 minutes rather than every 15 (`seatReadEveryMs` in `reading-refresh.ts`, from the reset each read notes in `kiro-resets.ts`, or the newest stored reading's after a restart), and each read reconciles the month in place while the seat is idle. The month after counts from zero at the reset, so nothing after the reset goes unchecked. What stays unchecked is the stretch from the month's last reading taken while the seat was idle to its reset: under 2 minutes on an idle seat, longer while a turn runs across the reset or the hub is down then. A turn across the reset is charged once, by its own row: the row is dated after the reset, so the old month never counts it, and the new month's ledger then holds more than Kiro counted since the reset, which writes nothing.

There is **no percentage here, and no UI**: everything reads through
`rollupSpend`, one query over a resolved-row view, cut by any of day, kind,
source, label, product, todo, epic, session or job over any time range.

**Job is derived too** (AFK-345, AFK-1894): a standing role's own mode, or a
Verify's by what it reviewed — `verify` for a Do's change (it has a todo
through `sessionTodo`, so its money is *todos*'), `verify_plan` where
`plan_verifications.session_id` names it and `verify_range` where
`range_reviews.session_id` does (both have no todo, so *explorations*'). A
Verify session in none of the three gets no job. Spend's Other tab lists
them as Do Verify, Plan Verify and Release Verify, beside the roles. From the
`hub` delivery that carried AFK-10942's change at 09:06 UTC on 1 Dec 2026, the mode `go_ahead`, which
afk's go-ahead check runs as, is a job too: the `questions_routed` its wake
writes names the todo of the Do it answers, so its turns are stamped with that todo as a manager's are (AFK-1945)
and its money is *todos*'. Other lists it as Go-ahead check, and lists it and
the three Verifies with the source Session and the line *across every product
and todo it read*, while each role reads Role (`source: "session"` on
`SpendOtherRow`).
