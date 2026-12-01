<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Production builds and the store a scratch server opens" (f093d35f-d08f-49e4-bad5-37ca0ce2c869); change it there. -->

# Production builds and the store a scratch server opens

## Why nothing runs `next dev`

Under `next dev` a shared server hung at `○ Compiling proxy ...` on a stale Turbopack cache (AFK-800, AFK-880), and once that cache was turned off, Turbopack's native heap ran away instead (AFK-1234): it is filed under IOAccelerator by `vmmap`, so Node's heap limit can't cap it. A production server has no Turbopack, compiles nothing at request time, and held 0.3–0.4 GB through a 30-minute sweep of every page and the board's API routes (AFK-1235). So a scratch server serves a build (`scripts/serve.sh`). A shared checkout may still hold an old `.next/dev` from before; nothing reads it, and deleting it is safe.

## `HARNESS_DB` is not inherited — and that is a safety property

A session's environment comes from your login shell (`shell-env.ts`), not from the server's, so `HARNESS_DB` is **not** passed down. A server you start in a clone therefore resolves `serve.sh`'s default, `pglite:$AFK_HOME/board`, or, run another way, `src/lib/store/bound/connection.ts`'s, a store in memory: either **starts empty**. If you need products or todos to test against, create them.

This is deliberate, and it is what stands between a session and the real board. Only two things open the real board: the hub's server, whose chart gives it `HARNESS_DB`, and anything you point there yourself. Before the switch to the hub on 30 Oct 2026, that server was the M5's, told so by the launchd plist `scripts/install-launchd.sh` wrote; the script went in AFK-2282.

**One variable does go the other way, and it obeys the same property** (AFK-320). `sessionEnv()` gives every session it spawns `AFK_URL` — the origin that afk is itself listening on, read from Next's own `__NEXT_PRIVATE_ORIGIN` and falling back to the port it bound — plus `AFK_SESSION_ID`; terminal-drawer shells get the origin and no session. It is how a script can report back to afk when the harness MCP server (in-process, no tool call available to a script) cannot be reached: `npm run eval` posts what a run cost there. Your worktree's dev server hands out *its own* origin, so an eval started by a session it spawned writes into that server's store and never into the real board — the safety is by construction, not by remembering. An afk that does not know where it is listening hands on nothing, and the wrapper says the run was not recorded.

**Your own session's shell may already carry an `AFK_URL`** — a session spawned by the real platform is itself told the real instance's origin (`http://127.0.0.1:2350` on the M5), and `afkOrigin()` checks that env var *before* `__NEXT_PRIVATE_ORIGIN`/`PORT`, so a scratch dev server started from such a shell hands its own children the **real** origin rather than its own, even with `AFK_HOME`/`HARNESS_DB` correctly scoped. `[afk] afk-url: sessions are told AFK_URL=…` in the dev server's log names the source; if it says `(from AFK_URL)` rather than `(from __NEXT_PRIVATE_ORIGIN)`/`(from PORT)`, `unset AFK_URL` before starting the scratch server (or export a blank one for that command alone). Harmless unless a spawned session actually posts somewhere with it (`npm run eval`'s cost report is the one built-in case) — but worth killing on sight, since nothing else about the sandboxing catches it. Found running AFK-340's live verification.

**A scratch server's sessions are named for it, so they cannot take real sessions for peers** (AFK-387). `ListAgents` is the CLI's own registry (`~/.claude/sessions/<pid>.json`) and covers the whole machine, so a session your dev server spawns sees every real session. What keeps it from messaging them is its name: any instance whose store is not the real board's prefixes every session name and every briefing's peer prefix with `dev-<PORT>/` (`instanceScope()` in `session-name.ts`). A scratch Do on a product slugged `afk` is `dev-2393/afk/do/TODO-1`, its briefing names its peers `dev-2393/afk/…`, and real `afk/…` sessions fall outside that prefix. The one real-board-shaped name you might still see from a scratch server is the catalogue probe's `platform/models`, which is no one's peer. From the `hub` delivery that carried AFK-10249's change at 22:24 UTC on 26 Nov 2026, the real board reads one scope as its own beside none: `dev-<its own PORT>/`, the scope it had while it ran as a fixture board, as the local sample's hub does until it becomes the real board (`formerScope`, `currentName` and `withinScope` in `session-name.ts`). So on the local sample, from its next upgrade past ad4faf7, a session adopted across that change, still addressing peers as `dev-2350/…`, and a message stored before it, reach whoever they name. A scratch server on another port keeps names that read as another instance, but the hub in a full copy runs at `PORT=2350` from the hub image, as Dev Squad's hub does, so from that delivery a copy's `dev-2350/…` name that reaches Dev Squad's hub names one of its own sessions (AFK-10832, held below upkeep's floor). Until that delivery, the real board reads a `dev-<port>/` name as another instance's, whatever its port.

**If you need real data, never point `HARNESS_DB` at the real board.** A copy of it is a cluster the ops manager restores from a backup into a namespace of its own (`afk-rehearsal-<ref>`), under the Ops policy's *A load rehearsal on an inert copy of the board*; *The load rehearsal* in [The Postgres store](../postgres-store/the-load-rehearsal.md) says how one is made inert and torn down. If all you need is one document or todo to look at, seed your empty store instead. (While the board was on SQLite, a session took its own copy with `sqlite3 … "VACUUM INTO …"`; that route went with AFK-794.)

