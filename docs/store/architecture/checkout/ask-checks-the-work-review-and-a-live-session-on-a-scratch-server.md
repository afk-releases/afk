<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Ask checks, the work review and a live session on a scratch server" (85361240-e711-444e-bd33-b4d560b257eb); change it there. -->

# Ask checks, the work review and a live session on a scratch server

## Filing and checking asks on a scratch server

afk runs no Key Vault check (AFK-4533), so a `credential` check is the one to watch an ask lift itself by (below). The ask-check sweep ticks at boot and then every five minutes, so file the ask after boot and wait for the next tick. Asks have no HTTP route; `await openStore(<db>).fileHold({...})` from a `tsx` script in the worktree files one with its need edge, as `file_ask` does (pass `working` to give it a wall). To drive the ops manager's own tools without a session, a `.mts` script (tsx refuses top-level await in a `.ts`) can call `opsManagerTools(productId, createSession("product", productId, "Probe", "ops_manager").id)` from `@/lib/db` with `HARNESS_DB` pointed at your scratch database. End such a script with `process.exit(0)`: importing `@/lib/db` and the tools starts timers that keep the process alive, so without the exit it never returns and anything piped through `tail` shows nothing (AFK-616 lost two minutes to it). **Handing an ask back wakes a real ops manager** (AFK-464): on a product with the ops manager on and no sitting, `POST /api/todos/<ref>/hand-back` sends an *Ask handed back* wake, which spawns a real session in the scratch product's workspace. `GET /api/sessions` finds it; end it with `POST /api/sessions/<id>/end` once you have seen it read the reason.

