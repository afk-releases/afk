import { afterEach, describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./index";
import { countStatements } from "./connection";
import { BY_HUMAN } from "../domain/todos";
import { DO_EVENT_TYPES } from "./measures";
import { forgetMetricsKept, keptWeekly } from "../metrics-kept";
import { TEST_DB } from "./test-store";

/**
 * The finished days of Do ends and Do events, kept in the store (AFK-8736):
 * a new process reads a finished day from `kept_event_days`, never from
 * session_events, which a day is read from once, to keep it.
 */

const DAY_1 = "2026-10-05T10:00:00.000Z";
const DAY_2 = "2026-10-06T15:00:00.000Z";
/** Today, as the keep is told it: the days before it are finished. */
const SPLIT = "2026-10-08T00:00:00.000Z";
const NOW = Date.parse("2026-10-08T00:30:00.000Z");
const FROM = "2026-10-04T00:00:00.000Z";

async function board() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  const product = await store.createProduct("shop");
  const todo = await store.createTodo(product.id, "A thing", BY_HUMAN);
  const at = async (seq: number, when: string) =>
    await conn.db.prepare(`UPDATE session_events SET created_at = ?::timestamptz WHERE seq = ?`).run(when, seq);
  const event = async (sessionId: string, type: string, payload: unknown, when: string) => at((await store.appendSessionEvent(sessionId, type, payload)).seq, when);
  // A Do that ran on the first day and ended on the second, with every type the keep reads.
  const s = await store.createSession("todo", todo.id, "Do", "do");
  await event(s.id, "status", { status: "running" }, DAY_1);
  await event(s.id, "user_input", { text: "Go on" }, DAY_1);
  await event(s.id, "permission_request", { requestId: "r1", toolName: "AskUserQuestion", input: { questions: [{ question: "Which way?" }] } }, DAY_1);
  await event(s.id, "permission_resolved", { requestId: "r1" }, DAY_1);
  await event(s.id, "rest", { state: "waiting", said: "waiting", realTasks: 0, line: "Waiting on the tech lead." }, DAY_2);
  await event(s.id, "origin_answered", { origin: "AFK-1" }, DAY_2);
  await event(s.id, "status", { status: "ended" }, DAY_2);
  await store.setSessionStatus(s.id, "ended");
  // Not a Do: never in a Do's part.
  const explore = await store.createSession("product", product.id, "Explore");
  await event(explore.id, "status", { status: "running" }, DAY_1);
  const kept = async () => (await conn.db.prepare(`SELECT name, day, rows FROM kept_event_days ORDER BY name, day`).all()) as { name: string; day: string; rows: string }[];
  return { conn, store, product, todo, session: s, kept };
}

/** A read as a new process makes it: nothing kept in its memory, and counted as served, so it keeps what a count would only read (AFK-9248). */
function fresh<T>(store: Parameters<typeof keptWeekly>[0], read: (w: ReturnType<typeof keptWeekly>) => Promise<T>) {
  forgetMetricsKept();
  return countStatements(() => read(keptWeekly(store, SPLIT, NOW)), { warm: true });
}

const namesEvents = (statements: string[]) => statements.filter((s) => /\bsession_events\b/.test(s));

afterEach(() => forgetMetricsKept());

