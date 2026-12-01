<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0100 A level runs on a pool of Claude accounts, picked at each spawn" (fdeb2bc7-2155-4328-adb3-a80ddb3c0b77); change it there. -->

# 0100 A level runs on a pool of Claude accounts, picked at each spawn

AFK-2754, epic AFK-2753, drawn by AFK-2691 in Plan: Claude account pools.

## Context

A client named one Claude account (`clients.account_id`), and everything else ran on the one default (`accounts.is_default`). A person with several subscriptions moved clients between them by hand as each ran out, and on 25 Oct 2026 a move went to an account whose reading was two days old (AFK-2692). Whatever is left of a subscription's week at its reset is lost.

## Decision

**Every level has a pool.** All clients, each client and each product may have a pool of accounts of its own (`account_pool_members`: neither id for All clients, `client_id` for a client, `product_id` for a product). A level with no pool of its own uses the pool of the level above it. All clients' pool always holds at least one account. Each member carries a ceiling, `stop_at`, a whole percentage of a subscription's week, null for none (100, or a paid account, whose budgets stop it). The same account can be in many pools, with a ceiling in each.

**The pick runs at a spawn or a revive, and nowhere else** (`account-pick.ts`, `pool-read.ts`, `session-pick.ts`). For one spawn at a level:
1. the candidates are the level's pool;
2. a held account drops out: its credential unreadable or refused, its provider's stop, a paid account's spent budget, a subscription's usage-limit stamp or a full week, a subscription that can't serve the work's owner (AFK-1053), or one that doesn't map the session's model;
3. a session revived within an hour of its last turn's end (its newest `result`) stays on the account it last ran on, where that still has room; from the `hub` delivery that carried AFK-12431's change at 09:06 UTC on 1 Dec 2026, within an hour of its last model call (its newest `assistant` message or `result`), so a runner lost mid-turn keeps the account too;
4. subscriptions with room come first, room being the raw week reading under the ceiling: soonest week reset first, then lowest week, then name. A week already reset reads 0% of the week rolled on from it; a subscription never read comes after every one with a known reset;
5. then paid accounts with room in every budget, least spent today first;
6. otherwise the whole pool is held: no account, and the earliest time one comes back.

A live session runs on the account it was spawned on (`sessions.spawn_account_id`), and nothing picks for it while it lives. A session that meets its account's limit is woken on the next tick and revived on the pool's next account (AFK-2657's `markHolds` and `offOldAccount`, reading the pick).

**Work waits only on a wholly held pool.** Admission, the queued card's reason, the Held pill, Overview's Ready line and *Worth a look*, the Inbox's out-of-usage item and credential count, and the budget-spent push all say so of the pool. A pool of one says its account's own line, as before; a pool of several says "⟨level⟩'s accounts are all out of room · ⟨account⟩ back at ⟨time⟩".

**One read of every pool.** `readPools` reads every level's members with their accounts, newest weeks and paid members' budgets in statements that don't grow with clients, products or pools, and resolves each level in memory. Admission, `/api/status`, `/api/cells` and `/api/overview` share it per request or sweep tick (AFK-2128's finding). From the `hub` delivery that carried AFK-12487's change at 03:04 UTC on 1 Dec 2026, each member also carries its five-hour window (`fiveHour`), read in one more backward seek per account and kept only where the account's newest five-hour reading was read inside the five hours it names and those haven't reset (`fiveHourNow`); nothing in the pick reads it yet.

**On a hub, one pick per client, until AFK-2758.** A cell's gateway holds one Claude slot per client, so every session of a client goes out on one account. A client's pick keeps the slot's account (`Written.account`) while it is in the pool and has room, and re-picks by the rule only once it is held or leaves the pool. When it moves, every live session of the client still on the old account is taken and revived on the new one (`moveOffOldPicks`, each sweep tick): an idle one at once, a busy one at the first tick that finds it idle. A session's readings and ledger rows carry the slot's account, never its spawn's. A product's own pool is stored on a hub but not in effect (`inEffect: false`). *Amended 27 Oct 2026 by AFK-2758:* the rule holds per client only while its cell's gateway holds one slot for it (`PoolWorld.perClient`). A cell whose agent reports `accountSlots: true` gives each account a slot of its own and routes each session by the account its token names ([ADR 0072's amendment](0072/amendments-of-23-28-oct-one-route-set-and-a-slot-per-claude-and-bedrock-account.md)), so for its clients each session is picked as off a hub, a product's own pool is in effect, and readings carry the spawn account.

**Today's model moved across, and its columns retire under the contract rule.** The pools' migration made All clients' pool the default account and gave each client with an account a pool of that one account. Nothing reads `is_default` or `clients.account_id` from then on; the two writes today's screens make (the client's account patch and Make default) write a one-account pool and the retired column beside it, in one transaction, so a board rolled back to the release before reads the same. AFK-2757 retires both writes with their screens and drops the columns with a `-- contracts:` mark. The session view's "Running on X; its next start uses Y" (AFK-1133) went: a pool's next account is the pick's at the revive, so nothing true can be said ahead of it.

## Consequences

- `accountForClient`, `accountForProduct` and `accountForSession` are gone from the store. A spawn asks `accountForSession` in `session-pick.ts`, which throws `PoolHeld` where the pool is wholly held; a reader that shows one account for a level asks `leadAccountAt`; a backfill with no spawn on record asks the store's `accountOfSessionRecord`.
- `GET /api/pools?scope=` answers a level's pool as it runs, and `PUT` sets it whole or gives it up; AFK-2757's pool editor builds on it.
- The tiers get no pool of their own (decision 3 of the plan): they run on All clients' pool as the seed writes it.
- AFK-2755 keeps pooled readings fresh; until then the pick uses the newest reading it has.
