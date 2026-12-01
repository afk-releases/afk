<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The projection: the schedule and the lander" (0cef2c7e-e7ca-4785-aa9e-f8b8e2444763); change it there. -->

# The projection: the schedule and the lander

## The schedule

`projectCell(input)` is pure. Each product is handed in as rows, each placed or held, with their todos in order (a row is an item since AFK-3591, a milestone's holding its needs closure from any epic, journey or upkeep, so a milestone placed high schedules its needs at its place), plus upkeep, incidents, work under way elsewhere, the open refs, the open asks, its pace and averages. The cell adds its slots, its clients' weights and the order across products. Each todo carries how it stands now, as `projected` in `order-horizon.ts` reads it:

- whether a slot-holding Do or a live Verify is on it (`slotHolders` of the live map, AFK-2041), so a todo under its Verify is projected running; a running landing is `landingsNow`'s;
- whether a question card or stuck row of its own is in the Inbox: the Inbox's summary as the chrome keeps it (`chromeInbox`'s `todos`, AFK-1806), never a read of the Inbox in the schedule (AFK-1814). A stale summary is freshened beside, off the request, and the next schedule reads it;
- its clock rest (`restAt`).

`project(input)` schedules one product as a cell of its own.

### The lander (AFK-2471)

From its first start to done, a todo whose product lands runs:

1. **its run**, holding a slot: its slot time less its wake (the wake is kept to at most half the slot time, so the run never vanishes);
2. **its landing**: it joins the queue of each repo its product lands in, for its lander time there (landings per todo × a landing's time), holding no slot. `projectCell` keeps one queue per product and repo, first come first served, as the lander's chain does (`enqueue` in `lander.ts`), so a todo whose run ends while the lander is busy waits behind what is ahead of it. A landing's time is wall-clock (AFK-3122): the reserve keeps back the slot time later work runs in, so stretching the lander too counted it twice, and drew landing stretches of hours where afk's landings waited minutes. It has landed when its last repo's landing ends;
3. **the restart** of the repo where its lander time is greatest, that repo's median, holding nothing (AFK-2280 frees the lander as the restart begins);
4. **its rest** (AFK-3145), its class's `restsHours`, holding nothing and drawn as nothing running. It stands for the proofs, deliveries and windows a todo waits on after it lands. It is a step of its own, `restAfter`. A todo's forecast names only "proves after" refs, so the class's rest stands and those refs alone hold the wake (`wakeDue`, *The forecast* below), unless its Do was resting when the schedule was read, whose own rest stands for the forecast (AFK-4135). Until the `hub` delivery that carried AFK-11672's change at 08:12 UTC on 30 Nov 2026, a forecast could also name an anchor, a window or an event, and then stood in for the class's rest. Every todo the schedule lands takes it, a Do under way and one landing now included. One that has already landed lands nothing more, and so takes none. Where its product lands nothing, the rest follows its run and its wake is nothing. From the `hub` delivery that carried AFK-11673's change at 08:12 UTC on 30 Nov 2026, a todo the schedule lands rests for `restsAfterLandingHours` of its class, the rests that todos of that class took after their last landing, in place of `restsHours`, which counts the rests before landing too, and takes `restsHours` only where the class gives no `restsAfterLandingHours`, as where none of its todos landed (a figure of 0 rests 0); a product that lands nothing keeps `restsHours` after its run;
5. **its wake**, holding a slot: the Do wakes to prove and close. It takes a free slot as a due revival does, the two together earliest due first and ahead of new work, so in a full cell a woken Do waits for a slot, as it does on the board;
6. **its waits on you**, as before.

`CellInput.landings` is landing now, read once per schedule for every product in one statement (`landingsNow` in `store/landings.ts`): every landing a session made that is queued or running, in its repo's queue order (`QUEUE_ORDER`: a red check's fix first, AFK-8433, then incidents by mark, then by first ask, `asked_at, asked_seq`, AFK-5118), and each that landed on an open todo since its Do started.

**The lander's limit.** `landerLimit(averages)`: for each repo, 24 hours over its lander time per todo, at what a todo done costs; the lowest over the product's repos, named with its repo and a landing's minutes, rounded, at least 1. Like `fullCellUsdPerDay`, it ignores the reserve. `ProductSchedule.lander` and `PaceView.lander` (`{ repo, minutes, usdPerDay }`, null where the product lands nothing) carry it to the pace popover. On afk on 25 Oct 2026 the lander landed 1.61 times a todo at 6.4 minutes a landing, about 10 minutes a todo, so it keeps up with about 140 todos a day. The pace's what-if runs through the same schedule: a tried pace above the limit starts more work, which then queues for the lander, and that is what its effect lines say.

It gives back, per product:

- each row's bar, as the Roadmap draws it (`drawn`, AFK-3147): work wherever any of its todos runs or lands (from joining the queue to the end of the restart), and dashed stretches where nothing in it runs, waiting on you in the Inbox and a rest among them. Each todo's own `spans` keep the three kinds (`SegmentKind`, AFK-2471), and every date counts them;
- whether the row began before now and is running now;
- each row's dollars, waiting work left out, and its waits (Plan draws no dollars: the Roadmap's Spent / left, `roadmap-read.ts`'s own since AFK-1446, went with AFK-3828);
- for a held row, where it would land if placed last;
- each todo's start (0 for work under way; its `startsAt`, like `endsAt` and `runOutAt`, cut to the minute, AFK-3082), its stretches (running, landing and waiting on you) and its end;
- the today and 7-day horizons. *Today* ends at `todayEnds`, and the week six days after it (AFK-3082), never at the reading's instant plus seven days, which gave every reader a new answer at every recompute of the orders;
- the run-out, the end of the last placed todo, or null where placed work could start but never does.

`fullCellUsdPerDay` is what the cell spends a day with every one of its used slots on the product's order, and the popover's what-if runs through the same schedule at the same slots, so both move with the record. `ProductSchedule.cell` and `PaceView.cell` carry `slots`, the count, and `used`, the slots the schedule ran at; the Roadmap's toolbar link still names the count, which is Settings' figure. The pace popover says, when the pace shown is above it, "At 6 at once on Laurences-MBP, afk can spend about $N a day: a higher pace changes nothing." where the used slots are the count, and "Over the last 14 days Laurences-MBP has averaged about 3 Dos at once. At that, afk can spend about $N a day: a higher pace changes nothing." where they are below it (`cellLimit` in `pace-words.ts`, wording from the UX manager). One catch, accepted on AFK-3122: where a product's own pace held the sweep, the used slots are low because of it, so this line and the what-if understate what a higher pace buys. The live stretches can't tell a pace hold from a stall or the meter guard. Each product reads only its own schedule, so another client's work reaches it only as the slots it takes.
