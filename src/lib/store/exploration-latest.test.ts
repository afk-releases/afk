import { describe, expect, it, vi } from "vitest";
import { openConnection, storeOver } from "../store";
import { prepareScanning } from "./connection";
import { makeRetention } from "./retention";
import { TEST_DB } from "./test-store";
import { ROLE_JOBS } from "../domain/jobs";
import { explorationWakeOf, WAKE_EVENTS, type ExplorationWakeRead } from "../domain/activity";

/**
 * What Explorations' rows show of each exploration's events, kept
 * (AFK-8839): `exploration_latest` and `exploration_prompts`, which the step
 * `20261121215054_exploration-latest.sql` makes and its triggers keep, read
 * by a page's ids as the seeks of `session_events` would answer, and reading
 * the same pages as the board's sessions and explorations grow.
 */
async function world() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  await conn.db.ready;
  const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
  const all = <T>(text: string, ...args: unknown[]) => conn.db.prepare(text).all(...args) as Promise<T[]>;
  const product = await store.createProduct(`Latest ${Math.random().toString(36).slice(2)}`);
  return { conn, store, sql, all, product };
}

type World = Awaited<ReturnType<typeof world>>;

/**
 * The plan's relations, and the pages its scans read: a backend's first
 * sort reads the catalog, which the root counts once and the board pays
 * once a connection. Planned twice on one backend, the second counted, with
 * seq scans, hash joins and merge joins off: at a test's few pages the
 * planner walks a kept table whole, by its key if not by a seq scan, that
 * the board's size has it seek by id. `loops` is how many times each
 * relation's scan ran, one a seek.
 */
