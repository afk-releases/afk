// AFK-5094. The cells' schedule kept off a look's path: a look reads it as
// last worked out and waits for nothing but where none is kept, a tried pace
// works out its own cell from the kept input, and a person's own write shows
// in the next answer.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { afterKept, everyCall, holdClock, settled, type HeldClock } from "./kept-testing";
import { createProduct } from "./store/bound/products";
import { setPace } from "./store/bound/roadmap";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import { macPerson } from "./people";
import { setLocalCeiling } from "./capacity";
import { clearOrders, queue } from "./order-testing";
import { forgetReads, readStamp } from "./read-memo";
import { ORDERS_KEEP_MS } from "./order-read";
import { cellSchedules } from "./order-horizon";
import { scheduleOf } from "./schedule-failed";
import { nudgeForWrite } from "./live";
import { countStatements } from "./store/connection";
import { log } from "./log";
// Loaded before any reading, as a server has it: a reading whose own work first loads it keeps the live map's fingerprint
// from before, and a look finds it moved from the start (AFK-9318).
import "./live-sessions";
import {
  BACKSTOP_MS,
  dropTried,
  FAILED_RETRY_MS,
  FAILED_STAND_MS,
  freshenSchedule,
  isScheduleUnread,
  isTriedDropped,
  keptSchedule,
  keptScheduleWithin,
  keptTried,
  orDropped,
  scheduleAfterWrite,
  shapeOf,
  wantTried,
} from "./schedule-kept";

/**
 * The shared orders' read, through the harness's seam (AFK-9705): a case
 * counts its calls, holds them before it reads or once it has, or fails
 * them. The kept schedule is one keep for every product, so a seam on it
 * matches every call (`everyCall`), and `afterKept` lets each one go and
 * waits for its refresh before the keep is forgotten.
 */
const orders = await vi.hoisted(async () => (await import("./kept-testing")).seam<[]>("sharedOrders"));

/** A product whose averages each read of the orders leaves unread, so its cell's schedule fails (AFK-11787), where a case names one. */
const unreadOf = vi.hoisted(() => ({ productId: null as string | null }));

vi.mock("./order-read", async (importOriginal) => {
  const real = await importOriginal<typeof import("./order-read")>();
  return {
    ...real,
    sharedOrders: async () => {
      const read = await orders.wrap(real.sharedOrders)();
      const pace = unreadOf.productId === null ? undefined : read.paces.get(unreadOf.productId);
      if (!pace) return read;
      const failed = { ...pace, averages: null, averagesFailed: new Error("the averages read timed out") };
      return { ...read, paces: new Map(read.paces).set(unreadOf.productId!, failed) };
    },
  };
});

/** A product at a pace, with a few todos queued. */
async function board(name: string) {
  await clearOrders();
  const p = await createProduct(`${name} ${Math.random()}`);
  await setPace(p.id, 20);
  const todos = [];
  for (let i = 0; i < 4; i++) todos.push(await createTodo(p.id, `work ${i}`, BY_HUMAN));
  await queue(todos.slice(0, 3).map((t) => t.id));
  return { p, todos };
}

/**
 * What moves beside the kept schedule brought to rest, the store's echoes
 * and the Inbox's summary among it (`settled`), before the first read a case
 * counts: the schedule stands on the summary's generation.
 */
const quiet = () => settled(freshenSchedule);

/** A tried pace's look under way: a few microtasks, and no turn of the loop, which would let the slicer finish it. */
const underWay = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** The clock, held for each case 1 ms into a 10 s bucket of the orders, and moved only where a case says. */
let clock: HeldClock;

beforeAll(async () => {
  await macPerson();
  await setLocalCeiling(3);
});

beforeEach(() => {
  clock = holdClock();
});

afterEach(async () => {
  unreadOf.productId = null;
  vi.restoreAllMocks();
  await afterKept({ seams: [orders], drain: freshenSchedule });
});

