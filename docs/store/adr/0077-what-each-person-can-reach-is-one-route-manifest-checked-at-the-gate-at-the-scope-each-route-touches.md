<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0077 What each person can reach is one route manifest, checked at the gate at the scope each route touches" (926d2f29-00e9-4f12-be83-58f52df7520d); change it there. -->

# 0077 What each person can reach is one route manifest, checked at the gate at the scope each route touches

**Status:** accepted, AFK-1039 (part P3 of the multi-user plan, epic AFK-1035), 16 Oct 2026. Builds on [ADR 0076](0076-roles-at-a-scope-come-from-the-chart-provider-groups-or-role-grants-and-provider-roles-are-worked-out-live.md) and [ADR 0055](0055-one-sign-in-gate-decides-who-every-request-is.md).

## Decision

**A person's roles become a sight, worked out once per request beside `whoIs`.** On a hub the proxy reads the person's roles (`keptRoleWorld`, kept until a table it read is written, AFK-3913) and works out their `Sight` (`src/lib/sight.ts`, `sightIn` in `roles.ts`): their role at All clients, and at each client and product where it's higher. It hands the sight to the route in `x-afk-sight`, replacing any value the request brought. A Mac stays one person, Admin at All clients, and a machine (a runner, a Mac's agent, a cell) is held by its own gate, so neither carries a sight, and everything reads as everything (`EVERYTHING`). That is what keeps a Mac exactly as it was.

**What each role may do:**

| Role | Need | May |
|---|---|---|
| Viewer | `read` | read the pages, routes and streams at their scopes |
| Member | `steer` | also message a session, answer its cards, start and end sessions, Start, file and edit todos, share a design; read Settings, Spend, Metrics and the managers |
| Admin | `admin` | also change the scope's Settings, people and environments |
| Admin at All clients | `adminAll` | also the Terminal, Install now, the global Do cap, and what belongs to no product (Claude accounts, Macs, cells, the git of record, `/api/mcp`) |

**One route manifest says what every route needs.** `src/lib/route-manifest.ts` lists every API route and method, every page and the git remote. Each entry has a need and where its scope comes from:

- All clients;
- a path param naming a product, client, todo, session, design, epic, asset, stored question, slide, document, by-eye check, landing or, from the `hub` delivery that carried AFK-14294's change at 10:47 UTC on 22 Dec 2026, team (`src/lib/scope-of.ts` looks each up). A key the lookup can't find passes only for someone who may do the need at All clients, whose route then gives its 404; anyone else is refused (AFK-1155). The gate decodes each segment once, as Next does, and no route or page decodes its params again, which `route-manifest.test.ts` holds;
- the `product=`/`client=` a scoped read names, every one of which must be the person's. Naming none means All clients; naming one that isn't there is refused, never widened to All. The route reads the scope with `readScope` (`scope-server.ts`), which resolves an id or a slug exactly as the gate does, and answers 404 for a value that names nothing or names several, never widening it to All or narrowing it to the part that matched (AFK-1156);
- `body`: the route checks the body itself (`refusal` in `src/lib/access.ts`);
- `cut`: a read across products, which sends each person only their scopes' rows;
- `machine`: no person reaches it;
- `anyone`: a person's own things (their pushes, their usage).

The proxy checks every request a hub person makes against it (`decide`). An API route with no entry is refused, so a route added without one fails closed. An API route's refusal is JSON, `{ error }`; a page's GET it refuses is rewritten, with status 403 and the sight handed on, to `/refused` followed by the address asked for (AFK-5740). That page decides the address again, from the need and scope a page's refusal carries, and draws afk's own page in its chrome: the page's name, the role it needs at that scope and the one the person holds there, and the pages they reach there (`src/lib/refused-page.ts`), naming nothing where they hold no role at the scope. `route-manifest.test.ts` holds the manifest to the filesystem:

- every `route.ts` and every method it exports has an entry, and there's no entry for a route that isn't there;
- every page has an entry;
- every param a rule names is in its path;
- a `body` route calls `refusal` (or `adminOf`);
- every person-facing GET says what its rows are (AFK-2033): `rows: "scope"`, where its answer holds only the scope its gate checks and its handler reads no sight; `"cut"`, where its own GET reads the reader's sight (readRoute's `sight:` or `sightFrom(`); or `{ leaks, at }`, a known leak naming the open todo that ends it and the fields it sits in. The type refuses a GET that says nothing. The test reads each GET's own source, its export and a `readRoute` it is or wraps, with comments blanked, and holds it both ways: it reads the sight exactly when it says `"cut"`, and a `cut` gate says `"cut"`. The marked leaks are pinned in a list that only shrinks;
- every query parameter naming a scope (`product`, `productId`, `session`, `ref`, …) that a method reads is one its rule checks. A route that checks one itself names it in the test's `CHECKS_ITSELF`, with the check the test then looks for (AFK-1156). So the gate and the route can't read a request differently: `/api/alert-sources` once checked `product=` and read `productId=`.

It then walks every entry as a Viewer, a Member and an Admin of one product, and as an Admin at All clients, and at a commit carrying AFK-14304 as a Guest too.

**Reads across products are cut after the memo.** `readRoute` gains a `sight` option. The whole answer is still worked out and remembered once for everyone (ADR 0062), and each person on a hub is sent only their scopes' rows, with an ETag of their own. Something owned by no product (an install, an account) shows only to someone who reads All clients. Explorations is a `query` read whose answer still spans every place (the live ones, the `?session=` one, the picker's places), so it is cut too (`explorationsFor`), and a `?session=` the person can't read is refused before the memo (AFK-1156).

**Work a reader can't see shows only as a count** (AFK-1131). A page at a scope the person holds can still name another product's work: a todo's needs, needed-by, filer, epic, Mentioned in and wait, an epic's members, the Inbox's Unblocks and Behind it, an exploration's yield, documents and designs, Spend's rows, Plan's rows. `src/lib/ref-sight.ts` cuts each of these, as more `sight` cuts after the memo (and in the few writes that answer with them, such as the needs and place routes). A todo, exploration, epic, session or document on a product the reader holds no role on keeps no id, ref, title, product name or client name, and is said in place as a count (`hidden-line.ts`: "1 item on a product you can't see", "3 members on products you can't see"):

