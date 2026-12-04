<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Verifying and cleaning up" (44e87991-d415-47b8-b79b-1d20c103016f); change it there. -->

# Verifying and cleaning up

## Verifying and cleaning up

`pnpm typecheck` and `npx vitest run`, both silent. `pnpm typecheck` runs the app's typecheck and the Mac agent's (`types` and `mac-types`, AFK-2436, d01afd35), and a bare `vitest run` runs both projects. If you changed the query path in `session-runner.ts` (AFK-5224), also start a session against your own dev server and watch it reply — the suite's CLI is scripted, so nothing in it proves a real one still spawns.

### Sessions run in runners, and outlive your dev server (AFK-659)

Every session a dev server starts runs in a runner (`runner/runner.mts`, [ADR 0054](../../adr/0054-a-session-runs-in-a-runner-outside-the-server-and-a-restarted-server-adopts-it.md)), a detached process outside the server. Four things follow when you test against your own server:

- **Stopping your dev server does not stop its sessions.** Their runners keep the CLIs going and say hello at most 10 s apart, and at their next 2 s look once what they say changes or a route answers them 409 (every two seconds at a commit before AFK-11118's change, as on the hub for a runner started before the `hub` delivery that carried it at 08:12 UTC on 30 Nov 2026). A server started again on the same `HARNESS_DB` adopts them. Where none comes back they leave by themselves (AFK-654): half an hour after the last hello a server took, two minutes after spawning if none ever took one, and at once on a 404 (a server with no runner routes). Under the suite a runner is never given the shell's `AFK_URL`, so a test's runner never says hello to the real board. End each session (`POST /api/sessions/<id>/end`) before you stop the server, then check `pgrep -fl runner.mts` shows none from your worktree. A runner whose rows you deleted or re-seeded gets a 401 at its next call and shuts itself down.
- **The runner's log is `<AFK_HOME>/runners/<session id>.log`**: its own lines and the CLI's stderr, which no longer reach the server's output. Beside it, while the CLI lives, is `<session id>.<random>.settings.json` (mode 600, AFK-671): the session's settings, which the CLI's `--settings` names by path. Read it to see what a session was given; the argv no longer carries it.
- **Start your dev server with `AFK_URL` pointing at itself** (`AFK_URL=http://127.0.0.1:<port>`). A session's shell carries the real board's `AFK_URL`, a dev server passes it on to its runners, and they say hello to the real board, which refuses them (`not this session's runner`), so the session never starts. AFK-671 hit this on 2026-10-11.
- **To restart a server under live sessions** (the runner's whole point), kill *your* server by the pid on your port, `lsof -nP -t -iTCP:<port> -sTCP:LISTEN` (`serve.sh` execs `node server.js`, so there is no parent to chase). **Never `pkill -f` on a name** such as `next-server` or `server.js`: every afk server on the machine has it, and AFK-659 took a shared server down with exactly that. Then start it again on the same `AFK_HOME` and `HARNESS_DB`.

A production build carries the runner through `next.config.ts`'s `outputFileTracingIncludes`, and the runner finds the Agent SDK in the standalone output under `.next/node_modules/@anthropic-ai/claude-agent-sdk-<hash>`. Every scratch server is that build now (`serve.sh`, AFK-1235), so a session works as it does in a release. The standalone output carries a copy of the tree, tests and all, so `vitest.config.mts` excludes `.next` (before that, AFK-651 saw 5779 tests and 290 red).

**The store answers in promises** (AFK-655). Every function `openStore` and the bindings under `store/bound/` hand out returns one, so every call is awaited, and so is every function that makes one. Three things follow:

- **A missed `await` is a race, and the guard is what notices it.** `src/lib/store/async-surface.guard.ts` reads every file outside the store and fails on a call to a store function whose promise is neither awaited, returned, handed to `Promise.all` nor chained, itself or as a branch of a conditional that is. A bare name counts only where it is imported from the store, any store module or a binding; a method of that name on any object counts everywhere. PGlite runs one statement at a time in order, so it often hides one: a real Postgres pool does not (*Tests* in [The Postgres store](../postgres-store/tests.md)).
- **On Postgres another request runs between two store calls.** Code that reads, decides and writes across separate calls gets a conditional write, a claim made first, or a transaction. Code that subscribes to a session's events after an await checks the session's state right after subscribing. *Races* in [The Postgres store](../postgres-store/notify-two-servers-the-scan-guard-and-races.md) has the patterns.
- **A callback that reads the store is async, and `filter`, `some`, `every`, `find`, `sort` and `forEach` do not wait for one.** An async predicate is always truthy, and an async `forEach` returns before its bodies finish. tsc says nothing about either. Read what the callback needs first, with `await Promise.all(xs.map(...))`, then filter, or write a `for … of`. Use `.map` only inside `Promise.all`.
- **A call started without `await` reaches its first card a few microtasks later**, not before it returns. A test that starts one and then asserts what it set needs to let it run: `session-manager-testing.ts` has a `drain()` (microtasks only, so it holds under fake timers), and its `until` drains once its condition holds. `expect(() => p).toThrow()` never sees a rejection: write `await expect(p).rejects.toThrow()`, and `await` the call itself where the old test said `.not.toThrow()`.

A `.mts` script can `await` at the top level. tsx compiles a `.ts` script to CJS, where top-level await is not allowed, so a `.ts` script reads the store inside an `async function main()`.

**A server serves the build it started with.** There is no hot reload, so any change, a store function included, reaches your scratch server only when you run `serve.sh` again. (Under `next dev` the store's `globalThis` copy outlived hot reloads, and a tool calling a new store function failed with `(0 , …db.ts…).setSessionTitle is not a function`, AFK-175, until AFK-1092 kept only the connection there.) From the `hub` delivery that carried AFK-10070's change at 12:12 UTC on 26 Nov 2026, no landing deploys an integration for any product, and afk keeps none from the `hub` delivery that carried AFK-5519's change at 22:33 UTC on 25 Nov 2026, after which its main is first seen running on staging.

When you land, clean up. A clone is just a directory, with nothing registered in the shared checkout to unpick. Stop your dev server by the pid on its port, never by `pkill -f` on a name:

```bash
kill $(lsof -nP -t -iTCP:2393 -sTCP:LISTEN)
rm -rf "$C"
rm -rf ~/.afk/products/<any scratch product you created>
```

Your `s/<ref>/` branches stay on afk's remote until the lander lands them, or until three days after your todo closes, when the lander's sweep drops the namespace (AFK-648).
