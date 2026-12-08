<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0105 The order holds items: milestones, epics and journeys, and a todo in none is upkeep" (b1ab68b3-9267-4545-87d5-deeebf4d811f); change it there. -->

# 0105 The order holds items: milestones, epics and journeys, and a todo in none is upkeep

Status: accepted. Landed with AFK-3591 (30 Oct 2026), part P1 of epic AFK-3590, from the plan AFK-3553 drew with Laurence on 29 Oct 2026. **Amends** [ADR 0084](0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md): what a row is, and the milestones lane AFK-2903 added to it. Amended by [ADR 0107](0107-an-explorations-lone-todos-wait-in-its-own-row-not-upkeep.md) (AFK-4687, 5 Nov 2026), which gave an exploration's lone todos an `exploration:` row of their own; that was reversed by [ADR 0108](0108-an-explorations-lone-todos-are-upkeep-again.md) (AFK-5668, 7 Nov 2026), so this decision stands as written: an exploration's lone todos are upkeep.

## Context

ADR 0084 made a row out of what one act of intent filed: an epic, an exploration's todos outside any epic, a todo a person filed by hand, and every todo whose filer afk never recorded. AFK-2903 then put each milestone's needs in a lane of their own, ahead of every row, in an order a person dragged on the Roadmap's Milestones strip. So there were two orders to tend, and rows that named who filed work rather than the outcome it served. Laurence settled on 29 Oct 2026 that the order is one list of outcomes: milestones, epics and journeys, with upkeep beside them at its share (AFK-3553's plan, Decided 1, 2, 5 and 9).

## Decision

**A row is an item** (`src/lib/order.ts`), keyed in `roadmap_rows`:
- `milestone:<todo id>`: every open todo in the milestone's needs closure on its own product, the deepest need first and the milestone itself last (AFK-2903's walk, `milestoneClosures`). A milestone is no epic's member.
- `epic:<epic id>`: its members on this product, as before.
- `journey:<journey id>`: the open todos whose criteria, or their epic's where they have none, name the journey on a `Journey:` line. Only journeys not retired.
- `todo:<todo id>`: a todo a person made an item of its own, while that row is placed or iced.

`exploration:` and `unrecorded` rows retire.

**A todo starts with the highest placed item that holds it.** Where no placed item holds it, it waits under one not placed yet, a milestone's before an epic's before a journey's, in *Not placed yet*. Where no item holds it at all, it is **upkeep**, whoever filed it: a person's lone todo and an exploration's included. *7 Nov 2026, [ADR 0108](0108-an-explorations-lone-todos-are-upkeep-again.md):* ADR 0107's `exploration:` rows, from 5 Nov, are gone again (`20261107141049_exploration-rows-undone.sql`), and an exploration's lone todos are upkeep. Incidents still go first, and upkeep keeps its share. An item that holds no open todo of its own, because a higher item holds all of it, has no row, and its position is kept, as for an epic whose members have all closed.

**Ice:** a todo whose own epic or own row is iced is out of the order, whatever else holds it, as AFK-2903 had it. An iced milestone or journey holds nothing, so its todos go to the next item holding them.

**Each row carries its counts and its band**, computed and never stored. Each open todo counts once, as the first of proof (kind `proof`, whatever its state), running (on Activity), ready (in the order and able to start) or waiting. Done counts closed-as-done members, closure and namers (`orderItems`), so a closed todo can count under two items. *5 Nov 2026, AFK-3788:* a journey's done is kept on its row (`journeys.done`) by triggers on `todos`, `epics` and `journeys` as each todo closes, reopens or changes its criteria, epic or product, and `afk_names_journey` is the `Journey:` line match they and the open-todo naming share; an epic's done is counted only for epics with open work on the product. So `orderItems` reads no closed work at large, and its time stays flat as closed work grows. A placed item with nothing running or ready falls to the **Proving** band where every open todo it holds is a proof, else to **Waiting**. It keeps its position, and its work starts from there once it can.

*1 Nov 2026, AFK-4029:* Plan no longer draws a Waiting band. A Waiting item stays at its place in the order, its row leading its Todos with what holds it ("Needs" and the outside todo the schedule starts soonest, or the state of its todo that would start first). Only Proving is drawn as a band at the foot. `band` is still computed, and Up next still leaves both bands out.

**`milestone_position` is only the mark** of a milestone. Nothing reads its value; AFK-3599 drops the column. A newly marked milestone has no row, so it waits in *Not placed yet* until someone places it (AFK-3553's answer, 29 Oct 2026); clearing the mark deletes its row. From the `hub` delivery that carried AFK-12521's change at 09:06 UTC on 1 Dec 2026, where the product manager is on, Plan's page leaves out a milestone that has never held work, no need at all, until work is put into it (`waitingForWork`, in `order.ts` at a commit carrying AFK-13313, which moved it there from `plan-read.ts`; from the `hub` delivery that carried AFK-13313's change at 18:33 UTC on 8 Dec 2026 a milestone's own page reads it too, as *Milestone waiting for work*), while the order keeps its row for Place and the milestone's own page, and `place_epic` refuses to place it until then (`placeMilestone`).

**An upkeep need that is iced or scheduled is not pulled** (AFK-2245's pull), so what needs it reads as waiting.

**The migration expands** (`20261030022659_order-items.sql`): each open milestone got a row at the top in its old `milestone_position` order, each left its epic with a dated line on its body naming it, and the `exploration:` and `unrecorded` rows were deleted. On afk's board that was AFK-2906 from AFK-2902, AFK-2674 and AFK-2675 from AFK-1071, and AFK-815 from AFK-805, and 44 `exploration:` rows.

## Consequences

- The Milestones strip, Backlog's milestones lane and its flag chip, and a row's *N for milestones* go. The Roadmap and Backlog payloads keep `milestones` and `milestoneCount`, and `milestones` and `milestoneOf`, empty for a tab still on the build before, until Plan (AFK-3592) and Up next (AFK-3593) replace them.
- Upkeep now holds work a person asked for. `read_upkeep` marks it `askedFor` (AFK-3596), and the Delivery lead orders it by its Balance standard.
- A milestone's page keeps *Where it stands* (`GET …/roadmap?milestones`), its milestones listed oldest filed first. *31 Oct 2026, AFK-3828:* it reads `GET …/plan?milestones` now; the Roadmap's route has gone.
