<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The projection: proof" (c21fcef6-602f-411e-ae60-b3199b82b3d3); change it there. -->

# The projection: proof

## Proof

`projection.test.ts` schedules a fixture cell: two clients' weights on a slot-bound order, an incident first, median Inbox waits, and each kind of work under way. The same file schedules a fixture cell with a reserve, and `measures.test.ts` reads live stretches across products. AFK-1445's closing body has the backtest against afk's record from 12:00 UTC on 17 Oct 2026, without a reserve: 98 projected to close within 24 h against 45 that did, and 98 against 78 within 48 h. AFK-1474's closing body repeats it with the reserve as the record stood then: 72 against 45 at 24 h, and 98 against 78 at 48 h. What is left at 24 h is not new work. The cell ran below its slots that day, and Dos under way rested well past the median wait, which the plan lets slide (decision 3). AFK-1447 checked the real board after the install that carried it: closes were within 15% at both windows, but rows ended 2–3× sooner than drawn. AFK-1760 replayed `projectCell` from that snapshot under each candidate rule (figures in its body). On that replay the median running time puts row ends at 0.97× of actual, and 57 closes in 24 h against 49 (the mean gave 41). Both give 57 at 48 h against 50, since the schedule has no stalls. The schedule's fixtures in `projection.test.ts` pin their own running hours (1.4 / 0.6 h) rather than `FIRST_GUESS`'s.

Since AFK-2471, `projection.test.ts` also schedules landing: two todos ending together queue on one lander and the second lands after the first; a Do asleep third in its repo's queue, behind landings of work nothing schedules; a todo already landed; the lander's queue left unstretched by the reserve (AFK-3122); a wake waiting for a slot in a full cell; the row bar's precedence; a lander limit below the cell's; and a product with no landing record scheduled exactly as before. `measures.test.ts` reads slot time outside a Do's landings with its verifications, the wake, and the median rest without a rest that overlaps the Do's own landing. `line-speed.test.ts` reads the landers in one statement, and `landings.test.ts` landing now. On the replica at 17:15:43 UTC on 25 Oct, the statements' slot time per class (0.582 h in an epic, 0.224 h outside) matched a second formulation exactly, and one todo worked by hand from its rows (AFK-2416: 0.8629 h slot time, 0.0547 h wake) matched to the second. AFK-2473 replayed `projectCell` from a snapshot taken then, with and without the lander (afk alone, 8 slots), and compared it with what closed.

| Variant | Closes 24 h | Closes 48 h | Row ends × actual |
|---|---|---|---|
| Actual | 61 | 75 | 1.00 |
| With the lander | 99 | 159 | 0.96 |
| Live bars (old release) | 151 | 205 | 0.87 |
| Without, old live time | 161 | 207 | 0.80 |
| Without, new slot time | 206 | 207 | 0.51 |

- The row ends are over the 4 rows whose snapshot todos all closed.
- Without the lander, at the old live time, the replay reproduces the live bars: 210 todos against 208, and ends at 0.92× of live.

The lander narrows the closes, but its queue runs far too long:
- **Projected:** 131 todos reach afk's lander within 24 h, and their landing stretch has a median of 749 min.
- **Actual:** 144 landings over 84 todos, 8.08 min each, busy 81% of the day, with a median queue wait of 12.2 min (34.6 for the slowest 1 in 10).

The schedule assumes every slot runs:
- Over the 14 days to the snapshot, Dos used about 85 h a day, about 3.5 of the cell's 5 to 8 slots.
- In the two days after, they used 121 h and 31.6 h; on the second day the meter guard held the sweep.

The real board after install 4222106f, read at 17:28:56 UTC on 26 Oct (4 slots):
- It projected 74 closes within 24 h, and 27 closed.
- Its median landing stretch was 641 min, while the lander waited a median of 0 min and was busy 23% of the day.

The backtests of the candidate rules (scheduling within the slots used, the reserve on the lander, the lander's measured figures) are in AFK-2473's body. Laurence picked used slots with no reserve on the lander, built by AFK-3122.
- `projection.test.ts` pins it: a cell whose record used 3 of its 8 slots schedules at 3; an empty record schedules at the count; 3.5 runs as 3 and 0.4 as 1; the reserve and live hours come from one read.
- AFK-2473's replay of the same snapshot, run against AFK-3122's `projection.ts` at 3 slots (1,191 h ÷ 336 = 3.5, rounded down), gives 108 closes in 24 h and 164 in 48 h against 61 and 75, with row ends at 0.90× of actual. The 96 todos reaching the lander within 24 h have a median landing stretch of 19.2 min (p90 65.0), against about 25 min actual. At the snapshot's 8 slots the same code gives 148 and 207, 0.61× and 276 min.
- Every candidate still projects 1.6–2.2× the closes that happened, from stalls and holds the schedule doesn't model (AFK-1760's decision).

