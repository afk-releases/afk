<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Proving on a pinned copy: promotion, unseeded states, the lander and timings" (32e08ced-5827-4a39-adcf-0b92d360456b); change it there. -->

# Proving on a pinned copy: promotion, unseeded states, the lander and timings

## Driving afk's promotion on a copy's chain (AFK-9775)

afk's promotion (`promote-sweep.ts`, every 5 minutes) acts only on a target whose `deliver:` line names `afk` in the accepted Ops policy. On a copy of afk 4cda6f1 or later (AFK-11137), the same tick also makes the call of a Delivery item a person accepted, on any target's line, once its evaluation reads met (`spendAcceptedItems` in `delivery/accepted-items.ts`), and it compares the line with the policy as it stood when the item was stored (`contentAt`), so a psql rewrite of that line, which writes no version, leaves the item uncalled. It reads the lines through `opsPolicyReadings` in `store/docs.ts`, which keeps each policy's parse until the document's `updated_at` moves. A store write always moves it; a psql `update documents set content = …` doesn't, and nothing else does it for you. So after a Do rewrote Fixture chain's lines to `by afk, …` with psql, the server kept reading the seeded `by do, ops_manager` and evaluated nothing for 15 minutes. Meanwhile a scripted Do's `deliver` worked, since it reads the policy's text afresh. The `pg_notify` alone doesn't help: it empties the cached read, and the kept parse is still taken while `updated_at` stands. So when you rewrite a policy's text with psql, set `updated_at = now()` in the same statement as `content` and `accepted_at`.

AFK-9775's Do drove it on a copy at 29f9b8b on 24 Nov 2026 with psql in `pod/afk-integration-pg-0`, under `set search_path=fixture`:
- **The writes.** It rewrote both lines (`deliver: stg by afk, do, ops_manager, ask-data` and `deliver: prd by afk, do, ops_manager, ask-data`) and emptied the prd step's gates in `delivery_chains`. It gave both targets places (`rung` staging and production), set the Do's seeded prd evaluation `superseded`, deleted the product's `deferred_questions`, then sent the `pg_notify`. That left stg delivered at the seed's commit, and prd due at it.
- **What it saw.** With `updated_at` left alone, nothing happened over two ticks (10 minutes). Once only `updated_at = now()` was written, afk evaluated prd at the next tick, under 4 minutes later, and delivered it as job `afk_promotion`, judged on that line.

## Fixture's Architecture views (AFK-3548)

Fixture's architect is on, with an accepted Architecture of three views, so `/p/fixture/architect` draws them. Two Architecture changes wait on a person: *Move the kitchen worker onto the order queue's stream* is an Inbox item of its own, and *Add a menu service to Fixture's Architecture* is carried by the proposal *Split the menus out of the Order API*, so it is answered in the proposal's pane and has no Inbox item. The seeded board's clocks start no architect session, so the Architecture's weekly check reads it as drifted from the fixture repo's shape, which its evidence doesn't match. Accepting or rejecting either change spends that seed's fixture, and any wake it makes is only logged (`tierWakeQuiet`).

## Showing a state the seeded board doesn't hold (AFK-2759)

A screen's state the seed never makes, such as a level week on Metrics, can be shown by a copy's own build without writing to its board. Rewrite the read in your browser only. From `browser_run_code_unsafe`, `page.addInitScript` wraps `window.fetch` and edits the JSON of the one URL (`useDetail` reads with a plain `fetch`), then `page.reload()`. Two traps:
- `page.goto` to the URL you are already on, differing only in its `#hash`, is a same-document navigation. Nothing reloads, so neither an init script nor a `page.route` sees a request. Use `reload()`.
- Set a flag in the wrapper (`window.__patched = true`) and read it back, so a run the patch never reached isn't taken for the real data.

Say in the closing body that the figures were rewritten in the browser, and attach the screenshot.

**The Inbox lists nothing for the copy's driver.** `/api/inbox` sends a viewer who is no person no items (`inboxOf` in `src/app/api/inbox/route.ts`), and the driver signs in as none, so a copy's Inbox is empty whatever the seed holds. Draw an item by rewriting that read in the browser, as above, with an item the seed holds. A changed journey's pane reads `/api/products/<id>/journeys/<ref>`, as the journey's page does, and the driver reads that. A server of your own in Mac mode draws the whole Inbox, since its one person sees every item ([Cloning and running a checkout of your own](cloning-and-running-a-checkout-of-your-own.md)).

A state made on the copy itself, such as a row written with psql, needs a command run inside one of its pods. Since the `hub` delivery at 14:25 UTC on 17 Nov 2026, which carries AFK-4977, `run_in_copy` runs one there, with your pod holding no kubeconfig for it: name the copy, a workload (`pod/<name>` for a pod no Deployment or StatefulSet owns) and an argv, and read the call by its id. A copy of afk runs in a virtual cluster, and the command goes through that cluster's own API, so name a workload as it is inside it, such as `pod/afk-integration-pg-0`, never the synced name the host namespace lists (`afk-integration-pg-0-x-<namespace>-…`). kubectl prints `Defaulted container "postgres" out of: …` ahead of the output where the pod has more than one container and none is named. Verification standard 1.2 says which acts the copy takes this way.