**Closing a *No machine access* ask done wakes no one** since AFK-682 took the invite machinery away: it only lifts the hold, and the ready sweep starts the work it held. The fixture board's ask (`Create the fixture provider's API key`) is one to close: `PATCH /api/todos/<ref>` `{"state":"closed","outcome":"done"}`. Since AFK-684 that PATCH runs the ask's fixed check first and answers 409 with `ask: { outcome, message }` where it does not pass. The fixture ask is filed as steps with no check, so it closes on Done. It is filed as steps on purpose: the ask-check sweep wakes a product's real ops manager at boot while any open ask still owes its steps, and a seeded board's server boots often (AFK-684's live check saw that wake give a pre-steps fixture ask a credential check and a paste slot within a minute). Seed an ask without `steps` only to watch that wake.

**Driving an ask's Done and paste step on a seeded server of your own** (AFK-684). File asks with the ops manager's own tools from a `.mts` script against its board, as above (`opsManagerTools(...).find(t => t.name === "file_ask").run({...})`, with `steps`, a `credential` check and a paste slot as the tool takes them). A `credential` check is the one to use for "before and after the secret exists": `POST /api/products/<id>/credentials` puts the variable on the card, and Done then closes the ask. An ask seeded with a stored `key_vault_secret` check (`fileHold` with that `check`, since `file_ask` refuses one) is a check that cannot run, which is the cheap way to see *Close anyway*. Saving on a paste step, like adding a credential, writes the key for each job to the server's OpenBao where its home has an `openbao.json` (`AFK_OPENBAO`), under `working/dev-<port>/…`, and to a file otherwise: `DELETE` each credential afterwards. **A reseed clears those copies** (AFK-946): as `seed-tier.mts` drops the board it deletes everything under `working/dev-<port>/` with the server's own token, and logs `cleared N credential copies` (counts only). It then does the same under `delivery/dev-<port>/clients/`, where the ops manager's tools (`store_delivery_secret`, `signing_identity` with `home: "delivery"`) keep their copies (AFK-1012), on a line of its own. Where OpenBao's policy refuses that delete, the reseed logs `✗ … delivery/dev-<port>/clients/ … refused (403), as OpenBao's policy predates the tier's delete there` and seeds anyway. It clears only from the `openbao.json` in its own `AFK_HOME` and only scope `dev-<AFK_TIER_PORT>` (`clearWorkingScope` and `clearDeliveryScope` refuse any other before a request), so a seed or a test never reaches another board's scope, and nothing reaches `board`. If OpenBao is down at a reseed, it says `✗` and seeds anyway; the next reseed clears the whole scope. A plain restart keeps the board and touches nothing in OpenBao. To remove one credential's copies without a reseed, `DELETE` it on its card. **A reseed keeps the board's Claude accounts** (AFK-1054). Before the wipe, `seed-tier.mts` reads every account row but the default, and after the seed it writes them back with the same ids, names, providers, settings, model maps, budgets, refused stamps and token paths. It logs `kept N Claude accounts added on the board it dropped`, never opens a key file, and makes none of them the default. A client that named one starts on the default, since clients are reseeded, and a holder the seed's people don't include is dropped. A probed ask (a `credential` check with `probe`, AFK-920) calls the real provider: a bogus key typed into the pane shows a refusal, and a real key goes to `POST /api/todos/<ref>/paste` from a script that reads the session's credential file, never typed into the browser, where the transcript would hold it. An AWS probe on a Region that doesn't exist (`xx-fake-1`) is the cheap way to see a probe that cannot run. Work an ask held starts only once the ops manager's readiness check has stamped it (the fixture holds a sitting); the live ops manager does that by itself within a minute, and the Do it starts spends tokens, so end it once you have seen it.

*Do it now* went with AFK-684: the user follows an ask's steps in their own browser, so nothing wakes the ops manager to act beside them.

## Seeding finished work revives a real session

Your dev server also runs the work review sweep (`instrumentation.ts` →
`work-review-sweep.ts`, AFK-289, AFK-305). Unlike the ready sweep there is **no
cap holding it**: seed two closed todos carrying the `creator_session_id` of a
product- or client-altitude session with a `cli_session_id`, and the next tick
revives that session with the review message and spends real tokens. It ticks
once at boot, so a restart is enough — you do not have to wait five minutes.

Two todos, or one where the session has a plan (AFK-1319): a session is offered
once every todo it filed is closed, whatever epics they sit in. A todo whose
filer is a todo-altitude session draws nothing at all.

Two ways to stay clear of it. A seeded session row with `cli_session_id` null
cannot be revived, so the sweep stamps the session, logs
`finished with no origin to review it` and wakes nothing — which is what you
want for looking at the sweep's own behaviour. If you do want the real thing,
`POST /api/sessions/<id>/end` the moment you have seen what you needed; the
`work_reviews` row is written before the wake, so it will not fire twice.

That is how AFK-305 was verified: a real session started on a scratch product,
ended, given two closed todos in no epic, and revived by the sweep on the next
boot — it re-read both bodies, found no plan document (the message says where
one would be), gave its verdict and corrected the plan.

## A live session to look at

A seeded transcript is not enough to render one. The stream route emits `detached` when no process is attached, and the panel treats a detached session as history — so a pending permission or question card will not appear. (Since AFK-758 a resumable session's stream stays open after `detached` and says `attached` when a revive or an adoption brings a process, so the panel follows it without a reload.) If you need one, start a real session against your own dev server:

```bash
curl -s -X POST localhost:2393/api/products -H 'content-type: application/json' \
  -d '{"name":"scratch","ask":"…"}'
curl -s -X POST localhost:2393/api/explorations \
  -H 'content-type: application/json' \
  -d '{"altitude":"product","attachId":"<id>","prompt":"…"}'
