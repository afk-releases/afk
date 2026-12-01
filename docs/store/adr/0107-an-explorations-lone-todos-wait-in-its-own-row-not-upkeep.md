<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0107 An exploration's lone todos wait in its own row, not upkeep" (c1031078-e6f6-454c-ad3e-8edefbc661ea); change it there. -->

# 0107 An exploration's lone todos wait in its own row, not upkeep

Status: **reversed** by [ADR 0108](0108-an-explorations-lone-todos-are-upkeep-again.md) (AFK-5668, 7 Nov 2026, on Laurence's word): an exploration's lone todos are upkeep again, and no `exploration:` row names an item. What follows is the record of what this decided, and no longer describes the code.

Was accepted. Landed with AFK-4687 (c848c6c, 11:09 UTC on 5 Nov 2026), part of epic AFK-2928, on Laurence's 3 Nov 2026 answer to AFK-4487's card ("B, C and D"; this is C). **Amends** [ADR 0105](0105-the-order-holds-items-milestones-epics-and-journeys-and-a-todo-in-none-is-upkeep.md): an exploration's lone todos are no longer upkeep.

## Context

ADR 0105 retired the `exploration:` rows, so a todo an exploration filed outside any epic, milestone or journey became upkeep, beside Dos' loose ends and roles' findings, and the Delivery lead ordered it by the Balance standard. In the week of 26 Oct to 2 Nov 2026, 51 of the 358 todos that went into afk's upkeep were such todos (Upkeep inflow by source). An exploration files only on a person's yes, so that work is deliberate, and it competed with found work in an order meant for work nobody owns.

## Decision

**An exploration holds the open todos it filed that no other item holds** (`src/lib/order.ts`), as one row per exploration, keyed `exploration:<session id>` in `roadmap_rows`. An exploration is a session at product or client altitude with no mode (`explorationsAmong`), the same set `askedFor` reads. A todo is its exploration's only where nothing else holds it: no epic, no milestone's needs closure, no journey its criteria name, and no `todo:` row a person placed or iced for it. Of the items that could hold a todo, the exploration's comes last.

- **Placing.** A new exploration row has no record, so it waits in *Not placed yet*, as a newly marked milestone does, and nothing in it starts until a person places it on Plan, or an exploration does on a person's answer (`place_item` takes the exploration's ref). Placed, its todos start at its place in the Roadmap lane; iced, they are out of the order. It counts under its own row, never upkeep's.
- **Upkeep** is what no item holds: Dos' loose ends, roles' and passes' findings, the ops manager's work, and a person's lone todo, as ADR 0105 has it. `read_upkeep`, `order_upkeep`, upkeep's counts on Plan and upkeep's share leave an exploration's todos out, since they read the order's `upkeep`. An exploration's todo reaches upkeep only where an iced milestone or journey let it go.
- **Naming.** Plan, Place's menu, Pace, `read_plan` and a todo's placing name the row by its exploration's ref and title. A client's exploration is named only to a reader of that client (`rowOwner`, `rowFor`); others read "An exploration you can't see". Up next, whose wire is cut by product, names a client's exploration "A client's exploration".
- **The migration** (`20261105030522_exploration-rows.sql`) places, after every placed row on each product and in upkeep's order, the row of each exploration with a lone open todo already in upkeep's order, so nothing the Delivery lead had ordered stops starting (AFK-4487's answer on AFK-4687's card, 4 Nov 2026). On afk's store on 4 Nov that was 54 of 65 open lone exploration todos, from 34 explorations. Every other exploration row waits in *Not placed yet*. The todos' `upkeep_position` stays, unread while the row holds them. The step does not read journeys, so an exploration whose only ordered todos a journey holds gets a placed row that holds nothing, which Plan does not draw.

## Consequences

- An unplaced exploration row starts nothing: what an exploration files outside an epic waits for a person to place its row, where under ADR 0105 the Delivery lead could order it.
- `askedFor: "exploration"` on `read_upkeep` now marks only a todo an iced milestone or journey let go.
- The journey *An idea explored and filed as a todo* (AFK-3530) ends by finding the todo in its exploration's row in *Not placed yet*.