**The pool, and the used-slot rule (AFK-3144).** `projection.test.ts` pins a pool of three subscriptions 12 points ahead:
- with no rate to read, the guard's fallback holds new starts, with `poolHold` naming the lead, until the schedule's own spend reaches back an hour (AFK-8265);
- under the room rule, a rate of 5 points an hour holds new starts and 1.5 doesn't, and the rate rolls off the window, so work starts at 1.75 h (AFK-8265);
- where the next subscription back is near enough, work starts at once though the rate is high (AFK-8265);
- a revive and an incident still start;
- one tier-1 upkeep todo of the client goes past at a time, and none where one already rests;
- a subscription at its ceiling leaves the fallback's average;
- a pool with nothing usable holds until a member comes back;
- spend moves the pick's subscription at its dollars a point;
- the reserve keeps back the room under the pace.

The record's placement of every `Hold` kind is pinned by a `@ts-expect-error` on a kind it lacks.

Since the guard holds starts, the 14 days that set the used slots include held hours, so decision 10 of AFK-3123's plan had a replay pick how they are read. It replays `projectCell` with the pool from AFK-2473's after-install snapshot, 17:28:56 UTC on 26 Oct, against what closed in the 24 hours after. The guard held through the next day.
- *Inputs.* The Roadmap and pace payloads on AFK-2473, with needs as they stood from the replica. The averages, landers and reserve are AFK-2471's from a day earlier (25 Oct 17:15:43). The pace's last 24 hours are spread evenly.
- *The pool* as it stood, rebuilt from `limit_readings`: The Dev Squad Ltd's one subscription, LH (1). It read 23% at 17:27:04 on a week resetting at 17:00 UTC on 1 Nov, 8 points ahead, at about $33.50 a point over 26 Oct. Other products' spend on it is left at 0.
- *The candidates* over the 14 days to the snapshot, at the cell's count of 4:
  - AFK-3122's rule: 1,279 Do-hours ÷ 336 = 3.81, so 3 slots.
  - The 90th percentile of the cell's hourly Dos: 5.98, capped at the count, 4.
  - Do-hours over the hours the guard and the pace didn't hold: 4.88, capped at 4. The board keeps no record of held hours, so the 74 hours with at most 1.1 Dos live stand in for them. The guard held none of the 14 days before the snapshot, and the low hours (14–17 and 21–22 Oct) were accounts out of room.
- *The measure* is closes within 24 hours against the 27 that closed done. No row closed whole, so row ends × actual can't be read, and 48 hours had not passed when it ran.

| Variant | Closes ≤24 h | New starts ≤24 h |
|---|---|---|
| Actual | 27 | |
| 3 slots, with the pool | 59 | 42 |
| 4 slots, with the pool | 60 | 43 |
| 3 slots, no pool | 95 | 78 |
| 4 slots, no pool | 116 | 102 |

The pool halves the overshoot. With it, the candidates give 59 and 60, so one snapshot can't tell them apart: AFK-3122's rule stays, and AFK-3150's reading after the install decides.

