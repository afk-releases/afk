import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { BY_HUMAN } from "../domain/todos";
import { TEST_DB } from "./test-store";
import { GATEWAY_HOLDS_MS } from "./limit-readings";

/**
 * The account's own utilisation, and the share rule it feeds (AFK-316).
 */
async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("Widget");
  const todo = await store.createTodo(product.id, "A thing", BY_HUMAN);
  return { store, product, todo };
}

/** A `rate_limit_event` payload shaped as the CLI emits one — resetsAt in epoch seconds. */
function rateLimitEvent(opts: {
  fiveHour?: { utilization: number; resetsAt: number };
  sevenDay?: { utilization: number; resetsAt: number };
}) {
  const unifiedWindows: Record<string, { utilization: number; resetsAt: number }> = {};
  if (opts.fiveHour) unifiedWindows.five_hour = opts.fiveHour;
  if (opts.sevenDay) unifiedWindows.seven_day = opts.sevenDay;
  return {
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      unifiedWindows,
    },
  };
}

const init = (pid: string) => ({
  type: "system",
  subtype: "init",
  session_id: "cli-1",
  messaging_socket_path: `/tmp/cc-socks/${pid}.sock`,
});

const result = (cum: number) => ({ type: "result", total_cost_usd: cum });

/** Two of the three seven-day resets this board has ever observed, as ISO text (what the store stores). */
const R1 = "2026-09-14T21:00:00.000Z";
const R2 = "2026-09-21T21:00:00.000Z";
/** The same two, as the SDK actually reports them — epoch seconds. */
const R1_SECS = Math.floor(Date.parse(R1) / 1000);

const addMs = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

