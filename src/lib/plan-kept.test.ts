import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STATEMENT_TIMEOUT, afterKept, forProduct, holdClock, settled, type HeldClock } from "./kept-testing";
import { createProduct } from "./store/bound/products";
import { localCell } from "./capacity";
import { log } from "./log";
import { KEPT_MAX_MS, PLAN_COLD_WAIT_MS, PLAN_FAILED_MS, STALE_WAIT_MS, forgetPlanReadings, freshenPlan, keptOrders, keptPlan, keptPlanRead, planCaughtUp, planLook } from "./plan-kept";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import { changeCount } from "./live";
import { planRoute } from "./plan-route";
import { PLAN_SAYS_READING } from "./plan-rows";
import { EVERYTHING } from "./sight";

/**
 * Each Plan reading's work, through the harness's seam (AFK-9705), matched
 * by the case's own product (`forProduct`), so a refresh an earlier case
 * left running can't fail, hold or count into this one's (AFK-8781).
 */
const plans = await vi.hoisted(async () => (await import("./kept-testing")).seam<Parameters<typeof import("./plan-read").readPlan>>("readPlan"));

vi.mock("./plan-read", async (importOriginal) => {
  const real = await importOriginal<typeof import("./plan-read")>();
  return { ...real, readPlan: (...args: Parameters<typeof real.readPlan>) => plans.wrap(real.readPlan)(...args) };
});

/** The clock, held for each case 1 ms into a 10 s bucket of the orders, and moved only where a case says. */
let clock: HeldClock;
/** The products a case made, whose refreshes `afterKept` waits for. */
let made: string[] = [];

beforeEach(() => {
  clock = holdClock();
  made = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  await afterKept({
    seams: [plans],
    drain: async () => {
      for (const id of made) await freshenPlan(id);
    },
    forget: forgetPlanReadings,
  });
});

/** Q1's bound on a view's first content (Quality register): a look past the backstop answers inside it. */
const Q1_MS = 1_000;

