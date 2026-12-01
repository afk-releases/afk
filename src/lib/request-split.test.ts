import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { enter, follow, requestNote, splitTime, withRequestNote, type RequestNote } from "./request-note";
import { setSlowTargets, startRouteTimings, summarise, takeTallies, TARGETS } from "./route-timings";
import { openPgDb, type PgDb } from "./store/connection";
import { pgliteDriver } from "./store/driver";
import type { Driver } from "./store/driver-types";
import { openStore } from "./store";
import { TEST_DB } from "./store/test-store";
import { BUCKETS } from "./route-timings";
import { remember } from "./read-memo";

/**
 * What a slow request waited on (AFK-2213): its time split into a pooled
 * connection, another transaction's turn, its own statements, and the rest.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A store on PGlite's pool of one, where a statement marked `/* long *\/`
 * holds the one connection for `LONG_MS`: the statements behind it queue,
 * as on a full pool.
 */
const LONG_MS = 300;

/**
 * What a statement marked `/* long *\/` waits on before it runs: `LONG_MS`,
 * or the gate a test holds it on (`hold`). A test that puts a floor under
 * what waited behind it opens the gate only once the waiter is in and the
 * time has passed: on a loaded runner the waiter arrives late, and behind a
 * fixed sleep it would see less of it (AFK-4261).
 */
let held: Promise<void> | null = null;
const long = () => held ?? sleep(LONG_MS);

/** A gate: `shut` until `open` is called. */
function gate(): { shut: Promise<void>; open: () => void } {
  let open!: () => void;
  const shut = new Promise<void>((r) => (open = r));
  return { shut, open };
}

/** Hold the long statements sent from now until the returned function opens them. */
function hold(): () => void {
  const g = gate();
  held = g.shut;
  return () => {
    held = null;
    g.open();
  };
}

async function slowDriver(): Promise<Driver> {
  const d = await pgliteDriver();
  let line: Promise<unknown> = Promise.resolve();
  const inLine = <T,>(fn: () => Promise<T>): Promise<T> => {
    const run = line.then(fn, fn);
    line = run.catch(() => {});
    return run;
  };
  const over = (x: Driver, root: boolean): Driver => ({
    ...x,
    query: (text, params) => {
      const go = async () => {
        if (text.startsWith("/* long */")) await long();
        return x.query(text, params);
      };
      return root ? inLine(go) : go();
    },
    begin: (fn) => inLine(() => x.begin((tx) => fn(over(tx, false)))),
  });
  return over(d, true);
}

function store(): PgDb {
  return openPgDb(slowDriver, { migrate: async () => {}, notify: false });
}

describe("a request's split, on its note", () => {
  it("counts overlapping statements once, and a wait over a statement", async () => {
    // The note reads a clock the test steps: a test that read its own clock beside the note's
    // came up short whenever a loaded runner stalled between the two readings (AFK-11720).
    let t = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => t);
    try {
      const note: RequestNote = { statements: 0, bytes: null };
      await withRequestNote(note, async () => {
        const a = enter("query");
        const b = enter("query");
        t += 40;
        const w = enter("wait");
        t += 40;
        w();
        a();
        t += 40;
        b();
        t += 40;
      });
      const s = splitTime(note, 160);
      expect(s).toEqual({ wait: 40, turn: 0, query: 80, other: 40 });
    } finally {
      clock.mockRestore();
    }
  });

  it("has a request that joins another's computation follow its split while it waits", async () => {
    const leader: RequestNote = { statements: 0, bytes: null };
    const joiner: RequestNote = { statements: 0, bytes: null };
    // The leader waits until the joiner has followed it for 70 ms, however late the joiner starts.
    const g = gate();
    const done = withRequestNote(leader, async () => {
      const leave = enter("wait");
      await g.shut;
      leave();
      return 1;
    });
    await sleep(10);
    const j0 = performance.now();
    const joined = withRequestNote(joiner, () => follow(leader, done));
    await sleep(70);
    g.open();
    expect(await joined).toBe(1);
    const s = splitTime(joiner, performance.now() - j0);
    expect(s.wait).toBeGreaterThanOrEqual(60);
    expect(s.other).toBeLessThan(20);
  });
});

/**
 * A store whose statements run side by side, as on a pool with room, where
 * one marked `/* long *\/` takes `LONG_MS` on its connection.
 */
function roomyStore(): PgDb {
  return openPgDb(
    async () => {
      const d = await pgliteDriver();
      return {
        ...d,
        pool: 10,
        query: async (text, params) => {
          if (text.startsWith("/* long */")) await long();
          return d.query(text, params);
        },
      };
    },
    { migrate: async () => {}, notify: false },
  );
}

