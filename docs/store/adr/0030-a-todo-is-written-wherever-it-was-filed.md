<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0030 A todo is written wherever it was filed" (5d1cb538-0aeb-4e93-ad60-4b1e490ff935); change it there. -->

# 0030 A todo is written wherever it was filed

Status: accepted. Supersedes the write half of [0012 A session reads every todo list and writes only its own](0012-a-session-reads-every-todo-list-and-writes-only-its-own.md). Amended 2026-09-16 by [0024 One rank across the store](0024-one-rank-across-the-store-and-the-icebox-is-a-mark.md) (AFK-200). This ADR was titled *…and a list is ordered only by its own*, and that stopped being true: there is one ordered list, and a product's list is a slice of it. `reorder_todos`, which this ADR kept on the harness surface, is retired. The user's reason: ordering is triage, and triage is human.

**Numbered 0017 until 2026-09-17**, when it was renumbered (AFK-167) to resolve a collision with [0017 A card answer reaches the classifier beside its call](0017-a-card-answer-reaches-the-classifier-beside-its-call-and-the-preamble-says-so.md). Both were written on 14 Sep, nine minutes apart, and the earlier one kept the number. Git history and old session transcripts still say 0017 and no edit reaches those, so this line is how a reader arriving with that number knows they have the right document.

0012 opened the reads across products and deliberately kept the writes at home. Its reason was that no cross-product todo write had ever been wanted and refused. It also said what the evidence against that would look like: *a specific session that wanted a specific write and could not have it.*

That session came on 14 Sep 2026 (AFK-161). An exploration on a client's product was asked to fold a certificate-expiry candidate into AFK-153, afk's scheduled-todos todo. It read AFK-153 in full, then was refused three times: `edit_todo` by ref, `edit_todo` by id, and `update_todo` by id with the whole body. So it handed the paragraph back to a human to paste from an afk session. `add_todo` would have crossed products, but it would have made a duplicate rather than an amendment.

**`update_todo`, `edit_todo` and `close_todo` reach any todo, by ref or id, from every surface.** No tool orders todos (see the amendment above).

*Amended 15 Oct 2026 by [0074](0074-a-session-reaches-its-own-clients-products-unless-kept-apart-and-another-clients-only-by-a-grant.md) (AFK-993).* "Any todo" now means any todo in the session's edit set:
- its own product's;
- its client's other products', unless the client keeps its products apart;
- another client's only where that client gave this product a whole-product grant that edits.

afk's own sessions also edit what an afk session filed, and each such edit is logged where that client sees it. Filing (`add_todo`) onto any list stays open. Everything below about a foreign write naming its product still holds.

## Why the three widen

Each names a single todo, and a ref already names exactly one: `idx_todos_ref` is UNIQUE and `ref_counters` never reuses a number. A todo is intent, and the pass that learns something about it is as often on another product as on its own. Refusing that pass never protected anything; it only added friction. The safeguard that does matter was already on the read:
- a foreign todo names its product;
- `creator` says whose words the body holds, which is what decides between amending and rewriting.

Closing follows the edits. An exploration that finds a foreign todo already delivered, or superseded, is doing triage, and it records that the same way anyone does: an outcome, and the why in the body.

## Why reordering did not (retired)

When this ADR was written, `reorder_todos` set the complete order of one list, the one the session was working, and so it stayed on that list. It is gone now (0024). The rank is one order across the store, moves are made one row at a time on Backlog, and no session writes them.

## Where they live

`todoWriteTools` in `src/lib/tools/side-door.ts`, assembled by `sideDoorTools` beside `addTodoTool`, `listProductsTool` and `todoReadTools`. The door is spliced into every surface: a session on a product (`harness-mcp.ts`), a session on a client (`clientDocsTools`), and the HTTP front door (`docsTools`).

0012 said that keeping the writes *elsewhere* was what held its decision, because a surface with no own product had no write tools to widen by accident. That reasoning goes with the decision: the door now reads and writes in both directions, on purpose.

## A foreign write says so

A write that lands on a todo not on the surface's own list carries `product` in its result, naming the product that todo is on. A write to your own list carries nothing extra, the same absent-rather-than-false convention as `read_todo`, `inFlight` and `creator`. On a surface with no list of its own, every result names the product.

This matters for the same reason it did on the read. Two products can mint under the same prefix, so a ref alone does not say which list you just changed.

## Closing still ends only your own session

Closing the todo a session was started on ends that session, because it is the one act that means the session is done. The door knows nothing of sessions. The harness surface passes in an `onClosed` hook, and it fires only when *that* todo is closed. A reopen fires nothing. Closing a neighbour's todo or a foreign one is triage, and ends nothing. Surfaces with no hook do not mention session-ending in `close_todo`'s description, because it would not be true there.
