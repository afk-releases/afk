/**
 * The kept readings' tests' one hand on what a reading races (AFK-9705):
 * the clock, the start and end of each refresh, and what moves beside it,
 * the store's echoes and the Inbox's summary. Each of six flakes in a day
 * was one of these left loose in one case and fixed in that case alone
 * (AFK-9251, AFK-9278, AFK-9285, AFK-9318, AFK-9487, AFK-9540, AFK-9680),
 * so a case here holds all of them from the start.
 *
 * - **The clock** (`holdClock`) is frozen for the whole case, `Date` faked
 *   so `new Date()` holds too, 1 ms past a 10 s boundary: the orders' and
 *   the Inbox's buckets (`ORDERS_KEEP_MS`, `INBOX_KEEP_MS`) and the
 *   summary's age all start there, and nothing ends by time unless the case
 *   moves the clock. Only `Date` is faked, so every timer runs as it would.
 *   `vi.waitFor` advances faked timers on each poll, moving the clock, so a
 *   case here waits with `until` instead.
 * - **A refresh's start and end** go through a seam on the keep's own work
 *   (`seam`): its calls counted, and held, before or after the real call, or
 *   failed, matched by the case's own product, so a refresh an earlier case
 *   left running never meets them. A hold never released fails its case
 *   within `HOLD_BOUND_MS`, naming the held call, rather than hanging.
 * - **What moves beside a refresh** is brought to rest before the reading a
 *   case counts (`settled`): the store's echoes, the Inbox's summary read
 *   past its settle, and each keep's own freshen, awaited, then again until
 *   a pass moves nothing, a bounded number of times. `watched` says what
 *   moved in a window, for a count's message.
 *
 * What stays each keep's own: the work its seam wraps (`readPlan` for
 * Plan, keyed by product and sight; `sharedOrders` for the cells'
 * schedule, one keep for every product), and its freshen, which is how a
 * case waits for a refresh's end.
 */
import { expect, vi } from "vitest";
import { chromeInbox, freshenInboxSummary, sharedInbox } from "./inbox";
import { changeCount, memoryVersion } from "./live";
import { forgetReads } from "./read-memo";
import { connection } from "./store/bound/connection";
import { bumpCount } from "./store/reads";

/** Where a held clock stands within its bucket: the orders' and the Inbox's are both 10 s. */
const BUCKET_MS = 10_000;

/** The held clock, which a case moves and nothing else does. */
export interface HeldClock {
  /** Where it was first held. */
  readonly at: number;
  /** Where it stands now. */
  now(): number;
  /** Move it on `ms`, and say where it stands. */
  move(ms: number): number;
  /** Set it at `ms`, ahead of where it stands or behind. */
  set(ms: number): number;
}

/** Each case's clock starts past the last one's, so a stamp an earlier case left is never ahead of this one's. */
let lastHeld = 0;

/**
 * Freeze the clock 1 ms past a 10 s boundary, at or after the real one's
 * last, for the case: `vi.useRealTimers`, which `afterKept` calls, lets it run again.
 */
export function holdClock(): HeldClock {
  const floor = Math.max(Math.floor(Date.now() / BUCKET_MS), Math.floor(lastHeld / BUCKET_MS) + 1) * BUCKET_MS;
  let now = floor + 1;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const set = (ms: number) => {
    now = ms;
    lastHeld = Math.max(lastHeld, ms);
    vi.setSystemTime(ms);
    return ms;
  };
  set(now);
  return { at: floor + 1, now: () => now, move: (ms) => set(now + ms), set };
}

/**
 * Wait until `check` passes, polling on real timers, for `ms` at most:
 * `vi.waitFor` moves a faked clock on each poll. Fails with `check`'s last
 * failure.
 */
export async function until<T>(check: () => T | Promise<T>, ms = 5_000, every = 10): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    try {
      return await check();
    } catch (e) {
      if (performance.now() >= end) throw e;
    }
    await new Promise((r) => setTimeout(r, every));
  }
}

/** How long a hold stands before it fails its call and its case: well inside a case's 15 s. */
export const HOLD_BOUND_MS = 8_000;

/** The error a failed call rejects with: the store's own words for a statement past its timeout. */
export const STATEMENT_TIMEOUT = "canceling statement due to statement timeout";

/** A hold on a seam's matched calls, from the call that set it until `release`. */
export interface Hold {
  /** Settles once a matched call has reached the hold. */
  readonly entered: Promise<void>;
  /** Let every held call go on. */
  release(): void;
  /** Fail every held call with `error`. */
  reject(error: Error): void;
}

