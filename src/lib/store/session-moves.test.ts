import { describe, expect, it } from "vitest";
import { BY_HUMAN } from "../domain/todos";
import { backfillSessionMoves } from "./migrations";
import { openConnection, storeOver } from "./index";
import { TEST_DB } from "./test-store";

describe("session_moves (AFK-5795)", () => {
  async function board() {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`Moves ${crypto.randomUUID()}`);
    const todo = await store.createTodo(product.id, "A thing", BY_HUMAN);
    const session = await store.createSession("todo", todo.id, "Do", "do");
    const moves = async () =>
      (await conn.db
        .prepare("SELECT seq, ended, status FROM session_moves WHERE session_id = ? ORDER BY seq")
        .all(session.id)) as { seq: number | string; ended: boolean; status: string | null }[];
    return { conn, store, session, moves };
  }

  it("writes a move beside each status and session_ended event, from either writer, and none for any other event", async () => {
    const b = await board();
    const running = await b.store.recordSessionStatus(b.session.id, "running");
    await b.store.appendSessionEvent(b.session.id, "sdk", { type: "assistant" });
    const idle = await b.store.appendSessionEvent(b.session.id, "status", { status: "idle" });
    await b.store.appendSessionEvent(b.session.id, "error", { message: "gone" });
    const ended = await b.store.appendSessionEvent(b.session.id, "session_ended", { by: "afk" });
    expect((await b.moves()).map((m) => [Number(m.seq), m.ended, m.status])).toEqual([
      [running.seq, false, "running"],
      [idle.seq, false, "idle"],
      [ended.seq, true, null],
    ]);
  });

  it("copies the moves of the 17 days before it from the events, again from anywhere, and leaves older ones", async () => {
    const b = await board();
    const sql = (text: string, ...args: unknown[]) => b.conn.db.prepare(text).run(...args);
    const day = 86_400_000;
    const old = await b.store.appendSessionEvent(b.session.id, "status", { status: "running" });
    const recent = await b.store.appendSessionEvent(b.session.id, "status", { status: "ended" });
    await sql("UPDATE session_events SET created_at = ? WHERE seq = ?", new Date(Date.now() - 20 * day).toISOString(), old.seq);
    await sql("UPDATE session_events SET created_at = ? WHERE seq = ?", new Date(Date.now() - 10 * day).toISOString(), recent.seq);
    await sql("DELETE FROM session_moves WHERE session_id = ?", b.session.id);
    await backfillSessionMoves(await b.conn.db.driver);
    await backfillSessionMoves(await b.conn.db.driver);
    expect((await b.moves()).map((m) => [Number(m.seq), m.status])).toEqual([[recent.seq, "ended"]]);
  });
});
