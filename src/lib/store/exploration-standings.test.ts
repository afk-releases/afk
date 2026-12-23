import { describe, expect, it, vi } from "vitest";
import { openConnection, storeOver } from "../store";
import { prepareScanning } from "./connection";
import { makeRetention } from "./retention";
import { TEST_DB } from "./test-store";
import { SESSION_JOBS, ROLE_JOBS } from "../domain/jobs";
import { explorationPlace, OFF_EXPLORATIONS } from "../domain/sessions";

/**
 * Explorations' standings kept (AFK-8570): `exploration_standings`, which
 * the step `20261120205546_exploration-standings.sql` makes and its
 * triggers keep, answers a scope's read as the events would, and reads no
 * more as the board's other sessions grow.
 */
async function world() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  await conn.db.ready;
  const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
  const all = <T>(text: string, ...args: unknown[]) => conn.db.prepare(text).all(...args) as Promise<T[]>;
  const product = await store.createProduct(`Standings ${Math.random().toString(36).slice(2)}`);
  const everywhere = { kind: "explorations" as const, products: [], clients: [] };
  const kept = async () => store.explorationStandings({ scope: everywhere });
  const sought = async (ids: string[]) => store.explorationStandings({ ids });
  return { conn, store, sql, all, product, everywhere, kept, sought };
}

type World = Awaited<ReturnType<typeof world>>;

/**
 * The plan's relations, and the pages its scans read: a backend's first
 * sort reads the catalog, which the root counts once and the board pays
 * once a connection. Planned twice on one backend, the second counted, with
 * seq scans off: at a test's few pages the planner scans a kept table whole
 * that the board's size has it seek by id.
 */
