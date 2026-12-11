<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0078 Work has an owner, and each Inbox item names who it waits on" (b75bd5d6-7f9b-43b4-bab5-dbb62ef9dd29); change it there. -->

# 0078 Work has an owner, and each Inbox item names who it waits on

**Status:** accepted, AFK-1040 (part P5 of the multi-user plan, epic AFK-1035), 16 Oct 2026. Builds on [ADR 0077](0077-what-each-person-can-reach-is-one-route-manifest-checked-at-the-gate-at-the-scope-each-route-touches.md), and amends [ADR 0005](0005-the-question-queue-belongs-to-the-session-not-the-browser.md).

## Decision

**A todo and a session each have an owner** (`owner_person_id`/`owner_person_name`, nullable). The owner is the person accountable for the work, who gets its questions and settles a disagreement.

- A todo filed by hand is its filer's.
- A todo filed from a session takes that session's work's owner (`createTodo` in `store/bound/todo-writes.ts`, one statement: `ownerOfSessionWork`).
- An exploration is its starter's.
- A Do's owner is its todo's: a todo's session keeps none of its own and reads its todo's (`ownerOfSession`).
- **Unowned** is work an agent filed with no person behind it: a role's own session and its findings, and an ops manager's ask.
- **A product's default owner** (AFK-13838): from the `hub` delivery that carries AFK-13838's change, an Admin of a product may name one on Settings › People (`products.default_owner_person_id`, `PUT /api/products/[id]/default-owner`). On such a product that work is the default owner's from the start: a todo, ask or trust todo filed by a session nobody owns (`filingOwnerOf`, one statement: the session's work owner, else the default owner), the Dos on it, and the product's sessions no person started (`createSession`), all but Verifies, click-op drivers and go-ahead checks (`TAKES_NO_DEFAULT_OWNER`). Setting one moves the product's open todos nobody owns and its live sessions nobody owns to that person in one transaction (`moveUnowned`), each todo's history recording the Admin's change, after a confirmation that counts them and says how many sessions would wait for an account the pool won't run that person's work on (AFK-1053). Clearing it moves nothing back. Where a product names none, its agents' work stays unowned as above.
- An Admin of the scope reassigns it on the todo page and in session Details (`PATCH /api/todos/[id]/owner`, `/api/sessions/[id]/owner`), to someone who steers there, or to nobody. From the `hub` delivery that carries AFK-13841's change, anyone who steers there does, with *Assign…* (Laurence's call of 11 Dec 2026, reversing the Admin-only call of 15 Oct), and both routes refuse every machine. The press sends `from`, the owner it saw, and the write holds only while that still stands (`OwnerIf`), so of two assigns at once the second is refused with 409, naming who made the change where the todo's history or the session's `owner_changed` records it. Each route's GET answers the menu (`assignMenu` in `assign.ts`): who can act, with their role, and the line saying a session would wait for an account where a subscription doesn't serve that person (AFK-1053).
- **An approval or an ask is assigned without changing who may press it** (AFK-13841). From the `hub` delivery that carries AFK-13841's change, `PATCH /api/inbox/assigned` records whose it is in `inbox_assignments`, one row per item by its assign key (`assignOf`: `card:<question id>`, `amendment:<id>`, `held:<id>`, `ask:<todo id>`), refusing anyone outside the item's group, anyone in it without the role the item's own route needs (an Admin for an Amendment's Accept, a Member for a Delivery's answer), the asker of a held setting, and anyone but an Admin for an ask; an assignee who has since lost what lets them act is passed over. The assignee's row moves to *For you*, reading "Assigned to you by Sam Okafor", everyone else's reads "Assigned to Jo Bell by Sam Okafor", the assignee is pushed at once (`pushAssigned`), and anyone in the group can still press it. The push tick drops a row once its item has left the Inbox.
- A running session hears of a change as an `<afk-note>` on its next turn (`owner_changed` events, told under AFK-1038's `people_told`). The who's-who block names the owner, and sends a disagreement to them.

**Each Inbox item names who it waits on** (`inbox-address.ts`). It's worked out once on the shared read and resolved to the people it reaches from one read of who holds what:

| Item | Addressed to |
|---|---|
| a question, a stuck session | its work's owner; while unowned, everyone who steers at its scope. From the `hub` delivery that carries AFK-13842's change, a stored question that names the person it is for (`ask_questions`' `to`, kept as `deferred_questions.to_person_id`) goes to that person alone (`named`), its row reading "For you · from Sam Okafor's ACME-118", or to its owner, as one naming nobody does, where that person no longer steers there |
| an ask, a platform alert, an account out of usage (AFK-1230) | the scope's Admins; from the `hub` delivery that carries AFK-13838's change, an ask whose owner is an Admin at its scope goes to that owner alone, its row reading "For you · you own AFK-12" |
| an Ops policy amendment, a stored policy card | Policy approvers, who alone may press it ([ADR 0079](0079-approvals-name-who-may-give-them-approver-groups-checked-at-answer-time-and-approvals-needed-per-group.md)) |
| a stored delivery card, a declared tool's card on prd | Production approvers (likewise) |
| a held setting (AFK-1041) | Guardrail approvers at its scope but its asker, whatever role they hold there |
| a ready kick-off | everyone who steers at the product |
| a device check, a journey, a still, a let-through | everyone who steers at the product; from the `hub` delivery that carries AFK-13836's change, never as unowned work, since answering takes nothing, so its row reads "Waiting on anyone who steers acme" |

**An item addressed to a group nobody at its scope holds reaches that scope's Admins instead** (AFK-2912), so it never waits unseen. So does one whose owner holds no role at its scope any more (AFK-2031): its `to` stays the owner's, marked `ownerAway`, its row reads "Waiting on Admins of Acme · Olu Ade owns ACME-4 but holds no role there", and an Admin gives it another owner. An unheld group's `to` is marked `unheld`, its row reads "No Production approver at Fixture · add one on People", and a held setting's asker is still left out. The Admins see it, but the gate still takes an answer only from the group. A stored card's call result carries `nobody` (`nobodyToAnswer`), saying nobody can answer it yet. A Mac's one person holds every group, so a Mac never meets either.

**Each reader is sent only what is addressed to them.** The cut is per person, after the memo.

- *For you* holds what is theirs alone: an item whose only addressee they are, an owner's or a group of one.
- *Your groups* holds an item they share with others. Each row says why: "For you · you own AFK-12", "Unowned · the first to answer owns it", "Waiting on Admins of afk".
- Items addressed to someone else aren't sent at all.
- The badge, tab title, phone bubble and Overview's Needs you count For you alone. `/api/status` carries For you's keys and `groupKeys` beside them. Overview is remembered per person on a hub (`readRoute`'s `perPerson`).
- A Mac's one person is every item's only addressee, so a Mac is all For you, as it was.

**The first answer to unowned work takes it** (`takeUnowned`, `takeUnownedTodo`): a question's answer, and an Admin's act on an ask. Its later questions go to that person.

**Presence is per person.** A live session keeps who is in its turn (`presentPeople`, persisted as `presence_people`).

- A card is live only where its addressee is among them.
- A question to an owner who isn't here is stored for them, however many others are.
- The walk-away clock stores a card left on screen for someone else.
- From the `hub` delivery that carries AFK-13842's change, a question goes by its own person rather than the owner (`hasAskee` in `turn-presence.ts`): one that names a person goes live only while they are in the turn, and one naming nobody goes live while anyone is, any of whom may answer it. A Command and a Delivery still wait on the owner. Whoever answers live joins the turn by their person id (AFK-13834's `answeredLive`).

**Seen, opened and pushes are per person.**

- `inbox_reads` holds each person's seen and opened. `inbox_pushes` keeps one record per item, for the push engine. On a hub one person's sight never silences another's push.
- A push device records its person, and each push carries only that person's items. Nobody is pushed what they have seen, or a session they are watching. A sight counts for the appearance and stay it was of, so a new batch, a kick-off prepared again, an ask raised again or an item back after ten minutes pushes again to whoever saw the one before (AFK-2806, [Push notifications](../architecture/push-notifications.md)).
- Session pushes go to the session's addressees. A surfaced todo goes to its owner, a demo to its product's steerers, and a refused Claude token to Admins at All clients.

**History names who acted.** `InboxSettled.by`, said as "by Sam Okafor", or "by you" to them. A role's replace is recorded as `session_ended` `by: "replaced"`, never as a person's End: readers that mean a person's End read only `"you"`, and the revive guards treat both as ended for good (`endedForGood`).

## Why

- **For you means what only you can act on.** A group of one is exactly that. It keeps a Mac identical and matches the drawn For-you board (AFK-1022's answer).
- **Asks go to Admins, not to every Member.** An ask's steps need accounts outside afk that an Admin holds. A `for_user` question is conversation, so it goes to the owner, with no new flag on `ask_questions` (AFK-1022's answer). Laurence reversed that on 11 Dec 2026 (AFK-13763's plan, part H): from the `hub` delivery that carries AFK-13842's change, `ask_questions` takes `to`, the person a question is for, since an agent addressed a question to one person while only the work's owner could answer it.
- **Approvals are addressed here and enforced in P6** ([ADR 0079](0079-approvals-name-who-may-give-them-approver-groups-checked-at-answer-time-and-approvals-needed-per-group.md)), so neither part rewrites the other's addressing. A row waiting on more than one approval reads "Waiting on Production approvers · Fixture · 1 of 2 approved".
- **Hidden, not shown greyed.** An Admin can't answer another's question, only reassign it. Activity's *Waiting on people* column shows everyone what waits on whom.

## Consequences

- Activity's Needs you column reads *Waiting on people*. A card not in the reader's own Inbox says whose it is. The Explorations count is the reader's own.
- Metrics' and Overview's "without you" read "without anyone": hands-off is the AFK's measure.
- A Viewer's line names the session's owner, or "nobody yet".
- **The todo board filters by both** (AFK-1132, `todo-people.ts`). *Created by* is each person who filed one, and *A session*. *Owner* is Yours, Unowned, and each person who owns one. Both apply to the closed half on the server too (`?by=`, `?owner=`, `closedWhere`), with counts. The chips are only the people on the rows the reader was sent. On a Mac, You also takes the hand filings from before filers were kept, as Human did.
- **A finished session's read is per person** (AFK-1132). `SessionRest.readBy` names who has opened the report (`sessions.rest_read_people`), and `restReadFor` reads it for one reader. So one addressee's look leaves another's finished card and push in place. A viewer naming no person still reads it for everyone (`rest_read_seq`). The ten-minute end (ADR 0033) reads neither.
- **A card says whose it is before a press** (AFK-1132). The stream's `reader` frame carries `answers`, the work's ref and its scope, and is sent again on `owner_changed`. From the `hub` delivery that carries AFK-13835's change, each frame reads the owner afresh, and an idle session's `owner_changed`, written to the store alone, reaches every open stream of it (`stored-events.ts`), so a second tab's footer follows a change without reconnecting; the todo page's and Details' Owner line draws the owner afk's answer names as *Changing…* lifts. A reader who can't answer sees "Waiting on Sam Okafor, who owns SHOP-951. Only Sam can answer it." under options that don't press, and an Admin of the scope gets *Reassign…*; from the `hub` delivery that carries AFK-13841's change, anyone who steers there gets *Assign…* in its place, the same menu as the todo page's and Details' *Assign…* (which replaces their *Change…*), and the answer each keeps is keyed on the owner's id and the press's time (`useKeptOwner`), so a read that started before the press never brings the old owner back. From the `hub` delivery that carries AFK-13842's change, the footer is worked out for each question rather than from the frame's `answers` (`questionFooter` in `question-footer.ts`), from the person it names, whether it was asked live and who is in the turn, which the grill sends beside the queue (`inTurn`): the person named reads "For you, from Sam Okafor's ACME-118."; a steerer in the turn of a live question naming nobody reads "Sam Okafor owns ACME-118. You can answer, and the answer is recorded as yours."; both press. A steerer outside the turn reads "Waiting on Sam Okafor, who owns ACME-118.", and one reading a question that names someone else "Asked of Bo Lind. Sam Okafor owns ACME-118, and either can answer.", each beside the slot and unpressed; a Viewer reads "You can read this session, not answer it." The session's header reads "· waiting on Sam Okafor", or "· needs you" for its owner. The refusal after a press stays as the backstop.