describe("the finished days kept in the store", () => {
  it("reads a finished day from session_events once, then never again in a new process", async () => {
    const { store } = await board();
    const read = (w: ReturnType<typeof keptWeekly>) => w.doEventsBetween(DO_EVENT_TYPES, FROM, SPLIT);
    const first = await fresh(store, read);
    expect(namesEvents(first.statements).length).toBeGreaterThan(0);
    const again = await fresh(store, read);
    // Fails on main, where every finished day is read from the event log in each new process.
    expect(namesEvents(again.statements)).toEqual([]);
    expect(again.value).toEqual(first.value);
    expect(again.value).toEqual(await store.doEventsBetween(DO_EVENT_TYPES, FROM, SPLIT));
    expect(again.value.map((e) => e.type).sort()).toEqual(["origin_answered", "permission_request", "permission_resolved", "rest", "status", "status", "user_input"]);
    expect(again.value.find((e) => e.type === "permission_request")).toMatchObject({ toolName: "AskUserQuestion", question: "Which way?", questions: 1 });
  });

  it("reads a finished day's ends from the store, and only the hour now live", async () => {
    const { store, session, product } = await board();
    const read = (w: ReturnType<typeof keptWeekly>) => w.doEndsSince(FROM);
    const first = await fresh(store, read);
    const again = await fresh(store, read);
    // The hour `now` is in is read live, a statement whatever the days before it; on main every finished day is one more.
    expect(namesEvents(again.statements).length).toBe(1);
    expect(namesEvents(first.statements).length).toBeGreaterThan(1);
    expect(again.value).toEqual(first.value);
    expect(again.value.map((e) => [e.sessionId, e.productId, e.status, e.endedAt])).toEqual([[session.id, product.id, "ended", DAY_2]]);
  });

  it("keeps no session's status: a Do revived after its day drops out by the live read, and counts again once it ends", async () => {
    const { store, session } = await board();
    await fresh(store, (w) => w.doEndsSince(FROM));
    await store.setSessionStatus(session.id, "running");
    expect((await fresh(store, (w) => w.doEndsSince(FROM))).value).toEqual([]);
    await store.setSessionStatus(session.id, "ended");
    expect((await fresh(store, (w) => w.doEndsSince(FROM))).value.map((e) => e.sessionId)).toEqual([session.id]);
  });

  it("joins the todo's product as it reads a kept day, and drops a row whose todo has gone", async () => {
    const { conn, store, todo } = await board();
    await fresh(store, (w) => w.doEventsBetween(["rest"], FROM, SPLIT));
    const other = await store.createProduct("other");
    await conn.db.prepare("UPDATE todos SET product_id = ? WHERE id = ?").run(other.id, todo.id);
    const moved = await fresh(store, (w) => w.doEventsBetween(["rest"], FROM, SPLIT));
    expect(namesEvents(moved.statements)).toEqual([]);
    expect(moved.value.map((e) => e.productId)).toEqual([other.id]);
    await conn.db.prepare("DELETE FROM sessions WHERE attach_id = ?").run(todo.id);
    await conn.db.prepare("DELETE FROM todos WHERE id = ?").run(todo.id);
    expect((await fresh(store, (w) => w.doEventsBetween(["rest"], FROM, SPLIT))).value).toEqual([]);
  });

  it("reads afresh a day kept by another statement's text, and never serves its rows", async () => {
    const { conn, store, kept } = await board();
    await fresh(store, (w) => w.doEventsBetween(["rest"], FROM, SPLIT));
    const rest = (await kept()).filter((k) => k.name === "events rest");
    await conn.db.exec("UPDATE kept_event_days SET read_by = 'an older statement', rows = '[]'");
    const after = await fresh(store, (w) => w.doEventsBetween(["rest"], FROM, SPLIT));
    expect(namesEvents(after.statements).length).toBe(rest.length);
    expect(after.value.map((e) => e.line)).toEqual(["Waiting on the tech lead."]);
  });

  it("keeps no day that ended less than a minute ago, or hasn't ended", async () => {
    const { store, session, kept } = await board();
    await store.appendSessionEvent(session.id, "rest", { state: "finished", line: "Done." });
    const to = new Date(Date.now() - 30_000).toISOString();
    const from = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    for (let i = 0; i < 2; i++) {
      const read = await countStatements(() => store.doEventsOfDay("rest", from, to), { warm: true });
      expect(namesEvents(read.statements).length).toBe(1);
    }
    expect((await kept()).filter((k) => k.day === from)).toEqual([]);
  });

  it("goes with its month when the record retention pass drops it (rule 2.51)", async () => {
    const { conn, store, session, kept } = await board();
    await conn.db.exec("CREATE TABLE session_events_202609 PARTITION OF session_events FOR VALUES FROM ('2026-09-01') TO ('2026-10-01')");
    const old = await store.appendSessionEvent(session.id, "rest", { state: "finished", line: "Words from September." });
    await conn.db.prepare(`UPDATE session_events SET created_at = ?::timestamptz WHERE seq = ?`).run("2026-09-15T12:00:00.000Z", old.seq);
    await fresh(store, (w) => w.doEventsBetween(["rest"], "2026-09-14T00:00:00.000Z", SPLIT));
    const before = await kept();
    expect(before.some((k) => k.rows.includes("Words from September."))).toBe(true);
    await store.dropEventMonth("session_events_202609");
    const after = await kept();
    expect(after.some((k) => k.rows.includes("Words from September."))).toBe(false);
    // October's days stand.
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((k) => Date.parse(k.day) >= Date.parse("2026-10-01T00:00:00.000Z"))).toBe(true);
  });
});
