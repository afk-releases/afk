import { log } from "./log";
import { WARM_ROUTES, WARM_UP_HEADER, warmUpKey } from "./warm-up-key";

/**
 * afk warm before anyone meets it (AFK-4636). A server just started, or
 * just handed the lease, answers its first requests slowly: each route's
 * first render, the store's pool and the kept readings behind the chrome are
 * all cold, while Next has only loaded the routes' modules. So before anyone
 * is sent to it, a server asks itself for the routes people open first
 * ({@link WARM_ROUTES}), through its own gate with its warm-up key
 * (`warm-up-key.ts`), and throws the answers away.
 *
 * - **On a hub,** the leader warms after taking over what was in flight and
 *   before pointing the door at itself (`leader.ts`), and a standby warms
 *   the same routes once while another leads (`preWarm`), and reads Ready
 *   to the kubelet only once that has ended (`leader.ts`, AFK-7701), so a
 *   rolling update stops the old leader only once the new standby is warm.
 *   A leader whose pre-warm ended warms again at its takeover without
 *   holding the gate (AFK-10628); one with none, or one that failed or is
 *   still running, holds it within `WARM_HOLD_MS`.
 * - **On a single server** (a Mac, a journey copy), Next answers nothing
 *   until `register` returns, so the warm-up starts as it returns, and the
 *   gate holds every other request until the warm-up ends
 *   (`waitForWarmUp`), so `/api/version`, a copy's health, answers only
 *   once afk is warm.
 *
 * - **Releases' kept readings are read after it,** once a process, off the
 *   gate and outside readiness (`releases-warm.ts`, AFK-13204): no route
 *   above reads them, and a product's first look at Releases would
 *   otherwise wait for them cold.
 *
 * Every warm-up stops at its bound, `WARM_HOLD_MS` at most, and what it
 * held is served then, warm or not: a stuck warm-up never keeps anyone
 * longer than a cold start would. Route timings count its requests as
 * software's, by its user agent, so no reading takes them for a person's.
 */

/** The longest a warm-up holds people's requests, or the door: Q4's 5 s. */
export const WARM_HOLD_MS = 5_000;

/** How long a standby's warm-up may take: only its readiness waits on it (AFK-7701). */
export const PRE_WARM_MS = 60_000;

/** The warm-up's user agent: none of a browser's, so route timings read it as software (`automated.ts`). */
export const WARM_UP_AGENT = "afk-warm-up";

export interface WarmWorld {
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** This server's own loopback origin. */
  origin: string;
  key: string;
  now(): number;
  log(line: string): void;
}

/**
 * Ask for each route once, all at once, reading each answer to its end, and
 * stop by `until`. Resolves once every route has answered or the bound has
 * passed, never rejects.
 */
export async function warmRoutes(world: WarmWorld, until: number, routes: readonly string[] = WARM_ROUTES): Promise<{ warmed: number; failed: string[] }> {
  const started = world.now();
  const left = Math.max(0, until - started);
  const failed: string[] = [];
  const signal = AbortSignal.timeout(left);
  const answers = await Promise.all(
    routes.map(async (route) => {
      try {
        const res = await world.fetch(`${world.origin}${route}`, {
          headers: { [WARM_UP_HEADER]: world.key, "user-agent": WARM_UP_AGENT },
          redirect: "manual",
          cache: "no-store",
          signal,
        });
        // A page streams: its render is done only once its body is.
        await res.arrayBuffer();
        if (res.status >= 400) failed.push(`${route} ${res.status}`);
        return res.status < 400;
      } catch (e) {
        failed.push(`${route} ${signal.aborted ? "past the bound" : (e as Error).message}`);
        return false;
      }
    }),
  );
  const warmed = answers.filter(Boolean).length;
  const took = world.now() - started;
  world.log(
    failed.length === 0
      ? `warmed ${warmed} routes in ${took} ms`
      : `warmed ${warmed} of ${routes.length} routes in ${took} ms; not ${failed.join(", ")}`,
  );
  return { warmed, failed };
}

const g = globalThis as unknown as { __afkWarmHold?: Promise<void> | null };

/**
 * Hold the gate until `end` is called or `until` passes, whichever is
 * first: `waitForWarmUp` waits on it meanwhile.
 */
export function holdForWarmUp(until: number, now = Date.now()): { end(): void } {
  let end!: () => void;
  const held = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, until - now));
    timer.unref?.();
    end = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  g.__afkWarmHold = held;
  void held.then(() => {
    if (g.__afkWarmHold === held) g.__afkWarmHold = null;
  });
  return { end };
}

/** What the gate waits on before anything but the warm-up's own requests: nothing once warm. */
export function waitForWarmUp(): Promise<void> | null {
  return g.__afkWarmHold ?? null;
}

/** This server, as its own warm-up reaches it: loopback, on the port Next listens on. */
export function hereWorld(): WarmWorld {
  return {
    fetch: (url, init) => fetch(url, init),
    origin: `http://127.0.0.1:${process.env.PORT ?? "3000"}`,
    key: warmUpKey(),
    now: () => Date.now(),
    log: (line) => log.info("warm-up", line),
  };
}

/** Whether this process warms at all: a production server, never `next dev`, which would compile every route it is asked for. */
export function warmsHere(): boolean {
  return process.env.NODE_ENV === "production";
}

/**
 * Warm before serving anyone, holding the gate meanwhile, and stop by
 * `until`. Where `holds` is false, as on a leader whose standby pre-warm
 * ended (AFK-10628), it warms without holding anyone: those routes are warm
 * already, and the requests the handover held were let through at serving.
 * Then `ahead` starts the read ahead of Releases (AFK-13204), once the gate
 * is let go, and nothing waits on it.
 */
export async function warmBeforeServing(until: number, holds = true, ahead: () => void = readReleasesAhead): Promise<void> {
  if (!warmsHere()) return;
  const hold = holds ? holdForWarmUp(until) : null;
  try {
    await warmRoutes(hereWorld(), until);
  } finally {
    hold?.end();
  }
  ahead();
}

/**
 * A standby's warm-up, while another leads: nothing is held, and only its
 * readiness waits (AFK-7701). `ahead`, as in `warmBeforeServing`, starts
 * the read ahead of Releases and is never waited on.
 */
export async function preWarm(ahead: () => void = readReleasesAhead): Promise<void> {
  if (!warmsHere()) return;
  const world = hereWorld();
  await warmRoutes(world, world.now() + PRE_WARM_MS);
  ahead();
}

/** Releases' kept readings, read once after the routes and off the gate (AFK-13204, `releases-warm.ts`): nothing waits on it. */
function readReleasesAhead(): void {
  void import("./releases-warm").then(({ warmKeptOnce }) => warmKeptOnce()).catch((e: Error) => log.warn("warm-up", `reading Releases ahead failed: ${e.message}`));
}
