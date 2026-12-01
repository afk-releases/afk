import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aside } from "./aside";
import { markNote, requestNote, sharedRead, withRequestNote, type RequestNote } from "../request-note";
import { ASIDE, SHARE, dispatcher, perSession, type Dispatch, type Source } from "./dispatch";
import { sessionOf as storeSessionOf } from "./driver";

/**
 * Stand-in connections that run their statements one at a time, in the
 * order they were sent, as a Postgres connection runs a pipeline: a
 * statement sent down a busy one waits for everything ahead of it there.
 */
function connections(n: number) {
  const tails: Promise<unknown>[] = Array.from({ length: n }, () => Promise.resolve());
  const sentTo: number[] = [];
  return {
    sentTo,
    run(lane: number, ms: number, fail = false): Promise<number> {
      sentTo.push(lane);
      const done = tails[lane].then(
        () =>
          new Promise<number>((resolve, reject) =>
            setTimeout(() => (fail ? reject(new Error("refused")) : resolve(lane)), ms),
          ),
      );
      tails[lane] = done.catch(() => {});
      return done;
    },
  };
}

/**
 * postgres.js 3.4.9's own rule (`handler`, index.js), for contrast: an idle
 * connection, else the next busy one in turn, pipelined behind what runs there.
 */
function postgresJsRule(size: number): Dispatch {
  const flying = Array.from({ length: size }, () => 0);
  let turn = 0;
  const run = <T>(_group: object | undefined, send: (lane: number) => Promise<T>) => {
    let lane = flying.findIndex((f) => f === 0);
    if (lane < 0) lane = turn++ % size;
    flying[lane]++;
    return send(lane).finally(() => flying[lane]--);
  };
  return { run, hold: (fn) => run(undefined, fn), queued: 0, answeredAt: () => Date.now() };
}

/** How long each of a request's statements took to answer. */
async function timed(d: Dispatch, group: object | undefined, conns: ReturnType<typeof connections>, ms: number[]) {
  const started = Date.now();
  return Promise.all(ms.map((m) => d.run(group, (lane) => conns.run(lane, m)).then(() => Date.now() - started)));
}

/** On a pool of two, one connection runs a 2 s statement; a request then sends a burst of three. */
async function burstBesideSlow(d: Dispatch, slowGroup: object | undefined): Promise<number[]> {
  const conns = connections(2);
  const slow = d.run(slowGroup, (lane) => conns.run(lane, 2_000));
  const burst = timed(d, {}, conns, [5, 5, 5]);
  await vi.advanceTimersByTimeAsync(2_100);
  await slow;
  return burst;
}

