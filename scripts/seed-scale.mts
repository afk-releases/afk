/**
 * A synthetic board at the real board's scale (AFK-718), for a load
 * rehearsal that needs no copy of the real one (`rehearse-load.mts`, *The
 * Postgres store*).
 *
 *   HARNESS_DB='postgres://…/<database>?search_path=<schema>' AFK_HOME=<scratch> \
 *     npx tsx scripts/seed-scale.mts [--events 1500000]
 *
 *   (HARNESS_DB without a password, and AFK_PG_PASSWORD_FILE naming the file
 *   that holds it, as the store reads it.)
 *
 * It makes, in a schema it drops and remakes, a board holding `REAL`, the
 * real board's counts (src/lib/real-board.ts, AFK-2035), as the tier's afk
 * stand-in does (AFK-2076):
 * - 7 products. The hub is the route budgets' own units (`addUnit`), 150 of
 *   them, one per Activity card that lasts: 601 open todos, 150 Activity
 *   cards, 300 stored questions, 150 open explorations, 150 placed rows, an
 *   epic of 300, and a hub todo needed by 150 and mentioned 300 times. Then
 *   closed todos through the store until it holds REAL's closed todos, with
 *   bodies of about 3 KB and 600 needs among them. The others have 30 todos
 *   each.
 * - About 3,800 sessions: the units' own, and an ended Do on every bulk
 *   todo. A turn of spend on every fifth bulk Do, and on every unit its share
 *   of the real board's week of spend (`SPEND_PER_UNIT`, AFK-3082): about
 *   36,000 rows over the last seven days, on its Dos, Verifies and roles.
 * - 80 documents of about 3 KB beside the units' own.
 * - `--events` session events, by one INSERT … SELECT: mostly the SDK's
 *   stream deltas, an assistant message every 20th and a status every 50th.
 *
 * It leaves out Mac jobs and a delivery's range commits, which nothing the
 * rehearsal drives reads.
 *
 * It prints `PRODUCT=<the hub's id>` and `RUNNERS=<id>=<token>,…`: four
 * units' Dos on Activity whose `runner_token_hash` is set, for `--runners`.
 *
 * Postgres only; it refuses a URL naming database `afk`, the real board's.
 * No account it makes has a token file, so a session the server starts on
 * it fails at spawn and spends nothing; the local cell's ceiling is 0.
 */
// From its slice: tsx loads src/lib as CommonJS, where a static import from
// an .mts sees only what a module declares, never what `export *` passes on.
import { BY_PLATFORM } from "../src/lib/domain/todos";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import postgres from "postgres";

const where = process.env.HARNESS_DB;
const home = process.env.AFK_HOME;
if (!where || !home || !/^postgres(ql)?:\/\//.test(where)) {
  console.error("seed-scale: HARNESS_DB must be a postgres:// URL naming a schema, and AFK_HOME a scratch directory");
  process.exit(2);
}
const url = new URL(where);
const schema = url.searchParams.get("search_path") ?? "";
if (url.pathname === "/afk" || !/^[a-z_][a-z0-9_]*$/.test(schema) || schema === "public") {
  console.error(`seed-scale: refusing ${url.host}${url.pathname} schema ${schema || "public"}`);
  process.exit(2);
}
const i = process.argv.indexOf("--events");
const events = i >= 0 ? Number(process.argv[i + 1]) : 1_500_000;

const pass = process.env.AFK_PG_PASSWORD_FILE ? { pass: readFileSync(process.env.AFK_PG_PASSWORD_FILE, "utf8").trim() } : {};
const sql = postgres(where.replace(/search_path=[^&]*/, `search_path=${schema},public`), { max: 1, onnotice: () => {}, ...pass });
await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`).simple();
mkdirSync(home, { recursive: true });

const { openStore } = await import("../src/lib/store");
const { BY_HUMAN } = await import("../src/lib/domain/todos");
const { REAL, unitsForReal, boardProduct, addUnits } = await import("../src/lib/real-board");
const store = openStore(where);
const log = (line: string) => console.log(`[seed-scale ${new Date().toISOString().slice(11, 19)}] ${line}`);

/** Run `fn` over `items`, `width` at a time. */
async function each<T, R>(items: T[], width: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < items.length) {
        const n = next++;
        out[n] = await fn(items[n], n);
      }
    }),
  );
  return out;
}

const range = (n: number) => Array.from({ length: n }, (_, k) => k);
const body = (n: number) =>
  `**Why.** Todo ${n} of the synthetic board.\n\n` + "A sentence of the kind a todo carries, written to fill a body. ".repeat(48);

const hub = await store.createProduct("Hub", { ask: "The busiest product on a board at the real one's scale.", todoPrefix: "HUB" });
const others = await each(range(6), 6, (k) => store.createProduct(`Product ${k + 1}`, { todoPrefix: `P${"ABCDEF"[k]}` }));
log("7 products");

// The hub holds `REAL`, as the tier's afk stand-in does: the route budgets' units as many as its open todos hold,
// each shape stopping at REAL (Activity, the Inbox, open explorations, the Roadmap, an epic's members, a todo's
// needed-by and mentions, sessions with a stored card), then closed todos until it holds REAL's closed. A unit
// chains on the last, so they are added one at a time.
const board = await boardProduct(store, "Hub", hub.id);
board.upTo = REAL;
const units = unitsForReal();
await addUnits(store, board, units);
log(`${units} units of the route budgets' board`);

