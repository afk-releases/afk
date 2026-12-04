import { describe, expect, it } from "vitest";
import { backfillNeedsYouRests } from "./migrations";
import { openConnection, storeOver } from "./index";
import { TEST_DB } from "./test-store";

describe("needs_you_rests (AFK-13014)", () => {
  async function board() {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`Rests ${crypto.randomUUID()}`);
    const session = await store.createSession("product", product.id, "Ops", "ops_manager");
    const rests = async () =>
      (await conn.db
        .prepare("SELECT seq, at FROM needs_you_rests WHERE session_id = ? ORDER BY seq")
        .all(session.id)) as { seq: number | string; at: string }[];
    const createdAt = async (seq: number) =>
      ((await conn.db.prepare("SELECT created_at FROM session_events WHERE seq = ?").get(seq)) as { created_at: string }).created_at;
    return { conn, store, product, session, rests, createdAt };
  }

  it("writes a row beside each needs_you rest, at the event's own time, and none for any other rest or event", async () => {
    const b = await board();
    const asks = await b.store.appendSessionEvent(b.session.id, "rest", { state: "needs_you", line: "Asks" });
    await b.store.appendSessionEvent(b.session.id, "rest", { state: "done", line: "Done" });
    await b.store.appendSessionEvent(b.session.id, "status", { status: "needs_you" });
    await b.store.appendSessionEvent(b.session.id, "sdk", { state: "needs_you" });
    const again = await b.store.appendSessionEvent(b.session.id, "rest", { state: "needs_you", line: "Asks again" });
    expect((await b.rests()).map((r) => [Number(r.seq), r.at])).toEqual([
      [asks.seq, await b.createdAt(asks.seq)],
      [again.seq, await b.createdAt(again.seq)],
    ]);
  });

  it("copies the needs_you rests of the 31 days before it from the events, again from anywhere, and leaves older ones", async () => {
    const b = await board();
    const sql = (text: string, ...args: unknown[]) => b.conn.db.prepare(text).run(...args);
    const day = 86_400_000;
    const old = await b.store.appendSessionEvent(b.session.id, "rest", { state: "needs_you", line: "Old" });
    const recent = await b.store.appendSessionEvent(b.session.id, "rest", { state: "needs_you", line: "Recent" });
    await b.store.appendSessionEvent(b.session.id, "rest", { state: "done", line: "Done" });
    await sql("UPDATE session_events SET created_at = ? WHERE seq = ?", new Date(Date.now() - 35 * day).toISOString(), old.seq);
    await sql("UPDATE session_events SET created_at = ? WHERE seq = ?", new Date(Date.now() - 20 * day).toISOString(), recent.seq);
    await sql("DELETE FROM needs_you_rests WHERE session_id = ?", b.session.id);
    await backfillNeedsYouRests(await b.conn.db.driver);
    await backfillNeedsYouRests(await b.conn.db.driver);
    expect((await b.rests()).map((r) => [Number(r.seq), r.at])).toEqual([[recent.seq, await b.createdAt(recent.seq)]]);
  });

  it("reads two needs_you rests of one millisecond back newest-written first, in the pick and in the answer", async () => {
    const b = await board();
    const first = await b.store.appendSessionEvent(b.session.id, "rest", { state: "needs_you", line: "First" });
    const second = await b.store.appendSessionEvent(b.session.id, "rest", { state: "needs_you", line: "Second" });
    const at = new Date(Date.now() - 60_000).toISOString();
    for (const seq of [first.seq, second.seq]) {
      await b.conn.db.prepare("UPDATE session_events SET created_at = ? WHERE seq = ?").run(at, seq);
      await b.conn.db.prepare("UPDATE needs_you_rests SET at = ? WHERE seq = ?").run(at, seq);
    }
    const since = new Date(Date.now() - 3_600_000).toISOString();
    expect((await b.store.opsManagerNeedsYou(b.product.id, since)).map((r) => r.line)).toEqual(["Second", "First"]);
    expect((await b.store.opsManagerNeedsYou(b.product.id, since, 1)).map((r) => r.line)).toEqual(["Second"]);
  });
});
