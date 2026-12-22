<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Holds: an ask shows its working, is handed back or closes on its check" (5a1720fe-18bd-45af-93fe-027de89794d4); change it there. -->

# Holds: an ask shows its working, is handed back or closes on its check

Part 4 of [Holds: asks and trust todos](../holds-asks-and-trust-todos.md), which says what a hold is, how one is filed and why it is never Do work. This part holds an ask's working, its hand-back and send-back, where people see asks, the ask-check sweep and the end of invites, moved from it word for word on 26 Nov 2026 (AFK-9197).

**An ask shows its working, and can be handed back** (AFK-464, migration 82).
- **The gate.** `file_ask` refuses an ask without `ask_wall` (one of the four),
  `ask_platform`, `ask_why` (the fact that makes it that wall) and `ask_tried`
  (what the sourcing order's routes found). Where a sibling product of the
  same client already asks the act, `wait_on_ask` makes this product's work
  need that ask rather than filing a second (AFK-568's once-per-client
  refusal of a second *not invited* ask went with the agent identity, in
  AFK-682) — the ask stays its filer's, and only the need edge crosses products.
- **No machine access is judged per act** (AFK-7278). `WALL_RULE.not_invited`
  stands only where the platform's API reference, read for the act itself,
  shows no way to do it, or one only a credential an administrator makes can
  call. So `file_ask` and `show_ask_working` refuse a `not_invited` working
  whose `ask_tried` carries no http(s) link (`linksAPage` in `walls.ts`),
  and so does `ask_questions` for a `hand` on that wall (`validateHand`).
- **A second ask on one platform** (AFK-7278). Where `wall` is `not_invited`,
  `file_ask` reads the `not_invited` asks of the last 30 days (open, closed or
  handed back) on this product and the other products of its client
  (`asksFiledSince`) whose `ask_platform` names the same platform
  (`samePlatform` in `holds.ts`: case-insensitive, on words, a parenthesis
  dropped and a name split on "and", so "Azure" is "Microsoft Azure"). Where
  any match, the first call files nothing and hands them back as
  `samePlatform`, newest ten listed and the rest counted in
  `samePlatformMore`, beside any `openAsks`, on the same once-only key as the
  hand-back below; the same call again files, and its answer lists them too.
  The ops manager's brief (`SECOND_ASK_RULE` in `preambles.ts`) then asks for
  one administrator key for the platform where the page shows the act
  callable with one, whatever act the listed asks were for, and the
  dashboard act where it shows no way. In the turn that files the key's
  ask, before answering, the ops manager calls `set_expiry`, `file_trust`
  (the amendment naming what the key may make and where what it makes is
  kept) and `ask_questions` of kind security for the Security lead's custody
  term (AFK-7579). `file_ask` says so too: where `samePlatform` matched and
  every paste slot reaches `ops_manager` alone (`forOpsManagerAlone`), its
  filed answer carries `ADMIN_KEY_NOTE`, a `next` line and the three calls
  as `owed`.
- **A second ask for the same work** (AFK-3311). Two live ops manager
  sessions once filed the same five asks for one todo. Where the work in
  `for` already needs an open ask, wherever it is filed (`asksHolding`, read
  through `needsForTodos`, so a sibling's ask joined by `wait_on_ask`
  counts), `file_ask` files nothing the first time and hands those asks back
  as `openAsks`: each with its ref, title, product where it is a sibling's,
  platform, check, paste slots, `filedBy` (`yours` where it is the caller's),
  `sentBack`, and the work it holds. The same session's same call again, keyed
  on the trimmed title and the sorted ids of `for`, files it; the key is
  spent once used and lives in the server's memory (`askHandedBack`), so a
  restart costs one more hand-back. A paste slot that lands where an open
  ask's already does is refused outright, whatever work that ask holds
  (`sameSlot`, after `rowForSlot`, AFK-4005): a key slot of the same name
  and scope with a job in common, checked against this product's open asks
  for a product slot and the client's products' for a client slot, or a plain
  slot of the same name on this product (which, from the `hub` delivery that
  carried AFK-10867's change at 16:58 UTC on 27 Nov 2026, a new filing can't carry, since it refuses a
  plain slot for a text field). A same-name key for other jobs is
  another card row, so it is handed back, never refused.
  No deck lists it: the information slide listed no asks from AFK-687 until
  AFK-1955 retired it, and `read_deck` dropped `siblingAsks` (AFK-601). The four
  columns read as `Todo.askWorking`; an ask filed before the gate has none
  until `show_ask_working` gives it one, which also grows an ask's `for`
  within its own product. They outlive a hand-back.
- **An ask never reaches a team** (AFK-14303, part H of the plan of
  exploration AFK-14150). From the `hub` delivery that carried AFK-14303's
  change at 10:47 UTC on 22 Dec 2026, `file_ask` puts the ask's title, body and steps to a one-turn judge
  with no tools (`requests/ask-judge.ts`, `ASK_RUBRIC`, the call `ask-judge`
  on the filing session's own account, its spend booked as "ask judge")
  before anything is written, and refuses one whose act messages, emails or
  chats with a team or raises something with them, naming `file_request`,
  the route for what work needs from a team; an ask to submit a form a team's
  process requires is filed. It fails closed: an error, no account to run on,
  or an answer it can't read refuses. `show_ask_working`'s new steps go to the
  same judge before any write, so a refused rewrite leaves the ask as it was;
  a `settings` click op isn't judged. `file_ask`'s optional `team` names a
  team of the product's client (refused otherwise), kept in
  `todos.ask_team_id` (`20261218000324_ask-teams.sql`, no foreign key) and
  written in the filing's transaction behind `lockTeam`, so the team's Inbox
  item lists the ask ([A client's teams](../a-clients-teams.md)).
  From the `hub` delivery that carried AFK-14303's change at 10:47 UTC on 22 Dec 2026, `close_todo`'s
  `superseded_by` closes an open ask won't do in favour of an open request
  on the same client, in one store transaction (`supersedeAsk` in
  `store/needs.ts`, holding both rows FOR UPDATE and reading each open
  again): the work waiting on the ask comes to need the request,
  `todos.ask_superseded` keeps the request's ref and the team's name, a line
  goes on the body, and History reads "Superseded by ACME-160, a request to
  Payments platform" (`rowSettled` in `inbox/asks.ts`, from what
  `settledRows` reads in one batch). The scripted account answers the judge
  (`SCRIPTED_ONE_TURN` in `e2e/journeys-seed.ts`), refusing steps that send
  something "by email" and allowing the rest.
- **No window.** `ask_url` (migration 87) and `ask_where` (migration 96)
  are no longer read or written since AFK-684 took *Do it now* away: step 1
  carries the link, and the user follows it in their own browser.
- **A click op is an ask that carries one** (AFK-10219, part 1 of the click
  ops plan), from the `hub` delivery that carried afk e549ce707 at 12:12 UTC on 26 Nov 2026. `todos.click_op` (`20261125234318_todos-click-op.sql`) holds it
  as JSON (`ClickOp` in `domain/click-ops.ts`), which `file_ask` and
  `show_ask_working` take as `click_op`, from the `hub` delivery that
  carried AFK-10228's change at 16:58 UTC on 27 Nov 2026 only while the Click ops switch is on, refusing
  it otherwise (`CLICK_OPS_OFF_REFUSAL`), and, from the `hub` delivery that
  carried AFK-11816's change at 10:29 UTC on 30 Nov 2026, refusing one on a declared platform while
  declared platforms are off (`DECLARED_OFF_REFUSAL`); its steps and check are the ask's
  own. Approve (`POST /api/todos/[id]/approve`, `click-op-approve.ts`) votes
  on the gate `click-op:<todo id>:<hash>`, and its approval is guarded on
  the hash each read works out (`clickOpHash`), and, from the `hub` delivery
  that carried AFK-11816's change at 10:29 UTC on 30 Nov 2026, on a declared platform the pane's hash and
  the gate's are the bound hash (`boundHash`): the click op's own mixed with
  the declaration's digest, which the approval keeps, and from the `hub`
  delivery that carried AFK-12280's change at 09:06 UTC on 1 Dec 2026 a browser click op on a built-in
  platform is bound the same way, by the built-in's digest (`builtInDigest`); [An ask is steps, and Done
  runs its check](../../sessions/lifecycle/an-ask-is-steps-and-done-runs-its-check.md) has the rest, and
  [A click op's driver](../../sessions/lifecycle/a-click-ops-driver.md) what Approve starts.
- **The hand-back.** `handBack` (`src/lib/ask-hand-back.ts`), reached by the
  user's *Send as work…* in the ask's outcomes row or on its ⋯ (*An agent can do this…* until
  the `hub` delivery that carried AFK-10219's e549ce707 at 12:12 UTC on 26 Nov 2026; neither a click op's pane nor its ⋯ offers it, and from the `hub` delivery that carried AFK-10220's change at 14:44 UTC on 26 Nov 2026 the route refuses a click op with 409, naming *Can't do this…* and *Won't do…* as its ways) (`POST /api/todos/[id]/hand-back`,
  reason required) and by the ops manager's `hand_back_ask`, clears `hold`,
  `hold_action`, `hold_check`, `ask_steps` and `ask_due`, stamps `handed_back_at`/`handed_back_by`
  (`user` or `ops_manager`) and appends a dated line with the reason. The todo
  keeps its place and its work still needs it. The ops manager is asked: by
  `askReadiness` on a product that checks readiness, otherwise (the user's
  hand-back only) by a message or an `Ask handed back` wake, its words saved
  in the press as words the role owes (`keepForRole`). What `handBack` hands
  back as `rest` reads the todo again and places it where any of that work
  is in the order or on Activity, then says those words, each step in a
  catch of its own, so a refused place is logged and the ops manager still
  told (AFK-8908). The user's press replies first and starts `rest` through
  `restAfterReply`, outside the request's note and count; `hand_back_ask`
  awaits it and answers a refused place's words as `notPlaced`. A server
  that stops before saying the words leaves them owed, for the owed words
  sweep. One that stops before placing places nothing again: a placed row
  on the same product that holds the waiting work pulls the todo as its
  upkeep need, and otherwise it waits in upkeep's unordered list until the
  Delivery lead's daily run or a person places it. A CHECK on
  `handed_back_at` refuses it a hold ever again, and `setTodoHold` says so.
- **The send-back** (AFK-864, migration 120, Postgres 24). `sent_back_at` and
  `sent_back_reason` record the user's last *Can't do this…* on an open ask
  (`sendBackAsk`), and `ask_raised_at` records the ops manager raising it
  again through `show_ask_working` (`raiseAsk`). Neither is ever cleared: the
  ask reads as sent back only while `sent_back_at` is later than
  `ask_raised_at` (`isSentBack` in `holds.ts`), so the last send-back stays
  for Metrics and History. The hold stays throughout. `sent_back_reason` is
  free text, so a list row leaves it out, as it does `body` and `acceptance`
  (`UNLISTED_TODO_FIELDS`). A decline is not a column: it is an ask closed
  won't do with `closed_by = 'user'`. From the `hub` delivery that carried
  AFK-10869's change (migration 20261128210516) at 08:12 UTC on 30 Nov 2026, `sent_back_step` and
  `sent_back_by` record the step the user named and who sent it back, both
  listed, and what the command printed goes, redacted, to
  `ask_sent_back_outputs` (one row a todo, `scoped` in `history-grants.sql`
  with a row policy by todo, as `ask_outputs`), never to the todo's row.
- **Where the user sees them.** The Inbox (`/inbox`, `GET /api/inbox`,
  `readInbox` in `src/lib/inbox.ts`, AFK-685) holds every open ask that is not
  iced, scheduled or sent back, across every live product, in its *To do* section beside
  stored questions, pending amendments and stuck sessions; an ask opens its
  pane (`TodoDetail`) there. Its count, on the rail's Inbox row and the
  phone's Inbox tab, is the only badge for them. From the `hub` delivery
  that carried AFK-14300's change at 10:47 UTC on 22 Dec 2026, the person an ask is addressed to says
  where they stand on it (On it, Blocked on one of our people or another
  team), which its row, its pane and the waits on it print; [A client's
  teams](../a-clients-teams.md) sets it out under *Where
  a person stands on an Ask or a request*. Up next on Activity lists no holds,
  since a hold is never in the order, asks and trust todos alike (AFK-3593).
  Until AFK-685 Backlog, which AFK-3593 retired, led with *Waiting on you* and
  `/api/status` carried the asks' count.
  Metrics' *Asks* counts, per week, asks filed by wall, closed done, and
  handed back (and how many by the user), through `asksBetween`, with sent
  back (by `sent_back_at`) and declined (closed won't do by the user, through
  `todoClosers`) beside handed back (AFK-864). Beside it,
  *Hand-overs by week* (AFK-566) counts the `ask_questions` questions that
  carried `hand` and reached the user, by wall. It reads the `hand_put`
  session events through `handEventsBetween`, written once per question when
  it reaches a card, a stored card or the sitting. The `hand_answered`
  events written until AFK-682, for the one-click *You drive, I'll sign in*
  reply it removed, are no longer read or written.

An ask with a fixed check is closed by the **ask-check sweep**
(`ask-check-sweep.ts`, every five minutes): a `credential` check reads the
Credentials card through the store's lookup. afk reads no Key Vault
(AFK-4533): the hub holds no `az` and no client's Azure sign-in, so the
sweep skips a stored `key_vault_secret` check without a log line, and
closing its ask done is a check that cannot run (`KEY_VAULT_UNREAD`). A
pass appends a dated line to the body, closes it done, and ticks the ready
sweep. A check that cannot run leaves the ask open and logs why. The same
checks run when anyone closes the ask done (`closeDone`): a check that fails
keeps it open, and one that cannot run is closed only by the user's *Close
anyway*, with a dated line saying so. An `assembly` check (`file_ask`'s
`at_assembly`, a name kept from when a deck's assembly ran it) is the ops
manager's: the ask-check sweep wakes it with `ASK_CHECK_WAKE_TASK` on any
product where such an ask is open, at most once a day (`wakeForOpsChecks`,
`OPS_CHECK_WAKE_MS`, stamped on `products.last_ask_check_wake_at`, AFK-1906),
and once a boot with `ASK_STEPS_WAKE_TASK` while an ask still owes its steps.
Once ever (AFK-7278), the first tick of a release carrying the per-act wall
stamps the setting `not_invited_recheck` (written only where absent), and each
live product with an open `not_invited` ask filed before that stamp has its
ops manager told `NOT_INVITED_RECHECK_WAKE_TASK`, titled *Rechecking No
machine access asks* (`wakeForNotInvitedRecheck`), marked heard per product
in `not_invited_recheck:<product id>`. A failed start leaves no mark, so the
next tick tries again; an ask filed after the stamp was filed under the new
wall, so no later boot wakes anyone.

**No invite is accepted.** Until AFK-682 a *not invited* ask closed done
meant the user had invited the client's agent identity, and the ready sweep
woke the ops manager to accept it as that identity (`invite-accept.ts`,
`record_invite`, AFK-608/620/629). No agent holds a login of its own now, so
that machinery went. Its columns — `invite_woken_at`, `invite_settled_at`
(migration 89), `invite_held_on`, `invite_held_session`, `invite_held_at`
(migration 91) and `invite_held_lapses_at` (migration 92) — are no longer
read; reopening a todo still clears them, and AFK-654's baseline drops them.
The `invite_to_accept` session events already written still render in a
transcript.
