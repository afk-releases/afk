<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0053 An epic's colour is assigned once and stored, not derived from its ref" (f562c368-692b-4876-9c55-3bd4019c75f6); change it there. -->

# 0053 An epic's colour is assigned once and stored, not derived from its ref

**Status:** accepted (AFK-617, drawn by AFK-614). Supersedes the "nothing is stored, the hue is the ref's number mod 6" rule that AFK-185 set for an exploration's pill and [ADR 0025](0025-epics-group-todos-and-take-a-ref-from-the-shared-counter.md) carried onto the epic.

## Context

An epic's pill took its fill from its ref's number mod 6. That held while a screen showed one product's epics. Backlog and Activity show every product at once, so every live epic competes for six colours. On 2026-10-08 there were 26 live epics (a live epic has at least one open member): red carried 8, teal 7, yellow 2. afk's own 8 came out as 5 red and no pink or green. The colour had stopped telling epics apart.

## Decision

- **Assigned, not derived.** `epics.colour` stores one of twelve names, chosen once by `pickEpicColour` (`src/lib/epic-colour.ts`) when `createEpic` runs. It never moves when another epic opens or closes. The name is stored, not an index, so the ring can be reordered without remapping rows. A CHECK holds the column to the twelve.
- **The rule**, which lives only in `pickEpicColour`: take the colour fewest of the product's live epics wear; on a tie, the one fewest live epics across every product wear; on a further tie, the first in ring order.
- **Twelve, off Catppuccin on purpose,** the way Jira's lozenges are. The six Mocha fills (with crust ink) alternate with six deep ones (with white ink) in ring order. Peach and mauve stay out, since a card uses them for needs-you and working.
- **A person can recolour** from the epic pane's label popover. `PATCH /api/epics/[id]` takes `colour` and refuses anything off the ring with a 400. **Sessions never choose**: `create_epic` and `update_epic` take no colour.
- **Backfill** (migration 88): live epics go through the same rule in `created_at` order, each counting only those already assigned in the pass. Dead epics take the ring by ref number mod 12.

## Why assignment rather than a bigger hash

Any function of the ref, over any ring size, gives collisions at random: with 26 epics on twelve colours a hash still puts several on one colour, and nothing keeps one product's epics apart. Assignment can see what the product's live epics already wear, so a product with twelve or fewer live epics comes out all distinct. On the 2026-10-08 board the backfill gave every product distinct colours (afk's 8, a client product's 10) and wore each colour 2–3 times across all 26. The cost is one stored column and a rule at creation, and that is cheap.

## Consequences

- A colour is no longer a function of the ref: every host of the pill must carry the epic's `colour` (`Epic`, `TodoEpic`, `BacklogEpic`, `EpicPreview`). A surface that knows only a ref, such as a Backlog filter chip for an epic no row is in any more, shows the ref instead of a guessed colour.
- Two epics can still share a colour once a product has more than twelve live, or after a recolour. The label tells them apart, as before.
