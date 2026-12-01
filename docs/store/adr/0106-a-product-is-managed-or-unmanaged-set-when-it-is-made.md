<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0106 A product is managed or unmanaged, set when it is made" (d1ad9ca1-e5c7-427d-acdd-4b133bf3ab7f); change it there. -->

# 0106 A product is managed or unmanaged, set when it is made

**Status:** accepted, 31 Oct 2026 (AFK-2647, U1 of AFK-2418's plan, epic AFK-2646).

## Context

An enterprise starts afk on one new product, while the systems around that product stay with their own teams, trackers and wikis. afk needs to know those systems, read them and ask things of their teams, without ever running them. Until now every product was one afk runs: it lands into the product's repos, keeps its todos and documents, runs its work and delivers it.

## Decision

- **A product is managed or unmanaged,** in the `managed` column on `products`, which is true by default. It is set when the product is made (`createProduct`'s `managed`, New product's *Who runs it*) and nothing changes it afterwards. Bringing an unmanaged product in, and a team taking its product back, are left out on Laurence Hartgill's call.
- **What an unmanaged product refuses is said in one module, `unmanaged.ts`,** and each refusal sits in the function every route to the act passes through, never only in the tool a session calls. So a tool, an HTTP route and a sweep each meet it:
  - landing (`requestLanding`), and switching a repo's lander on (`updateProductRepo`). A repo it is given starts off the lander, even on a hub;
  - runs: declaring one (`setProductRun`), starting one and restarting one (`startRuns`, `restartRuns`);
  - environments (`deployEnvironment`), a Do's own (`ownEnvironment`) and pinned copies (`startCopy`);
  - delivery targets and chains, in the store's writes and in the delivery tools before any card, which also refuse `deliver`;
  - declared tools (`putDeclaredTool`, `set_tool`);
  - Dos: `startTodoSession`, before a parked card's revive, so Start, a revive and the ready sweep all refuse. The sweep also leaves such a product's todos out of its candidates, and Start's route answers 409;
  - an Ops policy: its first draft (`fileFirstDraft` for `ops_manager`);
  - the product manager, the UX manager and the Delivery lead (`setProductRole`). The roles route answers 409.
- **Each refusal says the product is unmanaged:** "<name> is unmanaged: another team runs it, and afk reads it and never <the act>. Nothing was done." It is thrown as `UnmanagedRefused`, or as `DoRefused` from a start.
- **It has at most four roles,** `UNMANAGED_ROLES`: the architect, the Security lead, the Tech lead and the ops manager. The Security lead is on from creation, as on every new product.
- **It has no goals and starts with no repos.** afk sets none of its intent, so `createProduct` and `updateProduct` refuse goals. Nothing is scaffolded, since afk never writes its code. Its repos come from where it lives (AFK-2649, AFK-2651).
- **Its sidebar and the phone's More list only what applies** (`pageOnProduct`, `managersOn` in `scope.ts`): Overview, Inbox and Explorations; Docs; its four managers, each marked Off while it is; Spend, Audit and Settings. The switcher shows *Unmanaged* under its name. Pages the sidebar drops still open by URL.

## Consequences

- A refusal written only in a tool would leave the HTTP routes and the sweeps open. Every new way to land, run, deploy, deliver or start work has to call `refuseUnmanaged`, or read `managed`, where it begins.
- The tools a session on an unmanaged product is offered are not trimmed: it meets the refusal when it calls one. What a role's briefing says on such a product is AFK-2659's.
- Every product before this decision is managed, and the column's default keeps the release before writing managed products.

See [Unmanaged products](../architecture/unmanaged-products.md).