- a need keeps whether it's met, under an opaque key (`hidden: true`), so the reader's own todo still reads as waiting;
- a filer, an epic's maker or a document's writer becomes "a session on a product you can't see", and the todo's or document's own `creatorSessionId` goes as null, on a todo's pane and card, the Todos tab, a document and a product's Docs (AFK-3785);
- an epic homed elsewhere is cut from a row (`epicHidden`), the `epicId` on the row's todo goes as null, and the pane's Epic row says so (AFK-3785). A cut id goes as null rather than as an opaque key, since a key that lasts as long as the process would still tell a reader which of their rows share one hidden epic or filer;
- a todo's wait (a Do waiting on another product's todo or session) names "work on a product you can't see" or "a session on a product you can't see" (`waitsFor`), wherever the todo's row is sent: Activity, the Todos list, the pane, an epic's members, an exploration's yield and an Inbox ask's row (AFK-1269), and read_todo's `parked` and `waitsOn`, read from a session's reach by `callerSight` (AFK-2517). `waitsFor` is one switch over every wait kind with no default, so a new kind fails the typecheck until it says what it hides; what a wait names of its own product (a check, a written condition, a landing's or a Verify's `said`, a held change's amendment, a tier's URL, and, from the `hub` delivery that carried AFK-11122's change at 08:12 UTC on 30 Nov 2026, an occurrence's target, repo, commit, alert source and label, and a judgement's words, and, from the `hub` delivery that carried AFK-11768's change at 08:12 UTC on 30 Nov 2026, a route reading's route and method) goes outside that product, and a stored kind a later release wrote keeps only its kind (AFK-2033). A row with a reading is cut by `todoRowsFor`, which cuts its reading, its wait and its why in one call;
- a todo's Place row, named by its epic's or milestone's ref and title, says "An epic on a product you can't see" or "A milestone on a product you can't see" under an opaque key where its `owner` is a product the reader can't see (`rowFor`), on the pane, the Todos tab, Pace, Place's menu and Plan's rows (AFK-2033, AFK-3594, AFK-3785). The key is the only handle a reader has on the row, so each press hands it back: the pane's Place names a hidden epic's item by it, Place's GET `?item=` and POST `item` and `after`, and Plan's POST `place`, `unplace`, `ice` and `before`, read it back to the row it stands for (`unhiddenKey`), and Plan's `plan/todos?row=` and `plan/done?row=` find it in the reader's own cut reading. A product's order holds only its own milestones, so in practice only an epic's row is cut so;
- an exploration's row keeps only the refs it filed and created, the products it made and the wake that woke it on products the reader sees, a cut wake saying "a Do" (`explorationFor`), on Explorations, a session's own row and the managers' role sessions (AFK-2033);
- the lists that count (an epic's members, references, exploration details) carry `hidden` counts, and Spend folds the rows into one that keeps their dollars.

A person who holds every product, a Mac and anyone at All clients are sent exactly what they were before. Prose (a body, a document, a transcript) isn't cut: a ref written in it links to a page the gate refuses.

**A page at All clients takes someone with no role there to their own scope's.** Their first client's, else their first product's, keeping the page.

**The rest of the ways in:**

- **The terminal's websocket.** A ticket carries the sight of the person who minted it. On the upgrade, a shell is an Admin at All clients' alone, a session's screen is for whoever reads its scope (from the `hub` delivery that carried AFK-10221's change at 06:58 UTC on 27 Nov 2026, only the person who approved a click op's run sees the driver's screen while the run is live, read by the ticket's person: `screenRefusal` in `click-op-screen.ts`), and the live channel is anyone's. On a hub (AFK-1124, [ADR 0083](0083-a-persons-terminal-on-a-hub-is-a-shell-pod-of-their-own-reached-only-by-exec.md)) the ticket also names the person, and the upgrade opens only for that same person's verified sign-in. Their shell is in their own shell pod.
- **The design origin.** A board's token is minted only for someone who reads the design's owner (`loadDesignPage`).
- **The session stream.** It sends a `reader` frame saying whether the reader steers, their role and the scope's name.

**The chrome shows only what the person's roles reach** (`SightProvider`):

- the switcher holds only their scopes. All clients and a client appear only with a role there, and New client… only for an Admin at All clients;
- a Viewer's sidebar and More hold only the work pages;
- the status bar shows how many sessions are live on their scopes. the Working and Held pills (AFK-1274), the meters and the version are an Admin at All clients' alone;
- Settings is read-only below an Admin, with a line saying so, and a level they can't read has no tab;
- a Viewer's message box is the line *You can read this session, but not steer it*, and they have no End. Until the session's stream sends its `reader` frame, or where it never does, the sight at the page's scope decides (AFK-1267).

**A page draws nobody a press the gate refuses them** (AFK-1267). Each write control reads the need its route has in the manifest, at the product of the thing it writes, and isn't drawn where the person doesn't meet it. Since AFK-2034 a control takes its sender from `useWrite(method, url, scope)` (`src/components/useWrite.ts`, over the pure `write-gate.ts`). That matches the URL in the manifest and returns `mutate` bound to it, or null, so the need is never typed in beside the control. A route that reads its scope from the body (`at: "body"`) is drawn by its need at the scope the caller names, the one its body will carry, and with no scope named the route checks it alone (AFK-2771). A hook whose writes reach many things, such as the todo acts, takes `useWriter()` instead, and asks it at each press for the sender of that route at that thing's scope (`writer(method, url, scope)`), null where the need isn't met there; `page-writes.ts` reads those calls as it reads `useWrite`. A setting the person may not change is drawn disabled, still showing its value. `src/components/write-imports.test.ts`, in the `guards` project, fails a component, or a browser module under src/lib, that imports `mutate` or sends a write `fetch` outside its allowlist; its staged part is empty since AFK-2771. The hooks that send a session's writes (`session-client.ts`, `stored-cards-client.ts`, `screens-client.ts`) take a `Writer` or a `Sender` from the page that draws them, and send at the scope the session belongs to, which the reader frame on its stream names. A fieldset disables only native controls, so Settings' `<fieldset disabled>` leaves a base-ui switch live: a switch reads its own sender. Where the person doesn't meet the need:

- a Viewer gets no Start, Place, `⋯` of writes, kind edits, needs Cut, Lift, ask outcomes, epic edits or pill editor, Place on an epic's members, Roadmap drag, `⋯` or upkeep share, new-exploration box (the picker offers only places they steer), demo answers, Finish, feedback or the sitting's message box (they move through a demo's slides on their own), Override on an origin's answer, Start the kick-off, Revive or End it on a stuck item, design *Share…*, or a delivery gate's Override;
- a Member gets none of the Admin's own: a product's Goals editing, Push, auto-push (its switch is disabled), environment Start, Restart and Deploy, setting a pace (anyone may still try one), an Inbox amendment's Accept, Decline and Change it, and a client's New product…. New client… is an Admin at All clients'.

A Mac, and an Admin, see every control as before. `scripts/walk-controls.mts` proves it in a browser on a server started as a hub, on the pages `decide` lets a Viewer and a Member reach, pressing as both.

## Why

- **One table, checked in one place, held to the filesystem by a test.** The plan's done-when asks for a walk of every route as each role, which needs a list of routes. A per-route check scattered across 172 files would drift silently; a manifest that fails the suite on a missing entry can't.
- **Cut after the memo, not per person in it.** The memo is what keeps every tab's refetch cheap. Keying it per person would multiply work by people, while a cut of a remembered answer costs a parse and a filter.
- **A person's reach isn't a session's.** What a session may read is AFK-993's `reach.ts`, and P3 changes none of it.

## Consequences

- `scripts/walk-reach.mts` walks every manifest route and page as each role on a server started as a hub ([Driving a hub's sign-in on a server of your own](../architecture/checkout/driving-a-hubs-sign-in-on-a-server-of-your-own.md)), sending only what the gate refuses and the reads it lets through, so the walk changes nothing. It also reads every answer and page it lets Tom, Jo and Sam read and finds no ref, title, product name or client name of the product they don't hold, and finds the counts where the seed's cross-product work is (AFK-1131). See *Working in an isolated checkout*.
- `route-budgets.test.ts` walks the same class in the suite (AFK-2033): on the budgets' board, once its measures are taken, it calls every GET the gate passes for an Admin of one product alone and an Admin of its client alone, with the proxy's headers, and scans each answer for the ids, names, slugs and refs of the products and clients each can't see, and of their todos, epics and sessions. A hit fails unless it sits at a leak's `at` field, so an epic's or a session's id anywhere else fails too (AFK-3785). Each `"cut"` route's uncut answer must name a marker, or the route is on a pinned list of where the walk is blind, with why. It runs off a hub, so a branch only a hub takes stays `walk-reach.mts`'s.
- Each request a hub person makes costs one role-world read in the proxy (about 6–10 ms, measured on a Mac's rehearsal of a hub), as AFK-1037 already did.
- A new route needs a manifest entry before the suite goes green.
- From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026, a rule may carry `guest`: `inbox` admits a Guest to the Inbox page and its reads at a client where they hold Guest, `own` to an act on their own item as `guestOwns` in `scope-of.ts` reads it, and no other rule admits one ([Guest: the seat that reaches only what is addressed to it](../architecture/entities/guest-the-seat-that-reaches-only-what-is-addressed-to-it.md)).
- Owners (P5, AFK-1040) add "Its owner is …" to the Viewer's line. Approver groups (P6, AFK-1041, [ADR 0079](0079-approvals-name-who-may-give-them-approver-groups-checked-at-answer-time-and-approvals-needed-per-group.md)) check their gates inside the routes, beside these needs: a route still needs its role first, except a held setting's (`/api/held-settings/[id]`, `anyone`), whose Guardrail approvers may hold no role at its scope. Audit (`/audit`, `/c/<client>/audit`, `/p/<product>/audit`, `/api/audit`) is a Member's, as Spend is.