describe("recordLimitReading", () => {
  it("writes a reading", async () => {
    const { store } = await board();
    await store.recordLimitReading({
      accountId: "default",
      at: "2026-09-15T00:00:00.000Z",
      window: "seven_day",
      resetsAt: R2,
      utilization: 0.1,
    });
    expect(await store.latestReading("seven_day")).toMatchObject({ utilization: 0.1 });
  });

  it("writes nothing for a repeat of the same window, resetsAt and utilisation", async () => {
    const { store } = await board();
    const entry = { window: "seven_day" as const, resetsAt: R2, utilization: 0.1 };
    await store.recordLimitReading({ accountId: "default", ...entry, at: "2026-09-15T00:00:00.000Z" });
    await store.recordLimitReading({ accountId: "default", ...entry, at: "2026-09-15T01:00:00.000Z" });
    // The natural key is unchanged, so the second write is dropped — the
    // reading still carries the earlier timestamp.
    expect((await store.latestReading("seven_day"))?.at).toBe("2026-09-15T00:00:00.000Z");
  });

  it("writes a fresh row the moment either the window's utilisation or resetsAt moves", async () => {
    const { store } = await board();
    await store.recordLimitReading({ accountId: "default", at: "2026-09-15T00:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.1 });
    await store.recordLimitReading({ accountId: "default", at: "2026-09-15T01:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.2 });
    expect(await store.latestReading("seven_day")).toMatchObject({ at: "2026-09-15T01:00:00.000Z", utilization: 0.2 });
  });
});

describe("recordLimitReadings (AFK-726)", () => {
  it("writes every window one event carries at once, each kept or dropped as one alone would be", async () => {
    const { store } = await board();
    const at = "2026-09-15T00:00:00.000Z";
    const later = "2026-09-15T01:00:00.000Z";
    await store.recordLimitReadings([
      { accountId: "default", at, window: "five_hour", resetsAt: "2026-09-15T04:00:00.000Z", utilization: 0.3 },
      { accountId: "default", at, window: "seven_day", resetsAt: R2, utilization: 0.1 },
    ]);
    expect(await store.latestReading("five_hour")).toMatchObject({ at, utilization: 0.3 });
    expect(await store.latestReading("seven_day")).toMatchObject({ at, utilization: 0.1 });
    // The week has not moved, so its repeat is dropped; the five hours has.
    await store.recordLimitReadings([
      { accountId: "default", at: later, window: "five_hour", resetsAt: "2026-09-15T04:00:00.000Z", utilization: 0.4 },
      { accountId: "default", at: later, window: "seven_day", resetsAt: R2, utilization: 0.1 },
    ]);
    expect(await store.latestReading("five_hour")).toMatchObject({ at: later, utilization: 0.4 });
    expect((await store.latestReading("seven_day"))?.at).toBe(at);
    await store.recordLimitReadings([]);
  });
});

describe("a pod's reading of a week the gateway read (AFK-6151)", () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const resets = new Date(Date.now() + 3 * 86_400_000).toISOString();
  const week = { accountId: "default", window: "seven_day" as const, resetsAt: resets };

  it("is dropped, whether it reads lower or names a reset already past", async () => {
    const { store } = await board();
    await store.recordGatewayLimitReadings([{ ...week, at: ago(60_000), utilization: 0.9 }]);
    await store.recordLimitReadings([{ ...week, at: ago(1_000), utilization: 0.1 }], { pod: true });
    await store.recordLimitReadings([{ ...week, at: ago(1_000), resetsAt: ago(3_600_000), utilization: 0 }], { pod: true });
    expect(await store.latestReading("seven_day")).toMatchObject({ resetsAt: resets, utilization: 0.9 });
  });

  it("leaves a window the gateway didn't read, and a reading afk took itself, standing", async () => {
    const { store } = await board();
    const fiveHours = { accountId: "default", window: "five_hour" as const, resetsAt: new Date(Date.now() + 3_600_000).toISOString() };
    await store.recordGatewayLimitReadings([{ ...week, at: ago(60_000), utilization: 0.9 }]);
    await store.recordLimitReadings([{ ...fiveHours, at: ago(1_000), utilization: 0.2 }], { pod: true });
    expect(await store.latestReading("five_hour")).toMatchObject({ utilization: 0.2 });
    // Check's turn and the ready sweep's run on the hub, not in a pod.
    await store.recordLimitReadings([{ ...week, at: ago(500), utilization: 0.95 }]);
    expect(await store.latestReading("seven_day")).toMatchObject({ utilization: 0.95 });
  });

  it("is dropped for the five hours too, once the gateway read them", async () => {
    const { store } = await board();
    const fiveHours = { accountId: "default", window: "five_hour" as const, resetsAt: new Date(Date.now() + 3_600_000).toISOString() };
    await store.recordGatewayLimitReadings([
      { ...fiveHours, at: ago(60_000), utilization: 0.96 },
      { ...week, at: ago(60_000), utilization: 0.5 },
    ]);
    await store.recordLimitReadings([{ ...fiveHours, at: ago(1_000), utilization: 0.1 }, { ...week, at: ago(1_000), utilization: 0.1 }], { pod: true });
    expect(await store.latestReading("five_hour")).toMatchObject({ utilization: 0.96 });
    expect(await store.latestReading("seven_day")).toMatchObject({ utilization: 0.5 });
  });

  it("stands again once the gateway hasn't read the week for an hour", async () => {
    const { store } = await board();
    await store.recordGatewayLimitReadings([{ ...week, at: ago(GATEWAY_HOLDS_MS + 60_000), utilization: 0.9 }]);
    await store.recordLimitReadings([{ ...week, at: ago(1_000), utilization: 0.92 }], { pod: true });
    expect(await store.latestReading("seven_day")).toMatchObject({ utilization: 0.92 });
  });

  it("stores only a batch's changes, in time order, and stamps the window read", async () => {
    const { store } = await board();
    const base = Date.now() - 600_000;
    const t = (s: number) => new Date(base + s * 1000).toISOString();
    await store.recordGatewayLimitReadings([
      { ...week, at: t(3), utilization: 0.41 },
      { ...week, at: t(1), utilization: 0.4 },
      { ...week, at: t(2), utilization: 0.4 },
      { ...week, at: t(4), utilization: 0.41 },
    ]);
    expect(await store.latestReading("seven_day")).toMatchObject({ at: t(3), readAt: t(4), utilization: 0.41 });
  });
});

describe("when a window was last read (AFK-2692)", () => {
  const T = "2026-09-15T00:00:00.000Z";
  const week = { accountId: "default", window: "seven_day" as const, resetsAt: R2, utilization: 0.84 };

  it("moves on an unchanged reading, while writing no reading row", async () => {
    const { store } = await board();
    await store.recordLimitReading({ ...week, at: T });
    const later = addMs(T, 2 * 24 * 60 * 60 * 1000);
    await store.recordLimitReading({ ...week, at: later });
    // The figure didn't change, so the log keeps its first row, and the
    // window reads as read two days later.
    expect(await store.latestReading("seven_day")).toMatchObject({ at: T, readAt: later, utilization: 0.84 });
    expect((await store.limitGaugeStatus(addMs(later, 60_000))).week).toMatchObject({ readAt: later, stale: false });
  });

  it("is stamped at most once a minute through a burst of identical events", async () => {
    const { store } = await board();
    for (const s of [0, 10, 30, 59]) await store.recordLimitReading({ ...week, at: addMs(T, s * 1000) });
    // One write, the first: every repeat inside the minute is held in memory.
    expect((await store.latestReading("seven_day"))?.readAt).toBe(T);
    await store.recordLimitReading({ ...week, at: addMs(T, 61_000) });
    expect((await store.latestReading("seven_day"))?.readAt).toBe(addMs(T, 61_000));
  });

  it("takes one batch holding the same window twice, stamping its latest", async () => {
    const { store } = await board();
    await store.recordLimitReadings([
      { ...week, at: T },
      { ...week, utilization: 0.9, at: addMs(T, 3_600_000) },
    ]);
    expect((await store.latestReading("seven_day"))?.readAt).toBe(addMs(T, 3_600_000));
  });

  it("is the changed reading's own time where the figure moved inside the minute", async () => {
    const { store } = await board();
    await store.recordLimitReading({ ...week, at: T });
    await store.recordLimitReading({ ...week, utilization: 0.85, at: addMs(T, 20_000) });
    expect((await store.latestReading("seven_day"))?.readAt).toBe(addMs(T, 20_000));
  });
});

describe("the backfill", () => {
  it("re-derives readings from stored rate_limit_event messages, both windows at once", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.appendSessionEvent(
      s.id,
      "sdk",
      rateLimitEvent({
        fiveHour: { utilization: 0.14, resetsAt: R1_SECS - 3 * 60 * 60 },
        sevenDay: { utilization: 0.33, resetsAt: R1_SECS },
      }),
    );
    expect(await store.backfillLimitReadings()).toBe(2);
    expect(await store.latestReading("seven_day")).toMatchObject({ utilization: 0.33 });
    expect(await store.latestReading("five_hour")).toMatchObject({ utilization: 0.14 });
  });

  it("ignores an event with no unifiedWindows — the account was not yet reporting it", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.appendSessionEvent(s.id, "sdk", {
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed" },
    });
    expect(await store.backfillLimitReadings()).toBe(0);
  });

  it("is idempotent", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.appendSessionEvent(
      s.id,
      "sdk",
      rateLimitEvent({ sevenDay: { utilization: 0.5, resetsAt: R1_SECS } }),
    );
    expect(await store.backfillLimitReadings()).toBe(1);
    expect(await store.backfillLimitReadings()).toBe(0);
  });
});

