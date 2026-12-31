<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Claude accounts, which a client runs on" (c7101e75-f3f3-4b11-97d8-10f1f8512fbd); change it there. -->

# Claude accounts, which a client runs on

## Claude accounts, which a client runs on

An **account** is one payer for Claude (AFK-428, AFK-839), and it names its
**provider** (`accounts.provider`): a Claude subscription, an Anthropic API
key, or Amazon Bedrock. Agent Platform (`vertex`) and Foundry are written
but refused by the API, and Settings offers only a subscription and an API
key until AFK-841 proves Bedrock on afk's job models; the API already
takes Bedrock. A `scripted` account (AFK-1369) reaches no provider: its
sessions run afk's scripted CLI with no credential (`token_path` is
`none:scripted`), and only a fixture board's seed makes one, since the API
refuses the provider (*Providers*). A `kiro` account (AFK-6738) is the API key of a Kiro seat, held by whoever
adds it as a subscription is, or (AFK-8027) the Identity Center sign-in of the person who signs in on Add, who holds
it: its secret then holds `signIn: "true"` with the client and refresh token, and its settings a `signIn` mark naming
whose sign-in it is. The mark also carries what the renewal found (AFK-8032): `endedAt`, once Identity Center answered a refresh `invalid_grant`, from the `hub` delivery that carried AFK-11143's change at 09:23 UTC on 28 Nov 2026 whatever its description says (before it, only "Resource not found"), and `fault` (`at`, `why`), a defect's answer, stamped only once the hour's access token in hub memory has lapsed, or, where hub memory holds none, once the hub process has run an hour, since a restart empties that memory while the gateways keep a token good for up to that hour (`accessLapsed`, AFK-9752), and lifted by the next renewal that works or a Check that signs in. A holder's new sign-in writes a new mark, which has neither. A change of holder deletes the sign-in at once, its gateway slots written empty and forgotten (AFK-9290), and only an Admin at All clients may hold one. Its settings are `region`, where the seat's
profile is, and `creditPrice` (dollars per credit, 0.04 unless set). Its
map takes Claude's models only, and its sessions run
kiro-cli over ACP (AFK-6741, epic AFK-6736), never Claude Code (*Providers*). The row holds the name, the provider, where its credential
is (`token_path`, which kept its name), the provider's settings
(`provider_settings`: region, project, resource, and for a keyless account
its cloud's trust, `workloadProvider` and `serviceAccount` or `roleArn`) and
a **model map** (`model_map`, first-party ID to the provider's own), never
the credential. On the real board the credential is an OpenBao entry,
`openbao:afk/accounts/<slug>`, holding the provider's secret fields
(`token`; `apiKey`; `bearerToken`, or `accessKeyId` and `secretAccessKey`;
`serviceAccountJson`). A **keyless** Agent Platform or Bedrock account
(AFK-1073) holds only `keyless: "true"`: it signs in on tokens afk issues
for subject `account:<id>` ([ADR 0082](../../adr/0082-afk-issues-keyless-claude-accounts-identity-tokens-and-their-clouds-trust-it-by-subject.md)).
A Bedrock account on **IAM Roles Anywhere** (AFK-2634) holds only
`rolesAnywhere: "true"`, with `trustAnchorArn`, `profileArn` and `roleArn`
in its settings: a cell's gateway signs for it on a certificate from the
installation's CA (*Providers*).
Elsewhere, a fixture board included, it is a mode-600 file under
`~/.afk/accounts/`: a subscription's bare token, any other provider's JSON.

**Each level runs on a pool of accounts** (AFK-2754, [ADR 0100](../../adr/0100-a-level-runs-on-a-pool-of-claude-accounts-picked-at-each-spawn.md)). All clients, a client and a product may each have a pool of their own in `account_pool_members`: one row per account in a level's pool, All clients' where both ids are null, a client's where `client_id` names it, a product's where `product_id` does. Each row carries `stop_at`, a subscription's ceiling as a whole percentage of its week, null for none (100, or a paid account, whose budgets stop it). A level with no rows uses the pool of the level above it. All clients' pool always holds at least one account, since whatever belongs to no client runs on it. The same account can be in many pools, with a ceiling in each.

PG migration 1 (SQLite's 54) seeds the account `default` on `probe.token`, named "Default" on a fresh store since AFK-1556; a store seeded earlier, the M5's, keeps the name it was given. The pools' migration made All clients' pool the old default (`is_default`) and gave each client naming an account (`clients.account_id`) a pool of that one account. Nothing reads or writes those two columns since AFK-2757, which retired the client's account patch and Make default with their screens: `PATCH /api/clients/<id>` refuses `accountId` and `PATCH /api/accounts/<id>` refuses `isDefault`, each naming the pool API. The columns stay, unwritten, until every place runs past that release (Verification standard rule 2.3), and are dropped by a step of their own.

`Account.isDefault` means "in All clients' pool", and `Client.accountId` is the first account of the client's own pool. `listAccounts` gives each account the clients and products whose own pool holds it (`clients`, `products`). `GET /api/pools?scope=` answers a level's pool as it runs: its members in the rule's order (`ruleOrder`: soonest week reset, then lowest week, then name, paid accounts last, each held member in its place), the pick, and what each member was passed over for. Where a level's own pool is stored but not in effect, its members are its own and the pick is the pool in effect's. `PUT` sets the pool whole or gives it up, refusing an empty pool, a ceiling outside 1–100 and a paid account's ceiling.

**A client's pools hold only accounts the client may use** (AFK-3018, `pool-reach.ts`). At a client or a product, `PUT` refuses (403) an account that is neither in All clients' own pool nor shared to that client (an `account_shares` row weighing 1 or more), unless the writer is Admin at All clients. A member already in that level's own pool may stay, keep or lower its ceiling, or go, since an Admin at All clients put it there; only they may raise its ceiling. `GET` answers `usable`, the accounts this person may add there, and the pool card's *Add an account* offers only those. `setPool` itself checks only that each account exists, so the route is the check.

**A share is written on the Shares card** (AFK-7488, `AccountShares` in `CellsCard.tsx`), at Settings › All clients. `GET /api/accounts/shares` lists every account with its provider: first each client whose pool, own or used, holds it (`clientsHolding`, `pool: true`), with its weight, 1 where none was set; then each client only a share of 1 or more ties to it (`pool: false`); then `products`, the products whose own pool holds it whether or not that pool is in effect (`productsPlacing`); and every client once. A pool holder's row shows its percentage of the account's money, as the sweep weighs it. A share-only row reads "Runs on only" and is left out of that split, and − at 1 withdraws the share, writing 0. An account with no client rows says which products' pools hold it, or that none does. Under each account an Admin at All clients alone gets *Share with a client*, a menu of the clients not yet listed that writes weight 1 through `PUT` (adminAll in the route manifest). A share puts the account in no pool, so nothing is picked from it. It lets the client's todos be pinned to the account, a Kiro seat's as any other's, where its holder may run the todo's work (AFK-10261), and lets the client's Admins add it to their pools.

**A subscription serves only its holder** (AFK-1053, migration 143 / Postgres
47). Anthropic's terms keep a Claude subscription to the one person it
belongs to, so a subscription names its holder (`holder_person_id`, with
`holder_person_name` as it read when they were named). A paid account has
none and serves anyone; a subscription nobody holds serves nobody. A session
on a subscription starts, wakes or revives only where its work's owner is
the holder, or its work is unowned and the holder is the only person with a
role at its scope (`account-holder.ts`). Otherwise it waits under "needs an
account its owner may use":
- `LiveSession.start` checks before every spawn, from one read of the
  spawn's level, pools, owner and role world (`readSpawnWorld` in
  `session-pick.ts`, AFK-3417), which its pick then takes as it is. A Do with a resume handle
  rests on its todo, due now, with the reason as its line. Any other
  session fails its start with the reason. Whatever a person typed into
  that start, which the transcript already shows, is saved in
  `do_messages` under their name (`heldWordsMessage`) and told once at the
  revive that follows, as a peer's saved words are (AFK-4513). The start
  settles `held`, so answers and saved words a held revive was handed are
  untold again for the next one.
- Start answers 409 with the reason, and `startTodoSessionNow` refuses
  beneath it.
- The ready sweep skips held work in place, its mark and rest kept, and
  starts it once an account in its pool serves the owner or the work is
  reassigned to a holder. Work waits for this only where some account in
  its pool has room and every one with room is a subscription its owner may
  not use (`poolRefusal` in `account-holder.ts`, AFK-2754). `QueueStatus.heldForAccount` and
  `QueueProduct.accountHeld` carry it to the status bar, Overview's Ready
  line, Activity's header and a queued card's reason. Each ref's product
  goes beside it in `heldForAccountProducts`, in the same order (AFK-4045):
  the status read sends a person only the refs on products they see, and
  Activity names only those at its scope.
- A live session whose owner changes finishes its turn, or at once if idle,
  and waits the same way.

A subscription added on a hub is held by whoever adds it. Its holder, or an
Admin at All clients, changes it with `PUT /api/accounts/<id>/holder`.
Settings' accounts section warns on a subscription or Kiro account nobody
holds only where some pool holds it, at All clients, a client or a product
(`HolderLine` in `AccountHolder.tsx`, AFK-8557): an account in no pool runs
no work whoever holds it, and the "In no pool yet" on its row already says so. The dev server
gives its one person every subscription nobody holds, at boot and before a
spawn that comes first, so there nothing is ever held. The pool card at a
client or a product warns on a member, and in its Add an account menu, when a
subscription would hold that scope's work (`GET /api/accounts/holds?scope=`,
whose `current` is the account the scope's pool picks now; at `all` it names
no warnings). It warns only on the accounts the Settings pool card shows its reader
(AFK-2032): the members it lists, the accounts its Add menu offers
(`usable`, as `/api/pools` reads it from the reader's sight) and the current
one, both read through `pool-card.ts`. No other route sends a reader below
All clients every account: `GET /api/clients/[id]` names none.

A client names the **cell** that serves it in `clients.cell_id` (AFK-811,
migration 126 / Postgres 30), the same way: many clients share one cell, and
null means no cell, as on every Mac. A `cells` row is a cell joined to this
hub, as its agent last reported it (name, provider, cluster, pool, session
budget, chart version, architectures, `last_seen_at`). Its token is signed,
not stored, and `forgotten_at` is what refuses it. A missing row lets the
token in, and the agent's next hello brings the row back, so a store
restored from another board (the M5's, at the cutover) keeps its cells
joined. Forgetting a cell also writes its id to `afkcell.forgotten` beside
the signing key, which a restore leaves alone (AFK-2540), and leaves its
clients in none. Off a hub, one row of `kind = 'local'` (id `local`) is
the machine afk runs on: no agent, serving every client, its
`session_budget` a count of Dos at once (AFK-1188). Any cell carries its
pause (`paused_strength` `todos`/`turn`/`now`, `paused_at`, `paused_by`), and
`cell_shares` holds each client's weight in a cell, 0–10, a missing row
weighing 1 ([ADR 0087](../../adr/0087-room-for-dos-is-each-cells-the-m5-is-a-local-cell-a-cell-pauses-clients-share-it-by-weight.md)). See [Cells](../cells.md).

A client keeps its products apart with `clients.products_apart` (AFK-993, migration 136 / Postgres 40). `reach_grants` holds each grant one client gave another client's product: one document, a named route, or a whole product, optionally with edit. Each grant records who gave it and when, and a revoked grant is stamped rather than deleted. `afk_reads` is each client's log of afk's own sessions reading its work. See [ADR 0074](../../adr/0074-a-session-reaches-its-own-clients-products-unless-kept-apart-and-another-clients-only-by-a-grant.md).

**Every spawn takes the pick** (`account-pick.ts`, `pool-read.ts`, `session-pick.ts`, AFK-2754). A session's altitude resolves to a level (its todo's product, its product, its client, or All clients), and the level to the pool it runs on. From the `hub` delivery that carried AFK-13269's change at 18:33 UTC on 8 Dec 2026, a session whose scope can't be read (a store error, its row gone, or a todo that isn't there) resolves to no level and gets no pick (`sessionLevel` throws `ScopeUnread`), where it once took All clients' pool: its spawn or revive fails its start, research and afk's own calls for it are refused, its usage-window mark holds, its window rest stays, and no move takes it off its account. Then, in order:
1. A held account drops out: its credential unreadable or refused, its sign-in ended or not renewed (AFK-8032), from the `hub` delivery that carried AFK-15210's change at 00:18 UTC on 31 Dec 2026 its Roles Anywhere trade failing in the cell of the work's client, its provider's stop, a paid account's spent budget, a subscription's usage-limit stamp or full week, a subscription that can't serve the work's owner, or one that doesn't map the session's model. A session's spawn takes a Kiro account like any other (AFK-6741), and so do afk's own one-turn calls (AFK-7009, `one-turn.ts`) and research (AFK-7049), whose pod then runs kiro-cli (*Providers*).
2. A session revived within an hour of its last turn's end stays on the account it last ran on, where that still has room. From the `hub` delivery that carried AFK-12431's change at 09:06 UTC on 1 Dec 2026, the hour runs from its last model call instead (`lastModelCallAt`: its newest `sdk` `assistant` message or `result`, the SDK's `<synthetic>` stand-in for an API error left out), so a session whose runner was lost mid-turn, or that never ended a turn, stays too.
3. Subscriptions with room come first (raw week reading under the ceiling): soonest week reset first, then lowest week, then name. A week already reset reads 0%; a subscription never read comes after every one with a known reset.
4. Then paid accounts with room in every budget, least spent today first.

**Room kept for running work** ([ADR 0100](../../adr/0100-a-level-runs-on-a-pool-of-claude-accounts-picked-at-each-spawn.md)). From the `hub` delivery that carried AFK-12491's change at 08:05 UTC on 2 Dec 2026, the pick can count the room on each account that the sessions already running there keep (`pickFrom`'s `room`, `account-room.ts`), and a step 3a comes between steps 3 and 4. The warm keep of step 2 still comes first. Then, among the subscriptions and Kiro seats with room, the first whose every window covers the work's estimate fits it, once the reservations there are counted: its week or month of credits up to its ceiling, and its five hours, read as full from 0.99. The leader reads those reservations from `model_meter` every 15 s (`room-reading.ts`). Each session with a call there in the last hour holds the larger of two figures: the estimate for its job, at the mean plus 30%, less what its current stretch has spent; and what it spent in the last 30 minutes. Each pick and admitted start not yet on the meter holds its estimate too. With no reading, a failed one or one four reads old, no room is counted, and the pick reads as before. Only the spawn and revive in `session-runner.ts`, `markHolds` and `offOldAccount` ask for the fit. Where none fits, they take the first subscription or seat with room, as before.

From the `hub` delivery that carried AFK-12491's change at 08:05 UTC on 2 Dec 2026, two places wait for room instead, and until it nothing waited for room:
- From that `hub` delivery, a Do's start or revive meets the ready sweep's hold `room` after the meter guard and before the cell's room, in the words "the room left on ⟨level⟩'s accounts is kept for the sessions running there" (`roomKeptLine`, with ⟨level⟩ written by `possessive`, so All clients reads "All clients' accounts"), and a Verify, an incident's Do and the tier-1 todo the guard lets past never meet it; the queue status carries it on a product's next start as `roomKept`, which Up next, Plan's row, the journey's Plan step and Overview's Up next tile read.
- From that `hub` delivery, a scheduled, unattended role wake, the vulnerability monitor's finding wake excepted (`finding`), asks `wakeHeld` for room, as the work review's reach does (`waitsForRoom`), and each is refused `held` with `room: true`, which `untilPoolBack` and the sweeps treat as a held pool's refusal and the hub's log says as "waits for room: ⟨R⟩".

From the `hub` delivery that carried AFK-12491's change at 08:05 UTC on 2 Dec 2026, `GET /api/pools` answers `room` too, the pick for a new Do of size M with room counted, and each member it passed over for its running sessions carries `running`, how many hold room on it.

Where every account is held there is no pick. `accountForSession` throws `PoolHeld`, naming the earliest time one comes back, and the spawn waits as a held account's work does: a resting Do is due then. A role's wake asks first (AFK-3440): `wakeRoleNow` reads the pick a fresh session of the job would get at its product (unowned, on the job's model, no warm account; `pickForSession` takes a `level` for it), and where that pool is wholly held by more than the model it refuses `held`, with `PoolHeld`'s line and `backAt`, before it mints a session or ends one a replacing wake would replace. So a clock's wake stays due and mints nothing, and Run now and Assemble now answer 409 with the line. The two callers that claim a wake before making it and never try again pass `untilPoolBack` (AFK-3462): the ceiling notice, through the `tell` door's wake options (AFK-4905), and the work review's product-manager notice. A wake of theirs refused `held` is kept in this process, keyed by owner, job, label and the caller's key (the review's group). It is woken again at `backAt`, but within five minutes and no sooner than one. A try that meets the pool held again, the role live or the platform paused is kept again, and a later wake under the same key settles the kept one. A restart loses what is kept, as it does a wake waiting on OpenBao. `notifyProductManagerOfReview` skips a group the product's own product manager filed, which `reviewWork` already reaches. The three sweeps that reach a role through `reach` and reach again on a later tick ask too (AFK-3510): the work review (`reviewWork`), the found-work offer (`offerFoundWork`) and the park sweep's held questions (`deliverHeld`) pass `waitsForPool`. Where their reach would start, revive or relaunch a role session on a wholly held pool, it reads the same pick, brings up nothing and comes to `poolHeld`. The review and the offer take their stamp back as for a start that failed, and the held questions stay held, so each is tried on its next tick and mints no session meanwhile. A revive is checked too, since a failed start's own events keep the role warm. Other reaches, which nothing repeats, spawn and fail as before. From the `hub` delivery that carried AFK-12149's change at 10:29 UTC on 30 Nov 2026, a product role whose starts keep ending before their first turn is held the same way, after the pool's own check: `watchStart` counts each such start per product and job (`role-start-failures.ts`, leaving out an OpenBao outage, an end by a person or a replace, and a start a restart lost), and while `startBackoffMs` of the count runs since the last, an unattended `wakeRoleNow` refuses `held` and a `waitsForPool` reach comes to `poolHeld`, each with a why naming the role, the failures in a row and the next try (`roleStartHold`, `role-start-watch.ts`), so `untilPoolBack` keeps such a wake as it keeps one on a held pool. Run now and a Do's routed questions are never held, and their outcome counts. A start that reaches its first turn clears the count, and a change to the credentials reaching the role (any row's id or `written_at`, read at the hold, whichever writer made it) or the role switched on clears the backoff. At the third failure in a row counted while neither OpenBao's alert nor the start alert of the product's cell stood, the Inbox holds an alert from afk for the product's Admins (`alert:role-start:<product>:<job>`, words in `role-start-words.ts`), standing until a start comes up or the role is switched off, and each Do parked on the role's held questions reads that the role can't start until it does. The leader keeps the count in the `role_start_failures.v1` setting. No role starts at client altitude, whose jobs are an exploration a person starts and, from the `hub` delivery that carried AFK-14297's change at 10:47 UTC on 22 Dec 2026, a filed conversation's reader, which afk starts as a person files the conversation, and, from the `hub` delivery that carried AFK-14298's change at 10:47 UTC on 22 Dec 2026, a team's tidier, which the `team tidy` clock starts before a booked conversation, and, from the `hub` delivery that carried AFK-14300's change at 10:47 UTC on 22 Dec 2026, the writer of a request from a person's words. Sessions, Verify, research, evals and classifier calls all take it. A call made for a session uses that session's account, whatever its engine (AFK-7009): a rest verdict the account the session runs on, and the upstream judge the account the filing session runs on, else the pick for its next spawn (`ownCallAccount`). Research takes the account its parent session runs on, whatever the engine (`pickForSession(parentId)`, AFK-7049). One with none takes the pick at its product (`accountAtLevel`), a Kiro account as any other, one on a sign-in included, whose calls run behind the fence's sign-in route (AFK-8031). A live session runs on the account it was spawned on (`sessions.spawn_account_id`), and nothing picks for it while it lives; a revived one takes the pick at its revive. The session view's drift line (AFK-1133) is gone, since a pool's next account isn't known until that revive. From the `hub` delivery that carried AFK-11535's change at 00:16 UTC on 30 Nov 2026, a revive whose picked account runs another engine than its conversation came from starts afresh rather than resume it, since neither engine loads the other's conversation: `crossedEngine` (`start-failure.ts`) reads the handle's engine from its shape (Kiro's `sess_<uuid>`, Claude Code's bare uuid; any other shape resumes), and `startAfresh` (`fresh-start.ts`) spawns with no handle, says first to the session why and what to read again (`startedAfreshMessage`, a Do's opening with its `doFirstPrompt` line, ahead of whatever revived it), and records `started_afresh` `{ handle, kind, from, to }`, which the transcript draws as a line saying the conversation couldn't carry over. The old handle stays until the fresh process's `init` replaces it, so a spawn that fails leaves the session revivable. The pick prefers no engine.

**A todo pinned to an account runs its Do there, outside every pool** (AFK-7264, `todo-account.ts`). `todos.account_id` names it, null for the product's pool. A Do on the todo, and each revive of that Do, takes the pin's own pick (`pinnedPick`), never a pool's: the account as a pool of one, with no ceiling, so it is held at its own limits only. Its Verify, a role and an exploration never read the pin. Every start and revive asks what a pool member is asked (credential, provider stop, a paid account's budgets with the gateway's metered excess, the usage window or Kiro credits, the holder and the model), and two things more. First, the grant: the todo's client may run on the account, as `clientMayUse` says, or an Admin at All clients has placed it in a pool at that client or one of its products (`mayRunOn`). A Kiro seat is judged as any other account, on any client's product, its holder deciding whose work it runs (AFK-10261; until then it ran only the todos on afk's own product). Second, on a hub whose cell keeps one slot for the client, only the slot's account, since dispatching another would move every session of the client. Where any of these fails, the Do waits under that account's own line (`pinnedHeldLine`, as a pool of one says it, except a full window, which a pool says unnamed and a pin says as the usage-limit rest does, "waits on ⟨account⟩'s usage window, until ⟨reset⟩") and never falls back to the pool. `pickForSession`, `PoolHeld`, `todoAccountHold`, admission's `pinStop`, the ready sweep and Up next's `pinHeld` all read it so. `PATCH /api/todos/<id>/account` `{accountId}` sets it, or `null` gives the todo back to its pool. Only an Admin at All clients may call it, it refuses every token that isn't a person's (`notAPersonRefusal`), it refuses an account outside the grant, in the grant's words, and one the holder rule keeps from the todo's work, in that rule's words ("needs an account its owner may use: …", `holderAsk`, asked as each start asks it; AFK-10261), and it writes `setting_writes` (`todo.account`). No session tool takes an account. A session asks a person on a card naming the todo and the account, and the person sets it on the todo page. `GET` answers the pin by name and, to an Admin at All clients alone, the accounts to choose from (`pinnableAccounts`, less those the holder rule keeps from this todo's work). Since the `stg-hub` delivery that carried AFK-13307's change at 14:31 UTC on 10 Dec 2026 (a `hub` delivery carrying it changes nothing on the hub, which has no Proof session), Proof session on staging's board, which a proof's steps press as where their lease carries a session ref, also pins, names a Kiro model and sets the Tools row on a todo of a product it is Admin of, and `GET` shows it the accounts to choose from and, with `?models=1`, the seat's models there: the route manifest's `fixture` rule holds it to the todo's scope, the grant and holder rule hold as for a person, and each write's `setting_writes` value carries `pressedBy`, the leasing session's ref ([Reading afk's staging board](../checkout/reading-afks-staging-board.md)). The todo page's Runs on row (`RunsOnLine`) draws it. A live Do keeps the account it was spawned on until its next spawn.

**A todo pinned to a Kiro seat can also name the Kiro model its Do runs on** (AFK-8575, `todo-model.ts`), a narrow way to measure a model a replay hasn't judged. `todos.account_model` holds the ID as the seat's ListAvailableModels names it, Auto (`auto`) and models that aren't Claude's included. A whole todo's read carries it (`Todo.accountModel`) and a list row leaves it out. `PATCH /api/todos/<id>/account` `{model}` sets it and `{model: null}` clears it, held as the pin is (an Admin at All clients, a person's press alone, and on staging's board Proof session, as the paragraph above says), refused unless the pin is a Kiro seat, checked against the seat's list as it reads then (`readKiroListed`, 502 where the seat can't be read), and recorded in `setting_writes` as `todo.account_model`. A read of the seat waits at most `SEAT_READ_MS` (6 s) from the request's arrival, vault, credential and every page together, and past it answers 504 "Couldn't read ⟨seat⟩'s models in time" and writes nothing. The write lands only while the todo is still pinned to the seat it was checked against (`setTodoAccountModel` names the account), and the route answers 409 "This todo's account changed; choose the model again" where the pin moved meanwhile. Any write of the pin to another account, or to the pool, clears it. `GET` answers `model` and whether the pin is Kiro's to everyone, and `?models=1`, to an Admin at All clients alone (and Proof session, as above), the seat's whole list with `settings`, the Kiro ID the dials give the todo's Do now through the map. At spawn (`session-runner.ts`), a model named on a Kiro pin (`pinnedKiroModel`) replaces the dials' model: the pick asks no model of the account, `mapModel` is skipped, and the dials event records the ID, so a revive and an adopting server run it too, and the transcript's *session started · Kiro · auto* and Spend name it. A Verify is never a pinned Do, so it keeps its model. The Runs on row reads "⟨account⟩ · Auto" (any other model by its ID) and gives an Admin at All clients *Model…*, a menu read as it opens, under "Same as Settings (⟨the ID the dials give⟩)". The account's model map still takes Claude's models only, and Settings and the pickers take Claude's models and Kiro's Auto, which a dial runs as Kiro's own `auto` (AFK-9120, in [Providers: Kiro accounts](../providers/providers-the-floor-afks-accounts-at-a-glance-and-an-api-key/providers-kiro-accounts.md)).

**An account, or a todo, can move its sessions to afk's tools as a shell command** (AFK-7507, `tools-by-command.ts`). `accounts.tools_by_command`, off by default, moves every session that starts on the account, whatever its job. An Admin at All clients sets it with *Tools…* on the account's ⋯ menu, which opens the account dialog's tools mode (a `Segmented` of *As tools* or *As a shell command*), through `PATCH /api/accounts/<id>` `{toolsByCommand}`, a person's press alone (`notAPersonRefusal`) recorded in `account.update`. While it is on, the row shows the muted line "Sessions reach afk's tools as a shell command" to everyone reading the card. `todos.tools_by_command` moves only that todo's Dos, on any account, never its Verify. The todo page's Tools row (`ToolsLine`) reads *Same as the account* or *As a shell command*, with *Change…* for an Admin at All clients, through `PATCH /api/todos/<id>/tools`, held as the pin's route is and recorded as `todo.tools`. No session tool takes either. A session records the way at its first spawn and every revive keeps it, so either change reaches the next session started; what changes for a moved session is in [The runner: spawn, tools, adoption after a restart and the protocol](../sessions/lifecycle/the-runner/the-runner-spawn-tools-adoption-after-a-restart-and-the-protocol.md).

**On a hub, one pick per client while the client's cell holds one Claude slot for it** (`PoolWorld.perClient`). A cell whose agent reports `accountSlots: true` gives each account its own slot and routes each session's model calls by the account its token names (AFK-2758, [ADR 0072's amendment](../../adr/0072/amendments-of-23-28-oct-one-route-set-and-a-slot-per-claude-and-bedrock-account.md)). For its clients none of the rules below hold: each session is picked as off a hub, a product's own pool is in effect, and readings carry the spawn account. Elsewhere on a hub:
- A client's pick keeps the account its gateway slot was written from (`Written.account`, read by `gateway/slots.ts`) while that account is in the pool and has room. It re-picks by the rule only once that account is held or leaves the pool.
- When the pick moves, each sweep tick takes every idle live session of the client still on the old account and revives it on the new one; a busy one is taken at the first tick that finds it idle (`moveOffOldPicks`).
- A session's readings and ledger rows carry the slot's account, never its spawn's.
- A product's own pool is stored but not in effect, and the pool read says so.

The credential is read at
every spawn by `accountLaunch` (`account-token.ts`), through the only two
builders, `sessionLaunch()` (sessions) and `minimalLaunch()` (classifiers),
which first drop every provider variable the login shell carries, so no
spawn reads the Keychain login. A subscription gets
`CLAUDE_CODE_OAUTH_TOKEN`. An API key signs in through the `apiKeyHelper`
setting, a command printing the key from a mode-600 file in the session's
own `session-secrets/<id>/` (afk's own `secrets/account-helpers/<id>/` for a
classifier). Bedrock gets `CLAUDE_CODE_USE_BEDROCK` and `AWS_REGION`, with
`AWS_BEARER_TOKEN_BEDROCK` or, for IAM keys, the `awsCredentialExport`
setting running `runner/aws-session.mjs`, which mints an STS session. Every
paid provider gets `CLAUDE_CODE_PROMPT_CACHE_TTL=1h`, and a provider with IDs
of its own gets the `ANTHROPIC_DEFAULT_*_MODEL` pins from the model map. A
credential that cannot be read fails the spawn, naming the account, with no
fallback. A job's model is named in the provider's terms by `mapModel`; one
the account doesn't map fails the spawn, naming the account and the model.
Each spawn's first `init` is checked against what was asked: an API-key
session that reports any `apiKeySource` but `apiKeyHelper`, or any session
whose `permissionMode` isn't `bypassPermissions`, which every session asks for
(AFK-1008 in a cell, AFK-1010 everywhere), fails naming the account and model
before its turn makes a call. The model catalogue is memoised per account.
The pickers and alias resolution read the catalogue of the account the pick gives at All clients. From the `hub` delivery that carried AFK-12362's change at 16:07 UTC on 4 Dec 2026, the Models card at a client or product whose account isn't that one keeps the catalogue's aliases but describes each for the level's account (`describedFor` in `src/app/api/settings/models/route.ts`): "Runs as ⟨id⟩ on ⟨account⟩" where `providerModelId` maps it to another ID, else the description in that account's own memoised catalogue, else nothing beside the alias, so a fixture board's scripted words never reach a level that calls a model.

The accounts directory is pinned to the real home and deliberately ignores
`AFK_HOME`, because a token is a credential for this machine rather than
board state. A scratch dev server therefore runs on the real default token,
and an account added through one writes its token file into the real
`~/.afk/accounts/`.

`token_refused_at` is the signal that an account's credential was refused. It is set when a
session's turn dies to `authentication_failed` or `cloud_credential_error`,
and by a Check whose report says `refused`, which a Bedrock API key refused in
its Region counts as. It is cleared by a replaced credential, a later turn that
succeeds, or a Check that signs in.

`credential_unreadable_at` and `credential_unreadable_why` (AFK-1983,
Postgres 136) are the signal that a start couldn't read the account's own
credential: missing, unreadable or empty, as `readAccountSecret` throws a
`CredentialUnreadable` naming the account, recognised by its
`credentialUnreadable` field rather than by `instanceof`. The ready sweep reads
the credential of each account it is about to start work on, once a tick and
with no spawn (`credentialFault` in `credential-recheck.ts`), and stamps one
that can't be read before anything spawns on it, so such a fault costs no failed
start. `LiveSession.failStart` stamps one a start meets between ticks. Either
stamps once, keeping the first time and the error. OpenBao sealed or unreachable
throws something else, since it is the board's fault, so it never stamps. It is
cleared by a saved credential, a Check that signs in, or a turn that runs.

Both stamps take the account out of every pool's pick, since every start on it
would fail, and hold the work of any level whose whole pool is held. Each lists the account once in the Inbox, as an `alert` item keyed
`alert:credential:<account id>` and carrying `credential` beside `alert.body`,
so a tab still on the release before draws it as an alert while this release
draws its own pane. It is addressed to the Admins at All clients: "⟨account⟩'s Claude token can't be read" or
"Claude refused ⟨account⟩'s token", a Kiro account's credential named "Kiro key" or "Kiro sign-in" (AFK-8032), with the todos waiting (only work whose whole pool is held), the failed read's
error, and *Open Model accounts*, which lands on the account's own row (`#model-account-<id>`). Its From names the account with the provider's short name, "Kiro account" (`credentialTrail`). Its push is the Inbox's, once.
A Kiro sign-in's mark adds two whys (AFK-8032, `credentialStop`, said after an unreadable credential and before a refusal). `signedOut`, from `endedAt`: "⟨account⟩ needs ⟨holder⟩ to sign in again", addressed to the holder alone (`holder` in `owners.ts`, "For you · you hold ⟨account⟩", and from the `hub` delivery that carried AFK-13843's change at 19:41 UTC on 15 Dec 2026 "Waiting on you · you hold ⟨account⟩", with no Assign…; on a Mac, its one person). `renewal`, from `fault`: "⟨account⟩'s sign-in couldn't be renewed", to the Admins, its pane naming what Identity Center answered and asking nobody to sign in. An ended sign-in is never renewed again until its holder signs in afresh. Both Settings
cards say it in a line. From the `hub` delivery that carried AFK-15210's change at 00:18 UTC on 31 Dec 2026, a Bedrock account on IAM Roles Anywhere whose trade fails in a cell, where that cell's gateway holds no live hour for it, is a fifth why, `trade`, after a renewal's defect and before a refusal, held in that cell alone ([Bedrock through IAM Roles Anywhere](../bedrock-through-iam-roles-anywhere.md)). Its item has no `credential`, so an older tab draws its words: "The gateway in ⟨cell⟩ can't get AWS credentials for ⟨account⟩", to the Admins. Each tick, the ready sweep re-reads an unreadable
account's credential with no spawn, and clears the stamp once it reads. It
Checks a refused account on a backoff, 15 minutes doubling to an hour, and
clears the stamp once a Check signs in (`credential-recheck.ts`).

A paid account carries its money too (AFK-840, SQLite 148 / Postgres 52):
- `budget_daily_usd`, `budget_weekly_usd` and `budget_monthly_usd`, each null
  for none and always null on a subscription or a scripted account, which the
  write refuses (`isPaidProvider`, AFK-2047). They run over London's calendar
  day, week from Monday and month (`budget-periods.ts`), and are set by the
  user through `PATCH /api/accounts/<id>` `{budgets}`, the Budgets… dialog;
  no role writes them.
- `provider_stop_at` and `provider_stop_reason`, stamped when its provider
  refuses on money: a `billing_error`, a spend limit (the Console's usage
  limit, AWS's `DenyBedrockUsage`), or a 429 that names a quota
  (`moneyRefusal` in `api-retry.ts`). The stamp pushes once, from clear to
  set, and is cleared by a turn that succeeds or a Check that signs in.
  From the `hub` delivery that carried AFK-11829's change at 08:12 UTC on 30 Nov 2026, a reason whose
  words name when access comes back (Anthropic's `You will regain access on
  <YYYY-MM-DD> at <HH:MM> UTC`) lifts the stop by itself at that time:
  every reader asks `providerStopNow(stop, now)` in `provider-stop.ts`,
  which reads the time from the kept reason and answers null once it has
  passed, so the pick, the stop line, the release proof and Settings agree,
  and a refusal after that stamps over the lapsed stop by compare-and-set
  on its `provider_stop_at`, pushing once. A reason naming no time holds as
  before.
- `account_budget_pushes`, one row per account, period and period start a
  budget was reached in, which makes the budget's push once per crossing.

A subscription out of usage is stamped too (AFK-1230, Postgres 81):
`usage_limit_at`, when a turn first met its used-up window, and
`usage_limit_until`, the reset its readings name. While `until` is ahead
the pick passes the account over, and the Inbox lists it once, as a `limit`
item, but only where some pool holding it is wholly held: an account out of
usage in a pool with room needs no one. A Kiro seat is stamped from its
credits instead (AFK-6742): a reading at 100% stamps it until the month
resets, and a failed turn on it reads the credits at once and, at 100%,
rests its session as a used-up window does ("waits on ⟨account⟩'s credits,
until ⟨time⟩"). Kiro's own refusal does the same whatever the reading says
(AFK-8299): a turn whose `errors` say "reached your monthly usage limit"
(`kiroMonthUsedUp` in `api-retry.ts`; the refusal reaches afk as an ACP
error's words alone, with no code) stamps the seat until the reset its
newest `monthly_credits` reading names, an hour where it has none. A
reading with room lifts a credits stamp only on a seat with a cap, or one
whose cap has just gone, since a seat with no cap shows neither room nor
its absence; there a person's Check lifts it (`recordCreditsReading`'s
`byHand`, from `startAccountCheck`), after a raise in Kiro. Its Inbox item reads
"⟨account⟩'s credits are used up until ⟨time⟩", and lists it in no pool too,
since a seat in none runs only sessions sent to it alone. A stamp can carry a reason of its
own, `usage_limit_reason` (AFK-7095): a Kiro seat whose organization locks steering or
skills in Kiro's cloud config is stamped an hour ahead with the lock's line
(`noteCloudStop` in `session-accounts.ts`, `noteCloudLock` before AFK-10730). From the `hub` delivery that carried
AFK-10730's change at 22:24 UTC on 26 Nov 2026, so is one whose cloud config afk couldn't see (a failed pull with
nothing cached, a cache afk can't read, a pull that didn't settle), with a line naming
the account and the cause; before it such a stop named no account and held nothing. While it stands, the pick, the queued line and
the Inbox item say that line in place of the window's or credits' words, and no credits
reading lifts it. Since the `hub` delivery that carried AFK-10848's change at 01:12 UTC on 27 Nov 2026, Settings' pool
editor says it too: `/api/pools` serves a member's `passed.credits` only where the pick
sets it (no reason on the stamp), and a seat without it takes the Held pill and the
line, never *Out of credits*; before it the editor called such a seat out of credits. A window's or credits' stamp leaves the reason null. Its count is the sessions whose own
pool is wholly held; the ready sweep clears the stamp once it has passed, and a turn on
the account that succeeds clears it sooner. Since the pick gives a stamped
account no session, the turn that clears a subscription's stamp early is
usually the reading refresh's usage turn (`readUsage`, AFK-2755): where it
succeeds and every window its own reading names is under 100%, Anthropic
reset the window early, and `liftEarlyReset` (`early-reset.ts`, AFK-6299)
lifts a stamp with no reason and frees the sessions waiting on it
(`freeWindowMarks`): every mark on the account moves to now, and a Do's
window rest comes forward to now, so the next tick treats the window
as one whose reset has passed. A stored reading never lifts it, since single
readings stored against the wrong account have dipped and bounced back. Each session the window paused
carries `sessions.limited_until` and `limited_account_id`: the Inbox counts
them on the account's line and never lists them as stuck, and the sweep
lifts each mark as it revives or tells that session at the reset. A mark
holds only while the pick for its session's next spawn is the account it was
marked on, or while its whole pool is held (`markHolds` in `limit-marks.ts`,
AFK-2657, AFK-2754). A Kiro seat's credits stamp lifted before its reset, by
a Check or a capped seat's reading with room, frees its marks through
`freeWindowMarks` too (`recordCreditsReading`, AFK-8299); a subscription's
marks hold to their reset, or to the usage turn that finds the window reset
early (`liftEarlyReset`). So a session whose account met its limit is woken on the
next tick and revived on its pool's next account, and its mark leaves the
line then. One whose whole pool is held waits, and a Do's window rest is
brought forward to when the pool's first account comes back. A woken Do's
window rest is brought forward to that tick. A live, idle process still on
the old account is taken and revived on the new one (`offOldAccount`); with
the hub's per-client rule where it holds, the cases where a live session does not keep the
account it started on until it next ends.

`accountsAtLimit` in `limit-marks.ts` is each account's own stop: a
subscription's seven-day window full or its usage-limit stamp standing, a
paid account's budget for any period spent (until that period resets), its
provider's stop standing, its credential stamped unreadable or refused, or its sign-in ended or not renewed ("⟨account⟩ waits for ⟨holder⟩ to sign in again", "⟨account⟩'s sign-in couldn't be renewed: Identity Center answered ⟨code⟩", AFK-8032). A
level's work is held (no Do started, none revived, explorations still start)
only while every account in its pool is held (`PoolWorld.heldLine`,
AFK-2754), and, from the `hub` delivery that carried AFK-12491's change at 08:05 UTC on 2 Dec 2026, a Do's start or revive also while room kept holds it (above). A held todo is never tried, so it takes no failed
start and no backoff. An unreadable credential costs no failed start, being read
first. A refused one costs at most the starts of the tick that first met it, one
per free slot, since a refusal is known only once a turn is tried. The queued line
names why. A pool of one says its account's line, as `accountStopLine` words
it: "Northwind API's daily budget is spent · resets at 00:00", or "Northwind's
Claude token can't be read · paste one in Settings", a credential's line said
over any other stop. A pool of several says "⟨level⟩'s accounts are all out
of room · ⟨account⟩ back at 17:00", naming the one that comes back first
(`poolHeldLine`). Settings › Model
accounts shows each row's provider and a subscription's holder ("Held by
⟨name⟩"), adds an account (a provider, then only its fields), renames,
replaces the token or key, Checks and, on a hub, changes a subscription's
holder; each row says *In the pool of …* or *In the pools of …*, linking
each level whose own pool holds it.
**Check** (`account-check.ts`) boots a CLI on the account as a classifier is
booted, reads its catalogue, spends one short turn to prove the credential,
and reports each of afk's models (every job's, the CLI's default, the
classifiers') as mapped, served and with auto mode, calling out what would
stop a session. A stored account's Check answers at once (AFK-4711): the dialog POSTs `/api/accounts/<id>/check` with `background: true`, which starts the check in the server's memory (`account-checks.ts`, on a hub's leader, which the door alone reaches) or joins the one under way, and the dialog reads it back from `GET` on the same route until it ends: once as it starts watching, then on each nudge and the poll's cadence, since a check that ended before the dialog subscribed sent its nudge to nobody (AFK-7875). So a reload or a second tab shows the same check. An ended check is kept ten minutes, and a restart loses only one under way. A POST without the flag waits for the report, as a page from before did; a draft's Check on Add still waits (`POST /api/accounts/check`). Check on a Kiro account takes no turn and boots no CLI: afk's server asks the management API that Kiro runs (`kiro-management.ts`; *Providers*). On a stored account that maps models (Bedrock, Agent Platform, Foundry, Kiro), Check's Models table is the map's editor (AFK-6878). Its inputs start from the stored map, and Save map writes it through `PATCH /api/accounts/<id>` `{modelMap}`, on Kiro with the alias rows a person pinned or set following again (`pinned`, `followed`, AFK-7346), and then Checks again. A Check that moved a Kiro alias up to the seat's newest answers with the map as stored, which the inputs take under any unsaved edit (*Providers*). Until then the rows read the stored map, under a line saying the edits aren't saved, and Close drops them. The settings-write record (`account.update`) names the map before and after. An account is removed, never deleted (AFK-8556): `PATCH /api/accounts/<id>` `{remove: true}`, a person's press for an Admin at All clients, stamps `accounts.removed_at` and keeps the row, since the pools' past, the meter, the spend ledger, pinned todos and the sessions that ran on it name it by id. It is refused, naming each use, while a pool holds the account, an open todo is pinned to it, a share of 1 or more grants it to a client or a session not yet ended was spawned on it (`accountUses`; `markAccountRemoved` checks the same in its own statement). Settings' list carries those uses on each row (`uses`, from `withUses` in `account-removal.ts`), and the ⋯ menu offers *Remove…* or names them. `listAccounts` leaves a removed account out unless `{ removed: true }` asks, as Spend, Overview's spend and the ledger's pricing do, so it leaves Settings, every pool's Add an account menu, Runs on and the Shares card, and `setPool`, Check, holder, sign-in and share writes refuse it. Its credential goes with it (`clearRemovedCredential`): each gateway slot recorded for it is written empty and forgotten, so the orders name it no more and a `gateway/` mount that keeps one version (AFK-2974) keeps none of the key; a Kiro sign-in is dropped (`dropAccountSignIn`); its helper files beside afk's secrets are deleted; and `discardToken` deletes the secret's OpenBao metadata, every version with it, or its token file, the seeded default's only on the real board, since that file is pinned to the real home whatever the store (`DEFAULT_ACCOUNT_TOKEN_PATH`). The record is `account.remove`, with who and when. A removal can't be undone. Each level's Settings edits its pool with one component
(`PoolCard.tsx`, AFK-2757): All clients' *Default pool*, and a client's or
a product's *Model accounts*, which offers *Same as ⟨the level above⟩*
first and *A pool of its own* second, the second starting from a copy of the
pool it used. Its members are in the rule's order, each with its week rounded
down (`figureBeside`), five-hour window, Stop at (1–100) and Remove, never on
an own pool's last member. Each edit writes the pool whole through `PUT
/api/pools`. Spend at a level lists the pool's accounts and any other with the
scope's spend in the last week, opening on the pick.
