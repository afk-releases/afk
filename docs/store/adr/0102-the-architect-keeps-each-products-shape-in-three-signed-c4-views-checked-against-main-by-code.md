<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0102 The architect keeps each product's shape in three signed C4 views, checked against main by code" (fe1a85b9-8910-4568-a09a-8a8427c032f5); change it there. -->

# 0102 The architect keeps each product's shape in three signed C4 views, checked against main by code

**Status:** accepted, 28 Oct 2026 (AFK-2427, P2 of AFK-2399's plan).

## Context

Nobody was accountable for a product's shape: who uses it, what it talks to, what it runs and stores, and where each part runs. The tech lead keeps how the code is organised inside a container, and the people supervising afk want to sign the larger levels, as they sign the Ops policy and the Security standard. AFK-2425 gave afk a reading of what a product's repos and store say it runs (`read_shape`), item by item, each with a stable key.

## Decision

- **A seventh standing role, `architect`,** off by default, at `/p/<product>/architect`, with its own question kind, `architecture`. Code organisation stays the tech lead's `verification`.
- **One signed document, *Architecture*,** in `SIGNED_ROLE_DOCS` and `AMENDED_DOCUMENTS`. It is found by its role, never by title, so a product's own tree document titled *Architecture* is another document.
- **Three views in Mermaid's own C4 syntax:** `C4Context`, `C4Container` and `C4Deployment`. Each element is typed as C4 types it and has an alias that never changes, so two versions compare element by element. Only what a reader needs to understand the shape is drawn: an element or a line only where someone needs it to see who uses the product, what it talks to, what it runs and stores, or where each part runs, in a few plain words, with edges marked in the tables alone (amended by AFK-5354). Each view's table cites its elements' evidence as `read_shape` keys, and every key the reading has is cited somewhere, or listed under *Counted, not drawn*.
- **The weekly check is code, not a session.** It diffs the keys the accepted document cites against the reading at main, both ways (`driftOf`). Only drift is said to the architect, to draft the amendment. No drift costs nothing.
- **Nothing acts on unsigned views.** The baseline is the document's first write, a first draft in the Inbox (amended by AFK-3547, ADR 0103; it was the user's create card). Until it is accepted:
  - a `kind: architecture` question falls past the role as though it were off;
  - its `edit_doc` and `create_doc` outside its own document refuse;
  - `file_trust` has nothing to amend;
  - the check doesn't run.
- **A change's green and peach marks are computed when a card renders,** by alias, and never stored in the signed document.

## Consequences

- The check is free and deterministic, but only as good as the shape reading: a part `read_shape` doesn't count (a library, an outside system with no egress entry or credential) is checked by nobody. The architect draws it by hand, and only its evidence keys are checked.
- The architect's evidence is tied to `read_shape`'s key format. A change to how `shape.ts` keys an item reads as drift on every product with an accepted Architecture.
- Mermaid's C4 syntax is experimental and lays elements out in rows in the order written (Decided 12). A breaking upgrade shows the source in place of the diagram (`MermaidDiagram`), rather than hiding it.
- The kick-off runs from the person's switch-on, never a clock, so it starts a session on the integration tier too, and spends there. So does Check now where it finds drift.

See [The architect](../architecture/the-architect.md).