describe("a request that joins a shared read (AFK-2277)", () => {
  let db: PgDb;
  beforeAll(async () => {
    db = roomyStore();
    await db.prepare("SELECT 1").get();
  });

  /**
   * A clock's transaction holds the turn for `HELD_MS`. The starter begins
   * the shared read, then waits for its own transaction's turn while the
   * read is in flight; the joiner joins the read.
   */
  const HELD_MS = 150;
  async function joined(share: (read: () => Promise<unknown>) => Promise<unknown>) {
    const starter: RequestNote = { statements: 0, bytes: null };
    const joiner: RequestNote = { statements: 0, bytes: null };
    const read = () => db.prepare("/* long */ SELECT 1 AS one").get();
    // The clock and the read each hold until the joiner is in and their time has passed (AFK-4261).
    const clockGate = gate();
    const readGate = hold();
    const clock = db.transaction(async () => await clockGate.shut)();
    await sleep(5);
    const t0 = performance.now();
    const started = withRequestNote(starter, async () => {
      const shared = share(read);
      await db.transaction(async () => await db.prepare("SELECT 1 AS one").get())();
      return await shared;
    });
    await sleep(10);
    const j0 = performance.now();
    const joined = withRequestNote(joiner, () => share(read));
    await sleep(HELD_MS);
    clockGate.open();
    await sleep(LONG_MS - HELD_MS);
    readGate();
    await joined;
    const joinerMs = performance.now() - j0;
    await Promise.all([started, clock]);
    const starterMs = performance.now() - t0;
    return { starter: splitTime(starter, starterMs), joiner: splitTime(joiner, joinerMs), starterNote: starter, joinerNote: joiner };
  }

  function expectReadsOnly(r: Awaited<ReturnType<typeof joined>>) {
    // The joiner waited on the read alone: no turn, the read's flight as statements.
    expect(r.joiner.turn).toBe(0);
    expect(r.joiner.wait).toBe(0);
    expect(r.joiner.query).toBeGreaterThanOrEqual(LONG_MS - 60);
    // The starter shows both: its own transaction's turn, then the read.
    expect(r.starter.turn).toBeGreaterThanOrEqual(HELD_MS - 60);
    expect(r.starter.query).toBeGreaterThanOrEqual(LONG_MS - HELD_MS - 60);
    // The read's statement is counted on the request that sent it, not the one that joined.
    expect(r.starterNote.statements).toBeGreaterThanOrEqual(3);
    expect(r.joinerNote.statements).toBe(0);
  }

  it("banks a db.cached read's statements, not its starter's turn", async () => {
    const key = `shared ${Math.random()}`;
    expectReadsOnly(await joined((read) => db.cached(["todos"], key, read)));
  });

  it("banks a read memo computation's statements, not its starter's turn", async () => {
    const key = `shared ${Math.random()}`;
    expectReadsOnly(await joined((read) => remember(key, read)));
  });

  it("gives a joiner the read's states where its starter is outside any request", async () => {
    const key = `shared ${Math.random()}`;
    const joiner: RequestNote = { statements: 0, bytes: null };
    const open = hold();
    const read = db.cached(["todos"], key, () => db.prepare("/* long */ SELECT 1 AS one").get());
    await sleep(10);
    const j0 = performance.now();
    const joined = withRequestNote(joiner, () => db.cached(["todos"], key, () => db.prepare("/* long */ SELECT 1 AS one").get()));
    await sleep(LONG_MS);
    open();
    await joined;
    const s = splitTime(joiner, performance.now() - j0);
    await read;
    expect(s.query).toBeGreaterThanOrEqual(LONG_MS - 60);
    expect(s.turn).toBe(0);
  });
});