describe("the kept schedule (AFK-5094)", () => {
  it("answers a look after a write from the reading it holds, reading nothing, and the look after the refresh reads the write", async () => {
    const { p, todos } = await board("Kept look");
    await quiet();
    const first = await keptSchedule();
    expect(first.schedules.get(p.id)?.projection.todos[todos[3].ref]).toBeUndefined();

    await queue([todos[3].id]);
    const { value: look, count } = await countStatements(() => keptSchedule(), { warm: true });
    // The look waits for no orders, no schedule's input and no projection: it reads nothing at all.
    expect(count).toBe(0);
    expect(look.orders).toBe(first.orders);

    await freshenSchedule();
    const next = await keptSchedule();
    expect(next.orders).not.toBe(first.orders);
    expect(next.schedules.get(p.id)?.projection.todos[todos[3].ref]).toBeDefined();
  });

  it("starts one refresh however many looks find it outdated, and a look while it runs waits for none", async () => {
    await board("Kept flight");
    await quiet();
    await keptSchedule();
    await setPace((await board("Kept flight two")).p.id, 30);
    const held = orders.hold(everyCall);
    const before = orders.calls();
    const looks = await Promise.all([keptSchedule(), keptSchedule(), keptSchedule()]);
    expect(new Set(looks.map((l) => l.orders)).size).toBe(1);
    expect(orders.calls() - before).toBe(1);
    held.release();
    await freshenSchedule();
  });

  it("waits, after a write, for a refresh begun after it, never for the one on its way that read before it (AFK-8866)", async () => {
    const { p, todos } = await board("Kept race");
    await quiet();
    await keptSchedule();
    // A look starts a refresh that has read the orders, and is held there while a write lands.
    await setPace(p.id, 30);
    const held = orders.hold(everyCall, "after");
    const before = orders.calls();
    void freshenSchedule();
    await held.entered;
    await queue([todos[3].id]);
    void freshenSchedule();
    const caughtUp = Promise.all([freshenSchedule(), freshenSchedule()]);
    // Only the held flight waits: the one after it reads through.
    held.release();
    await caughtUp;
    // The held flight and the one refresh after it, however many looks and awaits came while it ran, counted
    // before the look (AFK-9285).
    expect(orders.calls() - before).toBe(2);
    expect((await keptSchedule()).schedules.get(p.id)?.projection.todos[todos[3].ref]).toBeDefined();
  });

  it("starts no refresh on a nudge alone, its own included", async () => {
    await board("Kept nudge");
    // The clock held, since a reading stands only to the end of the orders' bucket: one worked out just before it ends
    // is outdated by time alone (AFK-9278).
    await quiet();
    const first = await keptSchedule();
    await freshenSchedule();
    const stamp = readStamp();
    nudgeForWrite();
    const before = orders.calls();
    await freshenSchedule();
    expect(orders.calls()).toBe(before);
    expect((await keptSchedule()).orders).toBe(first.orders);
    expect(readStamp()).toBe(stamp);
  });

  it("bumps what a memoised answer stands on once a refresh lands, and nudges where a write began it", async () => {
    const { todos } = await board("Kept bump");
    await quiet();
    await keptSchedule();
    const live = await import("./live");
    const nudge = vi.spyOn(live, "nudgeForWrite");
    await queue([todos[3].id]);
    nudge.mockClear();
    await freshenSchedule();
    expect(nudge).toHaveBeenCalled();
  });

  it("works a tried pace out from the kept input alone, as cellSchedules would at the reading's instant, and keeps it for the next ask", async () => {
    const { p } = await board("Kept tried");
    await quiet();
    const kept = await keptSchedule();
    const want = (await cellSchedules(kept.orders, kept.orders.at, { productId: p.id, perDay: 75 })).get(p.id)!;
    // The clock held at the reading's instant: a loaded runner past the end of the orders' bucket would find the
    // reading outdated, and its look start a refresh that reads the orders again (AFK-9318).
    expect(clock.now()).toBe(Date.parse(kept.age.readAt));
    const before = orders.calls();
    const { value: tried, count } = await countStatements(() => keptTried(p.id, 75), { warm: true });
    expect(count).toBe(0);
    expect(orders.calls()).toBe(before);
    expect(tried.schedule?.perDay).toBe(75);
    expect(tried.schedule?.projection).toEqual(want.projection);
    expect((await keptTried(p.id, 75)).schedule).toBe(tried.schedule);
  });

  it("works out only the pace a run of tried paces rests on, dropping each pace its viewer has stepped past (AFK-11366)", async () => {
    const { p } = await board("Kept run");
    await quiet();
    const kept = await keptSchedule();
    // A stepper pressed down nine times from $30 a day, each pace asked, as a route asks it, before the one before answers.
    const paces = Array.from({ length: 10 }, (_, i) => 30 - i);
    const run = await Promise.allSettled(
      paces.map((perDay) => {
        wantTried(p.id, "ada", perDay);
        return keptTried(p.id, perDay);
      }),
    );
    expect(run.slice(0, -1).every((r) => r.status === "rejected" && isTriedDropped(r.reason))).toBe(true);
    const last = run.at(-1)!;
    expect(last.status).toBe("fulfilled");
    const want = (await cellSchedules(kept.orders, kept.orders.at, { productId: p.id, perDay: 21 })).get(p.id)!;
    const rested = (last as PromiseFulfilledResult<Awaited<ReturnType<typeof keptTried>>>).value.schedule;
    expect(rested?.perDay).toBe(21);
    expect(rested?.projection).toEqual(want.projection);
    // What a look answers 409 for, and nothing else.
    expect(await orDropped(Promise.reject((run[0] as PromiseRejectedResult).reason))).toBe("dropped");
    const other = new Error("the store is down");
    await expect(orDropped(Promise.reject(other))).rejects.toBe(other);
  });

  it("keeps a pace another viewer still wants, shares one run between looks at one pace, and drops them all at a chosen pace (AFK-11366)", async () => {
    const { p } = await board("Kept viewers");
    await quiet();
    await keptSchedule();
    // Ada tries $30 and Bo $29; Ada steps on to $28, and only her $30 is dropped.
    wantTried(p.id, "ada", 30);
    const ada = keptTried(p.id, 30);
    wantTried(p.id, "bo", 29);
    const bo = keptTried(p.id, 29);
    // Both in the slicer's queue, as a look finds them, when Ada's next pace drops hers.
    await underWay();
    wantTried(p.id, "ada", 28);
    const [adaThen, boNow, adaNow] = await Promise.allSettled([ada, bo, keptTried(p.id, 28)]);
    expect(adaThen.status === "rejected" && isTriedDropped(adaThen.reason)).toBe(true);
    expect(boNow.status === "fulfilled" && boNow.value.schedule?.perDay).toBe(29);
    expect(adaNow.status === "fulfilled" && adaNow.value.schedule?.perDay).toBe(28);
    // Plan's look and the popover's at one pace share one.
    wantTried(p.id, "ada", 27);
    const [plan, popover] = await Promise.all([keptTried(p.id, 27), keptTried(p.id, 27)]);
    expect(plan.schedule).toBe(popover.schedule);
    // A chosen pace drops every pace still being tried, as the pace's PUT does before its refreshes.
    wantTried(p.id, "bo", 12);
    const trying = keptTried(p.id, 12);
    await underWay();
    dropTried(p.id);
    await expect(trying).rejects.toSatisfy(isTriedDropped);
    // And forgets what each viewer last tried, so the next pace is worked out whoever asks.
    expect((await keptTried(p.id, 11)).schedule?.perDay).toBe(11);
  });

  it("shows a chosen pace and a placed row in the next answer after the write's own refresh", async () => {
    const { p, todos } = await board("Kept write");
    await keptSchedule();
    await setPace(p.id, 40);
    await queue([todos[3].id]);
    await scheduleAfterWrite();
    const look = await keptSchedule();
    expect(look.schedules.get(p.id)?.perDay).toBe(40);
    expect(look.schedules.get(p.id)?.projection.todos[todos[3].ref]).toBeDefined();
  });

  it("says when a reading was worked out, and from when it counts as old", async () => {
    await board("Kept age");
    const { age } = await keptSchedule();
    expect(Date.parse(age.readAt)).toBe(clock.now());
    expect(Date.parse(age.oldAt) - Date.parse(age.readAt)).toBe(BACKSTOP_MS);
  });

  it("is one keep for every copy of its modules, so a schedule one copy worked out is tried by another (2.15)", async () => {
    const { p } = await board("Kept copies");
    vi.resetModules();
    const one = await import("./schedule-kept");
    vi.resetModules();
    const two = await import("./schedule-kept");
    expect(one).not.toBe(two);
    const kept = await one.keptSchedule();
    // The other copy reads the reading the first kept, and works none out of its own: the shared orders' memo would
    // hand a refresh of its own the same orders.
    const calls = orders.calls();
    expect((await two.keptSchedule()).orders).toBe(kept.orders);
    expect(orders.calls(), "the second copy read the first's keep").toBe(calls);
    expect((await two.keptTried(p.id, 75)).schedule?.perDay).toBe(75);
  });

  it("names what a page draws in its shape: each product's head, its next starts and its cell", async () => {
    const { p, todos } = await board("Kept shape");
    const shape = shapeOf(await keptSchedule());
    expect(shape).toContain(p.id);
    expect(shape).toContain(todos[0].ref);
  });
});

