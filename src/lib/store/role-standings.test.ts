import { describe, expect, it, vi } from "vitest";
import { openConnection, storeOver } from "../store";
import { prepareScanning } from "./connection";
import { makeRetention } from "./retention";
import { TEST_DB } from "./test-store";
import { ROLE_JOBS, SESSION_JOBS, type RoleJob } from "../domain/jobs";
import { explorationWakeOf, type ExplorationWakeRead } from "../domain/activity";

/**
 * What a role's Sessions rows read of a role session's events, kept
 * (AFK-10422): `role_standings`, which the step
 * `20261126070116_role-standings.sql` makes and its triggers keep, and the
 * role session's rows on `exploration_latest` and `exploration_prompts`,
 * read by a page's ids as the seeks of `session_events` would answer them.
 * The seeks a session with no kept row still makes read one type each, so
 * they read the same pages however long a session's tail since its last wake.
 */
async function world() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  await conn.db.ready;
  const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
  const all = <T>(text: string, ...args: unknown[]) => conn.db.prepare(text).all(...args) as Promise<T[]>;
  const product = await store.createProduct(`Role kept ${Math.random().toString(36).slice(2)}`);
  return { conn, store, sql, all, product };
}

type World = Awaited<ReturnType<typeof world>>;

/**
 * The plan's relations, and the pages its scans read, planned twice on one
 * backend and the second counted, with seq scans, hash joins and merge joins
 * off: at a test's few pages the planner walks a table whole that the
 * board's size has it seek by id.
 */
async function planOf(w: World, text: string, args: unknown[]): Promise<{ relations: string[]; pages: number; rows: number }> {
  const explain = () => prepareScanning(w.conn.db, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`).all(...args) as Promise<{ "QUERY PLAN": unknown }[]>;
  const [row] = await w.conn.db.transaction(async () => {
    await w.conn.db.exec("SET LOCAL enable_seqscan = off; SET LOCAL enable_hashjoin = off; SET LOCAL enable_mergejoin = off");
    await explain();
    return explain();
  })();
  const plan = row["QUERY PLAN"];
  const root = (Array.isArray(plan) ? plan[0] : JSON.parse(String(plan))[0]).Plan as PlanNode;
  const relations: string[] = [];
  let pages = 0;
  const walk = (n: PlanNode) => {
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

/** The statements a call sends, with what each binds. */
async function sentBy(w: World, call: () => Promise<unknown>): Promise<{ text: string; args: unknown[] }[]> {
  const sent: { text: string; args: unknown[] }[] = [];
  const prepare = w.conn.db.prepare.bind(w.conn.db);
  const spy = vi.spyOn(w.conn.db, "prepare").mockImplementation((text: string) => {
    const statement = prepare(text);
    const all = statement.all.bind(statement);
    return Object.assign(Object.create(statement), { all: (...args: unknown[]) => (sent.push({ text, args }), all(...args)) });
  });
  try {
    await call();
  } finally {
    spy.mockRestore();
  }
  return sent;
}

/** A role's session with a wake, a routed question and a rest, as a woken role writes them. */
async function wake(w: World, role: RoleJob, title: string) {
  const s = await w.store.createSession("product", w.product.id, title, role);
  await w.store.appendSessionEvent(s.id, "user_input", { text: `${title}?` });
  await w.store.appendSessionEvent(s.id, "questions_routed", { todo: "AFK-1", looseEnd: true });
  await w.store.appendSessionEvent(s.id, "turn_woken", { from: "afk/do/AFK-2" });
  await w.store.appendSessionEvent(s.id, "sdk", { type: "assistant" });
  await w.store.appendSessionEvent(s.id, "rest", { state: "finished" });
  return s;
}

/** A wake read as a row reads it: what each of its events wakes, and the seqs `wakeOf` compares. */
const asRow = (r: ExplorationWakeRead | undefined) =>
  r && {
    latest: r.latest && { ...explorationWakeOf(r.latest.type, r.latest.payload, r.latest.at), seq: r.latest.seq, type: r.latest.type },
    routed: r.routed && explorationWakeOf(r.routed.type, r.routed.payload, r.routed.at),
    restSeq: r.restSeq,
  };

/** Each id's kept values beside what the seeks read of its events, standings included. */
async function bothOf(w: World, ids: string[]) {
  const [latest, at, prompts, wakes, kept] = await Promise.all([
    w.store.explorationLatest(ids),
    w.store.lastEventAtBySession(ids),
    w.store.firstPromptBySession(ids),
    w.store.explorationWakes(ids),
    w.store.explorationStandings({ ids }),
  ]);
  // The same ids with no kept standing, so each is sought from its events.
  const rows = await w.all<Record<string, unknown>>("SELECT * FROM role_standings WHERE session_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)", JSON.stringify(ids));
  await w.sql("DELETE FROM role_standings WHERE session_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)", JSON.stringify(ids));
  const sought = await w.store.explorationStandings({ ids });
  for (const r of rows) {
    const columns = Object.keys(r);
    await w.sql(`INSERT INTO role_standings (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...columns.map((c) => r[c]));
  }
  return ids.map((id) => ({
    kept: { at: latest.get(id)?.lastEventAt ?? null, prompt: latest.get(id)?.prompt ?? null, wakes: asRow(latest.get(id)?.wakes), standing: kept.find((s) => s.id === id) ?? null },
    sought: { at: at[id] ?? null, prompt: prompts[id] ?? null, wakes: asRow(wakes.get(id)), standing: sought.find((s) => s.id === id) ?? null },
  }));
}

