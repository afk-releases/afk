/**
 * The milestones strip's read at N, 2N and 3N milestones (AFK-2905), on a
 * tier's own board, as Verification standard 1.2 asks of a read that grows
 * with the board:
 *
 *   HARNESS_DB='postgres://afk_tier@127.0.0.1:5442/afk_tier?search_path=tier_2351' \
 *   AFK_PG_PASSWORD_FILE=$HOME/.afk-tier/secrets/afk-pg-tier.password AFK_HOME=$HOME/.afk-tier PORT=2351 \
 *     npx tsx scripts/milestones-scale.mts <product id> [--n 5] [--url http://127.0.0.1:2351]
 *
 * Three times over, it adds N milestones to the product, each over four
 * needs (two open, one done this week, one joined three days back), then
 * reads the strip's GET and a milestone's page cold: in this process with
 * nothing remembered, counting statements as the suite's route budgets do
 * (`countStatements`, which also bypasses the read memo), and, with `--url`, the server's own first read
 * after the write, timed. It prints one line a step and removes every row
 * it made, whatever happens, so the board is as it was.
 */
// From its slice: tsx loads src/lib as CommonJS, where a static import from
// an .mts sees only what a module declares, never what `export *` passes on.
import { BY_PLATFORM } from "../src/lib/domain/todos";
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({ allowPositionals: true, options: { n: { type: "string", default: "5" }, url: { type: "string" } } });
const productId = positionals[0];
const N = Number(values.n);
if (!productId || !(N > 0) || !process.env.HARNESS_DB) {
  console.error("milestones-scale: give a product id, a positive --n and the tier's HARNESS_DB");
  process.exit(2);
}

// The server's own connection, which its read uses; the rows are written
// through the store's bare functions over it, past the todo writes' wrappers
// (a kind classified, a close's work review), so the proof spends nothing.
await import("../src/lib/store/bound/connection");
const { storeOver } = await import("../src/lib/store");
const connection = (globalThis as unknown as { __afkConnection: import("../src/lib/store").Connection }).__afkConnection;
const db = storeOver(connection);
const { BY_HUMAN } = await import("../src/lib/domain/todos");
const { countStatements } = await import("../src/lib/store/connection");
const { forgetReads } = await import("../src/lib/read-memo");
const { GET } = await import("../src/app/api/products/[id]/plan/route");

const made: string[] = [];
const DAY = 86_400_000;
const back = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

async function addMilestones(step: number): Promise<string> {
  let ref = "";
  for (let i = 0; i < N; i++) {
    const milestone = await db.createTodo(productId, `Scale proof milestone ${step}.${i + 1}`, BY_HUMAN);
    made.push(milestone.id);
    ref ||= milestone.ref;
    for (let j = 0; j < 4; j++) {
      const need = await db.createTodo(productId, `Scale proof need ${step}.${i + 1}.${j + 1}`, BY_HUMAN);
      made.push(need.id);
      await db.addTodoNeed(BY_PLATFORM, milestone.id, need.id);
      if (j === 2) await db.setTodoState(BY_PLATFORM, need.id, "closed", "done");
    }
    await db.setMilestone(BY_PLATFORM, milestone.id, true);
  }
  // One need a step joined three days back, so the week's movement has a join to count.
  await connection.db.prepare("UPDATE todo_needs SET added_at = ? WHERE needs_todo_id = ?").run(back(3), made[made.length - 1]);
  return ref;
}

async function cold(url: string) {
  forgetReads();
  const started = performance.now();
  const m = await countStatements(() => GET(new Request(url, { headers: { "user-agent": UA } }), { params: Promise.resolve({ id: productId }) }));
  const bytes = (await m.value.arrayBuffer()).byteLength;
  return { statements: m.count, bytes, ms: Math.round(performance.now() - started) };
}

async function served(path: string) {
  if (!values.url) return null;
  const started = performance.now();
  const res = await fetch(`${values.url}${path}`, { headers: { "user-agent": UA } });
  await res.arrayBuffer();
  return { status: res.status, ms: Math.round(performance.now() - started) };
}

try {
  const before = (await db.listMilestoneIds(productId)).length;
  // The process's first read pays its one-off reads (the connection's caches), so one is made and not counted, as the suite's budgets do.
  await cold(`http://x/api/products/${productId}/plan?milestones`);
  for (const step of [1, 2, 3]) {
    const ref = await addMilestones(step);
    const strip = `/api/products/${productId}/plan?milestones`;
    const page = `${strip}&standing=${ref}`;
    const [s, p] = [await cold(`http://x${strip}`), await cold(`http://x${page}`)];
    const [ss, sp] = [await served(strip), await served(page)];
    const say = (what: string, c: typeof s, h: typeof ss) =>
      `${what}: ${c.statements} statements, ${c.bytes} bytes, ${c.ms} ms here${h ? `; the server's first read ${h.ms} ms (${h.status})` : ""}`;
    console.log(`${step}N = ${before + step * N} milestones · ${say("strip", s, ss)} · ${say("page", p, sp)}`);
  }
} finally {
  // Its own rows only: needs and marks go with them.
  if (made.length > 0) await connection.db.prepare("DELETE FROM todos WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)").run(JSON.stringify(made));
  console.log(`removed ${made.length} todos`);
  process.exit(0);
}
