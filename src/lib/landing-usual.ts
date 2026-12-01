import { checkRunWindows } from "./store/bound/line-speed";
import { checksIn } from "./line-speed";
import type { UsualTime } from "./landing-graph";
import { outsideRequest } from "./request-note";
import { inCountedCall } from "./store/connection";
import { outsideReads } from "./store/reads";

/**
 * Each check's usual time on a repo (AFK-4951): its median over passing runs
 * in the last 7 days, as Metrics reads it (`checksIn`), by check name, with
 * the medians of its selected and its whole runs apart (AFK-11880). A
 * landing's page reads it on every look, and the read took about 240 ms on
 * the replica for afk's repo, so it is kept for a minute: medians move
 * slowly. A suite counting statements measures the read, never the keep.
 *
 * A refresh runs behind the look that finds the reading past its minute,
 * which answers the last good reading meanwhile, however old (Verification
 * standard 2.14, AFK-4952). Where a refresh fails, that reading answers until
 * it is two minutes old, and then the failure does. With nothing good kept, a
 * failure stands a minute, so its readers share one read a minute rather
 * than each starting it again.
 *
 * Module state, on `globalThis` as the read memo's is: a run can't
 * hot-reload it, so a change here wants a restart.
 */

export const USUAL_KEEP_MS = 60_000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 200;

interface Entry {
  /** The last reading that answered, and when it was read. */
  good: { at: number; value: Map<string, UsualTime> } | null;
  /** The last read that failed, and when, until a read answers. */
  failed: { at: number; error: unknown } | null;
  /** A read under way. */
  flight: Promise<Map<string, UsualTime>> | null;
}

const g = globalThis as unknown as { __afkLandingUsualV2?: Map<string, Entry> };
const entries = () => (g.__afkLandingUsualV2 ??= new Map());

/** Forget every kept reading: for tests. */
export function forgetUsualTimes(): void {
  entries().clear();
}

async function read(productId: string, repo: string, now: number): Promise<Map<string, UsualTime>> {
  const [week] = await checksIn({ checkRunWindows }, [{ from: new Date(now - WEEK_MS), to: new Date(now) }], { productIds: [productId], repo });
  return new Map(
    (week?.checks ?? []).flatMap((c) =>
      c.productId === productId && c.repo === repo && c.medianMs !== null
        ? [[c.name, { ms: c.medianMs, selected: c.kinds.selected?.medianMs ?? null, whole: c.kinds.whole?.medianMs ?? null }] as [string, UsualTime]]
        : [],
    ),
  );
}

/** Start a read for this entry, unless one is under way: it records what it answers, or that it failed. */
function refresh(e: Entry, productId: string, repo: string, now: number): Promise<Map<string, UsualTime>> {
  if (e.flight) return e.flight;
  const flight = outsideRequest(() => outsideReads(() => read(productId, repo, now))).then(
    (value) => {
      e.good = { at: now, value };
      e.failed = null;
      return value;
    },
    (error: unknown) => {
      e.failed = { at: now, error };
      throw error;
    },
  );
  e.flight = flight;
  void flight.then(
    () => (e.flight = e.flight === flight ? null : e.flight),
    () => (e.flight = e.flight === flight ? null : e.flight),
  );
  return flight;
}

/** The usual times of a repo's checks, by name: kept a minute, refreshed behind the look after. */
export async function usualTimes(productId: string, repo: string, now = Date.now()): Promise<Map<string, UsualTime>> {
  if (inCountedCall()) return await read(productId, repo, now);
  const key = `${productId}/${repo}`;
  const m = entries();
  let e = m.get(key);
  if (!e) {
    if (m.size >= MAX_ENTRIES) m.delete(m.keys().next().value!);
    e = { good: null, failed: null, flight: null };
    m.set(key, e);
  }
  if (e.good && now - e.good.at < USUAL_KEEP_MS) return e.good.value;
  // A failure stands a minute before a look starts the read again.
  const failedLately = e.failed !== null && now - e.failed.at < USUAL_KEEP_MS;
  const flight = failedLately ? e.flight : refresh(e, productId, repo, now);
  // The last good reading answers while the refresh runs, whatever its age; after a failed refresh, until it is two minutes old.
  if (e.good && (e.failed === null || now - e.good.at < 2 * USUAL_KEEP_MS)) {
    flight?.catch(() => {});
    return e.good.value;
  }
  if (flight) return await flight;
  throw e.failed!.error;
}