/*
 * AFK-852: a provider-side reset that keeps the window's resetsAt sends the
 * readings back down through values the window already passed. Each one is
 * a change from the newest, and is stored.
 */
describe("a limits reset inside one window", () => {
  const RUN = [0.1, 0.97, 1, 0, 0.05];
  const hour = 60 * 60 * 1000;
  const atOf = (i: number) => addMs("2026-09-15T00:00:00.000Z", i * hour);

  it("stores every reading after the reset, and answers the newest", async () => {
    const { store } = await board();
    for (const [i, utilization] of RUN.entries()) {
      await store.recordLimitReading({ accountId: "default", at: atOf(i), window: "seven_day", resetsAt: R2, utilization });
    }
    expect(await store.latestReading("seven_day")).toMatchObject({ at: atOf(4), utilization: 0.05 });
    // A repeat of the newest writes nothing: the reading keeps its time.
    await store.recordLimitReading({ accountId: "default", at: atOf(5), window: "seven_day", resetsAt: R2, utilization: 0.05 });
    expect(await store.latestReading("seven_day")).toMatchObject({ at: atOf(4), utilization: 0.05 });
  });

  it("still writes a window that rolls over at the same utilisation", async () => {
    const { store } = await board();
    await store.recordLimitReading({ accountId: "default", at: atOf(0), window: "seven_day", resetsAt: R1, utilization: 0.1 });
    await store.recordLimitReading({ accountId: "default", at: atOf(1), window: "seven_day", resetsAt: R2, utilization: 0.1 });
    expect(await store.latestReading("seven_day")).toMatchObject({ at: atOf(1), resetsAt: R2 });
  });

  it("prices the window on the 95 points it rose, not on last − first", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    for (const [i, utilization] of RUN.entries()) {
      await store.recordLimitReading({ accountId: "default", at: atOf(i), window: "seven_day", resetsAt: R2, utilization });
    }
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: 1, at: atOf(2), cumUsd: 190, cliProcess: "p" });
    const [window] = await store.limitWindows({ from: addMs(R2, -1000), to: addMs(R2, -1000) });
    expect(window.rateSource).toBe("read");
    expect(window.usdPerPoint).toBeCloseTo(190 / 95, 5);
    expect(window.utilization).toBeCloseTo(0.05);
  });

  it("is what the backfill recovers from the log, once", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    // The repeat at the end is one more turn on an account that did not move.
    for (const utilization of [...RUN, 0.05]) {
      await store.appendSessionEvent(s.id, "sdk", rateLimitEvent({ sevenDay: { utilization, resetsAt: R1_SECS } }));
      // A row's key is its event's instant, so keep each event its own.
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(await store.backfillLimitReadings()).toBe(5);
    expect(await store.latestReading("seven_day")).toMatchObject({ utilization: 0.05 });
    expect(await store.backfillLimitReadings()).toBe(0);
  });
});

describe("limitWindows", () => {
  it("prices a window on the delta between its first and last reading, not the whole span", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    const at1 = "2026-09-14T22:00:00.000Z";
    const at2 = "2026-09-21T20:00:00.000Z";
    await store.recordLimitReading({ accountId: "default", at: at1, window: "seven_day", resetsAt: R2, utilization: 0 });
    await store.recordLimitReading({ accountId: "default", at: at2, window: "seven_day", resetsAt: R2, utilization: 0.98 });
    // $98 spent between the two readings, at exactly $1/point.
    await store.appendSessionEvent(s.id, "sdk", init("1"));
    const r = await store.appendSessionEvent(s.id, "sdk", result(98));
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: r.seq, at: at1, cumUsd: 98, cliProcess: "/tmp/cc-socks/1.sock" });
    const [window] = await store.limitWindows({ from: addMs(R2, -1000), to: addMs(R2, -1000) });
    expect(window.usdPerPoint).toBeCloseTo(1, 5);
    expect(window.rateSource).toBe("read");
    expect(window.utilization).toBeCloseTo(0.98);
  });

  it("borrows the nearest window's rate when this one has too little movement to price", async () => {
    const { store, todo } = await board();
    // A window with a rate: 7 days before the target, worth 100 points for $100.
    await store.recordLimitReading({ accountId: "default", at: "2026-09-07T22:00:00.000Z", window: "seven_day", resetsAt: R1, utilization: 0 });
    await store.recordLimitReading({ accountId: "default", at: "2026-09-14T20:00:00.000Z", window: "seven_day", resetsAt: R1, utilization: 1 });
    // The $100 the readings watched — a rate needs both halves; readings the
    // ledger saw no spend across price nothing (`ownWindowRate`).
    const s = await store.createSession("todo", todo.id, "Do");
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: 1, at: "2026-09-10T00:00:00.000Z", cumUsd: 100, cliProcess: "p" });
    // The target window: one reading only, nothing to divide by.
    await store.recordLimitReading({ accountId: "default", at: "2026-09-15T00:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.1 });
    // `from: R1` starts exactly on the rated window's own boundary, so the
    // target window (R1 → R2) is the only one this query touches.
    const [target] = await store.limitWindows({ from: R1, to: addMs(R2, -1000) });
    expect(target.rateSource).toBe("nearest");
    expect(target.usdPerPoint).toBeCloseTo(1);
  });
});