type Match<A extends unknown[]> = (...args: A) => boolean;

/** Matches a call whose first argument is `id`: a Plan reading's product. */
export const forProduct =
  (id: string) =>
  (...args: unknown[]): boolean =>
    args[0] === id;

/** Matches every call: a keep with no key, as the cells' schedule is. */
export const everyCall = (): boolean => true;

interface Placed<A extends unknown[]> {
  match: Match<A>;
  where: "before" | "after";
  gate: Promise<void>;
  open: () => void;
  shut: (e: Error) => void;
  entered: () => void;
}

/**
 * A seam on a keep's work: `wrap` the real function in the module's mock,
 * and a case counts its calls (`calls`), holds them (`hold`) or fails them
 * (`fail`), each by a match. Made in `vi.hoisted`, so the mock's factory
 * and the case share it.
 */
export class Seam<A extends unknown[]> {
  private all: A[] = [];
  private holds: Placed<A>[] = [];
  private failing: Match<A>[] = [];
  private expired: string[] = [];

  constructor(readonly name: string) {}

  /** The calls matched so far: every one, without a match. */
  calls(match: Match<A> = everyCall): number {
    return this.all.filter((args) => match(...args)).length;
  }

  /** Fail every matched call from now, before it reads, until `clear`. */
  fail(match: Match<A>): void {
    this.failing.push(match);
  }

  /** Stop failing calls `match` failed. */
  unfail(match: Match<A>): void {
    this.failing = this.failing.filter((m) => m !== match);
  }