**AFK-3150's reading decides it (AFK-4020).** A replay of `projectCell` at cc9269ce, the install AFK-3150 read, from its snapshot at 07:43:26 UTC on 28 Oct, measured against its record: 17 of the 40 todos Backlog said start today started by 00:00 UTC on 29 Oct, and 43 of the 215 dated todos closed within 24 hours.
- *Inputs, from the replica as they stood.* The order is the snapshot's starts. Epics, needs open at the snapshot and the landings in flight come from the store. The record is read with the store's own statements at that commit: 1,122 todos closed done, a median slot time of 0.64 h in an epic and 0.26 h outside, mean rests of 5.6 h and 1.6 h, and afk's landers. The reserve comes from every product's live stretches. The pace was $1,700 a day, with the 24 hours' spend by the hour and an overhead of about $400 a day. Of the 34 Dos under way, the 5 running at the snapshot run, and the rest rest; a bar of 15 h or more with nothing open that it needed was a clock.
- *Calibration.* At 3 slots the replay gives 38 starts today and 66 closes, against the board's own 40 and 64 at that moment.
- *The candidates* over the 14 days to the snapshot, every product's Dos (1,131 Do-hours; the cell's count was 6):
  - AFK-3122's rule: 1,131 ÷ 336 = 3.37, so 3 slots.
  - The 90th percentile of the hourly live Dos: 5.83, so 5.
  - The Do-hours over the hours the guard and the pace didn't hold: 3.50, so 3, where the guard's held hours are read from `limit_readings` (49 hours from 22:00 UTC on 25 Oct, the subscriptions' mean lead over 10 points). Where the 87 hours with at most 1.1 Dos live stand in for them instead, as AFK-3144's replay did, it is 4.37, so 4.

| Variant | Starts today (17) | Closes ≤24 h (43) | Closes ≤48 h (76) |
|---|---|---|---|
| 3 slots: AFK-3122's rule, unheld hours from the guard | 38 | 66 | 129 |
| 4 slots: unheld hours, the low-hour stand-in | 38 | 71 | 135 |
| 5 slots: the 90th percentile | 39 | 72 | 134 |
| *Without the pace's hold:* 3 / 4 / 5 slots | 40 / 40 / 38 | 80 / 110 / 131 | 142 / 199 / 197 |

- AFK-3122's rule is nearest on closes and level on starts. Under cc9269ce's pace, which held a start while the live Dos' burn filled it, all three run 3 or 4 Dos at once, so they barely separate. Since AFK-3595 retired that clause, the row without the pace's hold is nearer to how the schedule runs now, and there the rule is clearly nearest. **AFK-3122's rule stays.**
- None of them explains the overshoot, and the line did not run fewer at once. In the 24 hours after the snapshot the cell's Dos ran 99.3 Do-hours, 4.1 at once: 72.9 h on 64 afk todos filed before the snapshot, and 26.0 h on 42 filed after it. Only 1 or 2 slots come near the actual figures (15 and 36 starts; 37 and 60 closes).
- What does come near is the running time. With each class's mean slot time (1.07 h in an epic, 0.54 h outside) in place of the median, 3 slots give 22 starts today and 45 closes within 24 hours. That rule is AFK-1760's, so it was not changed here.
- *Caveats.* afk is scheduled alone, though the cell also served other products' Dos (about a tenth of the Do-hours). Pools are left out: at the snapshot the guard read about 5 points ahead, and Backlog's `poolHold` was null. Pool membership before 27 Oct isn't recorded, so the guard's held hours average every subscription with a weekly reading. The script and its inputs are attached to AFK-4020.

On the integration tier at 5c8cd7c (28 Oct, 03:44 UTC), with the cell paused so nothing started, Fixture's FIX-6 placed alone started at once. One reading of Default, the All clients pool's subscription, at 71% against a pace of 58% moved its start to 08:10, 4.4 hours on, about when the lead falls back to 10. Everything was then put back.

AFK-3149 drove its words the same way at a193cf5 (28 Oct, 06:23 UTC). It stamped and placed FIX-6, and a Default reading at 40% against a pace of 20% held it until 00:19 the next day. Backlog's pane on FIX-6 read "Next, once your subscriptions allow: Personal's subscription is 20 points ahead of its week.", FIX-35's read the *Subscriptions* line, and the popover read the refill, about $2,796 a day. **A planted reading is superseded by the account's next real one**, which came two minutes later and lifted the hold. So date the stand-in ahead of now (`now() + interval '1 hour'`), delete it afterwards, and look while it is newest.

**The rest, and recorded waits (AFK-3145).** `projection.test.ts` pins:
- a rest that delays a dependent's start (2.6 h to 5.0 h) while the other starts, the todos scheduled and the horizons stay the same;
- a Do under way resting after the landing it has ahead, and none after one it has made;
- a product that lands nothing resting after its run;
- a Do resting on a recorded delivery whose place's landings took 1, 2, 10, 20 and 30 h. It clears at 16 h having waited 4, at 13 h having waited 12 (past the median), at 10 h where it isn't known how long it waited, and at the median rest once it has waited past every landing or where the place has no record.

`measures.test.ts` pins the rests per todo and the arrivals, and `landings.test.ts` pins `waitedSince`.

A replay picked the statistic of each class's rests per todo. It ran this `projectCell` from AFK-2473's two snapshots: 25 Oct 17:15:43, and 26 Oct 17:28:56 with LH (1) as AFK-3144 rebuilt it. Both ran at 3 slots, with the lander, and with the classes' rests read from the replica as they stood then. On 25 Oct those read 4.6 h in an epic and 0.57 h outside (mean), 0.21 h and 0 (75th percentile), and 0 for the median.

| Rest | 25 Oct, closes ≤24 h | ≤48 h | 26 Oct, closes ≤24 h | Row ends × actual (5 rows, 25 Oct) |
|---|---|---|---|---|
| Actual | 61 | 75 | 27 | 1.00 |
| Median (0, no rest) | 99 | 153 | 41 | 0.99 |
| 75th percentile | 100 | 153 | 42 | 1.04 |
| Mean | 89 | 146 | 39 | 1.72 |

- The mean is nearest on closes in all three readings, and it is the expected sum along a chain of needs.
- The median's 0.99 on row ends comes from errors cancelling. The 11-todo Roadmap row ended at 48.4 h against 7.3 (median) and 14.0 (mean), while the single-todo rows end later under the mean.
- AFK-3123 kept the mean. AFK-3150's reading after the install checks it again, and AFK-3166's named waits replaced it where a todo forecasts its own, until the `hub` delivery that carried AFK-11672's change at 08:12 UTC on 30 Nov 2026, from which a forecast names only its proves-after refs and the class's rest stands after them.
- Milestone ends can't be compared: no milestone has closed, and AFK-2906 postdates the snapshots.
- The snapshots carry no recorded waits, so the replay doesn't exercise `waitsOn`.

**The rest after landing (AFK-11673).** `projection.test.ts` pins a landed todo resting the rest after landing (half an hour where `restsHours` reads 3) before it wakes and before the todo that needs it starts, a landing under way resting the same, a product that lands nothing keeping `restsHours`, the class figure taken over the todos that landed alone, and none said where none landed. `measures.test.ts` pins `restAfterH`: the rests that began after the last landing, 0 for a todo that landed and never rested after, and null for one that never landed. A replay of the record chose it, of the part of each row the change moves. For each afk todo closed done that landed, from 10 Nov 11:12 UTC (the first install carrying AFK-4135's change) to 29 Nov 07:00, the row ends after its last landing at the rest of its size class plus the median wake of that class, each read with the store's own filters over the 14 days to 00:00 UTC on the day it closed (06:41 on 29 Nov), a class under `MIN_CLASS` taking the whole record. Scored as AFK-4136 scored the forecast, the mean of \|log((predicted + 0.1) ÷ (actual + 0.1))\|:

| Size | Landed closes | `restsHours` | Rest after landing | Mean drawn, h (old / new) | Mean actual, h | Median actual, h | Nearer (new / old) |
|---|---|---|---|---|---|---|---|
| S | 270 | 3.04 | 2.03 | 3.83 / 1.19 | 1.05 | 0.028 | 258 / 12 |
| M | 628 | 2.79 | 1.62 | 2.96 / 0.79 | 1.41 | 0.034 | 610 / 18 |
| L | 426 | 3.37 | 2.10 | 5.87 / 1.48 | 1.27 | 0.040 | 411 / 15 |
| XL | 62 | 3.69 | 2.05 | 10.69 / 1.20 | 2.92 | 0.046 | 56 / 6 |
| All | 1,386 | 3.05 | 1.87 | 4.37 / 1.10 | 1.37 | 0.036 | 1,335 / 51 |

- The rest after landing brings the row ends nearer the closes in every size, and on 1,335 of 1,386 closes.
- The mean drawn falls from 3.2× of the mean actual to 0.8×. The median close came 2 minutes after its landing, and the 90th percentile 25 minutes after, so the error left is the long tail that a mean puts on every todo.
- *Caveats.* `session_moves` begins at 12:21 UTC on 5 Nov 2026, so the figures before 19 Nov read fewer than 14 days, as the board itself did then. The restart is left out of both, since it is the same in each. The figures at 06:41 on 29 Nov matched the kept averages then (M 2.57 h).

**Size classes (AFK-3407).** `projection.test.ts` pins the classes by size, a thin size taking the whole record, a product with no record taking the guesses, and a thin record dating every row; `pace.test.ts` pins `classOf` through `expectedUsd` and `burnPerHour`. Its replay of three snapshots tied the epic split on row ends (mean |log| 0.711 against 0.707 over 36 rows); the figures are in AFK-3407's record.

**The running time's statistic (AFK-4521).** `projection.test.ts` pins the mean: five Dos of 0.5, 0.8, 0.9, 1 and 9 h run for 2.44 h (the median would read 0.9), with `burnHours` the same figure. A replay chose it, of `projectCell` at 35bd7199 from three snapshots (A 25 Oct 17:15, B AFK-3150's 28 Oct 07:43, C 28 Oct 17:02), as AFK-3407's was run (3 slots, the lander, no pace hold, reserve or pool), with only each size's running time varied; its median run reproduces AFK-3407's size figures. Starts are new starts by 00:00 UTC among the snapshot's todos not under way.

| Running time | Starts today A/B/C (sum) | Closes ≤24 h A/B/C (sum) | Closes ≤48 h (sum) | Row ends, mean \|log\|, 36 rows |
|---|---|---|---|---|
| Actual | 22/20/30 (72) | 58/41/67 (166) | 71/73/97 (241) | 0 |
| Median | 30/57/33 (120) | 117/96/90 (303) | 561 | 0.711 |
| 75th percentile | 13/28/14 (55) | 84/60/54 (198) | 386 | 0.746 |
| Mean | 11/33/17 (61) | 84/65/63 (212) | 407 | 0.726 |
| 90th percentile | 2/9/6 (17) | 53/41/34 (128) | 233 | 0.796 |

- The mean is far nearer on starts and closes; on row ends it ties the median (paired difference +0.014, 90% bootstrap −0.036 to +0.073). At 4 slots the order holds.
- The 75th percentile is a little nearer on closes but further on starts and row ends.
- Laurence picked the mean on 3 Nov 2026, reversing AFK-1760's median. AFK-4523 reads the real board a day after the install carrying it. The script and inputs are attached to AFK-4521.

**The forecast (AFK-3166).** `projection.test.ts` pins each shape:
- an anchor and a window in place of the class rest, a dependent starting after it, and no start moved;
- the class rest where the anchor has no record or the event no cadence;
- an event's next occurrence after landing, and after the anchor's arrival;
- a "proves after" ref holding the wake until it lands, and a ref not open holding nothing;
- the anchor counted from a ref's later landing;
- a window after the run where the product lands nothing.

`measures.test.ts` pins the events read, and `todo-waits.test.ts` and `forecast.test.ts` the reading and the timings. The route budgets' unit carries a reading with an install, a window and a "proves after" ref.

A replay chose to read it (AFK-3141's bar: on only where row ends and closes come nearer what happened than with the class rest alone). It ran this `projectCell` from AFK-2473's two snapshots, as AFK-3145's did:
- 3 slots, the lander, LH (1) on 26 Oct, and the class rests' means as they stood (4.6 and 0.57 h on 25 Oct, 5.27 and 0.70 h on 26 Oct);
- each snapshot's landings since its Dos started, which AFK-3145's replay left out;
- each place's median arrival as it stood.

The readings were made by Sonnet with `WAIT_RUBRIC` word for word, over each todo's text as filed (its `add_todo` call, or today's body cut before its close). 395 todos were read; 96 had a forecast and 92 named an anchor, a window or an event.

| | 25 Oct, closes ≤24 h | ≤48 h | Row ends × actual (5 rows) | 26 Oct, closes ≤24 h | Row ends × actual (1 row) |
|---|---|---|---|---|---|
| Actual | 61 | 75 | 1.00 | 27 | 1.00 |
| Class rest | 95 | 153 | 0.80 | 44 | 0.63 |
| Forecast | 90 | 149 | 1.15 | 39 | 1.23 |

- Closes come nearer in all three readings, and row ends nearer on both snapshots (|log| 0.14 against 0.22 on 25 Oct, 0.21 against 0.46 on 26 Oct). So `FORECAST_READ` is on.
- "Proves after" refs alone moved nothing: 4 todos had only refs, and none of them changed a figure.
- The readings separate the todos. Those they gave a wait rested a mean of 30.6 h before closing (33 todos), the rest 8.2 h (78).
- They gave one to 6 of the 30 that rested under an hour (D1's first prompt gave one to 43%), and to 16 of the 41 that rested 4 h or more.
- **Parity with the server's own reading.** 20 of the replay's todos, 10 it gave a wait and 10 it didn't, were filed through the server's seam on a rehearsal tier of this branch, on the tier's afk stand-in. The server agreed with the replay's reading on 16 of 20, under AFK-3141's 90% bar. Every disagreement was the server reading no wait where the replay read one; it never read a wait the replay didn't. So in production the forecast holds back fewer todos than the replay did, and the replay's verdict may not carry over. AFK-3167 checks it on the real board after the install.
