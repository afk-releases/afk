<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The meter guard, resets in hand, money waits and the pace's spend" (49586467-e06d-4fac-b42a-ebe1a4f1a78b); change it there. -->

# The meter guard, resets in hand, money waits and the pace's spend

### The meter guard, and what else waits for money

Beside the global stop that [the limit readings](limit-readings-and-the-share-rule-that-prices-the-ledger-against-them.md) feed, these hold work for money, and the pace reads a product's spend.

**The meter guard** (AFK-1946; the rule in `meter-rule.ts`, read for the
board by `meter-guard.ts`) also holds new starts, and only them: never a
revive, an answer or an incident. It reads each product's pool, with every
member's newest seven-day reading, or a Kiro seat's newest month of credits
(with its allowance, from the `hub` delivery that carried AFK-10678's change at 22:24 UTC on 26 Nov 2026), from the one read of every pool (`readPools`, AFK-2754), and since
AFK-8265 a product's new work waits only where the pool's room won't last
until the next account it reads is back (`meterHold`):

- **What it reads** is each subscription in the pool, in points. From that delivery, it also reads each Kiro
  seat with a cap (`cappedSeat`) on its month of credits, its
  `monthly_credits` reading, whose month begins a month before its reset
  (`monthStart`), and it never reads a seat with no cap (AFK-7193), which
  has no room. From that same delivery, where a pool holds a capped seat, it
  reads room, rate, reserve and tail in dollars (`pointPrices`), since a
  point of a month is not a point of a week: a seat's point is its allowance
  times its price per credit over 100 (`seatUsdPerPoint`), and a
  subscription's its dollars a point as the forecast reads it
  (`usdPerPointOf`, hourly), $30 where it has none.
- **Room** is each usable member's points to its own ceiling (`stopAt`),
  summed (`guardPool`), each priced in the pool's unit, and, from that delivery, for each Claude reset in hand
  that the guard counts (*Claude resets in hand*, below), that
  subscription's whole ceiling again.
- **The next back** is the soonest moment ahead at which any member the
  guard reads, usable or held, has its week reset or its usage-limit stamp
  end (`PassedOver.until`), and, from that delivery, a capped seat's month of credits reset too; one held by
  its credential or by a stop from its provider gives none.
- **The rate** is every pooled member's rise over the last 3 hours
  (`RATE_WINDOW_MS`), usable or held, in points an hour, or, from that delivery, dollars an hour in a pool with a
  capped seat (`poolRate`). It is read from one statement over every pooled
  account's `seven_day` rows, and from that same delivery its
  `monthly_credits` rows too, after the window opens, with each
  account's latest row of each window at or before it, since a row is written
  only when the reading changes (`listPoolWeekRows`, two seeks on the
  readings' index per account and window). A window's rise is its last level
  less its first, so the provider's one-point wobbles and no fall count; a
  week or month that resets inside the window counts from 0 at its reset.
- **It holds where** room − reserve − tail ≤ rate × hours until the next
  back. In a pool of subscriptions alone that is 30 points:
  `METER_RESERVE_POINTS` (10 left when the next subscription is back) plus
  `METER_TAIL_POINTS` (20: about 3 hours of a full cell at 6.8 points an
  hour, which a lift lets in before the 3-hour rate sees it). AFK-8265's
  backtest ran the pool dry for 12 hours on the 10 alone, and never at 30.
  From the `hub` delivery that carried AFK-11620's change at 08:12 UTC on 30 Nov 2026, the room is also
  less `GuardPool.unseen`: each sweep start on the pool's products in the
  last 3 hours (`sweep_starts`), the tick's own included, counts a start's
  spend times the share of the 3 hours ahead of it (`startsUnseen`), a
  start's spend being the pool's 7-day rise over its 7-day starts
  (`startSpend`, hourly).
  From the delivery that carried AFK-10678's change, in a pool with a
  capped seat each is derived for what it protects. The reserve is nothing
  where the next back is a seat, since what a seat has left at its own reset
  is lost, and one back from a usage-limit stamp brings its month of credits
  with it; where the next back is a subscription, it is 10 points at that
  subscription's dollars a point. The tail is the pool's busiest 3 hours over the last 7 days,
  read from its own rows at read time (`poolTail`, each rise spread between
  the readings that bound it), and where the next back is a seat's own reset
  under 3 hours away, only the hours left before it, since what starts then
  spends into the next month (`meterHold`). A seat's rise is read from the
  credits used its rows store, at its price, so an allowance raised
  mid-month reads as no fall; a row with no credits stored starts its rise
  again where it fell. For this, `listPoolWeekRows` reaches back 7 days for
  every member of a pool that holds a Kiro seat, with each month's credits
  used, in the same statement. A backtest of those rules on one seat's
  readings, kept on AFK-10678, put the seat at its ceiling only in the last 5
  minutes before its reset, and left under 1 point unspent there.
- **Where the readings reach back less than an hour** (`RATE_MIN_MS`: a fresh
  board, or a pool whose first readings are under an hour old), the rate
  can't be read and the guard holds as it did before AFK-8265: while the
  usable members are more than 10 points ahead of an even week, or, from that delivery, a seat's even month
  (`METER_GUARD_POINTS`), as `weekPace` scores it, averaged over them, with
  that rule's words. An installation sets its own figure in the setting
  `meter_guard_points`, from 0 to 100 (`meterGuardPoints`, AFK-8998), which
  the guard and the schedule's pool (`schedulePools`) both read.

Its line, under the room rule, is "Acme's subscriptions would run low at the
last 3 hours' rate before ops@acme.test is usable again; new starts wait",
"…before ops@acme.test's week resets" where the next back is a usable
subscription's reset, and "subscription" for one; under the fallback, "Acme's
subscriptions are 12 points ahead of their weeks; new starts wait". From that delivery, seats read as "Kiro seat" and
"Kiro seats … of their months", seats with subscriptions as "model accounts …
of their weeks and months", and a seat's reset as "…before kiro@acme.test's
credits reset" (`meter-words.ts`). The status bar's Held pill says "Acme's
subscriptions would run low" (the fallback, "Acme 12 points ahead of their
weeks"). From that same delivery, its menu says "AFK-1 waits until the spend
slows or ops@acme.test is usable again.", naming the account the line waits
on (the flag's `when`), or, on the fallback, "…until their weeks catch up to
within 10 points.", with the installation's own points where it set them
(the flag's `points`). Paid members have no window
and are left out, so the guard never fights the pick's drain (AFK-1827). The room and the fallback read only the
subscriptions the pick could still use, and, from that delivery, the capped Kiro seats it could still use
(AFK-3115, `guardReadings`):
`poolOrder`'s own rules leave out one held whatever its room (its credential,
a stop by its provider, a running usage-limit stamp, a full week) and one at or
past its ceiling. Where none is usable the guard holds nothing, and the
pool's own line (`poolHeldLine`) says why. A reading of a week already reset
says nothing, so a member left out comes back once a reading of its new week
arrives. The guard's line counts and names only the accounts it read. Admission meets it after
an account out of usage (`Hold` kind `meter`); `/api/status` names it in the
Held flags and on each product (`meterHold`), and each gauge carries
`startsWait`, true exactly where the account is one the guard read
(`readMeterGuard`'s `accountIds`) for a product whose pool, own or used,
holds it and whose starts the guard holds (AFK-3120). So a gauge never says
starts wait on an account's own lead alone: one past its ceiling, or in a
pool whose mean is under the guard, says nothing, and one under the guard
itself says it where its pool's mean is past. The Roadmap's schedule runs each pool
forward through the same rules, so every date on the board waits for the
guard as the sweep does ([The projection](../../the-projection.md),
*The pool*, AFK-3144); from the `hub` delivery that carried AFK-11735's change at 08:12 UTC on 30 Nov 2026, recent starts included, each counted through the guard's own `unseenSpend`.

**Claude resets in hand count as room** from the `hub` delivery that
carried AFK-10638's change at 22:24 UTC on 26 Nov 2026: from then each a subscription holds is one
more week of room under the room rule until its last usable day starts,
and a hold that counted any says "…, counting 1 reset in hand" after its
`when`; before it the guard counted none. How they are recorded, asked for in the Inbox and read
used, and the `by_refresh` mark on the reading refresh's own readings, are
in [Claude resets in hand](../claude-resets-in-hand.md).

**Tier-1 upkeep starts past it** (AFK-3084), as an incident does, under the
Balance standard's section 3. A todo the Delivery lead scored tier 1
(`upkeep_scores.tier`, open, in no epic and no incident; `tierOneUpkeep`)
goes past a holding guard where no other tier-1 todo of its client has a Do
live or resting, since a rest revives without meeting the guard; a start in
the same tick counts too, so one per client at a time (`tierOneGate`, the
`tierOne` fact admission reads). Every other hold still holds it: a paused
cell, the pace, an account out of usage, the cell's room; from the `hub`
delivery that carried AFK-12491's change at 08:05 UTC on 2 Dec 2026, not the room kept on the accounts
in its pool, which a todo the guard let past never meets. Where the guard
holds, each product carries what of it started anyway (`meterStarted`), the
Held flag leaves it out of `refs` and names it in `started`, and Overview's
Ready line says it after the hold: "AFK-3008 started anyway, as tier-1
upkeep." That line shows with nothing else ready, as count 0, and then holds
nothing, so what is next still shows.

**Scheduled manager work waits for money too** (AFK-1948, `money-wait.ts`). A
wake passing `waitsForMoney: true` to `wakeRole` is refused with reason
`money` (and `why`, the clause) while its product's last seven days have
spent a week at its chosen pace (`paceHold`, AFK-3595, read fresh through `readOrders`)
or its client's meter guard holds (`MeterHold.clause`). Its caller leaves it
due and tries again next tick. Marked: the pass schedule's unattended passes
(`passTask`'s wake), the ask-check sweep's daily ops-check wake
(`wakeForOpsChecks`, AFK-1906), and the readiness ask's wake. Never marked: a person's
press (a kick-off's preparation among them), a wake about a running Do, a
Verify, incidents, explorations and chats, and the controls. A role page's
pass card says "Waits for money: …" while its due wake is held, from
`GET /api/products/[id]/money-wait` (`moneyWaitView`, on `sharedOrders`).

**The pace reads a product's whole spend** (AFK-1946). `paceTotals` reads
every row since seven days ago through `spendTodos`, as `paceSpend` and
`RESOLVED` do, so each share of a shared turn sits at its own todo's product
(AFK-1947): its own product, else its todo's, else its session's, by the hour
over the seven days, with each hour's part in the last 24 apart (`inDay`,
AFK-3595). `paceSpend` reads the todos' share with the same hours, so
a turn shared over two products' todos moves neither one's overhead. What no
todo spent is the overhead lane. The gate's window is the last seven days
of roadmap, upkeep and overhead (`LaneSpend.sevenDays`); the last 24 hours
(`today`) spread starts fairly between products (`moneyShares`). Of the spend on no todo, `paceTotals` also
counts each scheduled kind's and the explorations'. `cadenceRuns` reads each
scheduled kind's last four sessions of each part by the titles
`CADENCE_TITLES` (`domain/sessions.ts`, beside the title functions) gives them: a
pass's `wakeTitle`, and a past demo's preparation and sitting, by the titles
they had until AFK-1955 retired the recurring demo. `cadenceIntervals` prices
only the passes, each by its own interval: a run costs each part's median
together, over that interval. No demo is priced. Titles match only on a session with a job.
`overheadRate` shows the explorations, and a pass its cadence doesn't price,
at their seven-day mean, and the pace popover groups the kinds as
explorations, passes, the demo and the rest.
