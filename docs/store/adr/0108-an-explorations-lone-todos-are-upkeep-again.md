<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0108 An exploration's lone todos are upkeep again" (d9b7106c-2230-41a0-8d53-d001748acb07); change it there. -->

# 0108 An exploration's lone todos are upkeep again

Status: accepted. Landed with AFK-5668 (7 Nov 2026), filed by exploration AFK-5666 on Laurence's 7 Nov 2026 word ("Yes file to undo and fix what is there now"). **Reverses** [ADR 0107](0107-an-explorations-lone-todos-wait-in-its-own-row-not-upkeep.md), and restores [ADR 0105](0105-the-order-holds-items-milestones-epics-and-journeys-and-a-todo-in-none-is-upkeep.md) as it stood: a todo in no item is upkeep, whoever filed it.

## Context

ADR 0107 (AFK-4687, landed at 11:09 UTC on 5 Nov 2026 as c848c6c, on the hub from the `hub` delivery at 15:23 that day) gave each exploration an `exploration:<session id>` row that held the open todos it filed outside any epic, milestone, journey or `todo:` row, to lower upkeep's inflow by about 51 a week (cut C on AFK-4487's card). On 7 Nov 2026 the order read so:

- the migration had placed 29 exploration rows on afk, after every other item, holding 48 open todos, and nobody had moved any of them, since only a person reorders rows and the Delivery lead can't;
- 11 more exploration rows had no record, so they sat in *Not placed yet* and started nothing, among them 6 of the 8 lone todos explorations filed after the change landed;
- the exploration briefing (`EXPLORATION_PLACING_RULE` in `preambles.ts`) still said "Any other lone todo goes to upkeep: ask nothing about it", so explorations filed without asking where the work went, and it waited unplaced.

Laurence wants these todos in upkeep, ordered by the Delivery lead.

## Decision

**An exploration's lone todo is upkeep** (`src/lib/order.ts`). The order has four item kinds again: milestones, epics, journeys and a todo a person made an item of its own. No `exploration:` key names an item (`parseRowKey` reads one as retired, as it read the rows ADR 0105 retired), `place_item` refuses an exploration's ref, and Plan, Place's menu, Up next and `read_plan` draw no exploration row. `read_upkeep`, `order_upkeep`, upkeep's counts on Plan and upkeep's share count these todos, and `askedFor: "exploration"` marks them as work a person asked for, which the Delivery lead weighs by the Balance standard.

**The migration** `20261107141049_exploration-rows-undone.sql` deletes every `exploration:` row from `roadmap_rows`. Each todo those rows held reads as upkeep at the `upkeep_position` it kept while the row held it (ADR 0107 left it in place); one with none is unordered upkeep until the Delivery lead orders it. A place's exploration rows go when the step runs there: on the hub, at the first `hub` delivery carrying it. The step that placed the rows (`20261105030522_exploration-rows.sql`) stays, since a landed step is never removed.

## Consequences

- Upkeep's inflow carries explorations' lone todos again; AFK-4487's other cuts (B and D) stand.
- The exploration briefing's "Any other lone todo goes to upkeep: ask nothing about it" reads true of the code again, unchanged.
- The journey *An idea explored and filed as a todo* (AFK-3530) ends by finding the todo among upkeep's todos on Plan.
- AFK-5272, the one-week recount of ADR 0107's cut, closes as won't do.
