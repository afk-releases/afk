<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Guest: the seat that reaches only what is addressed to it" (dc8f6c05-39cc-4fee-ab70-a5e418ecfbd1); change it there. -->

# Guest: the seat that reaches only what is addressed to it

From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026, afk has **Guest**, a fourth scope role below Viewer, as the Security standard's *Who is let in*, *Scopes* and *Routes* accept it (AFK-14312 to AFK-14317) and the Guest design draws it ([design a023f000](design:a023f000-386d-4c0a-a7fa-4d1cddd73c30@3)). The UX standard's *The seat that reaches only what is addressed to it is a Guest* names it.

## The role

From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026:

- `ScopeRole` is `ReachRole | "guest"` (`domain/delivery-chains.ts`), and `SCOPE_ROLES` lists Guest last. `ReachRole` (Admin, Member, Viewer) is what a `Sight` holds, so the compiler keeps Guest out of every reach.
- Guest is held only at a client: the grants route and the provider groups route refuse it anywhere else (`roleScopeRefusal` in `roles.ts`), and one held elsewhere counts nowhere (`guestClients`).
- `roleAt` and `sightIn` read Guest as no role. `sightIn` adds `guest`, the clients where the person holds Guest and no role reaches the client, which crosses the proxy's `x-afk-sight` header with the rest (`sightFrom` keeps it). `holdsAnyRole` counts Guest, so a Guest gets past the no-role page.
- `guestOnlyAt(world, person, scope)` says whether a person reaches a scope only as a Guest: Guest at its client and no role there (at a client, none at the client or any of its products). It decides every handler's Guest arm.
- While *Roles from ⟨provider⟩ only* is on, a Guest comes only from a provider group mapped to Guest, as every role does then.

## Naming a Guest before their first sign-in

From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026:

- An Admin of the client names someone not in afk yet by name and email address, as a team's holder (the holder dialog's *Someone not in afk yet…*, from the `hub` delivery that carried AFK-14974's change at 03:34 UTC on 24 Dec 2026 the row of that name in *Assign…*'s menu, which opens the same naming dialog; `PUT /api/teams/[id]/holder` with `pending`) or as one of its people (*Give a Guest seat…* on the team record's person row, `POST /api/teams/[id]/guests`). Neither is offered or taken while *Roles from ⟨provider⟩ only* is on (`pendingRefusal` in `guests.ts`).
- The entry is a `pending_guests` row: client, team, holder or the person row it stands for, name, email, who named them, and when it lapses, 14 days on (`PENDING_DAYS`). Naming a holder takes the team's holder away until they sign in, so its item goes to the client's Admins, marked *No holder in afk yet*.
- The entry grants nothing until a sign-in's refresh carries a verified email: the ID token's own `email` claim where `email_verified` is exactly `true` (`verifiedEmailOf` in `id-token.ts`, never the configured email claims). The gate's lookups hand `bindAtSignIn` to `signInOnHub`, which binds every live entry for that address, whole and without case, in one transaction (`bindPendingGuests` in `store/roles.ts`): a Guest grant at the client as the Admin who named them, the team's holder where it still has none, or a `guest_team_links` row, and the entry deleted, so it is used once.
- The hourly *pending guests lapse* clock deletes entries past their day. Audit records an entry's naming, binding, taking back and lapse (`recordEntry`).
- Settings › People at the client lists each entry as *⟨name⟩ · Guest · hasn't signed in yet*, with the team it is for and *Take back the Guest seat* for an Admin (`DELETE /api/people/pending/[id]`). The team record shows the pending holder in *Who holds it*, and a person row a Guest stands for as *Guest in afk* or *Guest, hasn't signed in yet*, with *Take the seat back*.

## A Guest's own items

From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026, a Guest's own items (the Security standard's *Scopes*) are:

- the Inbox item of a team they hold, or belong to as one of its people (`guest_team_links`, read into the role world as `guestLinks`; `teamGuests`, `belongsAsGuest`);
- an Ask that Assign… gave them. Assign… on an Ask addressed to its Admins lists the client's Guests beside them (`ActOn`'s `guests` on an Ask, `assignMenu`'s *Guest at ⟨client⟩*). An Ask with an owner who is an Admin has no assign key, and its Assign… changes the owner, which names only people who steer;
- a stored question a session asked naming them. `personNamed` takes a Guest at the session's client, and the briefing's Who's who lists each Guest as *⟨name⟩ (Guest: sees only what is addressed to them)*, with `GUEST_ASK_RULE`.

From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026, the Inbox reaches a Guest as follows:

- The Inbox's addressing marks each such item's `to` with `guests`, the people it reaches as a Guest, and `guestClient`, the client they reach it at (`withGuests`, `withAssignment` in `inbox-address.ts`).
- `itemReaches` takes an item for a person it names in `guests`; nothing else at the client reaches a Guest.
- A team's people who hold Guest read its item in Yours (*One of ⟨team⟩'s people · it waits on ⟨holder⟩*), and its holder stays who it waits on.
- A History stay keeps `guests` and `guestClient`, and History lists it to that Guest at that client.

## The gate

From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026, a rule in `route-manifest.ts` may carry `guest`:

- `inbox`: the client's Inbox page and its reads (`/api/inbox`, `/api/inbox/history`, `/api/status`), at a client where the person holds Guest. A `cut` or `body` route admits no one who reaches nothing but these.
- `own`: an act on a thing the store says is the person's own item, `guestOwns` in `scope-of.ts`, read at each call and never kept, and only where they reach its scope (the team's client, the Ask's or question's product) as a Guest alone, by the same `guestOnlyAt` the handlers read, so another role held there decides by itself: a team's brief, its raises and answers, the `PATCH` of its record (from the `hub` delivery that carried AFK-14460's change at 10:47 UTC on 22 Dec 2026, its conversations' filing and *Read it again* too), the `PATCH` and send-back of an Ask and `GET /api/todos/[id]/guest`, and a question's answer.

From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026:

- A Guest with no role under the client is never admitted by `addressed` alone, even on a team they hold.
- The handlers hold a Guest to the rest (`guest-acts.ts`): on a team they hold, the item's presses and the next conversation (from the `hub` delivery that carried AFK-14460's change at 10:47 UTC on 22 Dec 2026, filing a conversation and *Read it again* among those presses, `POST /api/teams/[id]/conversations` and its `…/read` marked `guest: "own"`), nothing else of the record, and an answer carrying none of it; as one of its people, answers of source *typed in afk* alone; on an Ask, Done by `PATCH` and, from the `hub` delivery that carried AFK-14300's change at 10:47 UTC on 22 Dec 2026, Not started and On it by `PATCH` with `{ person }` alone (`guestTodoPress`), its answer cut to `guestTodo`, and *Can't do this…*.
- A Guest's answer or send-back never makes them an owner (`takeUnowned`, `takeUnownedTodo`).

At a commit carrying AFK-14304, `route-manifest.test.ts` walks every route and page as a Guest.

## What a Guest reads

From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026:

- `/api/status` sends a Guest and nothing more their own items' counts, each at its `guestClient`, and their Guest clients by name with none of their products, and nothing of the installation's (`guestStatus`).
- A question that names a Guest reads to them as its words and options, with afk's current redaction rules run over them, and never its session, todo, product, owner or ref (`guestCut` in `guest-inbox.ts`), in the Inbox and in History.
- An Ask assigned to a Guest lists on their Inbox and in History as its own fields alone (`guestAskCut`): its From names its product, never the session or todo that filed it. Neither the work waiting on it nor the todo row behind it reaches them, lean or whole. History cuts each stay that reached its reader as a Guest as the Inbox did, and a settled item keeps its Guests from its stored stay row where the server kept none (`goneRow` in `inbox-push.ts`).
- An Ask reads to its Guest through `GET /api/todos/[id]/guest` (`guestAsk`): the Ask whole, the name of its product, and the title and product of the work waiting on it as plain words within AFK-14302's bounds. Anyone who reads the todo by a role is answered 404 there.
- A team's brief gives its people who hold Guest the waiting work's titles and products as the holder reads them, and `answersTyped`. An Ask naming the team (AFK-14303) is no Guest's own item: to a reader there as a Guest, holder or one of its people, who can't open its product, the brief counts it in `hiddenRequests` and sends nothing of it.

## Their chrome

From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026, for a Guest and nothing more (`onlyGuest` in `sight.ts`): the sidebar holds Inbox alone, the phone's tab bar Inbox and More, and More their row and Sign out; the switcher lists only their Guest clients, each opening on its Inbox; the switcher's scope stays on a Guest client whatever the address names (`ScopeProvider`'s `guest`); the Inbox's tabs are Yours and History, with Unclaimed only while something there waits on them; the status bar is empty. `/` and `/inbox` send them to the Inbox at their first Guest client. An Ask or a question that reaches a Guest opens in `GuestAskPane` and `GuestQuestionPane`.

From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026, a page past their seat shows `GuestRefusedPage`: titled from the address alone (`guestTitle`), it reads *⟨title⟩ is outside what your Guest seat reaches.*, what their seat holds at the client, *Go to your Inbox*, and *To reach more of ⟨client⟩, ask an Admin of ⟨client⟩.*, the same whether or not what the address names exists, with status 403. From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026, the refused page's chrome reads its scope from the address asked for on the server as in the browser (`scopeOfPath` drops `/refused`), so it hydrates as it drew (AFK-14394's React #418).