describe("which sessions have a kept role standing", () => {
  it("is every role's session at a product or client, as ROLE_JOBS has it", async () => {
    const w = await world();
    for (const altitude of ["product", "client", "todo"]) {
      for (const mode of [null, ...SESSION_JOBS]) {
        const [{ role }] = await w.all<{ role: boolean }>("SELECT afk_role(?, ?) AS role", altitude, mode);
        const expected = (altitude === "product" || altitude === "client") && (ROLE_JOBS as readonly (string | null)[]).includes(mode);
        expect({ altitude, mode, role: Boolean(role) }).toEqual({ altitude, mode, role: expected });
      }
    }
  });

  it("gets a row at its birth, and no exploration, Verify or Do does", async () => {
    const w = await world();
    const roles = [];
    for (const role of ROLE_JOBS) roles.push((await wake(w, role, `A ${role}`)).id);
    await w.store.createSession("product", w.product.id, "An exploration");
    await w.store.createSession("product", w.product.id, "A Verify", "verify");
    await w.store.createSession("todo", (await w.store.createTodo(w.product.id, "Work", { creator: "agent" })).id, "A Do", "do");
    expect((await w.all<{ session_id: string }>("SELECT session_id FROM role_standings")).map((r) => r.session_id).sort()).toEqual(roles.sort());
  });
});

