<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0074 A session reaches its own client's products unless kept apart, and another client's only by a grant" (c86e632f-0f45-4818-9881-87ccfb1eb13d); change it there. -->

# 0074 A session reaches its own client's products unless kept apart, and another client's only by a grant

Status: accepted (AFK-993, landed 15 Oct 2026 as a3ee356; part T13 of the plan on epic AFK-988). Amends [0012](0012-a-session-reads-every-todo-list-and-writes-only-its-own.md) and [0030](0030-a-todo-is-written-wherever-it-was-filed.md), and narrows [Document scope and reach](../architecture/document-scope-and-reach.md). The shared hub's terms it serves are The shared hub's terms, approved by the user on 15 Oct 2026.

Until AFK-993, cross-client reach was the default almost everywhere:
- every session read, edited and closed every product's todos (0012, 0030);
- `search_docs` searched everywhere, and every doc, design and asset tool reached any id;
- anyone the sign-in gate admitted could clone any repo over afk's git remote.

Only `query_history` held a session to its own client, and product afk's sessions were the exception there too. That fitted one user's own work. It cannot hold once the hub serves clients who are not each other's (Decided 13 of the plan).

## The rule

`src/lib/reach.ts` decides it, in one place. A session reaches:
1. **its own product,** always;
2. **its client's other products,** unless the client keeps its products apart (`clients.products_apart`, the *Products' reach* switch on the client's Settings);
3. **what a grant opens** (`reach_grants`). A grant:
   - runs one way: the reading product's sessions reach the owning client's work;
   - is given and revoked only by its owner, on that client's Settings, never by a session;
   - names its reading product one of two ways *(amended by AFK-3787, 3 Nov 2026)*: one the giver can see, from the dialog's picker, or any other by the id that product's own Settings shows, which its Admin hands over. Never a slug: the grant names its reader to both clients, so a key that can be guessed would confirm that a product exists and name it and its client. The picker's `readers` (`GET /api/clients/[id]/reach`) are cut to the products the person sees, so one client's name and products stay out of another client's Settings;
   - records who gave it and when, and revoking stamps the row rather than deleting it;
   - is seen by both clients;
   - has a width:
     - a **document:** that document alone;
     - a **route to data:** a name a declared tool checks with `grantAllows` before it serves the route;
     - a **whole product:** read only, unless the grant says *and edit*.

A client session reaches its own client's products.

**Writing** means editing or closing a todo; writing, moving or deleting a document, design or asset; homing or editing an epic; or moving a repo. It needs the product in the session's edit set: its own product, a sibling while the client keeps them together, or a product an *and edit* grant opens.