/** `look`, failing where it takes `ms` or more. */
async function within<T>(ms: number, look: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)));
  try {
    return await Promise.race([look, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function product() {
  // The local cell's row, made first: its write would outdate the first reading at once (AFK-3469).
  await localCell();
  const p = await createProduct(`Kept failing ${Math.random().toString(36).slice(2)}`);
  made.push(p.id);
  // What moves beside a reading brought to rest before the case reads it: the Plan stands on the Inbox's summary.
  await settled();
  return p;
}

describe("Plan's kept reading when a refresh fails (AFK-4090)", () => {
  it("answers a reading older than KEPT_MAX_MS with that reading and when it was read, and logs the failure", async () => {
    const p = await product();
    expect((await keptPlanRead(p.id)).payload?.product.id).toBe(p.id);
    // From here no refresh succeeds. One a look started before (its keep run out on a slow worker, or a table it
    // read written) is waited out first, so the reading kept now is the one every look below is answered with (AFK-7310).
    plans.fail(forProduct(p.id));
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    await freshenPlan(p.id);
    const first = await keptPlanRead(p.id);
    const orders = await keptOrders(p.id);
    await freshenPlan(p.id);
    errors.mockClear();
    // Past KEPT_MAX_MS, and so past every bucket and age the reading stands on.
    const now = clock.now();
    clock.set(now + KEPT_MAX_MS + 60_000);

    const late = await keptPlanRead(p.id);
    expect(late.payload).toBe(first.payload);
    expect(late.readAt).toBe(first.readAt);
    expect(now + KEPT_MAX_MS + 60_000 - Date.parse(late.readAt)).toBeGreaterThan(KEPT_MAX_MS);
    // The refresh the look started fails behind its answer, and logs so once.
    await freshenPlan(p.id);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0].slice(0, 2)).toEqual(["plan-kept", "a kept Plan reading failed"]);

    // A todo's journey line reads the same reading, and is answered from it too; its refresh is logged again.
    expect(await keptOrders(p.id)).toBe(orders);
    await freshenPlan(p.id);
    expect(await keptPlan(p.id)).toBe(first.payload);
    await freshenPlan(p.id);
    expect(errors).toHaveBeenCalledTimes(3);
  });

  it("answers the failure where the product has no reading at all, reading again only once PLAN_FAILED_MS has gone (AFK-8781)", async () => {
    const p = await product();
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    plans.fail(forProduct(p.id));
    await expect(keptPlanRead(p.id)).rejects.toThrow("statement timeout");
    // The failure is the answer for a minute: no reader starts the read again, a nudge's freshen included.
    await expect(keptOrders(p.id)).rejects.toThrow("statement timeout");
    await freshenPlan(p.id);
    expect(errors).toHaveBeenCalledTimes(1);
    // PLAN_FAILED_MS on, past the orders' bucket and the summary's age too.
    clock.move(PLAN_FAILED_MS);
    await expect(keptPlanRead(p.id)).rejects.toThrow("statement timeout");
    expect(errors).toHaveBeenCalledTimes(2);
  });

  it("answers a fresh reading once a refresh succeeds again", async () => {
    const p = await product();
    const first = await keptPlanRead(p.id);
    vi.spyOn(log, "error").mockImplementation(() => {});
    // Past KEPT_MAX_MS, and so past every bucket and age the reading stands on.
    const now = clock.now();
    clock.set(now + KEPT_MAX_MS + 60_000);
    const failing = forProduct(p.id);
    plans.fail(failing);
    expect((await keptPlanRead(p.id)).readAt).toBe(first.readAt);
    await freshenPlan(p.id);
    plans.unfail(failing);
    // A minute on, so the reading the refresh lands says a readAt of its own.
    clock.set(now + KEPT_MAX_MS + 120_000);
    // The first look past the backstop is answered with the old reading, and starts the refresh (AFK-7156)…
    expect((await keptPlanRead(p.id)).readAt).toBe(first.readAt);
    await freshenPlan(p.id);
    // …whose reading the look after it lands is answered with.
    const again = await keptPlanRead(p.id);
    expect(Date.parse(again.readAt)).toBe(now + KEPT_MAX_MS + 120_000);
  });

  it("answers the old reading at once while its refresh hangs, and lets the refresh go on (AFK-7156)", async () => {
    const p = await product();
    await keptPlanRead(p.id);
    await freshenPlan(p.id);
    // Past KEPT_MAX_MS, and so past every bucket and age the reading stands on.
    const now = clock.now();
    clock.set(now + KEPT_MAX_MS + 60_000);
    // From here no refresh lands until `release`, so the reading kept now is the one the late look is answered with,
    // even where something it read moved since it was first read (AFK-9540). This look, past the backstop, starts the
    // refresh that hangs.
    const held = plans.hold(forProduct(p.id));
    const first = await within(Q1_MS, keptPlanRead(p.id));
    await held.entered;
    const late = await within(Q1_MS, keptPlanRead(p.id));
    expect(late.readAt).toBe(first.readAt);
    // The refresh went on behind the answer, and its reading is the next look's.
    held.release();
    await freshenPlan(p.id);
    expect(Date.parse((await keptPlanRead(p.id)).readAt)).toBe(now + KEPT_MAX_MS + 60_000);
  });
});

/**
 * A look at a reading past `KEPT_MAX_MS` (AFK-7156): a quarter hour with no
 * look leaves one, so the next visit is answered with it inside Q1 while its
 * refresh runs behind, and the refresh nudges once it lands, so a page drawn
 * with the old reading and its age reads the new one.
 */
describe("Plan's kept reading past KEPT_MAX_MS (AFK-7156)", () => {
  async function past() {
    const p = await product();
    await keptPlanRead(p.id);
    await keptOrders(p.id);
    await freshenPlan(p.id);
    // Past KEPT_MAX_MS, and so past every bucket and age the reading stands on.
    const at = clock.move(KEPT_MAX_MS + 60_000);
    // From here no refresh lands until `release`, so the reading kept now is the one every look is answered with,
    // even where something it read moved since it was first read (AFK-9251, AFK-9540). The look below starts the
    // refresh, past the backstop.
    const held = plans.hold(forProduct(p.id));
    const first = await keptPlanRead(p.id);
    const orders = await keptOrders(p.id);
    await held.entered;
    return { p, first, orders, release: held.release, at };
  }

  it("answers Plan's GET, a row's todos and the journey line from the reading held, inside Q1, while a refresh slower than Q1 runs", async () => {
    const { p, first, orders, release } = await past();
    const started = performance.now();
    const look = await within(Q1_MS, keptPlanRead(p.id));
    // When it was read first, so a look answered with another reading says which (AFK-9251).
    expect(look.readAt).toBe(first.readAt);
    expect(look.payload).toBe(first.payload);
    expect(await within(Q1_MS, keptPlan(p.id))).toBe(first.payload);
    expect(await within(Q1_MS, keptOrders(p.id))).toBe(orders);
    expect(performance.now() - started).toBeLessThan(Q1_MS);
    release();
  });

  it("nudges once the refresh replaces it, even where nothing a page draws moved", async () => {
    const { p, release, at } = await past();
    const live = await import("./live");
    const nudge = vi.spyOn(live, "nudgeForWrite").mockImplementation(() => {});
    await keptPlanRead(p.id);
    expect(nudge).not.toHaveBeenCalled();
    release();
    await freshenPlan(p.id);
    expect(nudge).toHaveBeenCalledTimes(1);
    expect(Date.parse((await keptPlanRead(p.id)).readAt)).toBe(at);
  });

  it("nudges no tab where a refresh only time began replaces a reading under KEPT_MAX_MS with nothing a page draws moved", async () => {
    const p = await product();
    await keptPlanRead(p.id);
    await freshenPlan(p.id);
    const live = await import("./live");
    const nudge = vi.spyOn(live, "nudgeForWrite").mockImplementation(() => {});
    // A minute on: past the orders' bucket and the summary's age, short of KEPT_MAX_MS.
    clock.move(60_000);
    await keptPlanRead(p.id);
    await freshenPlan(p.id);
    expect(nudge).not.toHaveBeenCalled();
  });
});

/**
 * Plan's GET asked `?fresh` (AFK-5854): a press on one of Plan's todos reads
 * Plan again once its write has answered, and waits for the kept reading to
 * read that write, so its word holds until the row can draw the change.
 */
describe("planCaughtUp (AFK-5854)", () => {
  const refs = (plan: Awaited<ReturnType<typeof keptPlan>>) => plan?.upkeep.todos.map((t) => t.ref) ?? [];

  it("waits for a reading begun after a write made before it, where a plain look answers the old one", async () => {
    const p = await product();
    await keptPlanRead(p.id);
    await freshenPlan(p.id);
    const todo = await createTodo(p.id, "Pressed from Plan", BY_HUMAN);
    // A plain look, as the nudge's: answered at once from the reading kept before the write.
    expect(refs(await keptPlan(p.id))).not.toContain(todo.ref);
    await planCaughtUp(p.id);
    expect(refs(await keptPlan(p.id))).toContain(todo.ref);
  });

  it("waits STALE_WAIT_MS at most, leaving the old reading kept while the refresh goes on", async () => {
    const p = await product();
    await keptPlanRead(p.id);
    await freshenPlan(p.id);
    const todo = await createTodo(p.id, "Pressed while Plan is slow", BY_HUMAN);
    const held = plans.hold(forProduct(p.id));
    const real = globalThis.setTimeout;
    const waits: number[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms === STALE_WAIT_MS) waits.push(ms);
      return real(fn, ms === STALE_WAIT_MS ? 20 : ms, ...rest);
    }) as typeof setTimeout);
    await planCaughtUp(p.id);
    expect(waits).toEqual([STALE_WAIT_MS]);
    expect(refs(await keptPlan(p.id))).not.toContain(todo.ref);
    held.release();
    await planCaughtUp(p.id);
    expect(refs(await keptPlan(p.id))).toContain(todo.ref);
  });

  it("answers at once where the reading kept already read every write", async () => {
    const p = await product();
    // The clock held, so the reading's keep can't end at the orders' 10 s bucket between the freshen and the wait (AFK-9540).
    await keptPlanRead(p.id);
    await freshenPlan(p.id);
    // No refresh starts: one would fail, and log so.
    plans.fail(forProduct(p.id));
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    await planCaughtUp(p.id);
    expect(errors).not.toHaveBeenCalled();
  });
});