**A copy of the real board is not inert.** It carries every session's `cli_session_id` and every todo's `creator_session_id`, so the work review sweep, which ticks at boot (see [Seeding finished work revives a real session](ask-checks-the-work-review-and-a-live-session-on-a-scratch-server.md)), will resume **real conversations** — about two dozen of them, in the real product workspaces, in `auto` permission mode — against your dev server. AFK-317 lost a minute to exactly that. Before the first boot of a server on a copy: `UPDATE sessions SET cli_session_id = NULL; UPDATE todos SET creator_session_id = NULL; UPDATE epics SET creator_session_id = NULL; UPDATE products SET creator_session_id = NULL;`, and then watch for `claude` children of your server for the first half-minute. Two machine-wide effects of a copy are taken care of for you since AFK-1016, because the server checks whether its store is the real board (`isRealBoard` in `repo-path.ts`): `AFK_REAL_BOARD` where it is set, as a hub's chart sets it (`realBoard`, AFK-1930), and otherwise the M5's address. Leave `AFK_REAL_BOARD` unset on a scratch server, or set it `false`: `true` turns these two back on against the machine. The boot sweep sends no SIGTERM to the copy's `runner_pid`s, which are the real board's runners or by now somebody else's (`stopStoredRunner` in `session-boot-sweep.ts`). Until AFK-2282 a third was the simulator sweep's machine pass, which shut down idle simulators in the default simctl set and stopped `idb_companion`s, and stayed off on a copy; the sweep is gone. And a copy's idb sockets go in `/tmp/idb/<8 hex of the store>/` rather than `/tmp/idb` (`idbSocketDir` in `sim-sockets.ts`), so its restored leases bind apart from the real board's instead of unlinking them.

Create a product through `POST /api/products`. No HTTP route creates a document, so a `tsx` script with the server stopped (`openStore` on your store, then `createDoc`) is the way. Opening the real board directly risks migrating it under the deployed instance mid-session.

Note that a product you create through a dev server is a row in *your* database but a **real directory** on disk: the workspace is provisioned under `<AFK_HOME>/products/<slug>/`. With no `AFK_HOME` that is the `.afk-dev-home` beside your database (AFK-884), never `~/.afk`. **Set `AFK_HOME` too** and it lands somewhere of your own that you choose. It is the root every on-disk path hangs off (`repo-path.ts`): products and the workspace a product session starts in. Point it at an empty scratch directory and nothing your dev server scaffolds touches `~/.afk`:

```bash
AFK_HOME="$SCRATCH/afk-home" HARNESS_DB="$SCRATCH/verify.db" sh scripts/serve.sh 2364
```

**The default Claude account's token is the one on-disk thing `AFK_HOME` does not move**
(AFK-428). It stays at the real `~/.afk/accounts/probe.token`, so a scratch server's
seeded default account runs its sessions on the real default token, which is
what keeps them spawning at all. An account you add
through a scratch server's Settings (or `POST /api/accounts`) writes its
`<slug>.token` under that server's own home, `$AFK_HOME/accounts/`, whatever its provider (an API key's or Bedrock's holds
JSON), so it goes when the home goes (`newAccountsDir` in `repo-path.ts`, AFK-1054). Every instance writes it under its own `AFK_HOME`, so only the M5's real board writes a new account's file to `~/.afk/accounts`, and only when it holds afk's own secrets nowhere else: its accounts are in OpenBao. The files that were there before AFK-1054 stay where they are. A Check, a kind or a rest verdict on an API-key, Bedrock or
service-account account writes its helper files under
`SECRETS_DIR/account-helpers/<id>/` (AFK-839). On a test copy that is its own
home's `secrets/` (AFK-1224): a scratch server's are in its scratchpad home. Neither needs `AFK_SECRETS_DIR`. A
Check on a bogus API key costs nothing and is refused in seconds; on a real
key it spends one short turn. **Credentials (AFK-438, AFK-607) go the same
way** where the copy is not on OpenBao. One added in a scratch product's
Settings (or `POST /api/products/<id>/credentials`) writes a file under
`$AFK_HOME/credentials/<scratch-slug>/`. One added in a scratch client's
Settings (`POST /api/clients/<id>/credentials`) goes under
`$AFK_HOME/credentials/clients/<client-slug>/`, and so does an ask's paste
slot. A delivery secret the ops manager's tools store goes under
`$AFK_HOME/secrets/delivery/<client>/`, and the build-secret key, the lander's
signing key and `git-as-app/` live in `$AFK_HOME/secrets/` too. All of it goes
when the home goes. A row written before AFK-1224 keeps the path it holds, in
the real `~/.afk`, and only the user deletes those. A scratch server is on OpenBao only if
you point `AFK_OPENBAO` at an `openbao.json`; its credentials then go to
OpenBao, not to files, and its sessions get `BAO_ADDR` and `BAO_TOKEN_FILE`,
the path of their own token's file, never the token (AFK-859). Don't point it
at the real board's: it would sign as that scope. See
[OpenBao](../openbao.md). A
refused add removes its file but leaves the directory it made. To see
what a session was actually handed, `ps eww -p <cli-pid> | tr ' ' '\n' | grep
KUBECONFIG` reads its CLI's environment without asking the model. A bogus token pasted into
an account is the cheap way to watch the refused-token path: the session's
first turn dies to `authentication_failed`.

**To make a spawn fail before its process is up** (AFK-548's live check),
leave `~/.afk/accounts` alone and give the scratch database an account whose
token file does not exist: `insert into accounts (id,name,token_path) values
('broken','Broken','<scratch>/no-such.token')`, then `update clients set
account_id='broken'` on a scratch client. Every start on that client's
products throws at spawn and spends nothing. Writing a bogus token into
that path later is the recovery: the next start comes up, and its first
turn fails auth.
