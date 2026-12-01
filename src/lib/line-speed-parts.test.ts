import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { openConnection, storeOver } from "./store";
import { countStatements } from "./store/connection";
import { TEST_DB } from "./store/test-store";
import { BY_HUMAN, type LandingState, BY_PLATFORM } from "./domain/todos";
import { installsIn, partsIn, PARTS, type Part, type Window } from "./line-speed";
import { installedVersion, recordThisInstall } from "./installs";

// Each test builds a store of its own, whose DDL takes a while under load.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * The parts of Start to close and the record of installs (AFK-2376), over a
 * fixture board: todos with Do sessions whose status moves, cards and rests
 * are written as the runner writes them, and landings and verifications as
 * the lander and the gate do, at the moments each test names. Every moment
 * sits near local noon on 20 Oct 2026, and each todo closes the same day.
 */
const H = 3_600_000;
const M = 60_000;
const T0 = new Date(2026, 9, 20, 9).getTime();
/** `ms` after the todo's first Do starts. */
const t = (ms: number) => new Date(T0 + ms).toISOString();
const DAY: Window = { from: new Date(2026, 9, 20), to: new Date(2026, 9, 21) };

async function board() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
  const product = await store.createProduct(`Parts ${randomUUID()}`);

  /** A todo whose first Do starts at T0 and which closes done `closedMs` later. */
  const todo = async (closedMs: number) => {
    const row = await store.createTodo(product.id, `Todo ${randomUUID().slice(0, 6)}`, BY_HUMAN);
    const sessionId = await doSession(row.id, 0);
    await store.setTodoState(BY_PLATFORM, row.id, "closed", "done");
    await sql("UPDATE todos SET closed_at = ? WHERE id = ?", t(closedMs), row.id);
    return { id: row.id, sessionId };
  };

  /** Another Do session on `todoId`, started `ms` after T0. */
  const doSession = async (todoId: string, ms: number) => {
    const session = await store.createSession("todo", todoId, "a Do", "do");
    await sql("UPDATE sessions SET created_at = ? WHERE id = ?", t(ms), session.id);
    return session.id as string;
  };

  /** One event on a session, `ms` after T0. */
  const event = (sessionId: string, ms: number, type: string, payload: Record<string, unknown>) =>
    sql("INSERT INTO session_events (session_id, type, payload, created_at) VALUES (?, ?, ?, ?)", sessionId, type, JSON.stringify(payload), t(ms));
  const status = (sessionId: string, ms: number, s: string) => event(sessionId, ms, "status", { status: s });
  /** A session live from `fromMs` to `toMs`. */
  const live = async (sessionId: string, fromMs: number, toMs: number) => {
    await status(sessionId, fromMs, "starting");
    await status(sessionId, fromMs + 1, "running");
    await status(sessionId, toMs, "ended");
  };

  /** A landing a session made: asked at `created`, started and ended where given. */
  const landing = (sessionId: string, state: LandingState, created: number, started: number | null, ended: number | null) =>
    sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
       VALUES (?, ?, 'app', ?, 'T-1', 'b', 'abc', ?, ?, ?, ?)`,
      randomUUID(),
      product.id,
      sessionId,
      state,
      t(created),
      started === null ? null : t(started),
      ended === null ? null : t(ended),
    );

  /** A verification of the todo, asked at `created` and ended at `ended`. */
  const verification = (todoId: string, sessionId: string, created: number, ended: number | null) =>
    sql(
      `INSERT INTO verifications (id, product_id, todo_id, do_session_id, repo_name, branch, head_sha, patch_id, round, state, proof, created_at, ended_at)
       VALUES (?, ?, ?, ?, 'app', 'b', 'abc', 'p', 1, ?, 'ran it', ?, ?)`,
      randomUUID(),
      product.id,
      todoId,
      sessionId,
      ended === null ? "running" : "passed",
      t(created),
      ended === null ? null : t(ended),
    );

  const parts = async () => (await partsIn(store, [DAY], { productIds: [product.id] }))[0];
  /** One todo's parts, in ms, when it is the window's only todo. */
  const only = async () => {
    const day = await parts();
    expect(day.todos).toBe(1);
    return Object.fromEntries(PARTS.map((p) => [p, day.parts[p].spread?.median ?? 0])) as Record<Part, number>;
  };

  return { conn, store, product, todo, doSession, event, status, live, landing, verification, parts, only };
}

const sum = (parts: Record<Part, number>) => PARTS.reduce((n, p) => n + parts[p], 0);

describe("the parts of Start to close, where spans overlap", () => {
  it("counts a card during a landing as waiting on you", async () => {
    const b = await board();
    const { sessionId } = await b.todo(3 * H);
    await b.live(sessionId, 0, 3 * H);
    await b.landing(sessionId, "landed", H, H, 2 * H);
    await b.event(sessionId, 90 * M, "permission_request", { requestId: "r1", toolName: "Bash" });
    await b.event(sessionId, 105 * M, "permission_resolved", { requestId: "r1" });
    const parts = await b.only();
    // The Do's live 3 hours less the landing's hour, of which the card took 15 minutes.
    expect(parts).toMatchObject({ waitingOnYou: 15 * M, landing: 45 * M, queue: 0, atWork: 2 * H, held: 0 });
    expect(sum(parts)).toBe(3 * H);
  });

  it("counts a Verify during a Do's live time as Verify", async () => {
    const b = await board();
    const { id, sessionId } = await b.todo(2 * H);
    await b.live(sessionId, 0, 2 * H);
    await b.verification(id, sessionId, 30 * M, 90 * M);
    expect(await b.only()).toMatchObject({ verify: H, atWork: H, held: 0 });
  });

  for (const spoil of ["conflict", "failed", "interrupted", "declined"] as const) {
    it(`gives landing again the second queue and landing, after a ${spoil} landing`, async () => {
      const b = await board();
      const { sessionId } = await b.todo(4 * H);
      await b.landing(sessionId, spoil, H, 70 * M, 80 * M);
      await b.landing(sessionId, "landed", 2 * H, 150 * M, 3 * H);
      const parts = await b.only();
      // The first landing's 10 minutes queued and 10 running are its own;
      // from its end at 1h20 to the landed end at 3h is landing again.
      expect(parts).toMatchObject({ queue: 10 * M, landing: 10 * M, landingAgain: 100 * M, held: 2 * H });
      expect(sum(parts)).toBe(4 * H);
    });
  }

  it("gives no landing again where nothing landed after the spoil, and a landing that never started queued till its end", async () => {
    const b = await board();
    const { sessionId } = await b.todo(4 * H);
    await b.landing(sessionId, "landed", H, 70 * M, 80 * M);
    // Met a conflict while still queued (AFK-2279): it never started.
    await b.landing(sessionId, "conflict", 2 * H, null, 150 * M);
    expect(await b.only()).toMatchObject({ landingAgain: 0, landing: 10 * M, queue: 10 * M + 30 * M });
  });

  it("counts an idle live Do as at work, unless a wait on you holds it", async () => {
    const b = await board();
    const { sessionId } = await b.todo(3 * H);
    await b.status(sessionId, 0, "starting");
    await b.status(sessionId, 1, "running");
    await b.status(sessionId, H, "idle");
    await b.event(sessionId, H, "rest", { state: "needs_you", said: "needs_you", line: "Which way?" });
    await b.event(sessionId, 90 * M, "user_input", {});
    await b.status(sessionId, 90 * M + 1, "running");
    await b.status(sessionId, 2 * H, "idle");
    await b.status(sessionId, 3 * H, "ended");
    // 1h to 1h30 waits on you; the idle hour from 2h to 3h is at work.
    expect(await b.only()).toMatchObject({ waitingOnYou: 30 * M, atWork: 150 * M, held: 0 });
  });

  it("holds what's left: a Do parked between two live stretches", async () => {
    const b = await board();
    const { id, sessionId } = await b.todo(6 * H);
    await b.live(sessionId, 0, H);
    // Parked on a rest it set itself, then revived by the platform.
    await b.event(sessionId, H - 1, "rest", { state: "waiting", said: "waiting", realTasks: 1 });
    const second = await b.doSession(id, 5 * H);
    await b.live(second, 5 * H, 6 * H);
    const parts = await b.only();
    expect(parts).toMatchObject({ atWork: 2 * H, held: 4 * H, waitingOnYou: 0 });
    expect(sum(parts)).toBe(6 * H);
  });

  it("gives a todo with no landing no landing parts", async () => {
    const b = await board();
    const { sessionId } = await b.todo(2 * H);
    await b.live(sessionId, 0, H);
    const day = await b.parts();
    for (const p of ["landingAgain", "landing", "queue"] as const) expect(day.parts[p]).toEqual({ todos: 0, spread: null });
    expect(day.parts.atWork).toEqual({ todos: 1, spread: { median: H, p90: H } });
  });

  it("takes each part's median and 9-in-10 figure over the todos that had any of it", async () => {
    const b = await board();
    for (const verifyMs of [H, 2 * H, 3 * H, 0]) {
      const { id, sessionId } = await b.todo(4 * H);
      if (verifyMs) await b.verification(id, sessionId, 0, verifyMs);
    }
    const day = await b.parts();
    expect(day.todos).toBe(4);
    expect(day.parts.verify.todos).toBe(3);
    expect(day.parts.verify.spread!.median).toBe(2 * H);
    expect(day.parts.verify.spread!.p90).toBeCloseTo(2.8 * H);
    expect(day.parts.held.todos).toBe(4);
  });
});

describe("a window's part statements", () => {
  it("stay flat at one, two and three times the todos", async () => {
    const b = await board();
    const counts: number[] = [];
    for (let n = 1; n <= 3; n++) {
      for (let k = 0; k < 3; k++) {
        const { id, sessionId } = await b.todo(4 * H);
        await b.live(sessionId, 0, H);
        await b.event(sessionId, 30 * M, "permission_request", { requestId: `r${n}${k}`, toolName: "Bash" });
        await b.landing(sessionId, k ? "landed" : "conflict", H, 70 * M, 80 * M);
        await b.verification(id, sessionId, 2 * H, 3 * H);
      }
      const counted = await countStatements(() => partsIn(b.store, [DAY, DAY], { productIds: [b.product.id] }));
      counts.push(counted.count);
      expect(counted.value[0].todos).toBe(3 * n);
      expect(counted.value[1].parts.verify.todos).toBe(3 * n);
    }
    expect(counts).toEqual([4, 4, 4]);
  });
});

describe("the record of installs", () => {
  it("names a release's version and a build's commit, and no version for a dev server", () => {
    expect(installedVersion("c00b33e0")).toBe("c00b33e0");
    expect(installedVersion("tier-4ac7251a")).toBe("4ac7251a");
    expect(installedVersion("dev")).toBeNull();
    expect(installedVersion(undefined)).toBeNull();
  });

  it("keeps one row per version however many processes boot it, and none from a dev server", async () => {
    const b = await board();
    const version = randomUUID().replace(/-/g, "").slice(0, 8);
    const first = new Date(2026, 9, 20, 9, 22);
    // Two processes over the one store, a hub's replicas or a restart, booting at once and again later.
    const other = storeOver(b.conn);
    const booted = await Promise.all([recordThisInstall(b.store, version, first), recordThisInstall(other, version, first)]);
    expect(booted.filter(Boolean)).toEqual([version]);
    // A tier's build of the same commit is the same install.
    expect(await recordThisInstall(other, `tier-${version}`, new Date(first.getTime() + M))).toBeNull();
    expect(await recordThisInstall(b.store, version, new Date(first.getTime() + H))).toBeNull();
    expect(await recordThisInstall(b.store, "dev", first)).toBeNull();
    expect(await recordThisInstall(b.store, undefined, first)).toBeNull();

    const later = randomUUID().replace(/-/g, "").slice(0, 8);
    await recordThisInstall(b.store, later, new Date(2026, 9, 20, 15));
    const [day, before] = await installsIn(b.store, [DAY, { from: new Date(2026, 9, 19), to: new Date(2026, 9, 20) }]);
    expect(day).toEqual([
      { version, firstBootedAt: first.toISOString() },
      { version: later, firstBootedAt: new Date(2026, 9, 20, 15).toISOString() },
    ]);
    expect(before).toEqual([]);
    const rows = await b.conn.db.prepare("SELECT count(*)::int AS n FROM installs WHERE version IN (?, ?)").all(version, later);
    expect(rows).toEqual([{ n: 2 }]);
  });
});