/**
 * Plan's GET with nothing kept, as after a boot (AFK-8781): a look that
 * asks with `PLAN_SAYS_READING` is answered within `PLAN_COLD_WAIT_MS`, that
 * the plan is still being read, and the refresh nudges once it lands; a
 * cold read that failed is answered as unread until afk reads it again.
 */
describe("planLook (AFK-8781)", () => {
  const route = planRoute();
  const look = async (id: string, query = PLAN_SAYS_READING) => {
    const res = await route.GET(new Request(`http://x/api/products/${id}/plan?rows=folded&${query}`), { params: Promise.resolve({ id }) }, EVERYTHING);
    return (await res.json()) as Record<string, unknown>;
  };

  it("answers a cold look within PLAN_COLD_WAIT_MS that the plan is still being read, and nudges once the reading lands", async () => {
    const p = await product();
    const held = plans.hold(forProduct(p.id));
    const started = performance.now();
    expect(await look(p.id)).toEqual({ reading: true });
    expect(performance.now() - started).toBeLessThan(PLAN_COLD_WAIT_MS + 500);
    const nudges = changeCount();
    held.release();
    await freshenPlan(p.id);
    expect(changeCount(), "the refresh a look gave up on nudged").toBeGreaterThan(nudges);
    // The memoised still-reading answer stood on the reading's generation, which the landing moved.
    expect((await look(p.id)).product).toMatchObject({ id: p.id });
  });

  it("answers the reading where it lands within the bound", async () => {
    const p = await product();
    // The read lands a macrotask after it starts, as a read of the store does under load, behind the bound's timer
    // and well inside it: with the summary the case settled kept, the cold read could land before any timer fires.
    const held = plans.hold(forProduct(p.id));
    void held.entered.then(() => setTimeout(held.release, 1));
    const answer = await planLook(p.id);
    expect("payload" in answer && answer.payload?.product.id).toBe(p.id);
  });

  it("answers the reading where it lands just past the bound, never a still-reading answer kept for it", async () => {
    const p = await product();
    const held = plans.hold(forProduct(p.id));
    // The bound's timer releases the read as it fires, and gives up only once the reading has landed, so the reading
    // lands as the look gives up on it, before the look reads what it has.
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms !== PLAN_COLD_WAIT_MS) return real(fn, ms, ...rest);
      return real(async () => {
        held.release();
        await freshenPlan(p.id);
        fn();
      }, 20);
    }) as typeof setTimeout);
    const first = await look(p.id);
    await freshenPlan(p.id);
    const next = await look(p.id);
    expect(next.product, `first look: ${JSON.stringify(first).slice(0, 40)}`).toMatchObject({ id: p.id });
  });

  it("answers a cold read that failed as unread until afk reads it again, starting it once", async () => {
    const p = await product();
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    const failing = forProduct(p.id);
    plans.fail(failing);
    const now = clock.now();
    const first = await look(p.id);
    expect(first).toEqual({ unread: true, retryAt: new Date(now + PLAN_FAILED_MS).toISOString() });
    expect(await look(p.id)).toEqual(first);
    expect(errors).toHaveBeenCalledTimes(1);
    // Once afk reads it again, PLAN_FAILED_MS on, a look that finds it read shows it.
    plans.unfail(failing);
    clock.set(now + PLAN_FAILED_MS);
    await freshenPlan(p.id);
    expect((await look(p.id)).product).toMatchObject({ id: p.id });
  });

  it("nudges where a cold read a look gave up on fails, and answers it as unread then", async () => {
    const p = await product();
    vi.spyOn(log, "error").mockImplementation(() => {});
    const held = plans.hold(forProduct(p.id));
    expect(await look(p.id)).toEqual({ reading: true });
    const nudges = changeCount();
    held.reject(new Error(STATEMENT_TIMEOUT));
    await freshenPlan(p.id);
    expect(changeCount()).toBeGreaterThan(nudges);
    expect(await look(p.id)).toMatchObject({ unread: true });
  });

  it("holds a look that doesn't ask, as a tab on the release before, until the reading lands", async () => {
    const p = await product();
    const held = plans.hold(forProduct(p.id));
    let answered: Record<string, unknown> | null = null;
    const pending = look(p.id, "").then((a) => (answered = a));
    // Past the bound a look that asks gives up at: the claim is a look that doesn't ask waits on, so its window is
    // the bound's own, on the real timers the bound runs on, with the read held throughout.
    await held.entered;
    await new Promise((r) => setTimeout(r, PLAN_COLD_WAIT_MS + 200));
    expect(answered).toBeNull();
    held.release();
    await pending;
    expect(answered!.product).toMatchObject({ id: p.id });
  });
});