describe("dispatcher (AFK-3081)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("answers a request's statements in under 200 ms while a clock's runs for 2 s on a pool of two", async () => {
    const times = await burstBesideSlow(dispatcher(2), undefined);
    expect(Math.max(...times)).toBeLessThan(200);
  });

  it("answers them while another request's statement runs for 2 s", async () => {
    const times = await burstBesideSlow(dispatcher(2), {});
    expect(Math.max(...times)).toBeLessThan(200);
  });

  it("is what postgres.js's own rule fails: there one of the burst waits behind the 2 s statement", async () => {
    const times = await burstBesideSlow(postgresJsRule(2), undefined);
    expect(Math.max(...times)).toBeGreaterThanOrEqual(2_000);
  });

  it("pipelines a request's statements behind its own, not into the queue", async () => {
    const d = dispatcher(2);
    const conns = connections(2);
    const request = {};
    const all = timed(d, request, conns, [5, 5, 5, 5, 5]);
    expect(d.queued).toBe(0);
    expect(conns.sentTo.sort()).toEqual([0, 0, 0, 1, 1]);
    await vi.advanceTimersByTimeAsync(50);
    expect(Math.max(...(await all))).toBeLessThanOrEqual(15);
  });

  it("tells each statement it sends down a connection behind its own request's, and no other (AFK-11001)", async () => {
    let pipelined = 0;
    const d = dispatcher(2, { pipelined: () => void pipelined++ });
    const conns = connections(2);
    const all = timed(d, {}, conns, [5, 5, 5, 5, 5]);
    // Two take the idle connections; the other three go behind them.
    expect(pipelined).toBe(3);
    const clock = d.run(undefined, (lane) => conns.run(lane, 5));
    expect(d.queued).toBe(1);
    expect(pipelined).toBe(3);
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([all, clock]);
  });

  it("queues a statement outside any request rather than pipeline it, and sends it to the first connection free", async () => {
    const d = dispatcher(2);
    const conns = connections(2);
    const first = d.run({}, (lane) => conns.run(lane, 100));
    const second = d.run({}, (lane) => conns.run(lane, 30));
    const clock = d.run(undefined, (lane) => conns.run(lane, 5));
    expect(d.queued).toBe(1);
    await vi.advanceTimersByTimeAsync(31);
    expect(d.queued).toBe(0);
    expect(conns.sentTo).toEqual([0, 1, 1]);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([first, second, clock]);
  });

  it("keeps a queued statement ahead of a request that would pipeline past it", async () => {
    const d = dispatcher(1);
    const conns = connections(1);
    const request = {};
    const order: string[] = [];
    const a = d.run(request, (lane) => conns.run(lane, 10).then(() => order.push("a")));
    const other = d.run({}, (lane) => conns.run(lane, 10).then(() => order.push("other")));
    const b = d.run(request, (lane) => conns.run(lane, 10).then(() => order.push("b")));
    expect(d.queued).toBe(2);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([a, other, b]);
    expect(order).toEqual(["a", "other", "b"]);
  });

  it("gives a transaction an idle connection only, and nothing pipelines behind it", async () => {
    const d = dispatcher(2);
    const conns = connections(2);
    const request = {};
    const busy = d.run(request, (lane) => conns.run(lane, 50));
    const tx = d.hold((lane) => conns.run(lane, 100));
    expect(conns.sentTo).toEqual([0, 1]);
    const next = d.run(request, (lane) => conns.run(lane, 5));
    expect(conns.sentTo).toEqual([0, 1, 0]);
    const outside = d.run(undefined, (lane) => conns.run(lane, 5));
    expect(d.queued).toBe(1);
    await vi.advanceTimersByTimeAsync(56);
    expect(conns.sentTo).toEqual([0, 1, 0, 0]);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([busy, tx, next, outside]);
  });

  it("waits for an idle connection for a transaction, even behind its own request's statements", async () => {
    const d = dispatcher(1);
    const conns = connections(1);
    const busy = d.run({}, (lane) => conns.run(lane, 20));
    const tx = d.hold((lane) => conns.run(lane, 5));
    expect(d.queued).toBe(1);
    await vi.advanceTimersByTimeAsync(30);
    await Promise.all([busy, tx]);
    expect(d.queued).toBe(0);
  });

  it("frees the connection when a statement fails, or its send throws", async () => {
    const d = dispatcher(1);
    const conns = connections(1);
    const failing = d.run(undefined, (lane) => conns.run(lane, 5, true));
    const throwing = d.run(undefined, () => {
      throw new Error("bad statement");
    });
    const after = d.run(undefined, (lane) => conns.run(lane, 5));
    const settled = Promise.all([
      expect(failing).rejects.toThrow("refused"),
      expect(throwing).rejects.toThrow("bad statement"),
      expect(after).resolves.toBe(0),
    ]);
    await vi.advanceTimersByTimeAsync(20);
    await settled;
    expect(d.queued).toBe(0);
  });

  it("sends a statement made aside down the connection of its own at once, while the pool is full and statements wait (AFK-6139)", async () => {
    const d = dispatcher(1);
    const conns = connections(2);
    const busy = d.run(undefined, (lane) => conns.run(lane, 2_000));
    const waiting = d.run(undefined, (lane) => conns.run(lane, 5));
    expect(d.queued).toBe(1);
    const lanes: number[] = [];
    const lease = aside(() => d.run(undefined, async (lane) => void lanes.push(lane)));
    await vi.advanceTimersByTimeAsync(0);
    await lease;
    expect(lanes).toEqual([ASIDE]);
    expect(d.queued).toBe(1);
    // The caller's own chain is back on the pool once the aside work settles.
    const after = d.run(undefined, async (lane) => lane);
    expect(d.queued).toBe(2);
    await vi.advanceTimersByTimeAsync(2_100);
    await Promise.all([busy, waiting]);
    await expect(after).resolves.toBe(0);
  });

  it("says the pool answers now while nothing waits, and otherwise when it last answered or the wait began (AFK-6139)", async () => {
    const d = dispatcher(1);
    const conns = connections(1);
    const t0 = Date.now();
    expect(d.answeredAt()).toBe(t0);
    // Busy, but nothing waits: answering.
    const first = d.run(undefined, (lane) => conns.run(lane, 3_000));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(d.answeredAt()).toBe(t0 + 1_000);
    // A statement waits from t0 + 1 s, and the pool answers at t0 + 3 s.
    const second = d.run(undefined, (lane) => conns.run(lane, 60_000));
    const third = d.run(undefined, (lane) => conns.run(lane, 5));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(d.answeredAt()).toBe(t0 + 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await first;
    // The second runs for a minute and the third waits behind it: last answered at t0 + 3 s.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(d.answeredAt()).toBe(t0 + 3_000);
    await vi.advanceTimersByTimeAsync(40_100);
    await Promise.all([second, third]);
    expect(d.answeredAt()).toBe(Date.now());
  });
});

