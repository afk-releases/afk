<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0012 A session reads every todo list and writes only its own" (fa055201-20d1-41f9-8776-72655c28bd76); change it there. -->

# 0012 A session reads every todo list and writes only its own

Status: accepted for the reads; **the writes are superseded by [ADR 0030](0030-a-todo-is-written-wherever-it-was-filed.md)** ("A todo is written wherever it was filed", AFK-161). `update_todo`, `edit_todo` and `close_todo` now reach every list from every surface. `reorder_todos` is retired (ADR 0024, AFK-200): no tool orders todos. What follows about the writes is the record of why they once did not widen, and no longer describes the code.

*Amended 15 Oct 2026 by [0074](0074-a-session-reaches-its-own-clients-products-unless-kept-apart-and-another-clients-only-by-a-grant.md) (AFK-993): the reads are narrowed too.* "Every product's list" now means the lists the session's reach covers:
- its own product's;
- its client's other products', unless the client keeps them apart;
- another client's only where that client gave a grant.

`search_todos`' `everywhere` searches those lists alone. afk's own sessions read every list under the shared hub's terms, and each read of another client's work is logged where that client sees it.

`add_todo` has crossed products since it was written, and reading never did. A session could file onto another product's list and could not read what was already on it — an asymmetry nobody noticed until a session hit it: parking one todo behind two of a sibling product's, it could name both refs, confirm both existed, and read neither, so it asked a human to type out what they said (AFK-143).

**`read_todo`, `list_todos` and `search_todos` reach every product's list. `update_todo`, `edit_todo`, `close_todo` and `reorder_todos` reach only the list this session is working.**

`read_todo` takes a ref from anywhere because a ref is already global: `idx_todos_ref` is UNIQUE and `ref_counters` never reuses a number, so there is no second `AFK-7` for it to confuse. `list_todos` and `search_todos` take a `product_id`, and `search_todos` also takes `everywhere` — the question a `product_id` cannot ask, which is whether anyone anywhere has already filed this.

## Why the writes did not widen with them

This is not [Document scope and reach](../architecture/document-scope-and-reach.md)'s argument applied to a second noun. What widened there was a wall that turned *correct* cross-altitude writes into refusals — a client session assembling a product's doc set, a pass hanging a design off the todo it had just filed — and the record of what it cost runs to three todos and a hand-written `UPDATE`.

No cross-product todo write has ever been wanted and refused. The one write that belongs on somebody else's list is `add_todo`, and it already goes there. So the writes stay where the reads were: closing or rewriting a todo on a product you are not working is a claim about work you are not doing, and nothing has yet asked to make one.

The asymmetry is therefore deliberate and is expected to hold. If it stops holding, the evidence will look like the evidence above: a specific session that wanted a specific write and could not have it.

## Where they live

All five tools are `src/lib/tools/side-door.ts` — `addTodoTool`, `listProductsTool` and `todoReadTools`, assembled by `sideDoorTools`. The door reads in both directions and is spliced into every surface: a session on a product, a session on a client, and the HTTP front door. `product_id` is optional where the surface has a list of its own to default to and required where it has not, which is the same thing `add_todo` already asks of the last two.

The writes, which ADR 0030 widened, are `todoWriteTools` in the same file, and `reach.ts`'s `requireEdit` holds them to the session's reach (ADR 0074). *Corrected 20 Oct 2026 by AFK-1083, from AFK-1093's loose end:* this paragraph used to place the writes on the harness surface, behind a `requireOwnTodo` that no longer exists.

## A foreign row says so

A todo that is not on the list you are working carries the name of the product it is on; one of your own carries nothing — the absent-rather-than-false idiom the surface already uses for `inFlight` and `creator`. `list_todos` names it once at the top, because a listing is one product's by construction; `search_todos` names it per row, because `everywhere` mixes several lists into one page.

This is load-bearing rather than decorative. Two of this board's products mint under one prefix, and the first thing these reads proved was that `ACME-53` is on one of them while `ACME-54` is on the other — which the ref does not say, and which a reader would otherwise have assumed either way.

`TodosInFlight` takes the product being listed rather than closing over the session's own, for the same reason: a foreign list answered from the session's own product would mark nothing on it, and "nothing live here" is a quietly wrong marker rather than a missing one.