**Filing** a todo onto any list stays open (`add_todo`). *Amended by AFK-3831 (3 Nov 2026):* what a session is told exists follows its reach too, so on a shared hub one client's name, products and todo titles stay out of every other client's sessions.
- **`list_products`** (the side door, and a client exploration's) names the products the session reads, plus afk's own product (`PLATFORM_SLUG`), so any session can still file a defect it finds in afk (`namesProduct` in `reach.ts`). A client exploration gets a product's documents only for one it reads.
- **`list_clients`** names the session's own client, the clients of the products `list_products` names, and afk's client, with a client's documents only for the session's own client — afk's sessions included, which read another client's tree with `list_docs`, where the read is logged.
- **A need's ends:** writing a need takes reach on its end. `add_todo`, `update_todo` and `wait_for`'s todo wait refuse an end on a product the session can't read in the words an unknown ref gets; a need already standing there is kept through `update_todo`'s replace, since the session can't name it. `read_todo`'s `needs` and `neededBy`, `list_todos`' `unmetNeeds`, and the park and rest refusals say such an end only as "a todo on a product you can't see", with its state. *Amended by AFK-4540 (4 Nov 2026):* so do the platform's own words to a session:
  - a Do's briefing, its revivals by Start and by its rest, and the notice of a need someone else wrote, which says a writer it can't see as "a session on a product you can't see";
  - a stale park told to its filer, for its dependents and the todo, session or delivery its wait names. The parked todo itself, and its Do's words, are left as they are; AFK-4827 holds those;
  - an ask sent back or declined, and the ops manager's `read_asks`, `show_ask_working` and `wait_on_ask`;
  - `update_todo`'s answer.

  Where a need the Do can't see closed as won't do, the refusal and the revivals put cutting the edge to whoever filed the todo, or to the user, since `update_todo` keeps that edge.
- afk's own sessions, and the front door with no session behind it, are named everything.

*Amended by AFK-2655 (9 Nov 2026):* filing onto any list stays open only inside afk's store, where reach still fences the todo that was filed. A write that leaves afk can't be taken back, so it is held to write reach. That covers `add_todo` naming a product afk doesn't manage, which files an issue in its team's tracker, `comment_on_issue`, and `create_doc` with `wiki: true`. The reach gate (`reachGate` in `upstream/gates.ts`) lets such a write through only for a session whose edit set holds the product. afk's own sessions are refused there, though `mayEdit`'s platform branch would let them through, and so is a call with no session behind it. A session refused there asks the product's ops manager instead, by a cross-product question.

**Moving a product into another client** needs the session to write in the destination client, so every session is refused it. The move is the user's: it would let a session open another client to itself.

## afk's own sessions

Sessions on product afk (`PLATFORM_SLUG`) read everything, under the shared hub's terms.
- **Reads are logged.** Every read of another client's work is a line in that client's `afk_reads`, shown as *Reads by afk* on its Settings, grouped by session and day.
- **History queries are logged everywhere.** A platform-role `query_history` call reads the whole board, and nothing tells whose rows it returned, so it is logged for every other client.
- **Edits only to what afk filed.** afk's sessions edit another client's todo, document or epic only where an afk session filed it (`creator_session_id`), and each such edit is logged too. Anything else needs a grant.

## Where it is held

- **Todos** (`side-door.ts`):
  - `read_todo`, `list_todos` and a named list's search are held;
  - `search_todos everywhere` filters in SQL to the lists reached;
  - `update_todo`, `edit_todo` and `close_todo` are held to the edit set.
  - A need's ends (AFK-3831): `file()` and `needsParking` in `side-door.ts`, `resolveNeeds` in `store/needs.ts` and `wait_for`'s todo input (`wait-inputs.ts`) refuse an unseen end; `needEndsFor` (`wait-loops.ts`) says one in read_todo, list_todos and the park and rest refusals, and in the briefing, revivals and wakes over the reader's `callerSees`: `doSees`, `endsForDo` and `waitFor` in `session-manager.ts`, `waitingWork` in `ask-send-back.ts` and `heldRefs` in `tools/ops-manager.ts` (AFK-4540).
  - `list_products` and `list_clients` (`side-door.ts`, `catalogue.ts`, `surfaces.ts`) name only what `namesProduct` allows.
- **Documents** (`docs.ts`, and `docs-owners.ts` beside it):
  - `requireReadable` and `requireWritable`, in `docs-owners.ts`;
  - a named owner is held;
  - `search_docs everywhere` drops what the session doesn't reach.
- **Designs, assets and epics:** `designs.ts`, `assets.ts` and `exploration.ts`. A design pinned on a card or slide (`pinDesign`) counts as a read.
- **Moves:** `move_repo`, `assign_product` and `update_product`'s `client_id`.
- **Questions to another product's role** (AFK-2426): `resolveAcross` finds only a product in `askableProducts`, the asker's own and its client's others unless kept apart. A grant opens no route, since a licence to read is not one to ask. A product outside reach is refused in an unknown product's words. afk's own sessions ask any product's role, and each ask of another client's is a line in that client's `afk_reads` (`routeAcross`).
- **`query_history`:** the scoped role's RLS reads `afk.products` and `afk.documents`, set per call from the caller's reach (`k8s/afk-pg/history-grants.sql`, applied by the server at boot).
- **Git:** a request carrying a session's runner token is held to that session's reach; every session's git config sends one. A request with no token is the user's, under the gate.

A caller's reach is one statement (`callerInputs`): its product, client, siblings and live grants. A target's client is looked up only when the decision needs it: afk's log, or a refusal. A surface built for a product falls back to that product's reach where its session id is unknown to the board. A session the board has lost reaches nothing.

## What it does not hold

- **Disk and the front door.** A session on the M5 can still read other checkouts on disk and reach afk's loopback front door, which knows no session. Both close when sessions run in pods carrying only their own product's credentials (AFK-815).
- **Calls with no session.** A call from the UI or the front door with no session behind it is the user's, and is not held.

## Considered

- **A per-product opt-out:** declined. The client owns the data, and one switch plus grants reuses the cross-client mechanism.
- **Logging only the clients whose rows a history query returned:** declined. It is brittle, and over-reporting is the honest default.
- **Edits by any grant:** declined. A grant is as narrow as the job, and reading is the common job.