A value the copy reads at runtime that only you hold, such as a third party's test-mode key from a credential file your job holds or the signing secret of a `stripe listen` you run, goes in with `put_in_copy` (AFK-7610), once the product's main declares the Secret and its keys under `copy_secrets` in `.afk/environment.yaml`. Write a value you make to a mode-600 file in `$AFK_SCRATCH` (`stripe listen --print-secret > "$AFK_SCRATCH/whsec"`), never to your output, and name the file: your runner carries it beside the call, and nothing of it reaches your transcript. The call waits until the workloads `copy_secrets` names have restarted with the values.

## A person-only refusal can't be proved on a dev server

On a dev server a request from loopback counts as the machine's one person before any bearer token is read (`sign-in.ts`). So a curl with a made-up or session token to a person-only route there is not refused: it presses the route as the person. Prove that such a route refuses a session in the suite (at the route and at the gate), or on a hub or a copy, where the token is actually read.

## Driving a hub's sign-in (AFK-1036)

Moved to [Driving a hub's sign-in on a server of your own](driving-a-hubs-sign-in-on-a-server-of-your-own.md).

## Proving a lander change

A dev server's lander lands nothing (`NO_CHECK_PLACE`, AFK-2282), and nor does a script of your own against a scratch store, since `requestLanding` finds no check place there. A change to the lander is proved in the suite, on the world `lander-testing.ts` builds, and end to end on a pinned copy of the branch, where a scripted exploration lands Fixture ([Scripted sessions on a pinned copy of afk](scripted-sessions-on-a-pinned-copy-of-afk.md)).

## A cold boot with git as the App in its first tick (AFK-14248)

A copy runs no git as the App until a Do gives it a world, so a proof of `gitAsApp` at a boot needs four acts, each through `run_in_copy`, taken on AFK-14248's copy on 16 Dec 2026:
1. Write `github-stub.json` into the hub container's `$AFK_HOME` (`/data/afk`), naming an installation whose `repos` are bare repo names (`["storefront"]`), never `owner/repo`: an installation's repos are names, and the move below writes each into the land use's scope after the owner, so `acme/storefront` became `acme/acme/storefront` and the repo routed as its own remote.
2. Point a fixture repo at GitHub with psql in `pod/afk-integration-pg-0` (`PGOPTIONS='-c search_path=fixture' psql -U afk -d afk_fixture`): `product_repos.remote_url` to `https://github.com/<owner>/<repo>.git`, the row keeping `auto_push` and `lander`.
3. Give that repo a bare under `/data/afk/git/<product slug>/<repo>.git` with one commit, where the seed made none, so the lander sweep restores its checkout and reads its record.
4. Restart the server with `kill 1` in the `afk` container. The git of record clock's first tick moves the installation into a connection of the client whose product names the repo, with a land use; the lander sweep's first tick, 60 s after boot, restores the checkout and reads the record through `gitAsApp`, which makes `/data/secrets/git-as-app` and the stand-in's bare under `/data/afk/github-stub/`. The boot's 120 s `stall-profile` line then covers that call.

A bare repo and a mirror in the first tick need less (AFK-14252's copy, 16 Dec 2026). The seed leaves bares under `/data/afk/git/` for Fixture's repos, and the lander sweep's first tick, 60 s after boot, runs `prepareBare` on each: remove a bare's `hooks/pre-receive` and `hooks/post-receive` before `kill 1`, and their new mtimes show the tick reached it. Fixture API's code connection names the key `none:seed`, which nothing reads, so its mirror sweep fails before any fetch: write a JSON file such as `{"app":"afk-reader"}` at mode 600 under `/data/afk/`, set that connection's `connections.credential_ref` to its path with psql, and remove `/data/afk/git/fixture-api/` before `kill 1`. The mirror sweep's first tick, about 2 s after boot, then makes the mirror's bare and state and fails at the fetch (`transport 'stub' not allowed`), every file call of `fetchMirror` made on the way.

A boot on a copy holds the thread about 1 s compiling modules (`wrapSafe`, `io 0ms`) before it serves, at main as on a branch, so the window's worst hold is that one; read its longest gap and the stall lines after it.

## Timing a read against main

To compare a read's latency with main's at the real board's size, seed two boards on a Postgres of your own in a Do's pod, one for main's code and one for the branch's, from the same world ([Cloning and running a checkout of your own](cloning-and-running-a-checkout-of-your-own.md), *A Postgres of your own*). PGlite won't do for this: it runs every statement on the server's one thread, so reads fired together in a burst all finish at the same moment. On PGlite, AFK-2270 measured all eight routes of a pane's burst ending at 206 ms. The Released step, at about 7 ms alone, read as slow as the whole burst. On Postgres the same routes finished apart, at 22 to 115 ms.
