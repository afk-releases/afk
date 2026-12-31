<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Push notifications" (8db9086e-319a-4f28-97d2-e94b2a87c045); change it there. -->

# Push notifications

When a session comes to rest on a human, afk pushes a notification to the
devices of the people it waits on, and tapping it lands you in that session.
Each device records the person who turned pushes on in it (AFK-1040).
A push goes only to its addressees ([ADR 0078](../adr/0078-work-has-an-owner-and-each-inbox-item-names-who-it-waits-on.md)): a session's owner, or everyone who steers at its scope while it is unowned; from the `hub` delivery that carried AFK-13842's change at 19:41 UTC on 15 Dec 2026, a stored question that names a person goes to that person alone. An Inbox item's push reads the same rule as the list (`itemReaches` in `inbox-address.ts`, AFK-2031), so nobody is pushed an item their Inbox won't list. Nobody is pushed a session they have on screen. From the `hub` delivery that carried AFK-13841's change at 19:41 UTC on 15 Dec 2026, an approval or an ask someone assigns to another person pushes that person once, at the assign, whatever they have seen of it (`pushAssigned` in `inbox-assign.ts`, titled "Sam Okafor assigned you this", opening the item's row); an assign to oneself pushes nobody, and the assignee is already among the item's addressees. From the `hub` delivery that carried AFK-13843's change at 19:41 UTC on 15 Dec 2026, the same holds for every kind an assign only marks (a kick-off, a device check, an alert, a proposal and the rest, `MARKED_KINDS`), whose assignee must be someone the item already waits on. A device from before is a Mac's one person's.

The Inbox only helps while you are looking at it, which is the wrong half of
the problem: a session that needs an answer is precisely the moment you are
somewhere else. A device opts in with the push switch (`PushToggle`), which
lives in the user menu (AFK-978): *Notifications on this device* at the
desk sidebar's foot, and *Notifications on this phone* in your own sheet from
More. It registers the worker only once the menu or sheet is open.

**A new Inbox item pushes** (*Inbox items*, below; AFK-686): that is how
whatever needs you unasked reaches you. The session pushes are left for a
conversation you are in, and a scheduled todo, a kick-off that couldn't be
prepared and a refused token push as they always did.

## Inbox items