describe("spendShare", () => {
  it("gives a bucket points priced at its own window's rate", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.recordLimitReading({ accountId: "default", at: "2026-09-14T22:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0 });
    await store.recordLimitReading({ accountId: "default", at: "2026-09-21T20:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.5 }); // 50 points
    await store.appendSessionEvent(s.id, "sdk", init("1"));
    const r = await store.appendSessionEvent(s.id, "sdk", result(100));
    await store.recordTurnSpend({
      accountId: "default",
      sessionId: s.id,
      eventSeq: r.seq,
      at: "2026-09-15T00:00:00.000Z",
      cumUsd: 100,
      cliProcess: "/tmp/cc-socks/1.sock",
    });
    const [share] = await store.spendShare({ todoId: todo.id, from: R1, to: R2 });
    // $100 over 50 points = $2/point, so $100 is 50 points.
    expect(share.costUsd).toBeCloseTo(100);
    expect(share.points).toBeCloseTo(50);
    expect(share.approx).toBe(false);
  });

  it("prices nothing when no reading has ever been stored, but still carries the dollars (AFK-429)", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.appendSessionEvent(s.id, "sdk", init("1"));
    const r = await store.appendSessionEvent(s.id, "sdk", result(10));
    await store.recordTurnSpend({
      accountId: "default",
      sessionId: s.id,
      eventSeq: r.seq,
      at: "2026-09-15T00:00:00.000Z",
      cumUsd: 10,
      cliProcess: "/tmp/cc-socks/1.sock",
    });
    // No window to price against, so no points. The dollars are real,
    // though: the account may simply not have reported yet, and a todo whose
    // client moved accounts must not lose that half of its cost.
    expect(await store.spendShare({ todoId: todo.id, from: R1, to: R2 })).toMatchObject([
      { costUsd: 10, rows: 1, points: 0, approx: true },
    ]);
  });

  it("sums points across a query that spans two windows, each on its own rate", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    // Window A: resets R1, $1/point (100 points for $100).
    await store.recordLimitReading({ accountId: "default", at: "2026-09-07T22:00:00.000Z", window: "seven_day", resetsAt: R1, utilization: 0 });
    await store.recordLimitReading({ accountId: "default", at: "2026-09-14T20:00:00.000Z", window: "seven_day", resetsAt: R1, utilization: 0.1 });
    // Window B: resets R2, $2/point (10 points for $20).
    await store.recordLimitReading({ accountId: "default", at: "2026-09-14T22:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0 });
    await store.recordLimitReading({ accountId: "default", at: "2026-09-21T20:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.1 });
    await store.appendSessionEvent(s.id, "sdk", init("1"));
    // $10 in window A — 10 points at $1/point.
    const rA = await store.appendSessionEvent(s.id, "sdk", result(10));
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: rA.seq, at: "2026-09-10T00:00:00.000Z", cumUsd: 10, cliProcess: "/tmp/cc-socks/1.sock" });
    // $20 more in window B — 10 points at $2/point.
    const rB = await store.appendSessionEvent(s.id, "sdk", result(30));
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: rB.seq, at: "2026-09-16T00:00:00.000Z", cumUsd: 30, cliProcess: "/tmp/cc-socks/1.sock" });
    // From window A's own start, so both the 09-10 and the 09-16 spend fall
    // inside the queried range.
    const [share] = await store.spendShare({ todoId: todo.id, from: "2026-09-07T21:00:00.000Z", to: R2 });
    expect(share.costUsd).toBeCloseTo(30);
    expect(share.points).toBeCloseTo(20);
  });
});

describe("spendShare, distinct counts", () => {
  it("counts a session once when its turns straddle a weekly reset", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.recordLimitReading({ accountId: "default", at: "2026-09-07T22:00:00.000Z", window: "seven_day", resetsAt: R1, utilization: 0 });
    await store.recordLimitReading({ accountId: "default", at: "2026-09-14T20:00:00.000Z", window: "seven_day", resetsAt: R1, utilization: 0.1 });
    await store.recordLimitReading({ accountId: "default", at: "2026-09-14T22:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0 });
    await store.recordLimitReading({ accountId: "default", at: "2026-09-21T20:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.1 });
    await store.appendSessionEvent(s.id, "sdk", init("1"));
    const rA = await store.appendSessionEvent(s.id, "sdk", result(10));
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: rA.seq, at: "2026-09-10T00:00:00.000Z", cumUsd: 10, cliProcess: "/tmp/cc-socks/1.sock" });
    const rB = await store.appendSessionEvent(s.id, "sdk", result(30));
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: rB.seq, at: "2026-09-16T00:00:00.000Z", cumUsd: 30, cliProcess: "/tmp/cc-socks/1.sock" });
    const range = { from: "2026-09-07T21:00:00.000Z", to: R2 };
    // One session, two windows: the slices each count it, the range must not.
    expect((await store.spendShare({ ...range }))[0].sessions).toBe(1);
    expect((await store.spendShare({ ...range, by: ["kind"] }))[0].sessions).toBe(1);
    expect((await store.spendShare({ ...range, by: ["todo"] }))[0]).toMatchObject({ sessions: 1, rows: 2 });
    // ...and it is still two where the buckets do not span: a per-day cut has
    // one session on each day, and each day is in one window.
    expect((await store.spendShare({ ...range, by: ["day"] })).map((b) => b.sessions)).toEqual([1, 1]);
  });
});

