/**
 * Where this afk is listening, as a child process should address it
 * (AFK-320).
 *
 * **Why afk has to tell its children.** A session's CLI, and a script that
 * CLI runs from Bash, cannot reach the harness MCP server — it is in-process,
 * served over the app's own HTTP side door, and a script has no conversation
 * to call a tool from. So anything a script wants to report has to go over
 * HTTP, and the only way it can know *which* afk started it is to be told.
 * `sessionEnv()` and `openShell()` put the answer in the environment as
 * `AFK_URL`, and `npm run eval` posts its cost there.
 *
 * **Why that makes a dev afk safe by construction.** A dev server on :2393
 * hands its sessions its own origin, so an eval started from one posts to the
 * dev database and never to the real board. Nothing has to remember to point
 * anywhere; the value travels with the process that spawned it.
 *
 * **Three sources, in order, and the first two are Next's own answer.**
 * `start-server.js` sets `process.env.PORT` to the port it actually bound and
 * `__NEXT_PRIVATE_ORIGIN` to the whole origin, on consecutive lines, in dev,
 * under `next start`, and in the standalone `server.js` a release runs.
 * Both therefore survive a port retry, which reading
 * the configured port would not. The origin wins because it carries the real
 * host as well. `PORT` is the fallback because a private name is the CLI
 * vendor's to remove, and losing this to a Next upgrade would be silent: a
 * session simply stops carrying `AFK_URL` and evals stop being recorded.
 *
 * `AFK_URL` itself is first so that a deployment behind a proxy — Tailscale
 * Serve terminates TLS on the tailnet and forwards to loopback — can be told
 * the address it is really reached at, though nothing needs that today.
 *
 * **This is the one variable afk deliberately hands a child**, and it is
 * worth saying why it does not contradict `shell-env.ts`, whose whole
 * doctrine is that afk never gives a child a copy of its own environment.
 * That rule exists because an inherited variable arrives unexamined —
 * `TURBOPACK=1` cost a client's Do a session (AFK-24). This reads one variable on purpose
 * and republishes it under a name of the platform's own, which is the
 * opposite act: nothing of afk's environment reaches the child, and one fact
 * about afk does.
 */
import { log } from "./log";

/** Which environment variable answered, for the line logged once at first ask. */
type Source = "AFK_URL" | "__NEXT_PRIVATE_ORIGIN" | "PORT";

/**
 * This afk's origin — `http://127.0.0.1:2350` — or null when nothing knows
 * it, which is every test and any process that is not the Next server.
 *
 * Null is a real answer and not a failure: a session spawned without it
 * carries no `AFK_URL`, and the wrapper's whole no-`AFK_URL` path — "the run
 * was not recorded, and why" — exists for it.
 */
export function afkOrigin(): string | null {
  const found = resolve();
  if (found) announce(found);
  return found?.origin ?? null;
}

function resolve(): { origin: string; source: Source } | null {
  const told = process.env.AFK_URL?.trim();
  if (told) return { origin: told.replace(/\/+$/, ""), source: "AFK_URL" };
  const next = process.env.__NEXT_PRIVATE_ORIGIN?.trim();
  if (next) return { origin: next.replace(/\/+$/, ""), source: "__NEXT_PRIVATE_ORIGIN" };
  const port = Number(process.env.PORT);
  if (Number.isInteger(port) && port > 0) {
    return { origin: `http://127.0.0.1:${port}`, source: "PORT" };
  }
  return null;
}

/**
 * Say once, on the first ask, which source answered — so that the day
 * `__NEXT_PRIVATE_ORIGIN` disappears under a Next upgrade, the platform log
 * says the fallback took over rather than saying nothing at all. Per process,
 * not per spawn: every session start asks this.
 */
const g = globalThis as unknown as { __afkOriginAnnounced?: string };

function announce(found: { origin: string; source: Source }): void {
  const said = `${found.source} ${found.origin}`;
  if (g.__afkOriginAnnounced === said) return;
  g.__afkOriginAnnounced = said;
  log.info("afk-url", `sessions are told AFK_URL=${found.origin} (from ${found.source})`);
}
