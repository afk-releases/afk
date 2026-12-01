<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0039 Spend is a ledger of deltas, written at the turn boundary" (b4c02114-d2fa-4cc4-ae8c-0d6c32dd8938); change it there. -->

# 0039 Spend is a ledger of deltas, written at the turn boundary

**Status:** accepted, AFK-315, 2026-09-19.

## The decision

What every session, classifier call and eval run cost is a row in `spend`,
written as its turn ends. A row holds **the difference one turn made**, never
the figure the CLI reported, and the raw cumulative figure is kept beside it so
the next difference is computable from the table alone.

Kind — *todos*, *explorations*, *other* — is derived at read time and never
stored. (AFK-347 widened it to five; AFK-925 narrowed it back to these three
— see below.)

## Why the raw field cannot be summed

Every turn's `result` message carries `total_cost_usd`, and afk has stored
every one of them verbatim in `session_events` since 2026-08-27. It is
tempting to read the ledger as a sum over that field. It is wrong by a factor
of two and a half.

`total_cost_usd` is **cumulative for the life of the CLI process**. One
session's turns read 37.83 → 38.75 → 42.16, and then, after a revive, 0.00 →
6.14. Summing gives $124.88 for $48.30 of work: the first turn is counted once
per turn that followed it. Over the whole log it is $21,103 against a true
$8,880.