describe("a role session's kept rows read as its events do", () => {
  it("for every wake and turn a role session can take", async () => {
    const w = await world();
    const quiet = await w.store.createSession("product", w.product.id, "Nothing yet", "tech_lead");
    const woken = await wake(w, "ops_manager", "Woken");
    const reviewed = await wake(w, "delivery_lead", "Reviewed");
    await w.store.appendSessionEvent(reviewed.id, "work_review", { delivered: "AFK-9" });
    const running = await wake(w, "ux_manager", "Woken after its rest");
    await w.store.appendSessionEvent(running.id, "peer_message_relayed", { from: "afk/do/AFK-3", text: "Hello" });
    const endedByYou = await wake(w, "security_lead", "Ended by you");
    await w.store.appendSessionEvent(endedByYou.id, "session_ended", { by: "you" });
    const answered = await wake(w, "architect", "Answered");
    await w.store.appendSessionEvent(answered.id, "question_answered", { answers: [] });
    await w.store.appendSessionEvent(answered.id, "sitting_answered", { answers: [] });
    const handled = await wake(w, "product_manager", "Holds a Kiro handle");
    await w.store.setSessionCliId(handled.id, "sess_00000000-0000-0000-0000-00000000c1a1");
    await w.store.setSessionPresence(handled.id, { presentFor: 0, typedIntoTurn: false, lastTurnUsers: true });
    await w.store.createTodo(w.product.id, "Filed", { creator: "agent", sessionId: answered.id });
    // Rows seq'd before the newest, as statements that took their seqs first and committed last leave them.
    await w.sql("INSERT INTO session_events (seq, session_id, type, payload) VALUES (1, ?, 'rest', ?::json)", woken.id, JSON.stringify({ state: "needs_you" }));
    await w.sql("INSERT INTO session_events (seq, session_id, type, payload) VALUES (2, ?, 'turn_woken', ?::json)", woken.id, JSON.stringify({ from: "afk/do/AFK-4" }));
    // An event in a month whose partition was made after the step.
    await w.conn.db.exec("CREATE TABLE session_events_203101 PARTITION OF session_events FOR VALUES FROM ('2031-01-01') TO ('2031-02-01')");
    await w.sql("INSERT INTO session_events (session_id, type, payload, created_at) VALUES (?, 'turn_woken', ?::json, '2031-01-15T12:00:00Z')", reviewed.id, JSON.stringify({ from: "afk/do/AFK-14" }));

    const ids = [quiet, woken, reviewed, running, endedByYou, answered, handled].map((s) => s.id);
    const both = await bothOf(w, ids);
    for (const { kept, sought } of both) expect(kept).toEqual(sought);
    const [, w1, w2, w3, w4, w5, w6] = both.map((b) => b.kept);
    expect(both[0].kept.standing).toMatchObject({ lastRest: null });
    expect(w1).toMatchObject({ prompt: "Woken?", standing: { lastRest: "finished" }, wakes: { latest: { kind: "message", from: "afk/do/AFK-2" } } });
    expect(w2).toMatchObject({ at: "2031-01-15T12:00:00.000Z", wakes: { latest: { from: "afk/do/AFK-14" }, routed: { ref: "AFK-9" } } });
    expect(w3.wakes!.latest!.seq).toBeGreaterThan(w3.wakes!.restSeq);
    expect(w4.standing).toMatchObject({ endedByYou: true });
    expect(w5.standing).toMatchObject({ openWork: true });
    expect(w6.standing).toMatchObject({ handle: true, kiro: true, lastTurnUsers: true });
  });

  it("loses a role session's prompt with its month, as the events do", async () => {
    const w = await world();
    const s = await w.store.createSession("product", w.product.id, "Pruned", "tech_lead");
    await w.conn.db.exec("CREATE TABLE session_events_202601 PARTITION OF session_events FOR VALUES FROM ('2026-01-01') TO ('2026-02-01')");
    await w.sql("INSERT INTO session_events (session_id, type, payload, created_at) VALUES (?, 'user_input', ?::json, '2026-01-15T12:00:00Z')", s.id, JSON.stringify({ text: "Pruned?" }));
    expect((await w.store.explorationLatest([s.id])).get(s.id)?.prompt).toBe("Pruned?");
    await makeRetention(w.conn.db).dropEventMonth("session_events_202601");
    expect((await w.store.explorationLatest([s.id])).get(s.id)?.prompt).toBeNull();
  });

  it("is a table every write that changes it bumps, so a kept read of it moves", async () => {
    const w = await world();
    const bumps = (text: string) => w.conn.db.tablesWritten(text);
    expect(bumps("INSERT INTO session_events (session_id, type, payload) VALUES (?, ?, ?)")).toContain("role_standings");
    expect(bumps("INSERT INTO sessions (id) VALUES (?)")).toEqual(expect.arrayContaining(["role_standings", "exploration_latest"]));
    expect(bumps("UPDATE sessions SET presence_last_turn = ? WHERE id = ?")).toContain("role_standings");
  });
});