describe("people's statements first (AFK-6139)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const person = () => ({ source: "person" as Source });
  const line = () => ({ source: "line" as Source });
  const sourceOf = (g: object | undefined) => (g as { source?: Source } | undefined)?.source ?? "server";

  it("hands the first connection freed to a person's statement, ahead of the rest's queued before it", async () => {
    const d = dispatcher(2, { sourceOf });
    const conns = connections(2);
    const busy = [d.run(undefined, (lane) => conns.run(lane, 100)), d.run(undefined, (lane) => conns.run(lane, 200))];
    const order: string[] = [];
    const rest = Array.from({ length: 5 }, (_, i) => d.run(line(), (lane) => conns.run(lane, 100).then(() => order.push(`line ${i}`))));
    const look = d.run(person(), (lane) => conns.run(lane, 5).then(() => order.push("look")));
    expect(d.queued).toBe(6);
    await vi.advanceTimersByTimeAsync(106);
    expect(order).toEqual(["look"]);
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([...busy, ...rest, look]);
    expect(order.slice(1)).toEqual(["line 0", "line 1", "line 2", "line 3", "line 4"]);
  });

  it("keeps the reserve idle for people: the rest take an idle connection only while more than it are idle", async () => {
    const d = dispatcher(3, { sourceOf, reserve: 1 });
    const conns = connections(3);
    const rest = Array.from({ length: 4 }, () => d.run(undefined, (lane) => conns.run(lane, 1_000)));
    expect(conns.sentTo).toEqual([0, 1]);
    expect(d.queued).toBe(2);
    const started = Date.now();
    const look = d.run(person(), (lane) => conns.run(lane, 5).then(() => Date.now() - started));
    expect(conns.sentTo).toEqual([0, 1, 2]);
    await vi.advanceTimersByTimeAsync(10);
    await expect(look).resolves.toBeLessThanOrEqual(5);
    // The reserve, free again, is not the rest's while the other two are busy.
    expect(d.queued).toBe(2);
    await vi.advanceTimersByTimeAsync(2_100);
    await Promise.all(rest);
  });

  it("lets nothing starve: while both wait, one connection freed in SHARE goes to the rest's oldest", async () => {
    const d = dispatcher(1, { sourceOf });
    const conns = connections(1);
    const order: string[] = [];
    const busy = d.run(undefined, (lane) => conns.run(lane, 10));
    const clock = d.run(undefined, (lane) => conns.run(lane, 10).then(() => order.push("clock")));
    const looks = Array.from({ length: 2 * SHARE }, (_, i) => d.run(person(), (lane) => conns.run(lane, 10).then(() => order.push(`look ${i}`))));
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([busy, clock, ...looks]);
    expect(order.indexOf("clock")).toBe(SHARE - 1);
  });

  it("lets nothing starve at the board's shape: the rest's turn takes the reserve while people queue past the pool", async () => {
    const d = dispatcher(10, { sourceOf, reserve: 1 });
    const conns = connections(10);
    const order: string[] = [];
    const busy = Array.from({ length: 10 }, () => d.run(person(), (lane) => conns.run(lane, 10)));
    const clock = d.run(undefined, (lane) => conns.run(lane, 10).then(() => order.push("clock")));
    const looks = Array.from({ length: 200 }, (_, i) => d.run(person(), (lane) => conns.run(lane, 10 + (i % 7)).then(() => order.push(`look ${i}`))));
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([...busy, clock, ...looks]);
    // Started on the SHARE-th connection freed, it answers among the first two rounds of the pool's looks.
    expect(order.indexOf("clock")).toBeLessThanOrEqual(2 * 10 + SHARE);
  });

  it("gives a person's transaction an idle connection ahead of the rest's queued", async () => {
    const d = dispatcher(1, { sourceOf });
    const conns = connections(1);
    const order: string[] = [];
    const busy = d.run(undefined, (lane) => conns.run(lane, 50));
    const clock = d.run(undefined, (lane) => conns.run(lane, 5).then(() => order.push("clock")));
    const tx = d.hold((lane) => conns.run(lane, 5).then(() => order.push("tx")), person());
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([busy, clock, tx]);
    expect(order).toEqual(["tx", "clock"]);
  });

  it("counts each source's statements, those that waited, and their wait", async () => {
    const d = dispatcher(1, { sourceOf });
    const conns = connections(1);
    const all = [
      d.run(undefined, (lane) => conns.run(lane, 100)),
      d.run(line(), (lane) => conns.run(lane, 10)),
      d.run(person(), (lane) => conns.run(lane, 10)),
    ];
    await vi.advanceTimersByTimeAsync(200);
    await Promise.all(all);
    expect(d.bySource?.()).toEqual({
      person: { sent: 1, waited: 1, waitMs: 100, heldMs: 10 },
      line: { sent: 1, waited: 1, waitMs: 110, heldMs: 10 },
      server: { sent: 1, waited: 0, waitMs: 0, heldMs: 100 },
    });
  });
});

