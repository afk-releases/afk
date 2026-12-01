import { dayKey, dayStart } from "./board-calendar";
import type { ClockSpec } from "./clock";
import { log } from "./log";
import { daysReadLine, keptParts } from "./metrics-kept";
import { readMetrics } from "./metrics-read";
import { outsideRequest } from "./request-note";
import { listClients } from "./store/bound/clients";
import { keptDayReads } from "./store/bound/measures";
import { listProductNames } from "./store/bound/products";
import { outsideReads } from "./store/reads";

/**
 * Metrics' kept parts, read behind each start and each day's turn (AFK-3862),
 * so no person's look waits on them. Everything `keptBefore` and Speed keep
 * lives in the server's memory, so after a boot, an install or a change of
 * leader the first look would read six weeks in front of the person, and a
 * hub runs no walk that opens Metrics first. The rows `keptBefore` keeps are
 * every scope's, cut in code, but Speed's figures and Unit cost's spend are
 * kept by scope, so the fill reads All, each live product and each client
 * with a live product, one after another, outside any request.
 *
 * It runs once the server serves: after Overview's minute's first read
 * (`instrumentation.ts`), and from the clock below whenever the
 * installation's day has turned since the last fill, which takes in a
 * Monday's move of the split. A fill that fails having kept new parts is
 * tried again at the clock's next tick, since each try starts where the last
 * stopped; one that kept nothing new is tried again after a gap that
 * doubles, 10 minutes up to two hours (AFK-8041). The log says each failure
 * (rule 2.35).
 *
 * Between the day's fills, each tick reads All once more (`keepToday`), so
 * the hours that ended since are kept before a person looks: a look reads
 * live only the hour it is in (AFK-8511). That read is one look's worth,
 * every part but the hour now kept.
 */

export const METRICS_FILL_EVERY_MS = 10 * 60 * 1000;
const FILL_BACKOFF_MAX_MS = 2 * 60 * 60 * 1000;

/** A scope as `readScope` resolves it. */
type FillScope = { kind: "client" | "product"; name: string; clientId?: string; productIds: string[] } | null;

export interface FillReads {
  read: (opts: { scope: FillScope; now: string }) => Promise<unknown>;
  /** How many parts are kept: a failed try that kept more made progress. */
  kept: () => number;
  products: () => Promise<{ id: string; name: string; clientId: string; status: string }[]>;
  clients: () => Promise<{ id: string; name: string }[]>;
}

const STORE_READS: FillReads = {
  read: (opts) => readMetrics(opts),
  kept: keptParts,
  products: listProductNames,
  clients: listClients,
};

interface FillState {
  /** The installation's day the last fill that answered was for. */
  day: string | null;
  flight: Promise<boolean> | null;
  failures: number;
  /** Of those, the tries in a row that kept no new part: what the gap doubles by. */
  fruitless: number;
  /** When a failed fill may start again. */
  retryAt: number;
}

const g = globalThis as unknown as { __afkMetricsFill?: FillState };
const state = (): FillState => (g.__afkMetricsFill ??= { day: null, flight: null, failures: 0, fruitless: 0, retryAt: 0 });

/** Forget the fills: for tests. */
export function forgetMetricsFill(): void {
  g.__afkMetricsFill = undefined;
}

/** Every scope a person opens Metrics at, All first. */
async function scopesOf(reads: FillReads): Promise<FillScope[]> {
  const live = (await reads.products()).filter((p) => p.status === "active");
  const clients = (await reads.clients()).filter((c) => live.some((p) => p.clientId === c.id));
  return [
    null,
    ...live.map((p): FillScope => ({ kind: "product", name: p.name, clientId: p.clientId, productIds: [p.id] })),
    ...clients.map((c): FillScope => ({ kind: "client", name: c.name, clientId: c.id, productIds: live.filter((p) => p.clientId === c.id).map((p) => p.id) })),
  ];
}

/**
 * Read Metrics at every scope, where no fill has answered for the
 * installation's day of `now` and no failed one is still waiting out its
 * gap; a call while a fill runs joins it. True where this call read.
 */
export function fillMetrics(now = new Date(), reads: FillReads = STORE_READS): Promise<boolean> {
  const s = state();
  const day = dayKey(dayStart(now));
  if (s.flight) return s.flight.then(() => false);
  if (s.day === day || now.getTime() < s.retryAt) return Promise.resolve(false);
  const at = now.toISOString();
  const before = reads.kept();
  const flight = outsideRequest(() =>
    outsideReads(async () => {
      const started = Date.now();
      const scopes = await scopesOf(reads);
      for (const scope of scopes) await reads.read({ scope, now: at });
      return { scopes: scopes.length, ms: Date.now() - started };
    }),
  ).then(
    ({ scopes, ms }) => {
      Object.assign(s, { day, failures: 0, fruitless: 0, retryAt: 0 });
      log.info("metrics-fill", `Metrics was read at ${scopes} scopes for ${day} in ${(ms / 1000).toFixed(1)} s; ${daysReadLine(keptDayReads())}`);
      return true;
    },
    (e: unknown) => {
      s.failures++;
      const gained = reads.kept() - before;
      if (gained > 0) {
        // It kept parts before it failed, so the next tick starts where it stopped.
        s.retryAt = 0;
        s.fruitless = 0;
        log.error("metrics-fill", `Metrics' fill failed (${s.failures} in a row) having kept ${gained} new parts, so it tries again at the next tick`, e);
        return false;
      }
      s.fruitless++;
      const gap = Math.min(METRICS_FILL_EVERY_MS * 2 ** (s.fruitless - 1), FILL_BACKOFF_MAX_MS);
      s.retryAt = Date.now() + gap;
      log.error("metrics-fill", `Metrics' fill failed (${s.failures} in a row), so it tries again in ${Math.round(gap / 60_000)} minutes`, e);
      return false;
    },
  );
  s.flight = flight.finally(() => {
    s.flight = null;
  });
  return s.flight;
}

/**
 * Read All once, where the day's fill has answered and none is running, so
 * today's finished hours and today's done todos are kept before a look
 * meets them. Logged, never thrown: the next tick tries again. True where
 * it read.
 */
export async function keepToday(now = new Date(), reads: FillReads = STORE_READS): Promise<boolean> {
  const s = state();
  if (s.flight || s.day !== dayKey(dayStart(now))) return false;
  try {
    await outsideRequest(() => outsideReads(() => reads.read({ scope: null, now: now.toISOString() })));
    return true;
  } catch (e) {
    log.error("metrics-fill", "Metrics' read of today's finished hours failed, so it tries again at the next tick", e);
    return false;
  }
}

export const metricsFillClock: ClockSpec = {
  name: "Metrics fill",
  everyMs: METRICS_FILL_EVERY_MS,
  // The boot's fill follows Overview's minute's first read (`instrumentation.ts`); the clock takes the day's turns.
  first: METRICS_FILL_EVERY_MS,
  tick: async (now) => (await fillMetrics(now)) || (await keepToday(now)),
};