```

(`/api/products/<id>/sessions` is gone; posting there falls through to the app's HTML.)

**A session whose rest gets no verdict** — the rest classifier short-circuits to null under `process.env.VITEST`, so a scratch server started with `VITEST=1` gives every session the "classification failed" rest without stubbing anything (AFK-391 verified the demo sweep's quiet-assembly path this way). Its only other effects are the two other classifiers that return early under the same check (question kind, todo kind).

Then `POST /api/sessions/<id>/end` when you are done, and remember the scaffolded directory outlives your worktree.

**An ended exploration revived by its stored card** (AFK-758's live check). A test prompt rarely earns the rest verdict that ends an exploration by itself, and it has no `end_session` tool. `POST …/end` ends it, but as `by: "you"`, which `deliverOriginAnswers` refuses to revive and which withdraws its open stored cards. So on a server of your own, end it, then rewrite that `session_ended` event's payload to `{"by":"rest"}` and insert a `deferred_questions` row (`id, product_id, session_id, question, header, options` with `options` a JSON array of `{label, description}`). `POST /api/questions/<id>/answer` `{"labels":["…"]}` (the Inbox's call) or the card in the panel then revives it the real way. With the server stopped where its store is PGlite, a `tsx` script in your clone reads and writes the store.

**A real exploration storing a card, with no seeding** (AFK-761's live check). `POST /api/explorations` marks the user present for its first turn, so a question asked then stays a live card. Have the prompt run `sleep 30` in Bash with `run_in_background`, end its turn, and call `ask_questions` (marked `for_user`) when the task's completion wakes it: that turn is one nobody started, so the batch is stored. A Do needs nothing of the kind, since Start's turn is the platform's. Everything is readable over HTTP: `GET /api/sessions/<id>/stored-questions` for the cards, and `curl --max-time 6 …/api/sessions/<id>/stream` for the events (count `"type":"sitting_answered"` to see how many times an asker was told).

**A real ops-manager session** (AFK-498's live check). Turn the role on with `PATCH /api/products/<id>/roles` `{"role":"ops_manager","on":true}`. Seed its accepted policy straight into the database:

```sql
insert into documents (id, product_id, title, content, role_job, accepted_at)
values (…, '<id>', 'Ops policy', '…', 'ops_manager', '<iso now>')
```

`POST /api/products/<id>/pass-schedule` `{"pass": "operations"}` (Run now on its page) then wakes the ops manager with a real session id; the Derive trust route that once did this went with auto-mode entries (AFK-1010). `POST /api/sessions/<id>/message` `{"text": …}` tells it what to do next. A card it raises shows up as a `permission_request` row in `session_events` (columns `seq, session_id, type, payload, created_at`). `POST /api/sessions/<id>/permission` `{"requestId": …, "allow": true}` answers it as the user would. A Do comes from `POST /api/products/<id>/todos` and then `POST /api/todos/<todo-id>/sessions` `{"mode":"do"}`.

**A real product manager** cannot be started through `/api/explorations`, which refuses that job ("starts from a sitting"). Turn the role on, then `POST /api/products/<id>/sittings` to open a sitting (this also ensures an open deck), and `POST /api/products/<id>/sittings/message` `{"text": …}`, which wakes one attended. AFK-528 verified the routed-question path this way. A scripted todo body ("skip the skill; ask the ops manager, kind ops, for consent to …; then ask, kind product, …") drives a real Do through it without grilling. Since AFK-687 neither of that Do's questions nor any Ops policy amendment goes on a deck: each waits in the Inbox, answered with `POST /api/questions/<id>/answer` or `POST /api/products/<id>/amendments/<amendmentId>`. Only a pass's, the tech lead's, the UX manager's or the product manager's question is a slide. One trap for those: answering a deck's last open slide holds the deck, so a question filed after that waits for the next deck, and `POST …/sittings` again opens one and hands it.

To *look* at that session, open `/sessions/<id>`: every session, a Do, an exploration or a role's, has a page of its own there (AFK-831), with its transcript, composer and details pane and the sidebar scoped to its owner. `/sessions` alone is a 404 (AFK-148). `GET /api/sessions` hands you each row's `href`: a Do's is `/sessions/<id>`; an exploration's is Explorations at its owner's scope with `?session=<id>` (AFK-323, AFK-829); a role's is its role's page (`/p/<product-slug>/<manager>?session=<id>`, AFK-701, AFK-832). On a dev server the first load of the route reads *Loading transcript…*, with *Loading…* where the composer goes, for a few seconds while it compiles, since nothing in the panel claims a status before the stream's first frame (AFK-9115); wait before you judge it.

The real board makes a poor place to look at the Explorations screen for a second reason: every session a dev server did not start reads `ended`, so the screen opens on its Ended half. A scratch product with a session you started is the only way to see the working and needs-you rows.

The screen wants more than one place to be worth looking at, since what AFK-323 added is the band that says where each row belongs and the picker that asks. Two clients and three or four products is enough; `POST /api/clients` and `POST /api/products` make them, and the archived case — hidden from the list, still opened by `?session=` — needs one product `PATCH`ed to `{"status":"archived"}` with a session already on it.

The ended states are the opposite: every row your dev server did not start reads `ended`, so you can seed them straight into your own database with no CLI at all: `INSERT INTO sessions (id, altitude, attach_id, title, status, created_at)` a `product` row, then insert `todos` rows carrying `creator_session_id` (with `ref`, `rank` and `creator = 'agent'`).

To look at Activity, seed `todos` rows with `on_activity_at` set; a closed one needs `outcome` and `closed_at`, and sits in Done until six hours after `closed_at`. Its Done card reads `done 2h ago` from `closed_at` (AFK-236), and holds until the product's reference index has settled, a few seconds after the first poll.