async function planOf(w: World, text: string, args: unknown[]): Promise<{ relations: string[]; pages: number; rows: number }> {
  // Past the scan guard, which would plan the EXPLAIN itself where the statement names session_events.
  const explain = () => prepareScanning(w.conn.db, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`).all(...args) as Promise<{ "QUERY PLAN": unknown }[]>;
  const [row] = await w.conn.db.transaction(async () => {
    await w.conn.db.exec("SET LOCAL enable_seqscan = off");
    await explain();
    return explain();
  })();
  const plan = row["QUERY PLAN"];
  const root = (Array.isArray(plan) ? plan[0] : JSON.parse(String(plan))[0]).Plan as PlanNode;
  const relations: string[] = [];
  let pages = 0;
  const walk = (n: PlanNode) => {
    // A scan's count holds its bitmap index scan's, and no other scan's.
    if (n["Relation Name"]) {
      relations.push(n["Relation Name"]);
      pages += (n["Shared Hit Blocks"] ?? 0) + (n["Shared Read Blocks"] ?? 0);
    }
    for (const c of n.Plans ?? []) walk(c);
  };
  walk(root);
  return { relations, pages, rows: root["Actual Rows"] ?? 0 };
}

interface PlanNode {
  "Relation Name"?: string;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  "Actual Rows"?: number;
  Plans?: PlanNode[];
}

/** An exploration with a turn of its own: a prompt, and a rest. */
async function exploration(w: World, title: string, rest = "finished") {
  const s = await w.store.createSession("product", w.product.id, title);
  await w.store.appendSessionEvent(s.id, "user_input", { text: `${title}?` });
  await w.store.appendSessionEvent(s.id, "rest", { state: rest });
  return s;
}

/** Sessions that aren't explorations, each with events as a working one writes: a Do, a Verify and every role's. */
async function others(w: World, n: number) {
  const jobs = ["verify", ...ROLE_JOBS] as const;
  for (let i = 0; i < n; i++) {
    const job = jobs[i % (jobs.length + 1)];
    const s = job
      ? await w.store.createSession("product", w.product.id, `Not an exploration ${i}`, job)
      : await w.store.createSession("todo", (await w.store.createTodo(w.product.id, `Work ${i}`, { creator: "agent" })).id, `Do ${i}`, "do");
    await w.store.appendSessionEvent(s.id, "user_input", { text: "Go" });
    await w.store.appendSessionEvent(s.id, "rest", { state: "finished" });
    await w.store.appendSessionEvent(s.id, "session_ended", { by: "you" });
  }
}

describe("which sessions have a kept standing", () => {
  it("is every exploration and nothing else, as OFF_EXPLORATIONS has it", async () => {
    const w = await world();
    for (const altitude of ["product", "client", "todo"]) {
      for (const mode of [null, ...SESSION_JOBS]) {
        const [{ explores }] = await w.all<{ explores: boolean }>("SELECT afk_explores(?, ?) AS explores", altitude, mode);
        const expected = (altitude === "product" || altitude === "client") && (mode === null || !OFF_EXPLORATIONS.includes(mode));
        expect({ altitude, mode, explores }).toEqual({ altitude, mode, explores: expected });
      }
    }
  });

  it("gets a row at its birth, and no other session does", async () => {
    const w = await world();
    const e = await exploration(w, "Born");
    await others(w, 10);
    expect((await w.all<{ session_id: string }>("SELECT session_id FROM exploration_standings")).map((r) => r.session_id)).toEqual([e.id]);
  });
});

describe("a kept standing reads as the events do", () => {
  it("for every turn an exploration can take, in any order", async () => {
    const w = await world();
    const quiet = await w.store.createSession("product", w.product.id, "Nothing yet");
    const needs = await exploration(w, "Needs you", "needs_you");
    const endedByYou = await exploration(w, "Ended by you", "needs_you");
    await w.store.appendSessionEvent(endedByYou.id, "session_ended", { by: "you" });
    const endedByAfk = await exploration(w, "Ended by afk", "stalled");
    await w.store.appendSessionEvent(endedByAfk.id, "session_ended", { by: "afk" });
    const writtenAfterEnd = await exploration(w, "Written after its End");
    await w.store.appendSessionEvent(writtenAfterEnd.id, "session_ended", { by: "you" });
    await w.store.appendSessionEvent(writtenAfterEnd.id, "user_input", { text: "One more thing" });
    const answered = await exploration(w, "Answered");
    await w.store.appendSessionEvent(answered.id, "question_answered", { answers: [] });
    const sat = await exploration(w, "Answered in the Inbox");
    await w.store.appendSessionEvent(sat.id, "sitting_answered", { answers: [] });
    await w.store.appendSessionEvent(sat.id, "rest", { state: "finished" });
    const handled = await exploration(w, "Holds its handle");
    await w.store.setSessionCliId(handled.id, "cli-handle");
    await w.store.setSessionPresence(handled.id, { presentFor: 0, typedIntoTurn: false, lastTurnUsers: true });
    const dropped = await exploration(w, "Lost its handle");
    await w.store.setSessionCliId(dropped.id, "cli-dropped");
    await w.store.forgetSessionCliId(dropped.id, "cli-dropped");
    await w.store.createTodo(w.product.id, "Filed", { creator: "agent", sessionId: answered.id });
    const shut = await w.store.createTodo(w.product.id, "Filed, closed", { creator: "agent", sessionId: sat.id });
    await w.store.setTodoState(null, shut.id, "closed");
    // An event in a month whose partition was made after the step.
    await w.conn.db.exec("CREATE TABLE session_events_203101 PARTITION OF session_events FOR VALUES FROM ('2031-01-01') TO ('2031-02-01')");
    await w.sql("INSERT INTO session_events (session_id, type, payload, created_at) VALUES (?, 'rest', ?::json, '2031-01-15T12:00:00Z')", needs.id, JSON.stringify({ state: "stalled" }));

    const ids = [quiet, needs, endedByYou, endedByAfk, writtenAfterEnd, answered, sat, handled, dropped].map((s) => s.id);
    const kept = await w.kept();
    expect(kept.map((s) => s.id).sort()).toEqual([...ids].sort());
    expect(kept).toEqual(await w.sought(ids));
    expect(kept.find((s) => s.id === needs.id)).toMatchObject({ lastRest: "stalled", lastTurnAt: "2031-01-15T12:00:00.000Z" });
    expect(kept.find((s) => s.id === handled.id)).toMatchObject({ handle: true, lastTurnUsers: true });
    expect(kept.find((s) => s.id === dropped.id)).toMatchObject({ handle: false });
    expect(kept.find((s) => s.id === answered.id)).toMatchObject({ openWork: true });
    expect(kept.find((s) => s.id === sat.id)).toMatchObject({ openWork: false });
    expect(kept.find((s) => s.id === writtenAfterEnd.id)).toMatchObject({ endedSinceWritten: false });
    expect(kept.find((s) => s.id === endedByAfk.id)).toMatchObject({ endedByYou: false });
  });

  /* AFK-9143: which engine's handle it holds, kept as the handle is and read the same from either source. */
  it("knows a Kiro conversation's handle, through every change of the handle", async () => {
    const w = await world();
    const e = await exploration(w, "On Kiro");
    const claude = "00000000-0000-0000-0000-00000000c1a0";
    const kiro = "sess_00000000-0000-0000-0000-00000000c1a1";
    const flag = async () => {
      const [kept] = await w.kept();
      expect(kept).toEqual((await w.sought([e.id]))[0]);
      return { handle: kept.handle, kiro: kept.kiro };
    };
    expect(await flag()).toEqual({ handle: false, kiro: false });
    await w.store.setSessionCliId(e.id, kiro);
    expect(await flag()).toEqual({ handle: true, kiro: true });
    // One handle for another, never through none: the trigger fires on the change itself.
    await w.store.setSessionCliId(e.id, claude);
    expect(await flag()).toEqual({ handle: true, kiro: false });
    await w.store.setSessionCliId(e.id, kiro);
    expect(await flag()).toEqual({ handle: true, kiro: true });
    await w.store.forgetSessionCliId(e.id, kiro);
    expect(await flag()).toEqual({ handle: false, kiro: false });
  });

  it("keeps an older event's turn from overwriting a newer one", async () => {
    const w = await world();
    const e = await exploration(w, "Out of order", "needs_you");
    // A row seq'd before the newest rest, as a statement that took its seq first and committed last leaves it.
    await w.sql("INSERT INTO session_events (seq, session_id, type, payload) VALUES (1, ?, 'rest', ?::json)", e.id, JSON.stringify({ state: "finished" }));
    expect(await w.kept()).toEqual(await w.sought([e.id]));
    expect((await w.kept())[0].lastRest).toBe("needs_you");
  });

  /*
   * An installation that keeps months of records (`record_retention_months`)
   * drops whole months of session_events, and the kept row outlives them. An
   * exploration whose events all went reads no rest from its events, so
   * without its handle it reads as a first turn, and a stored card would put
   * it back in Open. The kept row reads its real last rest, so it stays out.
   */
  it("outlives events a retention dropped, which the list reads as it was", async () => {
    const w = await world();
    const e = await w.store.createSession("product", w.product.id, "Pruned");
    // Its whole life in a month the retention then drops, as `retention.ts` drops one.
    await w.conn.db.exec("CREATE TABLE session_events_202601 PARTITION OF session_events FOR VALUES FROM ('2026-01-01') TO ('2026-02-01')");
    for (const [type, payload] of [["user_input", { text: "Pruned?" }], ["rest", { state: "finished" }]] as const) {
      await w.sql("INSERT INTO session_events (session_id, type, payload, created_at) VALUES (?, ?, ?::json, '2026-01-15T12:00:00Z')", e.id, type, JSON.stringify(payload));
    }
    await makeRetention(w.conn.db).dropEventMonth("session_events_202601");
    const [kept] = await w.kept();
    const [sought] = await w.sought([e.id]);
    expect(kept.lastRest).toBe("finished");
    expect(sought.lastRest).toBeNull();
    // One stored card: the events would put it in Open as a first turn, the kept row leaves it Done.
    expect(explorationPlace(sought, 1)).toBe("open");
    expect(explorationPlace(kept, 1)).toBe("done");
  });

  it("is a table every write that changes it bumps, so a kept read of it moves", async () => {
    const w = await world();
    const bumps = (text: string) => w.conn.db.tablesWritten(text);
    expect(bumps("INSERT INTO session_events (session_id, type, payload) VALUES (?, ?, ?)")).toContain("exploration_standings");
    expect(bumps("INSERT INTO sessions (id) VALUES (?)")).toContain("exploration_standings");
    expect(bumps("UPDATE sessions SET presence_last_turn = ? WHERE id = ?")).toContain("exploration_standings");
    expect(bumps("UPDATE todos SET title = ? WHERE id = ?")).toContain("todo_history");
    expect(bumps("UPDATE products SET name = ? WHERE id = ?")).not.toContain("exploration_standings");
  });
});

/*
 * AFK-13839: the Inbox's ended half, an exploration whose last rest asks a
 * person after a turn no person started, with nothing a person wrote or
 * ended after it, and which can be resumed. AFK-14835: at client altitude
 * too, since the idle hold now ends a client's exploration asking a person;
 * main left it out, so one ended so dropped out of the Inbox. A client's
 * conversation reader is no exploration, and stays out.
 */
describe("the standings of explorations asking you in a turn nobody started", () => {
  it("keeps only those, whichever way the rest is left", async () => {
    const w = await world();
    const handled = async (title: string, rest = "needs_you") => {
      const s = await exploration(w, title, rest);
      await w.store.setSessionCliId(s.id, `cli-${title}`);
      return s;
    };
    const asking = await handled("Asking");
    const ended = await handled("Ended by afk while asking");
    await w.store.appendSessionEvent(ended.id, "session_ended", { by: "afk", idle: true, asking: true });
    const yours = await handled("In a person's turn");
    await w.store.setSessionPresence(yours.id, { presentFor: 0, typedIntoTurn: false, lastTurnUsers: true });
    const endedByYou = await handled("Ended by you");
    await w.store.appendSessionEvent(endedByYou.id, "session_ended", { by: "you" });
    const written = await handled("Written to after");
    await w.store.appendSessionEvent(written.id, "user_input", { text: "Go with B" });
    const stalled = await handled("Stalled", "stalled");
    const noHandle = await exploration(w, "No handle", "needs_you");
    const clientId = (await w.store.createClient(`Asking client ${Math.random().toString(36).slice(2)}`)).id;
    const atClient = async (title: string, job?: "conversation") => {
      const s = await w.store.createSession("client", clientId, title, job);
      await w.store.appendSessionEvent(s.id, "user_input", { text: "?" });
      await w.store.appendSessionEvent(s.id, "rest", { state: "needs_you" });
      await w.store.setSessionCliId(s.id, `cli-${title}`);
      return s;
    };
    const client = await atClient("A client's");
    const reader = await atClient("A client's conversation reader", "conversation");

    const kept = await w.store.explorationStandings({ scope: w.everywhere }, { askingUnstarted: true });
    expect(kept.map((s) => s.id).sort()).toEqual([asking.id, ended.id, client.id].sort());
    expect([yours, endedByYou, written, stalled, noHandle, reader].some((s) => kept.some((k) => k.id === s.id))).toBe(false);
  });

  it("leaves out one too old to resume", async () => {
    const w = await world();
    const old = await w.store.createSession("product", w.product.id, "Old");
    await w.store.setSessionCliId(old.id, "cli-old");
    await w.sql("INSERT INTO session_events (session_id, type, payload, created_at) VALUES (?, 'rest', ?::json, now() - interval '400 days')", old.id, JSON.stringify({ state: "needs_you" }));
    expect(await w.store.explorationStandings({ scope: w.everywhere }, { askingUnstarted: true })).toEqual([]);
  });
});

describe("a scope's standings read", () => {
  /*
   * The board's other sessions (Verifies, role sessions, Dos) are most of it
   * and grow fastest: 10,259 product-altitude sessions beside 588
   * explorations on the hub on 20 Nov 2026. Main's read walked every one of
   * their sessions rows and sought five events of each exploration.
   */
  it("reads the same pages, seeks no event and reads no session as the other sessions grow from N to 3N", async () => {
    const w = await world();
    for (let i = 0; i < 12; i++) await exploration(w, `Exploration ${i}`);
    // The statement the read sends, with what it binds, planned again with its pages counted.
    const read = async () => {
      const sent: { text: string; args: unknown[] }[] = [];
      const prepare = w.conn.db.prepare.bind(w.conn.db);
      const spy = vi.spyOn(w.conn.db, "prepare").mockImplementation((text: string) => {
        const statement = prepare(text);
        const all = statement.all.bind(statement);
        return Object.assign(Object.create(statement), { all: (...args: unknown[]) => (sent.push({ text, args }), all(...args)) });
      });
      try {
        await w.kept();
      } finally {
        spy.mockRestore();
      }
      expect(sent).toHaveLength(1);
      return planOf(w, sent[0].text, sent[0].args);
    };
    await others(w, 100);
    const atN = await read();
    await others(w, 200);
    const at3N = await read();

    expect(at3N.pages).toBe(atN.pages);
    expect(at3N.rows).toBe(12);
    for (const relation of [...atN.relations, ...at3N.relations]) {
      expect(relation).not.toMatch(/^session_events|^sessions$/);
    }
    // One narrow row an exploration is the only growth.
    await exploration(w, "One more");
    expect((await read()).rows).toBe(13);
  });
});