describe("the kept schedule where nothing is kept yet", () => {
  it("has Activity's look wait its bound at most, then answer without it while the refresh goes on", async () => {
    await board("Kept cold");
    const held = orders.hold(everyCall);
    expect(await keptScheduleWithin(20)).toBeNull();
    held.release();
    await freshenSchedule();
    expect(await keptScheduleWithin(20)).not.toBeNull();
  });
});

describe("the kept schedule when a refresh fails", () => {
  it("answers the last good reading while refreshes fail, logs each failure once, and lets the failure through past its stand", async () => {
    await board("Kept failing");
    await quiet();
    const good = await keptSchedule();
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    await setPace((await board("Kept failing two")).p.id, 30);
    orders.fail(everyCall);
    await freshenSchedule();
    expect(errors).toHaveBeenCalledTimes(1);
    expect((await keptSchedule()).orders).toBe(good.orders);
    // No look starts another refresh within the retry's minute.
    const calls = orders.calls();
    await freshenSchedule();
    expect(orders.calls()).toBe(calls);

    // Past the retry's minute, and so past the orders' bucket and the summary's age too.
    const now = clock.now();
    clock.set(now + FAILED_RETRY_MS + 1);
    expect((await keptSchedule()).orders).toBe(good.orders);
    await freshenSchedule();
    expect(errors).toHaveBeenCalledTimes(2);
    // Past the failure's stand.
    clock.set(now + FAILED_STAND_MS + 1);
    await expect(keptSchedule()).rejects.toThrow("statement timeout");

    orders.unfail(everyCall);
    // Past the stand's last retry.
    clock.set(now + FAILED_STAND_MS + FAILED_RETRY_MS + 2);
    expect((await keptSchedule()).orders).not.toBe(good.orders);
  });

  it("answers Activity's look that it couldn't read the schedule, and when it reads again, where nothing good answers (AFK-8807)", async () => {
    await board("Kept failing within");
    vi.spyOn(log, "error").mockImplementation(() => {});
    orders.fail(everyCall);
    // A refresh that fails inside the wait is the answer, never the raw error.
    const first = await keptScheduleWithin(1_000).catch((e: unknown) => e);
    expect(isScheduleUnread(first)).toBe(true);
    const retryAt = (first as { retryAt: number }).retryAt;
    expect(retryAt).toBe(clock.now() + FAILED_RETRY_MS);
    // Within the minute, the same answer and no read.
    const calls = orders.calls();
    const again = await keptScheduleWithin(1_000).catch((e: unknown) => e);
    expect((again as { retryAt: number }).retryAt).toBe(retryAt);
    expect(orders.calls()).toBe(calls);
    // Past it, and past the orders' bucket, the look reads again.
    orders.unfail(everyCall);
    clock.set(retryAt + 1);
    expect(await keptScheduleWithin(1_000)).not.toBeNull();
    expect(orders.calls()).toBe(calls + 1);
  });

  it("answers Activity's look as one with nothing kept once refreshes have failed past their stand (AFK-8807)", async () => {
    await board("Kept failing warm");
    expect(await keptScheduleWithin(1_000)).not.toBeNull();
    vi.spyOn(log, "error").mockImplementation(() => {});
    await setPace((await board("Kept failing warm two")).p.id, 30);
    orders.fail(everyCall);
    await freshenSchedule();
    // Inside the stand, the last good reading answers.
    expect(await keptScheduleWithin(1_000)).not.toBeNull();
    // Past the failure's stand.
    const now = clock.now();
    clock.set(now + FAILED_STAND_MS + 1);
    expect(isScheduleUnread(await keptScheduleWithin(1_000).catch((e: unknown) => e))).toBe(true);
    // A refresh slower than the wait, past the stand's last retry, answers that the reading is under way.
    orders.unfail(everyCall);
    const held = orders.hold(everyCall);
    clock.set(now + FAILED_STAND_MS + FAILED_RETRY_MS + 2);
    expect(await keptScheduleWithin(20)).toBeNull();
    held.release();
  });

  it("answers the failure where nothing is kept", async () => {
    await board("Kept failing cold");
    vi.spyOn(log, "error").mockImplementation(() => {});
    orders.fail(everyCall);
    await expect(keptSchedule()).rejects.toThrow("statement timeout");
    await expect(keptSchedule()).rejects.toThrow("statement timeout");
  });
});