describe("the board's slow requests, split (AFK-2213)", () => {
  let server: http.Server;
  let db: PgDb;
  const port = process.env.PORT;
  /** Told as each request reaches the server's handler. */
  let arrived = () => {};
  const get = async (path: string) => await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`)).text();

  beforeAll(async () => {
    db = store();
    server = http.createServer((req, res) => {
      void (async () => {
        arrived();
        if (req.url === "/api/version") {
          // One statement, after the thread is held.
          const until = performance.now() + 250;
          while (performance.now() < until) {
            /* held */
          }
          await db.prepare("SELECT 1 AS one").get();
        } else if (req.url === "/api/sessions") {
          // One statement.
          await db.prepare("SELECT 1 AS one").get();
        } else if (req.url === "/api/activity") {
          // One transaction of one statement.
          await db.transaction(async () => await db.prepare("SELECT 1 AS one").get())();
        }
        res.end("{}");
      })();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env.PORT = String((server.address() as AddressInfo).port);
    startRouteTimings();
    setSlowTargets({ ...TARGETS, Q1: 150 });
    await db.prepare("SELECT 1").get();
  });
  beforeEach(() => void takeTallies());
  afterAll(() => {
    server?.close();
    process.env.PORT = port;
    setSlowTargets(TARGETS);
  });

  /**
   * Send `path` while a long statement holds the store, and let the long
   * statement end only `LONG_MS` after the request reaches the handler, however
   * late the round trip brings it there (AFK-4261).
   */
  const behindLong = async (path: string, send: () => Promise<unknown>) => {
    const open = hold();
    const there = new Promise<void>((r) => (arrived = r));
    const other = send();
    await sleep(10);
    const answered = get(path);
    await there;
    arrived = () => {};
    await sleep(LONG_MS);
    open();
    await answered;
    await other;
  };

  const settled = async (route: string) => {
    await sleep(20);
    const [s] = summarise(takeTallies().filter((t) => t.route === route));
    return s;
  };

  it("reads a one-statement request behind a long statement, on a pool of one, as waiting for a connection", async () => {
    // A clock's long statement holds the pool's one connection.
    await behindLong("/api/sessions", () => db.prepare("/* long */ SELECT 1").get());
    const s = await settled("/api/sessions");
    expect(s.slow?.requests).toBe(1);
    expect(s.slow!.wait).toBeGreaterThanOrEqual(LONG_MS - 60);
    expect(s.slow!.wait).toBeGreaterThan(s.slow!.statements + s.slow!.other + s.slow!.turn);
  });

  it("reads a request that holds the thread as neither", async () => {
    await get("/api/version");
    const s = await settled("/api/version");
    expect(s.slow?.requests).toBe(1);
    expect(s.slow!.other).toBeGreaterThanOrEqual(200);
    expect(s.slow!.wait).toBe(0);
    expect(s.slow!.turn).toBe(0);
  });

  it("reads a transaction behind another transaction as its turn, not a connection", async () => {
    // Another transaction holds the turn while its long statement runs.
    await behindLong("/api/activity", () => db.transaction(async () => await db.prepare("/* long */ SELECT 1").get())());
    const s = await settled("/api/activity");
    expect(s.slow?.requests).toBe(1);
    expect(s.slow!.turn).toBeGreaterThanOrEqual(LONG_MS - 60);
    expect(s.slow!.wait).toBeLessThan(50);
  });

  it("splits nothing for a request inside its target", async () => {
    await get("/api/sessions");
    const s = await settled("/api/sessions");
    expect(s.timed).toBe(1);
    expect(s.slow).toEqual({ requests: 0, wait: 0, turn: 0, statements: 0, other: 0, proxy: 0, keys: 0, kept: 0, render: 0, answer: 0, held: 0 });
  });

  it("gives a statement outside any request no note to mark", async () => {
    expect(requestNote()).toBeUndefined();
    await db.prepare("SELECT 1").get();
  });
});

describe("the split in route_readings", () => {
  it("adds each minute's split into its hour's row, and reads a row from before migration 115 as keeping none", async () => {
    const st = openStore(TEST_DB);
    const version = `s-${Math.random().toString(36).slice(2)}`;
    const base = {
      version,
      method: "GET",
      route: "/api/status",
      hour: "2026-10-23T15:00:00.000Z",
      warm: false,
      started: "2026-10-23T15:18:46.000Z",
      requests: 3,
      errors: 0,
      timed: 3,
      histogram: new Array<number>(BUCKETS).fill(0),
      noted: 3,
      counted: 0,
      statements: 54,
      statementsMax: 18,
      bytes: 0,
      bytesMax: 0,
    };
    await st.addRouteTallies([{ ...base, slow: 1, slowWait: 8000.4, slowTurn: 0, slowQuery: 1200, slowOther: 400 }]);
    await st.addRouteTallies([{ ...base, slow: 1, slowWait: 2000, slowTurn: 100, slowQuery: 800, slowOther: 100 }]);
    const rows = (await st.routeReadingsBetween("2026-10-23T15:00:00.000Z", "2026-10-23T16:00:00.000Z")).filter((r) => r.version === version);
    expect(rows).toEqual([expect.objectContaining({ slow: 2, slowWait: 10000, slowTurn: 100, slowQuery: 2000, slowOther: 500 })]);
    expect(summarise(rows)[0].slow).toEqual({ requests: 2, wait: 5000, turn: 50, statements: 1000, other: 250, proxy: 0, keys: 0, kept: 0, render: 0, answer: 0, held: 0 });
    expect(summarise([{ ...base, slow: null }])[0].slow).toBeNull();

    // A prefetch's split goes to route_prefetches, as its readings do (AFK-2211).
    await st.addRouteTallies([{ ...base, prefetch: true, slow: 1, slowWait: 2100, slowTurn: 0, slowQuery: 50, slowOther: 30 }]);
    const both = (await st.routeReadingsBetween("2026-10-23T15:00:00.000Z", "2026-10-23T16:00:00.000Z")).filter((r) => r.version === version);
    expect(both.find((r) => r.prefetch)).toMatchObject({ slow: 1, slowWait: 2100, slowQuery: 50, slowOther: 30 });
    expect(both.find((r) => !r.prefetch)).toMatchObject({ slow: 2, slowWait: 10000 });
  });
});