So a turn's cost is `cum − the previous turn's cum`, and at the start of a
process it is `cum` itself.

## Which turn starts a new process

Three things restart the running total, and the first two are not the same
event:

- **A revive.** The session is resumed into a *new CLI process*, which
  usually counts from zero — but not always (see *A revive that carries the
  counter*, below). The CLI's own `session_id` does **not** change across a
  revive — it is the resume handle — so it cannot be the signal.
- **A crash or startup-error result**, which the SDK documents "may carry
  zeroed values".
- **A mid-session `/clear`**, which the SDK documents resets the running
  total, inside one unchanged process.

The process is named in the log. Every `init` message carries
`messaging_socket_path` — `/tmp/cc-socks/<pid>.sock` — and it is present on
all 2,200 inits stored, back to the first event afk ever kept. **A change of
that key is the boundary**, with **a fallen `cum` as a second trigger**, which
is the only thing that sees the `/clear` case and the fallback wherever the
key is unknown on either side.

Both triggers earn their place, measured over the board's 2,169 results on
2026-09-19:

| | boundaries found |
|---|---|
| a fallen `cum` alone | 167 |
| the process key alone | 199 |
| either | 199 |

`cum` never once falls *within* one key, so the two never contradict — the key
simply sees 32 more. Those 32 are revives whose first turn cost more than the
whole process before it, and the fallen-cum rule charges them a difference
instead of the lot. It is about $100 over the log, and, more to the point, the
key is a fact the CLI states while a fallen counter is an inference.

### A revive that carries the counter (AFK-396)

A `--resume` can also pick up the dead process's running total: its first
`result` reports `total_cost_usd` and `modelUsage` continuing from where the
last process stopped. Booked as a fresh start, that charged the conversation's
whole history again at every revive. One client product's demo read $204.70 for $72.00 of
work, and 31 rows across the ledger were overbooked by $268 (first seen under
CLI 2.1.280; why one revive carries and another does not is unknown).

So a changed key is a boundary **unless the new blob carries the old**
(`carriesCounter`): every model in the previous `modelUsage` is still present,
and none of its `inputTokens`, `outputTokens`, `cacheReadInputTokens`,
`cacheCreationInputTokens` or `costUSD` has gone down. A fallen `cum` is
still fresh whatever the blob says. The error this can make is charging a
genuinely fresh process a difference, which undercounts by at most the dead
process's run. Missing a carry-over instead charges the entire history again
at every revive. `chargeTurn` is the one arithmetic the live write, the
backfill and the repair share.

## Tokens come from `modelUsage`, not `usage`

The obvious source is the `usage` object, which is already per-turn and needs
no arithmetic. It is the wrong one: the SDK documents it as "MAIN AGENT LOOP
ONLY — excludes Task subagent, sidechain, and auxiliary model calls", and over
the log it falls short of the truth on 59 turns — 42 of them with
`subagent_stats.spawned > 0` — by 26.6M tokens.

`modelUsage` is cumulative exactly as the cost is, and its `costUSD` sums to
`total_cost_usd`. Taking both from it under one boundary rule is what makes a
row's tokens and its dollars describe the same work. The blob is stored
verbatim as `cum_model_usage`, so a per-model split stays derivable — it is
the only per-model record anywhere, since a session's model is resolved from
its job and never written down (ADR 0006).

## The dollars are notional on a subscription, and the bill on a paid account

*Amended by AFK-840, 17 Oct 2026.* `total_cost_usd` is the CLI's own price
table times tokens. What that figure means depends on the provider of the
account the row is stamped with (since AFK-839 each account names one):

- **A Claude subscription**: notional. It is what the same work would cost a
  business on the API, kept beside the share of the weekly window that is the
  figure actually being spent.
- **A paid account** (an Anthropic API key, Bedrock, Foundry): the bill at
  list price. AFK-938 matched the CLI's dollars on an API key to the
  Console's bill within −0.4%.
- **Bedrock's regional profiles** cost 10% over a `global.` one from Sonnet
  4.5, Haiku 4.5 and Opus 4.5 on, which the CLI doesn't know. So on a Bedrock
  account a row's `cost_usd` is the CLI's figure for each model times that
  model's multiplier (`provider-pricing.ts`: 1.10 on a `us.`, `eu.`, `jp.` or
  `apac.` profile of a covered model, else 1.00). `chargeTurn` applies it
  from the turn's per-model `costUSD` deltas, so `cum_usd` stays the CLI's
  raw figure and the delta rule is unchanged. Every other provider is 1.00.
- **A guessed price is counted and named apart.** A model the CLI can't
  place is priced at the default model's rate with `costBasis: 'unknown'`.
  The share of a row's dollars priced that way is `guessed_usd`, written by
  the same delta rule beside `cost_usd` (SQLite 148, Postgres 52; old rows
  read 0). It counts toward a paid account's budgets, since a budget errs
  early, and Spend, the meter and the Budgets dialog name it.

A paid account's budgets read these rows: its daily, weekly and monthly
spend is its rows inside London's calendar day, week and month
(`account-budgets.ts`).

## Why a table and not a query over the log

`session_events` is 3.3 GB and a scan of it takes about six seconds. Every
screen that wants a figure would repeat that scan, and every one of them would
have to get the delta rule right. One table, written once at the turn
boundary, is read in milliseconds.

The ledger is also **deliberately independent of the log it came from**:
`event_seq` is UNIQUE but is not a foreign key, so `session_events` can one
day be pruned without taking the money with it.

## What follows from it

- **The write is in `pump()`'s `result` branch**, before anything can take the
  message over, so an API-outage result is accounted like any other.
- **Zero-delta results write nothing**, and a skipped result does not advance
  the baseline — `recordTurnSpend` reads the last *row*, so the backfill must
  not advance past one either, or a crash result's zero would become the
  figure the next turn is measured from.
- **The backfill is the repair.** `event_seq` makes it idempotent, so
  re-deriving the ledger from the log is how a write lost to a crash is
  recovered — `npm run spend:backfill` — rather than a new migration. A
  change to the *rule* is the exception: `event_seq` stops the backfill from
  rewriting a row already there, so `carriedRepairs` / `repairCarriedSpend`
  re-charge the stored rows from their own `cum_usd` and `cum_model_usage`.
  Migration 49 ran this once; `npm run spend:backfill -- <db> --repair` is
  the dry run, and `--execute` writes.
- **Attribution is by reference, not by copy.** A session row carries no
  product or todo; it is attributed through its `sessions` row at read time,
  so a todo that moves product takes its spend with it.
- **`source`, not `session_id`, is what makes a row *other*.** An eval run
  started by a todo's session names that session and still counts as *other*
  on the Spend screen while counting towards that todo's total. Kind and todo
  are two cuts of the same rows.
- **A classifier row names neither**, which is the same rule read the other
  way (AFK-319). `todo-kind` and `rest-verdict` are overhead of the platform
  rather than a cost of the todo they were reading, so their rows carry a
  `product_id` and no `todo_id` — and therefore no `session_id`, since
  attribution would derive the todo from it. Naming the session would be a
  claim about whose work it was, and that claim is the one thing these rows
  must not make.

## Widened for real money (AFK-347), and narrowed again (AFK-925)

**The external sources were removed on 14 Oct 2026 (AFK-925).** Told what they
did, the user said: "remove all spend sources except claude which is first
class. These other things haven't really been used and don't work properly
anyway". GitHub Actions was the one source that worked, and Actions are being
retired under AFK-634's plan; OVH had never collected anything, for want of
credentials; the subscription lines were a handful of rows, most at $0. So the
collectors and their daily sweep went, the three *Spend sources* documents were
deleted, and SQLite's migration 128 / Postgres's 32 deleted every
`github_actions`, `ovh` and `subscription` row, dropped `provider_ref` and its
index, and narrowed `source`'s CHECK back to `session`, `classifier` and
`eval`. Kind is *todos*, *explorations* and *other* again, and every total —
Spend, Metrics, a product's spend ceiling — is the CLI's own. What follows is
the record of what AFK-347 had built.

Three sources joined `session`, `classifier` and `eval`: `github_actions` (one
line of GitHub's billing usage report — a closed UTC day × repo × SKU at its
`grossAmount`, since AFK-443; AFK-347 first priced each run's job minutes from
a rate table, which missed re-run attempts and history, and migration 56
deleted those `gha:` rows), `ovh` (one line of an
invoice) and `subscription` (one month of a fixed charge with no API of its
own — the Apple developer account, HCP Terraform past the free tier). Kind
gained *ci* (`github_actions`) and *infrastructure* (`ovh`, `subscription`)
beside *todos*, *explorations* and *other*.

None of the three is a delta. Each names the actual charge directly — a
billing-report line's own gross, an invoice line's own total, a subscription's own
monthly figure — the way a classifier or an eval call already does, and
`cum_usd` and `cli_process` stay null on all three exactly as they do there.

What makes them safe to write twice is `provider_ref`, a new column holding
whatever the provider itself would call the same charge again:
`ghbill:{owner}/{repo}/{day}/{sku}` (written only once the day has ended,
since the ref is never rewritten and today's line is still growing), an
invoice line id, `"<subscription line>:<year-month>"`.
`UNIQUE(source, provider_ref)` is `event_seq`'s idempotency read the same way
for a source with no event log behind it — a daily sweep that re-scans a
trailing window, deliberately, so a slow provider or a missed tick is
repaired rather than lost, does not double what it already wrote. Nulls never
collide in a SQLite unique index, so `session`, `classifier` and `eval` rows
carry as many of them as they like.

Each of the three always carries a `product_id` and never a `session_id` or a
`todo_id` — there is no session to derive one from, and the mapping a
GitHub Actions run's repo, an OVH project or a subscription's line names its
product directly. A *Spend sources* line names its product by name, matched
among every client's products rather than only its document's client's
(AFK-917): the line stays with the client that pays, so a product moved to
another client keeps that spend, and a subscription's `provider_ref`
(`sub:<clientId>:<line>:<year-month>`) stays keyed to the paying client, so a
move never collects a month twice. Credentials for GitHub and OVH come from the machine, never
the database: the GitHub collector shells out to the `gh` CLI exactly as
`repo-index.ts`'s PR poll already does (an org's report needs `admin:org`, a
personal account's `user`), and the OVH collector reads
`OVH_APPLICATION_KEY` / `OVH_APPLICATION_SECRET` / `OVH_CONSUMER_KEY` from the
environment, doing nothing — not writing a zero row — when they are absent.

`source`'s CHECK could not be widened by `ALTER TABLE`, so migration 31
rebuilt the table under one transaction and copied every existing row across
unchanged, `provider_ref` null on all of them, the same way it already is on
every `session`, `classifier` and `eval` row today.

## What this does not decide

Nothing here computes a percentage. Turning dollars into a share of the
weekly limit is the rate rule in AFK-316, which reads these rollups over a
window and divides. Nothing here draws anything.

## The alternative that was rejected

Keeping a running total in memory on the live session, and summing it at the
end. It loses everything to an afk restart, it cannot be checked against the
log, and it gives the backfill a different code path from the live write —
which is the one property that makes the whole ledger auditable.