describe("limitGaugeStatus", () => {
  it("reads the live window's meters and today's share", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.recordLimitReading({ accountId: "default", at: "2026-09-15T00:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0 });
    await store.recordLimitReading({ accountId: "default", at: "2026-09-19T09:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.98 });
    await store.recordLimitReading({ accountId: "default", at: "2026-09-19T09:00:00.000Z", window: "five_hour", resetsAt: "2026-09-19T12:30:00.000Z", utilization: 0.34 });
    await store.appendSessionEvent(s.id, "sdk", init("1"));
    const r = await store.appendSessionEvent(s.id, "sdk", result(3174.33));
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: r.seq, at: "2026-09-15T00:00:00.000Z", cumUsd: 3174.33, cliProcess: "/tmp/cc-socks/1.sock" });
    const status = await store.limitGaugeStatus("2026-09-19T09:30:00.000Z");
    expect(status.week).toMatchObject({ utilization: 0.98, stale: false, readAt: "2026-09-19T09:00:00.000Z" });
    expect(status.fiveHour).toMatchObject({ utilization: 0.34, stale: false, readAt: "2026-09-19T09:00:00.000Z" });
    expect(status.weekUsd).toBeCloseTo(3174.33);
    expect(status.weekPoints).not.toBeNull();
  });

  it("marks the week stale, and rolls its resetsAt forward, once nothing has read it since", async () => {
    const { store } = await board();
    await store.recordLimitReading({ accountId: "default", at: "2026-09-15T00:00:00.000Z", window: "seven_day", resetsAt: R1, utilization: 0.9 });
    // A day after that window closed, and nothing has run since.
    const status = await store.limitGaugeStatus(addMs(R1, 24 * 60 * 60 * 1000));
    expect(status.week).toMatchObject({ utilization: null, stale: true, resetsAt: R2 });
  });

  it("counts the week's $ off Claude rows only, external money aside (AFK-434)", async () => {
    const { store, todo, product } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.recordLimitReading({ accountId: "default", at: "2026-09-15T00:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0 });
    await store.recordLimitReading({ accountId: "default", at: "2026-09-19T09:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.98 });
    await store.appendSessionEvent(s.id, "sdk", init("1"));
    const r = await store.appendSessionEvent(s.id, "sdk", result(50));
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: r.seq, at: "2026-09-15T00:00:00.000Z", cumUsd: 50, cliProcess: "/tmp/cc-socks/1.sock" });
    const status = await store.limitGaugeStatus("2026-09-19T09:30:00.000Z");
    expect(status.weekUsd).toBeCloseTo(50);
  });

  it("counts today's $ from the board's midnight, not the process's (AFK-2778)", async () => {
    const { store, todo } = await board();
    await store.recordLimitReading({ accountId: "default", at: "2026-09-15T00:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.5 });
    // 23:30 in London on the 18th, then 00:30 on the 19th: an hour either side of a UTC process's midnight.
    for (const [cum, at] of [[5, "2026-09-18T22:30:00.000Z"], [7, "2026-09-18T23:30:00.000Z"]] as const) {
      const s = await store.createSession("todo", todo.id, "Do");
      await store.appendSessionEvent(s.id, "sdk", init(String(cum)));
      const r = await store.appendSessionEvent(s.id, "sdk", result(cum));
      await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: r.seq, at, cumUsd: cum, cliProcess: `/tmp/cc-socks/${cum}.sock` });
    }
    const was = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      const status = await store.limitGaugeStatus("2026-09-19T09:30:00.000Z");
      expect(status.todayUsd).toBeCloseTo(7);
      expect(status.weekUsd).toBeCloseTo(12);
    } finally {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    }
  });
});

/**
 * Usage per Claude account (AFK-429): each account has its own readings,
 * windows and rate, and a row is priced on the rate of the account that paid
 * for it.
 */
describe("per account", () => {
  async function twoAccounts() {
    const b = await board();
    const { store } = b;
    const acme = await store.createClient("Acme");
    const account = await store.createAccount("Acme", "/tokens/acme.token");
    await store.setPool({ kind: "client", id: acme.id }, [{ accountId: account.id }]);
    const theirs = await store.createProduct("Acme Shop", { clientId: acme.id });
    const theirTodo = await store.createTodo(theirs.id, "Their thing", BY_HUMAN);
    return { ...b, account, theirs, theirTodo };
  }

  /** A $`usd` turn on a fresh session on `todoId`, stamped with `accountId`. */
  async function charge(
    store: ReturnType<typeof openStore>,
    todoId: string,
    accountId: string,
    usd: number,
    at: string,
  ) {
    const s = await store.createSession("todo", todoId, "Do");
    const r = await store.appendSessionEvent(s.id, "sdk", result(usd));
    await store.recordTurnSpend({ accountId, sessionId: s.id, eventSeq: r.seq, at, cumUsd: usd, cliProcess: s.id });
    return s;
  }

  it("keeps two accounts' identical readings apart, and gauges each on its own", async () => {
    const { store, account } = await twoAccounts();
    const mine = (await store.getAccount("default"))!.name;
    const resetsAt = addMs(new Date().toISOString(), 3 * 24 * 60 * 60 * 1000);
    for (const accountId of ["default", account.id]) {
      await store.recordLimitReading({ accountId, window: "seven_day", resetsAt, utilization: 0.4 });
    }
    await store.recordLimitReading({ accountId: account.id, window: "seven_day", resetsAt, utilization: 0.9 });
    expect(await store.latestReading("seven_day")).toMatchObject({ accountId: "default", utilization: 0.4 });
    expect(await store.latestReading("seven_day", account.id)).toMatchObject({ utilization: 0.9 });
    expect(
      (await store.limitGaugeStatuses()).map((g) => [g.accountName, g.week?.utilization]),
    ).toEqual([
      [mine, 0.4],
      ["Acme", 0.9],
    ]);
  });

  it("shows no gauge for an account that has never reported", async () => {
    const { store } = await twoAccounts();
    const resetsAt = addMs(new Date().toISOString(), 3 * 24 * 60 * 60 * 1000);
    await store.recordLimitReading({ accountId: "default", window: "seven_day", resetsAt, utilization: 0.4 });
    expect((await store.limitGaugeStatuses()).map((g) => g.accountId)).toEqual(["default"]);
  });

  it("prices each account on its own readings and its own Claude rows, never an external dollar", async () => {
    const { store, todo, theirTodo, account, product } = await twoAccounts();
    // Default: 0 → 50% over $50, so $1 a point.
    await store.recordLimitReading({ accountId: "default", at: addMs(R1, 60_000), window: "seven_day", resetsAt: R2, utilization: 0 });
    await store.recordLimitReading({ accountId: "default", at: addMs(R2, -60_000), window: "seven_day", resetsAt: R2, utilization: 0.5 });
    // Acme: 0 → 10% over $100, so $10 a point.
    await store.recordLimitReading({ accountId: account.id, at: addMs(R1, 60_000), window: "seven_day", resetsAt: R2, utilization: 0 });
    await store.recordLimitReading({ accountId: account.id, at: addMs(R2, -60_000), window: "seven_day", resetsAt: R2, utilization: 0.1 });
    await charge(store, todo.id, "default", 50, "2026-09-16T12:00:00.000Z");
    await charge(store, theirTodo.id, account.id, 100, "2026-09-16T12:00:00.000Z");

    const mid = "2026-09-17T12:00:00.000Z";
    const [mine] = await store.limitWindows({ from: mid, to: mid });
    expect(mine.usdPerPoint).toBeCloseTo(1);
    const [theirs] = await store.limitWindows({ from: mid, to: mid, accountId: account.id });
    expect(theirs.usdPerPoint).toBeCloseTo(10);
    expect(theirs.costUsd).toBeCloseTo(100);

    const [their] = await store.spendShare({ todoId: theirTodo.id, from: R1, to: R2 });
    expect(their.points).toBeCloseTo(10);
    // Unnamed, every account at its own rate, added: $50 at $1, $100 at $10.
    const [all] = await store.spendShare({ from: R1, to: R2, source: "session" });
    expect(all.costUsd).toBeCloseTo(150);
    expect(all.points).toBeCloseTo(60);
  });

  it("puts an unstamped row under its product's client's account, and a stamped row under its stamp", async () => {
    const { store, todo, theirs, account } = await twoAccounts();
    await store.recordSpend({ source: "eval", costUsd: 3, label: "shop", productId: theirs.id });
    // Stamped with Acme although the todo is the default's: the stamp is
    // what the process actually ran on, whatever the client says now.
    await charge(store, todo.id, account.id, 7, new Date().toISOString());
    expect((await store.spendTotal({ accountId: account.id })).costUsd).toBeCloseTo(10);
    expect((await store.spendTotal({ accountId: "default" })).costUsd).toBe(0);
  });

  it("backfills a reading to the account its session resolves to", async () => {
    const { store, theirTodo, account } = await twoAccounts();
    const s = await store.createSession("todo", theirTodo.id, "Do");
    await store.appendSessionEvent(s.id, "sdk", rateLimitEvent({ sevenDay: { utilization: 0.2, resetsAt: R1_SECS } }));
    expect(await store.backfillLimitReadings()).toBe(1);
    expect(await store.latestReading("seven_day")).toBeNull();
    expect(await store.latestReading("seven_day", account.id)).toMatchObject({ utilization: 0.2 });
  });
});

/*
 * AFK-722: a closed window's rate is read once and kept, and a write that
 * lands inside it drops what was kept.
 */
describe("closed windows' rates", () => {
  /** A closed window priced at $1 a point: 0 → 50% over $50. */
  async function priced() {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.recordLimitReading({ accountId: "default", at: "2026-09-14T22:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0 });
    await store.recordLimitReading({ accountId: "default", at: "2026-09-21T20:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.5 });
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: 1, at: "2026-09-16T00:00:00.000Z", cumUsd: 50, cliProcess: "p" });
    const rate = async () => (await store.limitWindows({ from: addMs(R2, -1000), to: addMs(R2, -1000) }))[0].usdPerPoint;
    expect(await rate()).toBeCloseTo(1);
    return { store, s, rate };
  }

  it("re-reads a kept window once a Claude row is written inside it", async () => {
    const { store, s, rate } = await priced();
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: 2, at: "2026-09-17T00:00:00.000Z", cumUsd: 100, cliProcess: "p" });
    expect(await rate()).toBeCloseTo(2);
  });

  it("re-reads a kept window once a reading for it arrives", async () => {
    const { store, rate } = await priced();
    await store.recordLimitReading({ accountId: "default", at: "2026-09-21T20:30:00.000Z", window: "seven_day", resetsAt: R2, utilization: 1 });
    expect(await rate()).toBeCloseTo(0.5);
  });
});

/* AFK-6742: a Kiro seat's month of credits is its one window. */
describe("a Kiro seat's credits window", () => {
  it("is its gauge's long window, with the month's start and no five hours, and its pool member's week", async () => {
    const { store } = await board();
    const name = `Seat ${Math.random().toString(36).slice(2)}`;
    const seat = await store.createAccount(name, `/tmp/${name}.key`, { provider: "kiro", providerSettings: { region: "eu-central-1" } });
    await store.recordLimitReadings([
      { accountId: seat.id, at: "2026-11-10T00:00:00.000Z", window: "monthly_credits", resetsAt: "2026-12-01T00:00:00.000Z", utilization: 0.25, credits: { used: 250, limit: 1000 } },
    ]);
    const gauge = (await store.limitGaugeStatuses("2026-11-12T00:00:00.000Z")).find((g) => g.accountId === seat.id)!;
    expect(gauge).toMatchObject({ provider: "kiro", fiveHour: null, week: { utilization: 0.25, resetsAt: "2026-12-01T00:00:00.000Z", startsAt: "2026-11-01T00:00:00.000Z", stale: false } });
    // Once the month has reset with nothing read, the month now running, unread.
    const rolled = (await store.limitGaugeStatuses("2026-12-03T00:00:00.000Z")).find((g) => g.accountId === seat.id)!;
    expect(rolled.week).toMatchObject({ utilization: null, resetsAt: "2027-01-01T00:00:00.000Z", startsAt: "2026-12-01T00:00:00.000Z", stale: true });
    // The reconciliation's ends: the month's first reading and its newest, with their credits.
    await store.recordLimitReadings([
      { accountId: seat.id, at: "2026-11-11T00:00:00.000Z", window: "monthly_credits", resetsAt: "2026-12-01T00:00:00.000Z", utilization: 0.3, credits: { used: 300, limit: 1000 } },
    ]);
    expect(await store.creditsEnds(seat.id, "2026-12-01T00:00:00.000Z")).toEqual({
      first: { at: "2026-11-10T00:00:00.000Z", used: 250 },
      newest: { at: "2026-11-11T00:00:00.000Z", used: 300 },
      previousReset: null,
    });
    // A pool reads it as the member's week, marked as a month.
    await store.setPool({ kind: "all" }, [...(await store.listPoolMembers()).filter((m) => m.level.kind === "all").map((m) => ({ accountId: m.accountId, stopAt: m.stopAt })), { accountId: seat.id }]);
    const member = (await store.listPoolMembers()).find((m) => m.accountId === seat.id)!;
    expect(member.week).toEqual({ utilization: 0.3, resetsAt: "2026-12-01T00:00:00.000Z", monthly: true, limit: 1000 });
    // The guard's rows reach back 7 days for a pool that holds a seat (AFK-10678), its months marked as such, with their credits used.
    const since = "2026-11-11T12:00:00.000Z";
    const rows = (await store.listPoolWeekRows(since)).filter((r) => r.accountId === seat.id);
    expect(rows).toEqual([
      { accountId: seat.id, at: "2026-11-10T00:00:00.000Z", resetsAt: "2026-12-01T00:00:00.000Z", utilization: 0.25, monthly: true, credits: 250 },
      { accountId: seat.id, at: "2026-11-11T00:00:00.000Z", resetsAt: "2026-12-01T00:00:00.000Z", utilization: 0.3, monthly: true, credits: 300 },
    ]);
    // The month after names this one's reset as the one before it (AFK-8169).
    await store.recordLimitReadings([
      { accountId: seat.id, at: "2026-12-01T00:20:00.000Z", window: "monthly_credits", resetsAt: "2027-01-01T00:00:00.000Z", utilization: 0.01, credits: { used: 10, limit: 1000 } },
    ]);
    expect(await store.creditsEnds(seat.id, "2027-01-01T00:00:00.000Z")).toMatchObject({
      first: { at: "2026-12-01T00:20:00.000Z", used: 10 },
      previousReset: "2026-12-01T00:00:00.000Z",
    });
  });

  it("stores a reading whose credits moved though its reset and utilization didn't, and drops a repeat of all four (AFK-8161)", async () => {
    const { store } = await board();
    const name = `Seat ${Math.random().toString(36).slice(2)}`;
    const seat = await store.createAccount(name, `/tmp/${name}.key`, { provider: "kiro", providerSettings: { region: "eu-central-1" } });
    const read = (at: string, used: number, limit: number | null) =>
      store.recordLimitReadings([{ accountId: seat.id, at, window: "monthly_credits", resetsAt: "2026-12-01T00:00:00.000Z", utilization: 0, credits: { used, limit } }]);
    await read("2026-11-15T23:04:00.000Z", 32.37, null);
    await read("2026-11-16T00:00:00.000Z", 32.37, null);
    await read("2026-11-17T00:00:00.000Z", 120, null);
    await read("2026-11-17T01:00:00.000Z", 120, 5000);
    await read("2026-11-17T02:00:00.000Z", 120, 5000);
    expect(await store.creditsEnds(seat.id, "2026-12-01T00:00:00.000Z")).toEqual({
      first: { at: "2026-11-15T23:04:00.000Z", used: 32.37 },
      newest: { at: "2026-11-17T01:00:00.000Z", used: 120 },
      previousReset: null,
    });
  });
});

/* AFK-12487: a pool member's five hours, and their price. */
describe("five-hour windows", () => {
  /** A subscription of its own, so no other test's readings reach it. */
  async function account(store: Awaited<ReturnType<typeof board>>["store"]) {
    const name = `Sub ${Math.random().toString(36).slice(2)}`;
    return await store.createAccount(name, `/tmp/${name}.key`);
  }

  it("give each pool member its newest five-hour reading beside its week, and none to one that never reported five hours", async () => {
    const { store } = await board();
    const [read, quiet] = [await account(store), await account(store)];
    await store.recordLimitReadings([
      { accountId: read.id, at: "2026-11-30T10:00:00.000Z", window: "seven_day", resetsAt: "2026-12-03T21:00:00.000Z", utilization: 0.6 },
      { accountId: read.id, at: "2026-11-30T10:00:00.000Z", window: "five_hour", resetsAt: "2026-11-30T13:00:00.000Z", utilization: 0.3 },
      { accountId: read.id, at: "2026-11-30T11:00:00.000Z", window: "five_hour", resetsAt: "2026-11-30T13:00:00.000Z", utilization: 0.45 },
      { accountId: quiet.id, at: "2026-11-30T10:00:00.000Z", window: "seven_day", resetsAt: "2026-12-03T21:00:00.000Z", utilization: 0.2 },
    ]);
    const all = (await store.listPoolMembers()).filter((m) => m.level.kind === "all").map((m) => ({ accountId: m.accountId, stopAt: m.stopAt }));
    await store.setPool({ kind: "all" }, [...all, { accountId: read.id }, { accountId: quiet.id }]);
    const members = await store.listPoolMembers();
    expect(members.find((m) => m.accountId === read.id)).toMatchObject({
      week: { utilization: 0.6, resetsAt: "2026-12-03T21:00:00.000Z" },
      fiveHour: { utilization: 0.45, resetsAt: "2026-11-30T13:00:00.000Z", at: "2026-11-30T11:00:00.000Z" },
    });
    expect(members.find((m) => m.accountId === quiet.id)).toMatchObject({ week: { utilization: 0.2 }, fiveHour: null });
  });

  it("are priced by the share rule a week is, on their own readings and the account's own spend", async () => {
    const { store, todo } = await board();
    const [sub, quiet] = [await account(store), await account(store)];
    const s = await store.createSession("todo", todo.id, "Do");
    // Five hours ending at 13:00, read from 0 to 40 points over $280: $7 a point.
    await store.recordLimitReadings([
      { accountId: sub.id, at: "2026-11-30T08:10:00.000Z", window: "five_hour", resetsAt: "2026-11-30T13:00:00.000Z", utilization: 0 },
      { accountId: sub.id, at: "2026-11-30T12:00:00.000Z", window: "five_hour", resetsAt: "2026-11-30T13:00:00.000Z", utilization: 0.4 },
      // The week over the same spend rises 9 points: its own rate, apart.
      { accountId: sub.id, at: "2026-11-30T08:10:00.000Z", window: "seven_day", resetsAt: "2026-12-03T21:00:00.000Z", utilization: 0.5 },
      { accountId: sub.id, at: "2026-11-30T12:00:00.000Z", window: "seven_day", resetsAt: "2026-12-03T21:00:00.000Z", utilization: 0.59 },
    ]);
    await store.recordTurnSpend({ accountId: sub.id, sessionId: s.id, eventSeq: 1, at: "2026-11-30T09:00:00.000Z", cumUsd: 280, cliProcess: "p" });
    const at = "2026-11-30T12:30:00.000Z";
    const windows = await store.fiveHourWindowsAt([sub.id, quiet.id], at);
    expect(windows.get(sub.id)).toMatchObject({ startsAt: "2026-11-30T08:00:00.000Z", resetsAt: "2026-11-30T13:00:00.000Z", rateSource: "read", utilization: 0.4 });
    expect(windows.get(sub.id)!.usdPerPoint).toBeCloseTo(7);
    expect(windows.get(quiet.id)).toBeNull();
    const [week] = await store.limitWindows({ accountId: sub.id, from: at, to: at });
    expect(week.usdPerPoint).toBeCloseTo(280 / 9);
    // Once those five hours have reset and none other is read, the next five hours borrow their rate.
    const later = await store.fiveHourWindowsAt([sub.id], "2026-11-30T15:00:00.000Z");
    expect(later.get(sub.id)).toMatchObject({ startsAt: "2026-11-30T15:00:00.000Z", rateSource: "nearest" });
    expect(later.get(sub.id)!.usdPerPoint).toBeCloseTo(7);
  });
});