  /** Hold every matched call from now, before the real call or once it has answered, until `release`. */
  hold(match: Match<A>, where: "before" | "after" = "before"): Hold {
    let open!: () => void;
    let shut!: (e: Error) => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve, reject) => ((open = resolve), (shut = reject)));
    gate.catch(() => {});
    const reached = new Promise<void>((r) => (entered = r));
    const placed: Placed<A> = { match, where, gate, open, shut, entered };
    this.holds.push(placed);
    const off = () => (this.holds = this.holds.filter((h) => h !== placed));
    return {
      entered: reached,
      release: () => (off(), open()),
      reject: (e) => (off(), shut(e)),
    };
  }

  /** The real function, called through the seam. */
  wrap<R>(real: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
    return async (...args: A): Promise<R> => {
      this.all.push(args);
      const holds = this.holds.filter((h) => h.match(...args));
      for (const h of holds.filter((h) => h.where === "before")) await this.wait(h, args);
      if (this.failing.some((m) => m(...args))) throw new Error(STATEMENT_TIMEOUT);
      const value = await real(...args);
      for (const h of holds.filter((h) => h.where === "after")) await this.wait(h, args);
      return value;
    };
  }

  private async wait(h: Placed<A>, args: A): Promise<void> {
    h.entered();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const said = `a hold on ${this.name}(${args.map((a) => JSON.stringify(a) ?? String(a)).join(", ")}) was never released within ${HOLD_BOUND_MS} ms`;
        this.expired.push(said);
        reject(new Error(said));
      }, HOLD_BOUND_MS);
    });
    try {
      await Promise.race([h.gate, bound]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Release every hold and stop every failure, before the keeps are
   * forgotten after a case, and fail the case where a hold ran out.
   */
  clear(): void {
    for (const h of this.holds) h.open();
    this.holds = [];
    this.failing = [];
    const expired = this.expired;
    this.expired = [];
    expect(expired, "every hold released within its bound").toEqual([]);
  }
}

/** A seam named for the work it wraps. */
export function seam<A extends unknown[]>(name: string): Seam<A> {
  return new Seam<A>(name);
}

/**
 * Every NOTIFY this process's writes sent has been heard (AFK-9487). A
 * write sends its NOTIFY without waiting for it, and its echo nudges once
 * more when it comes back. On PGlite every statement, each such NOTIFY
 * included, runs in one queue (`exclusively`, driver.ts), and a NOTIFY
 * reaches its listeners as a microtask from its own statement's result, so
 * an echo is heard before any statement queued after it returns: only a
 * write committed after the last statement a test awaited can be heard
 * after it. A marker sent now, on a channel of its own that the store never
 * hears, comes back after every NOTIFY queued before it, and moves nothing.
 * That order rests on PGlite's one queue: on `AFK_TEST_STORE=postgres`,
 * which gates nothing, the pool's connections can commit the marker ahead
 * of an earlier NOTIFY.
 */
export async function echoesHeard(): Promise<void> {
  const d = await connection.db.driver;
  const channel = `${d.channel}_heard`;
  const marker = `echoes heard ${Math.random()}`;
  let heard = () => {};
  const back = new Promise<void>((r) => (heard = r));
  const unlisten = await d.listen(channel, (payload) => {
    if (payload === marker) heard();
  });
  try {
    await d.query("SELECT pg_notify($1, $2)", [channel, marker]);
    await back;
  } finally {
    await unlisten();
  }
}

/** How many passes `settled` takes, at most, before it fails saying what still moved. */
const SETTLE_PASSES = 5;

/**
 * Bring what moves beside a kept reading to rest (AFK-9680, AFK-9714):
 * the store's echoes heard, the Inbox's summary refresh on its way ended
 * and the shared Inbox read past its settle, so a recompute its settle
 * armed finds nothing moved, and each of `freshens` (a keep's own freshen)
 * awaited, again until a pass moves no table bump, hand nudge or change.
 * Called before the first read of the reading a case counts: the Plan's
 * reading and the cells' schedule stand on the summary's generation
 * (`readNow`'s `chromeInbox`), so a catch-up after that read outdates it.
 */
export async function settled(...freshens: (() => Promise<void>)[]): Promise<void> {
  const moved = await watched();
  try {
    for (let pass = 0; pass < SETTLE_PASSES; pass++) {
      const before = [bumpCount(), memoryVersion(), changeCount()].join(" ");
      await echoesHeard();
      await freshenInboxSummary();
      await sharedInbox({ fresh: true });
      for (const freshen of freshens) await freshen();
      await echoesHeard();
      if ([bumpCount(), memoryVersion(), changeCount()].join(" ") === before) return;
    }
    throw new Error(`still moving after ${SETTLE_PASSES} passes: ${await moved.said()}`);
  } finally {
    await moved.stop();
  }
}

/**
 * What else moved from now (AFK-9487, AFK-9680): each payload heard on the
 * store's channel, with the tables it names, how far hand nudges and table
 * bumps went, and the item keys the Inbox's summary gained or lost, for a
 * count's message, so a sighting names what moved it.
 */
export async function watched(): Promise<{ said: () => Promise<string>; stop: () => Promise<void> }> {
  const d = await connection.db.driver;
  const heard: string[] = [];
  const unlisten = await d.listen(d.channel, (payload) => void heard.push(payload));
  const [memory, bumps, changes, inbox] = [memoryVersion(), bumpCount(), changeCount(), await chromeInbox()];
  const inboxMoved = async () => {
    const now = await chromeInbox();
    if (JSON.stringify(now) === JSON.stringify(inbox)) return "the Inbox's summary stood";
    const [gained, lost] = [now.keys.filter((k) => !inbox.keys.includes(k)), inbox.keys.filter((k) => !now.keys.includes(k))];
    return `the Inbox's summary moved (gained ${gained.join(", ") || "nothing"}, lost ${lost.join(", ") || "nothing"})`;
  };
  return {
    said: async () =>
      `heard ${heard.length ? heard.join(", ") : "nothing"} on the store's channel; hand nudges +${memoryVersion() - memory}, table bumps +${bumpCount() - bumps}, changes +${changeCount() - changes}; ${await inboxMoved()}`,
    stop: unlisten,
  };
}

/**
 * After a case: release every seam's holds and failures, wait for the
 * refreshes they let go (`drain`, the keeps' own freshens), since one that
 * lands after its keep is forgotten would keep its reading for the next
 * case, then forget every kept reading and memoised answer (`forgetReads`,
 * and `forget` for a keep it doesn't clear), which disarms each settle's
 * recompute, so nothing one case armed fires in the next one's window, and
 * let the clock run again. A hold that ran out fails the case here.
 */
export async function afterKept(opts: { seams: { clear(): void }[]; drain?: () => Promise<void>; forget?: () => void }): Promise<void> {
  const failures: unknown[] = [];
  for (const s of opts.seams) {
    try {
      s.clear();
    } catch (e) {
      failures.push(e);
    }
  }
  try {
    await opts.drain?.();
  } finally {
    forgetReads();
    opts.forget?.();
    vi.useRealTimers();
  }
  if (failures.length) throw failures[0];
}