describe("one session's calls share a few connections (AFK-5991)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  type Group = { source: Source; session?: string };
  const call = (session: string): Group => ({ source: "line", session });
  const person = (): Group => ({ source: "person" });
  const sourceOf = (g: object | undefined) => (g as Group | undefined)?.source ?? "server";
  const sessionOf = (g: object | undefined) => (g as Group | undefined)?.session;
  const board = () => dispatcher(10, { sourceOf, sessionOf, reserve: 1 });

  it("lets one session's other calls hold a quarter of what the pool shares past the reserve, at least one", () => {
    expect(perSession(10, 1)).toBe(2);
    expect(perSession(3, 0)).toBe(1);
    expect(perSession(1, 0)).toBe(1);
  });

  it("sends a session's calls past the bound behind its own earlier calls, never into the queue, while another session's call and a person's look go straight to idle connections", async () => {
    const d = board();
    const conns = connections(10);
    const started = Date.now();
    const at = () => Date.now() - started;
    const burst = Array.from({ length: 4 }, () => d.run(call("a"), (lane) => conns.run(lane, 100).then(at)));
    expect(d.queued).toBe(0);
    expect(conns.sentTo.slice(0, 2)).toEqual([0, 1]);
    expect(conns.sentTo.slice(2).sort()).toEqual([0, 1]);
    const other = d.run(call("b"), (lane) => conns.run(lane, 5).then(at));
    const look = d.run(person(), (lane) => conns.run(lane, 5).then(at));
    expect(conns.sentTo.slice(4)).toEqual([2, 3]);
    await vi.advanceTimersByTimeAsync(300);
    await expect(other).resolves.toBe(5);
    await expect(look).resolves.toBe(5);
    expect(await Promise.all(burst)).toEqual([100, 100, 200, 200]);
  });

  it("never holds a session making one call at a time, nor one call's own statements sent at once", async () => {
    const d = board();
    const conns = connections(10);
    const busy = Array.from({ length: 2 }, () => d.run(call("b"), (lane) => conns.run(lane, 1_000)));
    for (let i = 0; i < 3; i++) {
      const started = Date.now();
      const one = call("a");
      const all = Promise.all(Array.from({ length: 4 }, () => d.run(one, (lane) => conns.run(lane, 10)))).then(() => Date.now() - started);
      await vi.advanceTimersByTimeAsync(20);
      await expect(all).resolves.toBe(10);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(busy);
  });

  it("bounds no transaction: a session at its bound still gets an idle connection for one", async () => {
    const d = board();
    const conns = connections(10);
    const burst = Array.from({ length: 2 }, () => d.run(call("a"), (lane) => conns.run(lane, 100)));
    const started = Date.now();
    const tx = d.hold((lane) => conns.run(lane, 5).then(() => Date.now() - started), call("a"));
    expect(conns.sentTo).toEqual([0, 1, 2]);
    await vi.advanceTimersByTimeAsync(200);
    await expect(tx).resolves.toBe(5);
    await Promise.all(burst);
  });

  it("places a call as before where the session holds only transactions' connections", async () => {
    const d = board();
    const conns = connections(10);
    const txs = Array.from({ length: 2 }, () => d.hold((lane) => conns.run(lane, 100), call("a")));
    const started = Date.now();
    const next = d.run(call("a"), (lane) => conns.run(lane, 5).then(() => Date.now() - started));
    expect(conns.sentTo).toEqual([0, 1, 2]);
    await vi.advanceTimersByTimeAsync(200);
    await expect(next).resolves.toBe(5);
    await Promise.all(txs);
  });

  it("bounds no statement whose session the store doesn't name, as inside a read other requests join", async () => {
    const d = dispatcher(10, { sourceOf, sessionOf: () => undefined, reserve: 1 });
    const conns = connections(10);
    const all = Array.from({ length: 4 }, () => d.run(call("a"), (lane) => conns.run(lane, 10)));
    expect(conns.sentTo).toEqual([0, 1, 2, 3]);
    await vi.advanceTimersByTimeAsync(20);
    await Promise.all(all);
  });
});

describe("the session the store names for a statement (AFK-5991)", () => {
  it("is the call's own, and none inside a read a person's look may join", async () => {
    const note: RequestNote = { statements: 0, bytes: null, source: "line", session: "a" };
    await withRequestNote(note, async () => {
      expect(storeSessionOf(requestNote())).toBe("a");
      const shared = sharedRead(async () => storeSessionOf(requestNote() ?? markNote()));
      await expect(shared.done).resolves.toBeUndefined();
    });
    expect(storeSessionOf({ statements: 0, bytes: null, source: "person" } as RequestNote)).toBeUndefined();
  });
});