describe("the kept schedule once it is forgotten (AFK-14747)", () => {
  /** Matches the first call from now alone: the read a case leaves on its way, and none after it. */
  const firstCall = () => {
    let first = true;
    return () => {
      const was = first;
      first = false;
      return was;
    };
  };

  /**
   * A reading on its way when the keep is forgotten, as a case can leave one for the next: begun by `start`
   * with the clock past the orders' bucket, so its orders read later than the next reading's, and held once it
   * has read them. Forgotten as each case's `forgetReads` forgets, with the clock back, and a product made after.
   */
  async function strayAcrossForget(name: string, start: () => Promise<void>) {
    await board(name);
    await quiet();
    await keptSchedule();
    const held = orders.hold(firstCall(), "after");
    clock.move(ORDERS_KEEP_MS + 1);
    const stray = start();
    await held.entered;
    forgetReads();
    clock.set(clock.at);
    const after = await board(`${name} after`);
    return { held, stray, after };
  }

  it("keeps the reading worked out after the forget when a refresh begun before it lands later, its orders read later", async () => {
    const { held, stray, after } = await strayAcrossForget("Kept forgotten", freshenSchedule);
    await freshenSchedule();
    held.release();
    await stray;
    expect((await keptSchedule()).schedules.get(after.p.id)?.projection.todos[after.todos[0].ref]).toBeDefined();
  });

  it("records no failure of a refresh begun before the forget, so Activity's look reads afresh rather than answer it couldn't", async () => {
    vi.spyOn(log, "error").mockImplementation(() => {});
    const { held, stray, after } = await strayAcrossForget("Kept forgotten failing", freshenSchedule);
    held.reject(new Error("canceling statement due to statement timeout"));
    await stray;
    const look = await keptScheduleWithin(1_000).catch((e: unknown) => e);
    expect(isScheduleUnread(look)).toBe(false);
    expect((look as Awaited<ReturnType<typeof keptScheduleWithin>>)?.schedules.get(after.p.id)?.projection.todos[after.todos[0].ref]).toBeDefined();
  });

  it("keeps the reading worked out after the forget when a write's reading begun before it lands later", async () => {
    const { held, stray, after } = await strayAcrossForget("Kept forgotten write", () => scheduleAfterWrite(10_000));
    await freshenSchedule();
    held.release();
    await stray;
    expect((await keptSchedule()).schedules.get(after.p.id)?.projection.todos[after.todos[0].ref]).toBeDefined();
  });
});