const unitOpen = 1 + board.held.productOpenTodos;
const closedCount = Math.max(0, REAL.productClosedTodos - board.held.productClosedTodos);
const openCount = Math.max(0, REAL.productOpenTodos - unitOpen);
const bulk = await each(range(closedCount + openCount), 16, (k) => store.createTodo(hub.id, `Hub todo ${k}`, BY_HUMAN, body(k)));
const closed = bulk.slice(0, closedCount);
await each(closed, 16, (t, k) => store.setTodoState(BY_PLATFORM, t.id, "closed", k % 9 === 0 ? "wont_do" : "done"));
await each(others, 6, (p) => each(range(30), 5, (k) => store.createTodo(p.id, `Todo ${k}`, BY_HUMAN, body(k))));
log(`${bulk.length} todos in bulk, ${closed.length} of them closed, and 30 on each other product`);

// History between the bulk closed todos, each naming an earlier one, so there is no loop.
const edges = new Set<string>();
for (let k = 0; closed.length > 1 && edges.size < 600; k++) {
  const from = 1 + ((k * 7919) % (closed.length - 1));
  const to = (k * 104729) % from;
  edges.add(`${from}:${to}`);
}
await each([...edges], 16, (e) => {
  const [from, to] = e.split(":").map(Number);
  return store.addTodoNeed(BY_PLATFORM, closed[from].id, closed[to].id);
});
log(`${edges.size} needs between closed todos`);

// A Do on every bulk todo, as each was worked, and a turn of spend on every fifth.
const sessions = await each(bulk, 16, async (t) => {
  const s = await store.createSession("todo", t.id, `Do ${t.ref}`, "do");
  await store.setSessionStatus(s.id, "ended");
  return s;
});
await each(sessions.filter((_, k) => k % 5 === 0), 16, async (s) => {
  const result = await store.appendSessionEvent(s.id, "sdk", { type: "result", subtype: "success", total_cost_usd: 0.42 });
  await store.recordTurnSpend({ sessionId: s.id, eventSeq: result.seq, cumUsd: 0.42, accountId: "default", label: "Do" });
});
log(`${sessions.length} Dos on bulk todos, spend on every fifth`);

await each(range(80), 16, (k) =>
  store.createDoc({ productId: hub.id }, `Document ${k}`, "A paragraph of a document on the synthetic board. ".repeat(60)),
);
log("80 documents");

// The events, in one statement: a session's share each, over the last day.
const [{ count: sessionCount }] = await sql.unsafe(`SELECT count(*)::int AS count FROM ${schema}.sessions`);
const per = Math.ceil(events / sessionCount);
await sql.unsafe(`
  INSERT INTO ${schema}.session_events (session_id, type, payload, created_at)
  SELECT s.id,
         CASE WHEN g % 50 = 0 THEN 'status' ELSE 'sdk' END,
         CASE
           WHEN g % 50 = 0 THEN '{"status":"idle"}'
           WHEN g % 20 = 0 THEN json_build_object('type', 'assistant', 'message', json_build_object('role', 'assistant',
             'content', json_build_array(json_build_object('type', 'text', 'text', repeat('An assistant paragraph. ', 80)))))::text
           ELSE json_build_object('type', 'stream_event', 'event', json_build_object('type', 'content_block_delta',
             'delta', json_build_object('type', 'text_delta', 'text', 'word ' || g)))::text
         END::json,
         now() - interval '1 day' + (g * interval '50 ms') + (s.n * interval '1 second')
    FROM (SELECT id, row_number() OVER (ORDER BY id) AS n FROM ${schema}.sessions) s,
         generate_series(1, ${per}) g
`);
await sql.unsafe(`ANALYZE`);
log(`${per * sessionCount} session events over ${sessionCount} sessions`);

// Nothing it starts can spend: no token file, and the local cell's ceiling at 0.
await sql.unsafe(`UPDATE ${schema}.accounts SET token_path = '/nonexistent/seed-scale-' || id || '.token'`);
await store.ensureLocalCell("This Mac", 0);

// Four of the units' Dos on Activity, whose todos stay open, for `--runners`.
const onActivity = await sql.unsafe(`
  SELECT s.id FROM ${schema}.sessions s JOIN ${schema}.todos t ON t.id = s.attach_id
   WHERE s.altitude = 'todo' AND t.on_activity_at IS NOT NULL AND t.state = 'open'
   ORDER BY s.rowid LIMIT 4`);
const runners = await each(onActivity.map((r) => r.id as string), 4, async (id, k) => {
  const token = `seed-scale-runner-${k}`;
  await sql.unsafe(`UPDATE ${schema}.sessions SET runner_token_hash = $1, runner_seq = 0 WHERE id = $2`, [
    createHash("sha256").update(token).digest("hex"),
    id,
  ]);
  return `${id}=${token}`;
});
console.log(`PRODUCT=${hub.id}`);
console.log(`RUNNERS=${runners.join(",")}`);
await sql.end();
process.exit(0);