describe("the step's fill", () => {
  it("keeps each role's 40 newest sessions on each place as its triggers keep them, and leaves older ones to their seeks", async () => {
    const w = await world();
    const ops: string[] = [];
    for (let i = 0; i < 42; i++) {
      const s = i % 2 === 0 ? await wake(w, "ops_manager", `Ops ${i}`) : await w.store.createSession("product", w.product.id, `Ops ${i}`, "ops_manager");
      // Each its own millisecond, so the newest 40 are these and not a tie's pick.
      for (const table of ["sessions", "role_standings"]) {
        await w.sql(`UPDATE ${table} SET created_at = ?::timestamptz WHERE ${table === "sessions" ? "id" : "session_id"} = ?`, new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString(), s.id);
      }
      ops.push(s.id);
    }
    const lead = await wake(w, "tech_lead", "The tech lead's one");
    const tables = ["role_standings", "exploration_latest", "exploration_prompts"] as const;
    const rows = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await w.all(`SELECT * FROM ${t} ORDER BY session_id`)] as const)));
    const kept = new Set([...ops.slice(2), lead.id]);
    const before = await rows();
    for (const t of tables) await w.sql(`DELETE FROM ${t}`);
    await w.sql("SELECT role_kept_fill()");
    const filled = await rows();
    for (const t of tables) {
      expect(filled[t]).toEqual(before[t].filter((r) => kept.has((r as { session_id: string }).session_id)));
    }
    expect(filled.role_standings).toHaveLength(41);
    // A row the cold fill wrote for a session a newer one then pushed past
    // 40 is still brought up to date by the warm fill.
    const pushed = ops[2];
    expect(before.role_standings.find((r) => (r as { session_id: string }).session_id === pushed)).toMatchObject({ rest_state: "finished" });
    await w.sql("UPDATE role_standings SET rest_state = NULL, rest_seq = NULL WHERE session_id = ?", pushed);
    const newer = await w.store.createSession("product", w.product.id, "Ops, newest", "ops_manager");
    await w.sql("SELECT role_kept_fill()");
    const [{ rest_seq }] = await w.all<{ rest_seq: string | number | null }>("SELECT rest_seq FROM role_standings WHERE session_id = ?", pushed);
    expect(rest_seq).toBe((before.role_standings.find((r) => (r as { session_id: string }).session_id === pushed) as { rest_seq: unknown }).rest_seq);
    expect((await w.all("SELECT 1 FROM role_standings WHERE session_id = ?", newer.id))).toHaveLength(1);
    // An older session, with no kept row, reads its events as before.
    const [{ kept: k, sought }] = await bothOf(w, [ops[0]]);
    expect(k.wakes).toBeUndefined();
    expect(sought.wakes).toMatchObject({ latest: { kind: "message" }, routed: { ref: "AFK-1" } });
  });
});

describe("a seek of a role session's wakes", () => {
  /*
   * On 26 Nov 2026 the hub's role sessions held about 69,000 events after
   * their newest wake, and a seek of the wake types together walked them
   * all, past afk-pg's 30 s statement timeout on a busy disk.
   */
  it("reads the same pages as a session's tail since its last wake grows from 0 to 10,000 events", async () => {
    const w = await world();
    const s = await wake(w, "tech_lead", "A long tail");
    // Kept rows are read first, so drop this one's to time the seek itself.
    await w.sql("DELETE FROM exploration_latest WHERE session_id = ?", s.id);
    const pagesAt = async () => {
      const sent = await sentBy(w, () => w.store.explorationWakes([s.id]));
      expect(sent).toHaveLength(1);
      return planOf(w, sent[0].text, sent[0].args);
    };
    const tail = (n: number) => w.sql("INSERT INTO session_events (session_id, type, payload) SELECT ?, 'sdk', '{\"type\":\"assistant\"}'::json FROM generate_series(1, ?::int)", s.id, n);
    const wakes = await w.store.explorationWakes([s.id]);
    const at0 = await pagesAt();
    await tail(1000);
    const at1k = await pagesAt();
    await tail(9000);
    const at10k = await pagesAt();
    expect(await w.store.explorationWakes([s.id])).toEqual(wakes);
    expect(at10k.relations.filter((r) => r.startsWith("session_events")).length).toBeGreaterThan(0);
    // A probe a type, each stopping at its newest row: an index level more at most, never a page per event.
    expect(at10k.pages - at0.pages).toBeLessThanOrEqual(8);
    expect(at10k.pages).toBe(at1k.pages);
  });
});