describe("the kept schedule where a cell's schedule failed (AFK-11787)", () => {
  /** A board whose kept reading settled with its product's cell failing. */
  async function failedCell(name: string) {
    const made = await board(name);
    vi.spyOn(log, "warn").mockImplementation(() => {});
    unreadOf.productId = made.p.id;
    await quiet();
    const kept = await keptSchedule();
    expect(() => scheduleOf(kept.schedules, made.p.id)).toThrow("couldn't be read");
    return made;
  }

  it("answers a look past the cell's retry, with no look between, from the refresh it waits for, with the cell's dates", async () => {
    const { p, todos } = await failedCell("Kept cell failing");
    unreadOf.productId = null;
    clock.move(FAILED_RETRY_MS + 1);
    const look = await keptSchedule();
    expect(look.retryAt).toBeUndefined();
    expect(scheduleOf(look.schedules, p.id)?.projection.todos[todos[0].ref]?.startsAt).toBeTruthy();
  });

  it("answers Activity's look past the retry that Up next is still being read while the refresh is slower than its wait, then with the cell's dates", async () => {
    const { p, todos } = await failedCell("Kept cell failing slow");
    const retryAt = (await keptScheduleWithin(1_000))!.retryAt!;
    unreadOf.productId = null;
    const held = orders.hold(everyCall);
    clock.set(retryAt + 1);
    expect(await keptScheduleWithin(20)).toBeNull();
    held.release();
    await freshenSchedule();
    const look = (await keptScheduleWithin(20))!;
    expect(scheduleOf(look.schedules, p.id)?.projection.todos[todos[0].ref]?.startsAt).toBeTruthy();
  });

  it("names the retry a minute after the reading settled, and a cell still failing hours later names a retry after the look", async () => {
    await failedCell("Kept cell still failing");
    const retryAt = (await keptScheduleWithin(1_000))!.retryAt!;
    expect(retryAt).toBe(clock.now() + FAILED_RETRY_MS);
    clock.set(retryAt + 5 * 60 * 60_000);
    const look = (await keptScheduleWithin(1_000))!;
    expect(look.retryAt).toBe(clock.now() + FAILED_RETRY_MS);
  });
});