`src/lib/inbox-push.ts` (AFK-686, part I4 of AFK-683's plan). The Inbox
stores nothing (`readInbox`), so pushing is a diff. The tick reads it through
`sharedInbox` (AFK-723), the one read it shares with `/api/inbox` and the
chrome's keys on `/api/status`: computed once while no write, nudge or
in-memory change has happened since, for at most ten seconds, and standing
for 5 s past the line's writes while no person has pressed since it began
(AFK-9105, [ADR 0062](../adr/0062-an-unchanged-read-is-answered-from-memory-and-a-tab-that-holds-it-gets-a-304.md)). A tick
that sends a window's push first reads the Inbox past that settle
(`readFresh`, `sharedInbox({ fresh: true })`) and sends only the items still
open in it, so a push never names an item that left inside the settle; the
next tick records it gone. A tick
reads the Inbox and compares it with `inbox_pushes`, the store's record of
every item it has seen arrive (SQLite migration 103, Postgres 5). The tick
runs three seconds after a nudge, every thirty seconds (for what changes
outside the store: a release becoming available, a live session's status),
and when a window closes.

- **One push per new item,** to its addressees' devices (AFK-1040). Each person's push carries only the items that reach them (`itemReaches`, AFK-2031: an addressee who reads the item's scope, or any addressee of a held setting; from the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026, also a Guest the item reaches at its client (`guests` in `reachFactsOf`), whom no role of theirs lets read it), never one they have seen (`inbox_reads`, per person) or whose session they have on screen. Each addressee's sight comes from one role world a tick (`sightOf`, a required member of the push world; a Mac's one person sees everything). An item whose owner holds no role at its scope is addressed to that scope's Admins instead (`ownerAway`), so it still reaches someone. On a hub, one person's sight never silences another's push, and having an item on screen marks it seen only for an addressee it reaches. It reads as the
  item's row does (AFK-760): From as its title, *"Subject: snippet"* as its body
  (*"ACME-170 acme Do"* / *"Vault subscription: Which subscription…?"*).
  From the `hub` delivery that carried afk e549ce707 at 12:12 UTC on 26 Nov 2026, a click op's subject
  is led by *Click op · *, and a gathered push names it *a click op: <title>
  (<ref>)* (`itemPush` and `itemPhrase`, AFK-10219).
  From the `hub` delivery that carried AFK-14296's change at 10:47 UTC on 22 Dec 2026, a team's item
  pushes as the team, saying what arrived: *"Payments platform: a new
  request"*, or the newest stall line the daily check put on it,
  *"Payments platform: raised 12 days ago, no answer"* (`team.news`). Its
  appearance is its time (`APPEARANCE`), which only a new request or a new
  stall line moves, so a raise, an answer or an edit pushes nobody.
  It is tagged `inbox:<item key>` and opens `/inbox?item=<key>`. From the
  `hub` delivery that carried AFK-13836's change at 19:41 UTC on 15 Dec 2026, the Inbox opens such a link
  on the tab that holds the item, For you or Your groups, with the item
  selected: `InboxView` moves there once, by a replace, the first time the
  linked key is found open, never from History and never again while it
  stays open. From the `hub` delivery that carried AFK-13843's change at 19:41 UTC on 15 Dec 2026, those
  tabs are Yours, Unclaimed and Others' ([ADR 0078](../adr/0078-work-has-an-owner-and-each-inbox-item-names-who-it-waits-on.md)),
  and an item an addressee finds in Others', since it is assigned to someone
  else, opens there. Showing others' items in Others' widens what a person
  sees, never whom an item pushes: a push still goes only to its addressees,
  an assignee among them. A stored
  question's item is its asker's (`questions:<todoId>` for a Do,
  `questions:<sessionId>` otherwise, or, from the `hub` delivery that carried AFK-14540's change at 00:18 UTC on 31 Dec 2026, the item a re-placed question joined, below), and its appearance is its newest open
  question's arrival, so **a new batch from the same asker pushes again**,
  and an older batch left open after the newer one is answered does not.
- **A minute's worth is one push.** The first unpushed item opens a
  one-minute window and the push goes when it closes, carrying everything
  that arrived in it: *"3 new in your Inbox"* / *"Make the Stripe key
  (ACME-9), an Ops policy amendment on acme, and ACME-280's Do has
  stalled."*, tagged `inbox:batch:<first key>`, opening `/inbox`; from the
  `hub` delivery that carried AFK-13836's change at 19:41 UTC on 15 Dec 2026, a person's batch whose
  items all sit in their Your groups (`placeFor`) opens `/inbox?tab=groups`
  (`pushFor`), and one sent to every device still opens `/inbox`; from the
  `hub` delivery that carried AFK-13843's change at 19:41 UTC on 15 Dec 2026, a batch whose items all sit
  in their Unclaimed opens `/inbox?tab=unclaimed`, and one whose items all sit
  in their Others' `/inbox?tab=others` (`placeOf`). So every
  Inbox push lands up to a minute after its item (AFK-675: "a minute late
  beats a second buzz").
- **Never twice, never for a seen item.** An item is claimed before it is
  sent (`claimInboxPush`), so two ticks cannot both send it. Seen means
  listed on an Inbox page that is visible (`InboxView` posts its keys to
  `POST /api/inbox/seen`, opening one included), or, for a stored question
  or a stuck session, that session open on screen. The first tick a board
  ever has (`inbox_push.started` in settings) takes every standing item as
  seen, so an install pushes nothing old.
- **A sight is only sight, and the tick alone records an arrival**
  (AFK-2806). `POST /api/inbox/seen` and `/opened` read no Inbox: they write
  the sight to `inbox_reads`, per person and, where one person's sight isn't
  theirs alone (a Mac, or a hub request naming no person), under the board's
  reader `*` (`INBOX_BOARD_READER`) too, beside `seen_at` on a record that
  stands. A read keeps the latest sight (`GREATEST`), so two statements
  answer any number of keys. As the tick records an arrival, a new
  appearance or a return after the ten minutes, it forgets every sight of the
  key from before that stay or appearance (the question's, proposal's or
  What to place next's `at`, a kick-off's preparation, an ask's raising,
  from the `hub` delivery that carried AFK-11897's change at 20:00 UTC on 30 Nov 2026 a device check's
  return from its set-up, or the old record's `gone_at`), then copies the board's sight and the newest
  open onto the record (`keepInboxSights`). So an item on screen before the
  tick records it never pushes, in whichever order the two land, and a sight
  of an earlier batch, stay or preparation silences nothing later, on a hub
  for each person as on a Mac. The claim also counts a person's read only
  where it postdates the item's appearance. `InboxView` tells a key again
  when its `at` moves or it left the list and is back. A read of a key the
  tick hasn't recorded is pruned only once it is older than the prune's cut.
- **Acting on an item closes its notification,** once every item it
  carried has left the Inbox: a push `{ close: tag }` that `sw.js` answers
  by closing that tag and showing nothing, and each open app closing its
  own (`StatusProvider`, on every page, from the Inbox's keys on
  `/api/status`, matched against the `keys` each Inbox notification carries).
  **The close push is never sent to Apple's push service** (`isApplePush`):
  Safari revokes a subscription whose pushes show nothing, so on an iPhone
  or Safari the notification closes the next time the app is open. This
  is TODO-63 for Inbox pushes; session pushes still linger.
- **Same item or new.** An item gone and back within ten minutes is the one
  that left (a live session's status blinking); back after that it is new
  and pushes again. A stuck item back for the cause it left with is the one
  that left however long it was gone, while its record stands (AFK-3127):
  its record keeps that cause as its appearance (`stuckCause`: the held
  loose end, else its word and when it got stuck), so a session that wakes
  and ends again holding the same loose end is one stay and one push, and
  only another cause arrives anew. So is a kick-off prepared again (its key is the
  product's, its appearance the preparation). From the `hub` delivery that carried
  AFK-11897's change at 20:00 UTC on 30 Nov 2026, so is a device check back from its set-up, ready or not set up:
  that moment is its appearance, so it arrives anew and pushes once though it never
  left, while a check being set up stays listed with its stay open but never pushes
  and is never marked seen ([Device checks in the Inbox](inbox/device-checks-in-the-inbox.md)).
  From the `hub` delivery that carried afk 6bcceecb2, AFK-13479's first landing, at 14:21 UTC on 10 Dec 2026, an item that replaces
  another within `INBOX_REPLACE_MS` (a minute, `domain/activity.ts`) stands in
  it rather than arriving: an amendment redrafted on its trust todo, or a set
  member's, takes over the replaced draft's item, and a batch an asker sends
  within a minute of withdrawing a question with a reason of its own
  (`askerWithdrew`) takes over its own item. From the `hub` delivery that
  carried AFK-14537's change at 10:47 UTC on 22 Dec 2026, a redraft also takes over a draft refused
  because its document moved (the moved rewrite, an Accept of a rewrite
  whose version moved, or the stale edit, never a relationships refusal or
  a set member refused beside another; `replacedSince` in
  `store/amendments.ts`), and a question takes over the item of a question
  another session of the same role, on the same product, withdrew within the
  minute with words naming one of its ids, or a prefix of 8 characters or
  more ("Re-placed as 33d12d81"), once that item has left. From the `hub`
  delivery that carried AFK-14540's change at 00:18 UTC on 31 Dec 2026, while that item still lists
  another question, the withdrawal moves the re-placed question, with its
  batch, into that item instead: `withdraw_questions` calls `joinReplaced`
  (`inbox-replaces.ts`), which writes the item's key into the question's
  `item_key` once, and `askerKey` reads it wherever questions are grouped.
  The push tick then reads the re-placing as a question re-asked under the
  item's own key, so it never arrives as a second item. From the same
  delivery, only a role's own question on a product joins, asked within
  `INBOX_REPLACE_MS` (a minute) before the withdrawal (`joinable`): a Do's
  question and a command placed for its asker keep items of their own.
  The tick asks `replacedKeys`
  (`inbox-replaces.ts`) only as an item arrives, and only where the replaced
  item's record still stands or left within that minute and, unless it is
  the item's own key (a re-asked question's), its key is no longer listed; `replaceInboxItem` then moves its record, newest stay and
  sights to the new key and stands it again. So it never pushes a second
  time, adds no stay and no second History row, and reads unread where it is
  newer than the last open.
  A gone item's record is forgotten after a
  day, and only what needs you ever pushes.
- **Each stay is kept for History** (AFK-790, SQLite migration 115, Postgres
  19). `inbox_stays` holds one row per time an item arrived in *Needs you*:
  opened as it arrives (`recordInboxArrival`, with the item's row), put back
  as it returns within the ten minutes, and closed as it leaves
  (`recordInboxGone`). As it leaves, the tick asks `settledRows` (`inbox.ts`)
  how and by whom it settled, and writes History's row onto the stay once
  (`stayRow`). Where nothing can say, the stay keeps the row it arrived
  with. Stays are never forgotten. One row is written again later: an
  accepted proposal leaves at the Accept press, reading ", being filed",
  and `recordProposalEpic` (`proposals.ts`) rewrites its newest ended
  stay's settled line to ", filed and placed" once its epic is recorded
  (`lastGoneInboxStay`, `rewriteInboxStayRow`, AFK-3318). The write is
  quiet, so an open History page shows the new line at its next read.
- **A notice never pushes** (AFK-7227). A Security standard change afk's
  judge found only narrows, and, since the `hub` delivery that carried
  AFK-13648's change at 11:57 UTC on 11 Dec 2026, an Ops policy one, is written straight into History: its stay
  (key `notice:<amendment id>`) is inserted arrived and gone at once, in the
  transaction that writes the change (`writeNotice`), so it is never an
  Inbox item, never in `inbox_pushes`, and no count, badge or push sees it.
  As History is read, `settleNoticeRows` words the line that says how the row settled:
  *Written · Undo available*, *Written*, or *Undone*. Until anyone opens it
  (`POST /api/inbox/opened` with its `notice:` key stamps
  `notice_opened_at`), the Inbox's read carries it under `notices`, which
  History's tab counts as *N new*.
- **A stuck item's row says what it showed, and what cleared it** (AFK-861).
  While a stuck item is listed, each tick keeps the row it shows on its open
  stay (`keepInboxStayRow`, written only when it changes), a stay put back
  included. *Talking with you* is not kept, because that is your
  conversation. As it leaves, `settledRows` takes the subject and snippet
  from that kept row, never from the session now, whose reason has cleared.
  How is what started the session's last turn, read from what it wrote
  since the stay arrived (`wakesSince`, newest first, one statement for
  every departing row, and further back for a row whose newest 20 begin
  inside its last turn, until that turn's start and what came just before
  it are read, AFK-8984): *"Resumed by you"*, *"Resumed with your answers"*,
  *"Resumed by AFK-801's message"* (a peer, named by its ref, from the
  turn's rest or, while that turn still runs, `LiveSession.wokenBy` reading
  the CLI transcript), *"Resumed by afk's nudge"* and so on, or how it
  ended (`session_ended`'s `by`: *"Ended by you"*, *"Finished"*). A Do
  says *"The todo closed"*, or *"Taken off Activity"*, adding *"by you"*
  where you ended its session or it was parked with nothing live to take
  itself off. The time is when it left. Rows written before this keep
  their *"Stuck"*. A stuck item that clears before a tick has recorded its
  arrival (thirty seconds at most) has no stay, so it never reaches
  History. `GET /api/inbox/history` reads them a page
  at a time (`readHistory`, `inbox-history.ts`), never on a nudge, and
  sends each reader only the stays the live Inbox showed them (AFK-2032),
  by the same rule (`itemReaches`, AFK-2031): a stay to whoever reads the
  product it is on, or, where it is on none, the client it names (as a
  client-level session's stuck row or question does), and one naming
  neither only at All clients; a held setting to its addressees alone, whose person ids a stay
  keeps (`toPeople`) for that cut and never sends. A held setting's stay
  written before then shows only at All. At a scope, History lists what
  `inboxItemAt` (`scope.ts`) places there: a client's own stay at All and
  at its client (`?client=`), never at a product. From the `hub` delivery
  that carried AFK-14296's change at 10:47 UTC on 22 Dec 2026, the stay of a team's item keeps where
  the item listed and every product of the team's client (`places`,
  `under`), so History lists it too at each product it was about, and
  shows it to whoever has a role at any product of that client, as the
  live item does.
- **A stuck item cools first** (AFK-791). The Inbox lists a stuck session
  or Do only once it has stayed stuck for `INBOX_STUCK_COOL_MS` (two
  minutes, `domain/activity.ts`), so the tick never sees one that clears by itself:
  a turn's end reads as asking until its rest verdict lands. Its record
  arrives at when it got stuck (`arrivalOf`), not when the tick saw it,
  and it may push from the end of its cool-down. A Do parked with nothing
  to wake it cools from the later of its last words and when the server
  first saw it parked (`sightParked`, a map on `globalThis` that the
  route's bundle and the push clock's share), and one whose session is
  still awaiting adoption after a restart is not parked at all (AFK-3127).
  A revive clears a Do's wait a moment before its session is live, and a
  restarted server holds no session until it adopts its runner; a read in
  either gap once listed, pushed and dropped a row within seconds.
- **A session asking you is asked first** (AFK-803). A live session whose
  rest, in a turn you did not start, reads as asking you (`needs_you`; before
  the `hub` delivery at 09:22 UTC on 25 Nov 2026, which put afk 828db01,
  carrying AFK-9961's 1fcc531, on Dev Squad's hub, also no verdict yet) is not listed when its cool-down ends: afk sends it one
  platform message instead (the `ask_nudge` hold, `ask_nudged`), telling it to ask
  with `ask_questions`, file an ask, or say it doesn't need you. While that is
  pending `listLive`'s `asksFirst` keeps it off the Inbox, as it does, from the `hub` delivery that carried AFK-13478's change at 07:31 UTC on 9 Dec 2026, while a Do's close nudge is due. Its stored card is
  then the item; a session that still ends on asking after the nudge's turn
  is listed as stuck, once, after the cool-down, and never nudged again in
  that rest.

The record is also what makes a row unread (AFK-760): `opened_at`, stamped
by `POST /api/inbox/opened` when the user opens the item, which `seen_at` is
not. Its writes are quiet (`prepareQuietly`): a write that nudged would only
wake the tick again, and the page that opens an item reads the Inbox again
itself. From the `hub` delivery that carried AFK-14600's change at 10:47 UTC on 22 Dec 2026, an open of a
waiting amendment's item (`amendment:<id>`) also stamps `opened_at` and
`opened_by_person_id` on `policy_amendments`, on every waiting member of the
set the item answers (`markAmendmentItemOpened` in
`amendment-set-answers.ts`), once each and never overwritten, where the
person may answer it (an Admin of its product; on a hub, a person only). It
outlasts the push record's day, so `query_history` tells an Accept that
followed a read from one that didn't. Migration 112 (Postgres 15) merged the per-question `question:<id>`
records into one per asker, keeping what was seen and pushed, so nothing
already seen pushed again across the upgrade.

What each kind says, From then Subject: a Do's question *"FIX-19 Fixture
Do"* / *"Key rotation: …"*; a role's *"afk ops manager"*; an exploration's
*"afk exploration AFK-715"*; an amendment *"<product> ops manager"* /
*"Ops policy amendment: <trust todo>"*; a stuck Do *"<ref> <product> Do"* /
*"Stalled: <its rest line or last words>"*; a ready kick-off (kind `demo`)
*"<product>: kick-off ready"*. Install is no Inbox item since
AFK-760 and never pushes: Settings and the version pill show a release
waiting.

What it replaced: `ringStoredCards` (a stored card's buzz) is gone, the demo
deck's ready and late pushes are the demo item's, and the two session
triggers below stand only in a turn the user started.

## The constraint that shapes everything

A push subscription can only be minted by a **service worker**, and a service
worker can only be registered in a **secure context** — `https:`, or the
localhost exemption. Nothing else about push is difficult; this is.

A hub is reached at its https origin, with a real certificate, from every
device, the phone included. A dev server is reached at `http://localhost`, a
secure context by the localhost exemption. Both can subscribe. The origin is
host configuration, not code: `push.ts` works the moment the browser can hand
it a subscription, and the switch (`PushToggle`) says so when it can't.

A plain-http origin on the local network never works: a phone can install the PWA from one (a manifest needs no secure context) but can never be notified by it. That is why the server binds loopback alone (AFK-277), which removed such an origin rather than fixing it.

A subscription is bound to the origin that created it, so **two origins are
two separate installed apps** with two separate subscriptions. Install afk
again at each origin on each device you want notified.

## The two triggers

A session stops on you in two ways, and both notify. They share one mechanism
(`notifyAfterGrace` in `src/lib/push.ts`) and differ only in the sentence and
the predicate:

| Trigger | Fires on | Says |
| --- | --- | --- |
| `notifySessionBlocked` | the transition to `awaiting_permission` — a tool call frozen mid-flight | `asked you a question` / `needs you to run a command` / `wants to start on its plan` / `wants to run <tool>` |
| `notifySessionWaiting` | a turn ending with nothing queued — the session goes `idle` | the rest verdict's `line`, or `is waiting for you` — and for some verdicts, nothing at all |

**Both fire only in a turn the user started** (`userTurn`, AFK-686): a
conversation you are in. Outside one, a session waiting on you is an Inbox
item (a stored question, or a stuck session) and pushes as one, so a Do or a
role that finishes unattended no longer buzzes *finished* either: it needs
nothing from you. Both predicates check it when the grace is up.

The second exists because **`idle` is a session waiting on you just as much as
a frozen tool call is.** An agent that asks its question in prose rather than
through `AskUserQuestion` — roughly one grilling in ten — stops there and
nowhere else, so without it that session waits in silence. It is the same
criterion `needsYou` uses, and deliberately so: a surface that badges a session
and a notifier that ignores it are two definitions of "needs you" waiting to
disagree.

**Not every turn-end schedules it** (AFK-457). A turn that traffic between
sessions started — a Do's routed questions, a work review — schedules no push
at all: the session is left at the rest it stood at before, and anything it
forwards reaches you as the asking Do's card. A turn another session's message
started schedules one only if the peer question (`classifyPeerTurn`) says it
put something new to you, and then only once that answer has landed, with its
own 20s grace — so a standing ask is never re-pushed because a builder
announced a plan. `settleTurn` in
[Session lifecycle](sessions/lifecycle/states-and-the-rest-verdict.md) has the rule.

It used to say nothing about *why* it stopped, because nothing at that point
could know. Something can now: the **rest verdict** (`src/lib/rest-verdict.ts`,
AFK-267) is a Haiku call at the end of each `idle` turn, and its twelve-word
`line` is the sentence — *"asks whether to file the two candidates"* rather
than *"is waiting for you"*. See
[Session lifecycle](sessions/lifecycle/states-and-the-rest-verdict.md).

Two things about how it reaches this module, both of them about failing
towards what it did before:

- **`say` is a thunk, not a value.** The classifier is still out when the buzz
  is scheduled — median 8s, p90 16s, against the 20s grace — so what to say is
  asked for when the timer fires. A verdict that has not landed by then answers
  null and the old wording stands. `GRACE_MS` was deliberately *not* lengthened
  to cover the slow tail: it is shared with `notifySessionBlocked`, so thirty
  seconds would delay permission buzzes for a sentence nothing else reads yet.
- **Answering a reason cancels the buzz.** The thunk decides whether
  to notify at all, not only what to say (AFK-266), which is how `waiting` stops buzzing
  without a second timer or a second predicate. It answers why
  not (AFK-456) (`restWithheld`: `waiting` or `finished_read`) where `restBuzz` is null,
  and the predicate does the same (`sessionWarrant`), so the record keeps the
  reason.

`restBuzz` is the whole table, and the only reason it is exported is the test
that pins it:

| Verdict | Buzz |
| --- | --- |
| `needs_you` | `<ref> needs you`, with the verdict's line as the body |
| `stalled` | the same — a session that stopped without finishing and without asking wants a human as much as one that asked |
| `waiting` | **none.** This is the buzz the feature exists to stop: AFK-247 read *needs you* for eight minutes while its own baseline sweep ran. But not for ever: after an hour with no wake it becomes `needs_you` (AFK-569, below) |
| `finished`, unread | `<ref> finished`, with the line. "It's done" is the thing you most want to hear while away, and it buzzed anyway before — wrongly titled *needs you* |
| `finished`, read | none. A report you have already seen is not news. Per person (AFK-1132): where some addressees have read it (`rest.readBy`), the buzz still goes, and skips only them (`Buzz.skip`). A viewer naming no person reads it for everyone |
| no verdict | `<ref> needs you` / `is waiting for you`, exactly as before |

One `finished` never reaches this table: a Do that signed off on a todo it
never closed is demoted to `needs_you` by the classifier's own guard before the
thunk sees it (AFK-292), so it buzzes as a question and keeps buzzing, with the
sign-off as its line — *"needs you — landed on main, ready for your push"*.
`finished` here means a session with nothing left outstanding, and a todo
nobody closed is something outstanding.

**A `waiting` rest has a ceiling** (AFK-569). The only reason `waiting` sends
no buzz is that the task it waits on will end and wake the session. A task
that hangs sends no event, so `waiting` would stay silent for ever. The `ceiling` hold (`rest-holds.ts`) starts a
`WAITING_CEILING_MS` (one hour) clock wherever a guarded `waiting` lands with a
real task live. When the clock runs out, the verdict becomes `needs_you` with
`said: "waiting"` and the line *"Still waiting after an hour: <the model's
line>"*. From the `hub` delivery that carried AFK-14267's change at 10:47 UTC on 22 Dec 2026, a session
other than a Do whose final message named the time its wait ends, within six
hours, is lifted ten minutes past that time instead where that is later than
the hour, with the line *"Still waiting past 08:01 UTC: <the model's line>"*
([The rest verdict](sessions/lifecycle/states-and-the-rest-verdict/the-rest-verdict-why-a-session-stopped.md)). It is written as a `rest` event marked `ceiling: true`, and
`notifySessionWaiting` is called again under the usual predicate. In a turn
the user started that sends this buzz; otherwise the session becomes a stuck
Inbox item, which pushes as one. Outside a user's turn a Do is also parked
then (AFK-2973), which gives back its Do slot: its Inbox item is a parked
Do, "the Do parked by afk …, after waiting an hour on a background task". From the `hub` delivery that carried AFK-13477's change at 07:31 UTC on 9 Dec 2026, the clock's first run-out tells a Do it would park instead, with no `needs_you` rest, no push and no Inbox item, and the clock starts again, so the lift and the park come an hour later ([The hour's ceiling tells a Do before it parks it](sessions/lifecycle/states-and-the-rest-verdict/the-hours-ceiling-tells-a-do-before-it-parks-it.md)). From the `hub` delivery that carried AFK-10914's change at 16:58 UTC on 27 Nov 2026, a Do holding its own full or kind copy in the sandbox, still queued or being made, is parked on that copy instead, with no Inbox item and so no push: the park sweep revives it once the copy is ready, has failed or is gone.
Any turn that begins cancels the clock. A
restart doesn't: the task outlives the server with its runner, so `adopt`
arms the clock again for what is left of the hour (AFK-1136).

*Read* is the same viewer count this module's own `stillWarranted` asks about,
which is deliberate: the card on Activity and the phone cannot then disagree
about the same session. Note where the two part company — being read silences
a delivery but not a question, because a question you read and walked away from
is still outstanding, and `stillWarranted` covers that case on its own.

### Not a session: a scheduled todo surfacing

A third push has nothing to do with sessions. When the surface sweep
(`src/lib/surface-sweep.ts`) finds a scheduled todo whose day has come, it
clears the day and calls `notifyTodoSurfaced`. The push reads *"ACME-97 is due
today"*, or *"was due on 11 Aug 2027"* if the platform was down on the day, with
`<product>: <title>` under it. It deep-links to the todo through `todoHref`
(AFK-153, [ADR 0018](../adr/0018-a-scheduled-todo-is-one-nullable-day-and-a-clock-surfaces-it.md)).

It skips the grace period and the viewer check. Nobody is looking at a todo
that was on no list a moment ago, and a missed renewal is exactly what it
exists to catch. It also carries a day's TTL where the session pushes carry an
hour's, because the sweep surfaces just after midnight. The phone leg is
unverified: no scratch database holds a subscription.

### Not a session either: a kick-off

A ready kick-off is an Inbox item, *Kick-off ready* (kind `demo`, AFK-685),
so it pushes as one (*Inbox items*, above; AFK-686), reading *"acme:
kick-off ready"* (AFK-1955). It opens `/inbox` at the item, whose pane
carries *Start the kick-off*. There is no recurring demo, and so no demo hour
to hold it to (AFK-1955).

A preparation that failed is no Inbox item, but the user still wants to know
the kick-off won't happen, so that push stays its own (AFK-382):
`announceDemo` in `src/lib/demo-announce.ts` sends `notifyDemoDeck` once per
deck, stamping `demo_decks.announced_at` before the send so two callers
cannot both buzz. It reads *"acme: kick-off couldn't be prepared"*, with the
reason, at once, opens the session that tried via `hrefForSession`
(AFK-446), and keeps for twelve hours, skipping the grace and the viewer
check. The kick-off sweep's five-minute tick (`sweepKickOffs`) also calls
`announceDemo`.

## How the pieces fit

```mermaid
flowchart LR
  S["CardSlot.open()<br/>status → awaiting_permission"] --> N["notifySessionBlocked()"]
  T["turn ends, nothing queued<br/>status → idle"] --> U["notifySessionWaiting()"]
  N --> G{"notifyAfterGrace — 20s later:<br/>still warranted?<br/>viewerCount === 0?"}
  U --> G
  G -- no --> X["nothing sent<br/>kept in push_log with why"]
  G -- yes --> D[("push_subscriptions<br/>one row per installed app")]
  G -- yes --> P["FCM / Apple push service<br/>VAPID-signed, aes128gcm"]
  P --> W["public/sw.js<br/>push → showNotification"]
  W --> C["notificationclick →<br/>tell the app where to go"]
```

- **Trigger** — both live in `LiveSession` rather than in a per-altitude spec
  hook: the waiting one in its turn ends (`session-turn-ends.ts`, AFK-5223),
  and the blocked one in the card slot's `opened` port
  (`card-slot.ts`, AFK-1109), told once a card is up. The task altitude's old
  `onAwaitingPermission` spec hook, which nothing wired up, went with AFK-1109.
- **Naming and the link** — `src/lib/session-where.ts`, extracted from
  `/api/sessions` (a full list for scripts, which no page polls, AFK-723) so a notification can never name a different thing to the
  app. `hrefForSession` is the *only* thing that spells a session link; the
  app's session lists render what it returns and the push payload carries it. A second
  speller is what broke todo-altitude links, whose page already carried a
  query of its own (TODO-104). A todo's session links to its
  own page, `/sessions/<id>`, scoped to its product (AFK-831); an exploration's and a
  role's still open in place on their own pages.
- **Identity** — the VAPID keypair is minted once and kept in `settings`, not
  an env var: every live subscription is signed against it, so it is state,
  and it belongs in the same database as the subscriptions.
- **Worker** — `public/sw.js` has no fetch handler and caches no assets. A
  cache in front of an app whose whole value is live session state is a
  liability; registering a worker at all is the price of push, nothing more.
- **Reaping** — a 404/410 from the push service means the subscription is
  permanently gone, and the row is deleted on the spot.
- **Endpoints** — from the `hub` delivery that carried AFK-11908's change at 03:04 UTC on 1 Dec 2026,
  afk's server sends only to a browser push service's own host
  (`pushEndpointAllowed` in `push.ts`): https with no port or userinfo, on
  `fcm.googleapis.com` or `android.googleapis.com` exactly, or under
  `.push.apple.com`, `.push.services.mozilla.com` or `.notify.windows.com`.
  `POST /api/push` answers 400 to any other endpoint before saving or sending,
  and `broadcast` deletes a stored row the check refuses rather than send to
  it, since the endpoint is whatever the person posting chose.

## The record: `push_log`

Every push afk sends is kept, and so is every push it withholds (AFK-456,
Postgres migration 90, `src/lib/store/push-log.ts`). There is one row for
each, kept for good. A row outlives its session and its Inbox items, which
`inbox_pushes` forgets after a day, so a week of pushes can be counted
afterwards. Nothing on screen reads it. Read it with SQL: query_history's
platform role reads it whole (`k8s/afk-pg/history-grants.sql`, `readable`).

- **Sent** (`sent: true`). `broadcast` writes the row whatever happens, so
  every call has one, including a send that reached no device or failed
  before any device was tried (`error`). The row holds the time, `kind`
  (`session_blocked`, `session_waiting`, `todo_surfaced`, `teams_made` (from the `hub` delivery that carried AFK-14294's change at 10:47 UTC on 22 Dec 2026: a client's Admins told once of the teams afk made), `demo`,
  `token_refused`, `budget_spent`, `provider_stop`, `inbox`, `inbox_close`,
  `test`), the tag, title and url, the session, and the Inbox `keys` it
  carried, with `coalesced` where there was more than one. `devices` has one
  entry per device tried: its label, its person, the push service's host,
  and the status code or the error (a 410's body, a TLS failure). It never
  holds an endpoint, which is a capability URL.
- **Withheld** (`sent: false`, `reason`). A session's buzz, when its grace is
  up, is withheld for one of these reasons: `moved_on`, `viewer`,
  `not_your_turn` (an Inbox item instead), `waiting`, `finished_read`,
  `all_watching` (every addressee watching it or having read it),
  `no_addressees` or `session_gone`. An Inbox item that leaves never pushed
  is kept per item: `seen` where it was seen first, and `gone` where it left
  before its window closed. On a hub, an item seen per person
  (`inbox_reads`) and never pushed reads `gone`. From the `hub` delivery
  that carried AFK-13420's change at 23:01 UTC on 8 Dec 2026, a hub's window, once claimed pushed,
  also keeps a withheld row for each addressee an item reaches and
  `notifyAddressees` leaves out, naming them in `person_id`: `seen` where
  they had seen its current appearance, `viewer` where they had its session
  on screen. The claim already set the item pushed, so its leaving keeps
  nothing more. A Mac's board writes no such row. From the `hub` delivery
  that carried AFK-13836's change at 19:41 UTC on 15 Dec 2026, a sent Inbox push to one person names
  them in `person_id` too, whether or not a device of theirs took it
  (`notifyInbox`), as `notifyAddressees` sends each addressee their own.
  `person_id` is null on every other row, a sent row to several people or
  to every device naming its people in `devices`.

A rest that AFK-457 leaves standing never schedules a push, so it has no row
here. Its `rest` event is its record. Recording a push never changes whether
one is sent: a row that can't be written is logged as `push record failed`,
and the push goes ahead.

## Landing you in the session

The obvious way to move an already-open window — `WindowClient.navigate()` —
is the one thing here that cannot be relied on. It is optional in practice and
it fails silently, and when it does the tap merely focuses the app on whatever
page it was last showing. That was TODO-114, and TODO-100 exposed rather than
caused it: before todo sessions, the page a notification wanted was usually the
page you were already on, so focusing looked like arriving.

So the worker does not move the window. **It tells the app where to go**, over
a `MessageChannel`, and the app navigates itself with its own router — our
code, which cannot fail the way an optional Clients API can. `PushDeepLink`
(mounted in the root layout, because a tap lands on any page) acknowledges,
and the acknowledgement is what tells the worker it does not need a fallback.

Three things then have to hold, one per state a tap can find the app in:

| State | What happens |
| --- | --- |
| A window is open and alive | told, acknowledges, routes itself. Pushed, like the app's own links, so Back returns you to what you were doing |
| A window is open but never answers — frozen, or older code | `client.navigate()`, as a last resort |
| Nothing is open | `clients.openWindow(url)` |

**The stash** covers what none of those can. On iOS a tap launches the PWA
restoring its last page, and that launch *races* the click handler: run before
the document exists and there is nobody to tell; run after and the message
lands. So the worker writes the target down — one Cache entry with a
timestamp, before it looks at anything — and the app asks for it on mount and
on every `visibilitychange` to visible. The race stops mattering: a page that
boots at any point during it finds out where it was meant to be.

Honoured for two minutes and deleted on read, so an abandoned tap cannot yank
you into a session an hour later; cleared outright the moment a live window
acknowledges, so the message arm and the stash arm cannot both move you.

One subtlety worth keeping: `PushDeepLink` calls
`navigator.serviceWorker.startMessages()`. `addEventListener` alone does not
drain the queue the browser has been holding messages in — only that, or
setting `onmessage`, does — so without it a tap that arrives while the page is
still booting is dropped on the floor.

This is also the one place the worker keeps state, which is why the "caches
nothing" rule above is worded as *no fetch handler and no cached assets*: with
no fetch handler nothing can ever be served from it, so it is a note, not a
cache.

## Only what's warranted

A notification that fires while you are looking at the very session that sent
it is noise, and enough noise teaches you to ignore the ones that matter. So
stopping does not send: it *schedules*. Twenty seconds later
(`GRACE_MS` in `src/lib/push.ts`) the send happens only if both still hold:

1. **The session has not moved on.** Each trigger supplies its own predicate,
   and neither is "is this session still stopped" in the abstract. Blocked
   closes over the `requestId`, not the session — so a prompt you answered at
   your desk sends nothing, and a session that blocked again on a different
   tool in the meantime can never emit a push worded for the first one. Waiting
   asks that the status is still `idle` — a reply at your desk puts the session
   back to `running` and the buzz is never sent.
2. **Nobody it waits on has it on screen** (`LiveSession.addresseeWatching`, AFK-1040). That means its owner, or anyone while it is unowned; from the `hub` delivery that carried AFK-13842's change at 19:41 UTC on 15 Dec 2026, for a question the person it names, or anyone in the turn where it names nobody (`askeeWatching`). Someone else watching doesn't stop the owner's push.

One mechanism covers both "I'm here, I'll answer in three seconds" and "the
tab is visible but I walked off" — the second is why this is a deferred check
rather than a decision taken at the instant of stopping.

The timer is `unref`'d: a pending buzz is never a reason to keep the process
alive. And the send is never awaited by the session and never throws — a push
service that is slow or down must not hold up the prompt the human is being
asked about.

### What counts as a viewer

An open transcript stream is a viewer (`LiveSession.addViewer`, released by
the stream route's cleanup). That only means *eyes* because `SessionPanel`
holds the `EventSource` open solely while `document.visibilityState` is
`visible`: it drops the stream on hide and reopens it from the last seq it saw
on show. A hidden panel therefore catches up on return rather than streaming
live, and a session left open in a background tab — or on a locked phone —
still notifies you.

Only a page someone is using counts (AFK-3107). A visible page with no input
for five minutes is idle (`idle-client.ts`): it reopens its stream from its
last seq with `?idle=1`, and its first input reopens it unmarked, which is a
look, so a rest that landed meanwhile is read then. A stream whose user agent
`isAutomated` calls software's (no agent, a non-browser one, `HeadlessChrome`,
a session browser's `afk-session` mark) is nobody too. The route relays both
live but gates `addViewer`, `arrive` (*Here now*) and the reader note on its
`counted` flag, so every reader of the count follows from that one place.

Presence is in-memory on the `LiveSession`, alongside the session itself, so
it cannot drift across instances: the process that owns the session is the
process the viewer's stream is attached to. The stream follows the session
when a new process takes it over, a revive or an adoption after an install
(`SessionManager.onLive`, AFK-758), and the viewer moves with it, so a
revived session that is on screen counts its viewer. If that process is gone the
timer is gone with it, so there is no state to fail closed on.

## What a tap still does not do

Answering the prompt does not take the notification back: the banner sits in
Notification Centre saying the session needs you long after it has moved on,
and deep-linking makes that *more* visible, not less — you now arrive
promptly at a session that has nothing to ask. That is TODO-63, still open
for the session pushes. An Inbox push is taken back once its items leave the
Inbox (*Inbox items*, above).

## Verified

End to end on 2026-08-26 against `localhost:3000`: a session driven into
`awaiting_permission` produced a real FCM delivery reading *"afk needs
you / asked you a question — …"*, deep-linked to the right session.

The warranted-push rule was verified the same day, using a decoy subscription
pointed at a dead local port so that every *attempted* send announces itself
in the run log as `push send failed`:

| Case | Result |
| --- | --- |
| blocked, no viewer | one send, 20s after blocking |
| blocked, stream held open past the deadline | nothing attempted |
| blocked, answered after 4s | nothing attempted |

That table is the blocked trigger only; the idle trigger arrived later and
shares the mechanism it exercised.

The panel's half was driven in an isolated headless Chrome: the stream opens
as `?from=0`, closes when the document goes hidden (the server logged the
request completing), and reopens as `?from=77289` when it comes back.

The landing behaviour was verified on 2026-08-27 (`src/lib/sw.test.ts` runs
`public/sw.js` itself against a stub `self`, covering every click branch) and
in Chrome against a dev server: a page sitting on `/` with a target written
down navigated itself to the session on reload, opened the panel, consumed the
note, stayed put on the next show, and Back returned to `/`.

The Inbox pushes were verified on 10 Oct 2026 (AFK-686) with a decoy device
that decrypts what it is sent: a local https server registered through
`POST /api/push` (`test: false`) with an ECDH keypair of its own, decrypting
each body with `http_ece`. web-push speaks only https, so the decoy has a
self-signed certificate and the server under test needs
`NODE_EXTRA_CA_CERTS` pointing at it. Without that, every attempted send logs
`push send failed … wrong version number` or a certificate error, which
still counts the attempts. On a rehearsal tier: one ask pushed once, 72 s
after it was filed; three asks 15 s apart pushed once as *"3 new in your
Inbox"*; an ask the Inbox page showed within its minute never pushed; and
closing the single ask sent its `{close}` at once, while the batch's went
only when the third of its asks closed. The phone leg is still a real tap.
From the `hub` delivery that carried AFK-11908's change at 03:04 UTC on 1 Dec 2026, that decoy can't be
repeated as it was: `POST /api/push` refuses a local endpoint, and `broadcast`
deletes one saved straight into the store, so a decoy now has to answer on
a push service's host name, as in a test that stubs `web-push`.

**Safari is the gap.** No origin reachable from a worktree holds a
subscription, so the iPhone leg of the landing behaviour cannot be exercised
from a session — the only honest test is a real tap on the phone.