async function planOf(
  w: World,
  text: string,
  args: unknown[],
): Promise<{ relations: string[]; pages: number; rows: number; loops: Map<string, number> }> {
  const explain = () => prepareScanning(w.conn.db, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`).all(...args) as Promise<{ "QUERY PLAN": unknown }[]>;
  const [row] = await w.conn.db.transaction(async () => {
    await w.conn.db.exec("SET LOCAL enable_seqscan = off; SET LOCAL enable_hashjoin = off; SET LOCAL enable_mergejoin = off");
    await explain();
    return explain();
  })();
  const plan = row["QUERY PLAN"];
  const root = (Array.isArray(plan) ? plan[0] : JSON.parse(String(plan))[0]).Plan as PlanNode;
  const relations: string[] = [];
  const loops = new Map<string, number>();
  let pages = 0;
  const walk = (n: PlanNode) => {
    // A scan's count holds its bitmap index scan's, and no other scan's.
    if (n["Relation Name"]) {
      relations.push(n["Relation Name"]);
      loops.set(n["Relation Name"], (loops.get(n["Relation Name"]) ?? 0) + (n["Actual Loops"] ?? 1));
      pages += (n["Shared Hit Blocks"] ?? 0) + (n["Shared Read Blocks"] ?? 0);
    }
    for (const c of n.Plans ?? []) walk(c);
  };
  walk(root);
  return { relations, pages, rows: root["Actual Rows"] ?? 0, loops };
}

interface PlanNode {
  "Relation Name"?: string;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  Plans?: PlanNode[];
}

/** An exploration with a turn of its own, as one that ended writes it. */
async function exploration(w: World, title: string) {
  const s = await w.store.createSession("product", w.product.id, title);
  await w.store.appendSessionEvent(s.id, "user_input", { text: `${title}?` });
  await w.store.appendSessionEvent(s.id, "sdk", { type: "assistant" });
  await w.store.appendSessionEvent(s.id, "questions_routed", { todo: "AFK-1", looseEnd: true });
  await w.store.appendSessionEvent(s.id, "rest", { state: "finished" });
  await w.store.appendSessionEvent(s.id, "session_ended", { by: "you" });
  return s;
}

/** Sessions that aren't explorations, each with events as a working one writes. */
async function others(w: World, n: number) {
  const jobs = ["verify", ...ROLE_JOBS] as const;
  for (let i = 0; i < n; i++) {
    const job = jobs[i % (jobs.length + 1)];
    const s = job
      ? await w.store.createSession("product", w.product.id, `Not an exploration ${i}`, job)
      : await w.store.createSession("todo", (await w.store.createTodo(w.product.id, `Work ${i}`, { creator: "agent" })).id, `Do ${i}`, "do");
    await w.store.appendSessionEvent(s.id, "user_input", { text: "Go" });
    await w.store.appendSessionEvent(s.id, "rest", { state: "finished" });
  }
}

/** A wake read as a row reads it: what each of its events wakes, and the seqs `wakeOf` compares. */
const asRow = (r: ExplorationWakeRead | undefined) =>
  r && {
    latest: r.latest && { ...explorationWakeOf(r.latest.type, r.latest.payload, r.latest.at), seq: r.latest.seq, type: r.latest.type },
    routed: r.routed && explorationWakeOf(r.routed.type, r.routed.payload, r.routed.at),
    restSeq: r.restSeq,
  };

/** Each id's kept values beside what the seeks read of its events. */
async function bothOf(w: World, ids: string[]) {
  const [latest, at, prompts, wakes] = await Promise.all([
    w.store.explorationLatest(ids),
    w.store.lastEventAtBySession(ids),
    w.store.firstPromptBySession(ids),
    w.store.explorationWakes(ids),
  ]);
  return ids.map((id) => ({
    kept: { at: latest.get(id)?.lastEventAt ?? null, prompt: latest.get(id)?.prompt ?? null, wakes: asRow(latest.get(id)?.wakes) },
    sought: { at: at[id] ?? null, prompt: prompts[id] ?? null, wakes: asRow(wakes.get(id)) },
  }));
}

describe("which sessions have a kept row", () => {
  /* AFK-10422: a role session's row is kept too, and a Do's and a Verify's are not. */
  it("is every exploration and role session and nothing else, as afk_explores and afk_role have it", async () => {
    const w = await world();
    const e = await exploration(w, "Born");
    await others(w, 10);
    const roles = (await w.all<{ id: string }>("SELECT id FROM sessions WHERE mode IN (SELECT value FROM json_array_elements_text(?::json) AS value)", JSON.stringify(ROLE_JOBS))).map((r) => r.id);
    expect(roles).toHaveLength(7);
    const kept = [e.id, ...roles].sort();
    expect((await w.all<{ session_id: string }>("SELECT session_id FROM exploration_latest")).map((r) => r.session_id).sort()).toEqual(kept);
    expect((await w.all<{ session_id: string }>("SELECT session_id FROM exploration_prompts")).map((r) => r.session_id).sort()).toEqual(kept);
    expect([...(await w.store.explorationLatest([e.id, ...roles])).keys()].sort()).toEqual(kept);
  });

  it("keeps the wakes of the types the rows read, and no others", async () => {
    const w = await world();
    const [{ source }] = await w.all<{ source: string }>("SELECT prosrc AS source FROM pg_proc WHERE proname = 'exploration_latest_event'");
    const lists = [...source.matchAll(/NEW\.type IN \(([^)]*)\)/g)].map((m) => m[1].split(",").map((t) => t.trim().replace(/'/g, "")));
    expect(lists).toEqual([[...WAKE_EVENTS], ["questions_routed", "work_review"]]);
  });
});

describe("a kept row reads as the events do", () => {
  it("for each wake, routed question and review, prompt and newest event", async () => {
    const w = await world();
    const quiet = await w.store.createSession("product", w.product.id, "Nothing yet");
    const silent = await w.store.createSession("product", w.product.id, "Only a blank turn");
    await w.store.appendSessionEvent(silent.id, "user_input", { text: "   " });
    const made = [quiet.id, silent.id];
    for (const [type, payload] of [
      ["questions_routed", { todo: "AFK-7", looseEnd: true }],
      ["questions_routed", { todo: "AFK-8" }],
      ["questions_routed", { todo: 12, looseEnd: "true" }],
      ["work_review", { delivered: "AFK-9" }],
      ["work_review", {}],
      ["turn_woken", { from: "afk/do/AFK-10" }],
      ["peer_message_revived", { from: "afk/do/AFK-11", text: "Hello" }],
      ["peer_message_relayed", { from: "afk/do/AFK-12", text: "Hello" }],
      ["peer_message_relayed", {}],
      ["user_input", { text: "A person's turn after it" }],
    ] as const) {
      const s = await w.store.createSession("product", w.product.id, `Woken by ${type}`);
      await w.store.appendSessionEvent(s.id, "user_input", { text: `First of ${type}` });
      await w.store.appendSessionEvent(s.id, "rest", { state: "finished" });
      await w.store.appendSessionEvent(s.id, type, payload);
      // A newer routed card beside a newer wake, on half of them.
      if (made.length % 2) await w.store.appendSessionEvent(s.id, "work_review", { delivered: "AFK-13" });
      await w.store.appendSessionEvent(s.id, "sdk", { type: "assistant" });
      made.push(s.id);
    }
    // An event in a month whose partition was made after the step.
    await w.conn.db.exec("CREATE TABLE session_events_203101 PARTITION OF session_events FOR VALUES FROM ('2031-01-01') TO ('2031-02-01')");
    await w.sql("INSERT INTO session_events (session_id, type, payload, created_at) VALUES (?, 'turn_woken', ?::json, '2031-01-15T12:00:00Z')", made[3], JSON.stringify({ from: "afk/do/AFK-14" }));

    const both = await bothOf(w, made);
    for (const { kept, sought } of both) expect(kept).toEqual(sought);
    expect(both[3].kept).toMatchObject({ at: "2031-01-15T12:00:00.000Z", wakes: { latest: { kind: "message", from: "afk/do/AFK-14" } } });
    expect(both[2].kept).toMatchObject({ prompt: "First of questions_routed", wakes: { routed: { kind: "loose_end", ref: "AFK-7" } } });
    expect(both[1].kept).toMatchObject({ prompt: null });
  });

  it("keeps an older event from overwriting a newer one, and the first prompt by seq", async () => {
    const w = await world();
    const e = await exploration(w, "Out of order");
    // Rows seq'd before the newest, as statements that took their seqs first and committed last leave them.
    await w.sql("INSERT INTO session_events (seq, session_id, type, payload) VALUES (1, ?, 'turn_woken', ?::json)", e.id, JSON.stringify({ from: "afk/do/AFK-2" }));
    await w.sql("INSERT INTO session_events (seq, session_id, type, payload) VALUES (0, ?, 'user_input', ?::json)", e.id, JSON.stringify({ text: "Earlier still" }));
    const [{ kept, sought }] = await bothOf(w, [e.id]);
    expect(kept).toEqual(sought);
    expect(kept.prompt).toBe("Earlier still");
    expect(kept.wakes?.routed).toMatchObject({ kind: "loose_end", ref: "AFK-1" });
  });

  it("is filled by the step as its triggers keep it", async () => {
    const w = await world();
    const ids = [(await exploration(w, "Before")).id, (await exploration(w, "Also before")).id];
    const before = await w.all("SELECT * FROM exploration_latest ORDER BY session_id");
    const prompts = await w.all("SELECT * FROM exploration_prompts ORDER BY session_id");
    await w.sql("DELETE FROM exploration_latest");
    await w.sql("DELETE FROM exploration_prompts");
    await w.sql("SELECT exploration_latest_fill()");
    expect(await w.all("SELECT * FROM exploration_latest ORDER BY session_id")).toEqual(before);
    expect(await w.all("SELECT * FROM exploration_prompts ORDER BY session_id")).toEqual(prompts);
    expect(before).toHaveLength(ids.length);
  });

  it("loses a prompt with its month, as the events do", async () => {
    const w = await world();
    const e = await w.store.createSession("product", w.product.id, "Pruned");
    await w.conn.db.exec("CREATE TABLE session_events_202601 PARTITION OF session_events FOR VALUES FROM ('2026-01-01') TO ('2026-02-01')");
    await w.sql("INSERT INTO session_events (session_id, type, payload, created_at) VALUES (?, 'user_input', ?::json, '2026-01-15T12:00:00Z')", e.id, JSON.stringify({ text: "Pruned?" }));
    expect((await bothOf(w, [e.id]))[0].kept.prompt).toBe("Pruned?");
    await makeRetention(w.conn.db).dropEventMonth("session_events_202601");
    const [{ kept, sought }] = await bothOf(w, [e.id]);
    expect(kept.prompt).toBeNull();
    expect(sought.prompt).toBeNull();
  });

  it("is a table every event bumps, so a kept read of it moves", async () => {
    const w = await world();
    const bumps = (text: string) => w.conn.db.tablesWritten(text);
    expect(bumps("INSERT INTO session_events (session_id, type, payload) VALUES (?, ?, ?)")).toEqual(expect.arrayContaining(["exploration_latest", "exploration_prompts"]));
    expect(bumps("INSERT INTO sessions (id) VALUES (?)")).toContain("exploration_latest");
  });
});

describe("a page's kept read", () => {
  /*
   * Main's rows sought each exploration's events three times and its first
   * prompt once: 1,155 pages cold over 77 rows at the hub's size (AFK-8839).
   */
  it("reads the same pages, and no event, as the board's sessions and explorations grow from N to 3N", async () => {
    const w = await world();
    const page: string[] = [];
    for (let i = 0; i < 12; i++) page.push((await exploration(w, `On the page ${i}`)).id);
    const read = async () => {
      const sent: { text: string; args: unknown[] }[] = [];
      const prepare = w.conn.db.prepare.bind(w.conn.db);
      const spy = vi.spyOn(w.conn.db, "prepare").mockImplementation((text: string) => {
        const statement = prepare(text);
        const all = statement.all.bind(statement);
        return Object.assign(Object.create(statement), { all: (...args: unknown[]) => (sent.push({ text, args }), all(...args)) });
      });
      try {
        expect((await w.store.explorationLatest(page)).size).toBe(page.length);
      } finally {
        spy.mockRestore();
      }
      expect(sent).toHaveLength(1);
      return planOf(w, sent[0].text, sent[0].args);
    };
    // The board's growth written set-based, a statement a table and event
    // type, each row's triggers still firing (AFK-12664): what `others` and
    // `exploration` write a row at a time, bar a ref, which no kept table reads.
    const todo = await w.store.createTodo(w.product.id, "Work", { creator: "agent" });
    let grown = 0;
    const events = async (ids: string[], type: string, payload: string) =>
      w.sql(
        `INSERT INTO session_events (session_id, type, payload)
         SELECT s.id, ?, ${payload} FROM sessions s WHERE s.id::text IN (SELECT value FROM json_array_elements_text(?::json) AS value) ORDER BY s.id`,
        type,
        JSON.stringify(ids),
      );
    const grow = async (n: number) => {
      const from = grown;
      grown += n;
      // A job a session in `ROLE_JOBS.length + 2`, as `others` takes them: a Verify's, each role's, then a Do's on the todo.
      const working = await w.all<{ id: string }>(
        `INSERT INTO sessions (id, altitude, attach_id, title, status, mode)
         SELECT gen_random_uuid(), CASE WHEN job IS NULL THEN 'todo' ELSE 'product' END, CASE WHEN job IS NULL THEN ? ELSE ? END,
                CASE WHEN job IS NULL THEN 'Do ' || i ELSE 'Not an exploration ' || i END, 'starting', coalesce(job, 'do')
         FROM (SELECT i, ?::json->>(i % ?::integer) AS job FROM generate_series(?::integer, ?::integer) AS i) AS g ORDER BY i
         RETURNING id`,
        todo.id, w.product.id, JSON.stringify(["verify", ...ROLE_JOBS]), ROLE_JOBS.length + 2, from, grown - 1,
      );
      const ended = await w.all<{ id: string }>(
        "INSERT INTO sessions (id, altitude, attach_id, title, status) SELECT gen_random_uuid(), 'product', ?, 'Ended, off the page ' || i, 'starting' FROM generate_series(?::integer, ?::integer) AS i ORDER BY i RETURNING id",
        w.product.id, from / 10, grown / 10 - 1,
      );
      const o = working.map((r) => r.id);
      const e = ended.map((r) => r.id);
      await events([...o, ...e], "user_input", `CASE WHEN s.mode IS NULL THEN json_build_object('text', s.title || '?') ELSE '{"text":"Go"}'::json END`);
      await events(e, "sdk", `'{"type":"assistant"}'::json`);
      await events(e, "questions_routed", `'{"todo":"AFK-1","looseEnd":true}'::json`);
      await events([...o, ...e], "rest", `'{"state":"finished"}'::json`);
      await events(e, "session_ended", `'{"by":"you"}'::json`);
    };
    // Role sessions are kept too (AFK-10422), so N is past where the kept
    // tables' keys first take a second level, a page more a seek at any size.
    await grow(300);
    const atN = await read();
    await grow(600);
    const at3N = await read();
    // Every row the growth wrote reached the kept tables through their triggers: the page's, the ended explorations' and the roles'.
    const kept = page.length + grown / 10 + (grown / (ROLE_JOBS.length + 2)) * ROLE_JOBS.length;
    for (const table of ["exploration_latest", "exploration_prompts"]) expect(await w.all(`SELECT count(*)::integer AS n FROM ${table}`)).toEqual([{ n: kept }]);

    // A seek of each kept table per id on the page, never a walk of one that grows.
    for (const { loops } of [atN, at3N]) {
      expect(Object.fromEntries(loops)).toEqual({ exploration_latest: page.length, exploration_standings: page.length, role_standings: page.length, exploration_prompts: page.length });
    }
    expect(at3N.pages).toBe(atN.pages);
    expect(at3N.rows).toBe(page.length);
    expect(new Set([...atN.relations, ...at3N.relations])).toEqual(new Set(["exploration_latest", "exploration_standings", "role_standings", "exploration_prompts"]));
  });
});
