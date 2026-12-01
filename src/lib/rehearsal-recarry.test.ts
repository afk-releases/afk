import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BY_HUMAN } from "./domain/todos";
import { openConnection, storeOver } from "./store";
import { TEST_DB } from "./store/test-store";

/**
 * The cutover rehearsal's CLI id put back (AFK-1939): on a restored copy,
 * the rehearsal Do whose revive lost its conversation gets its CLI id again,
 * so the transcript carry can keep its transcript and a Start resumes it.
 * `deploy/hub/rehearsal-recarry.sh` runs the SQL with psql; here it runs
 * statement by statement on a migrated store, as one transaction would.
 */
const SQL = readFileSync(path.join(__dirname, "../../deploy/hub/rehearsal-recarry.sql"), "utf8");
const CLI = "3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b";

function statements(session: string, cli: string): string[] {
  return SQL.replace(/:'session'/g, `'${session}'`)
    .replace(/:'cli'/g, `'${cli}'`)
    .split(";")
    .map((s) => s.replace(/--.*$/gm, "").trim())
    .filter((s) => s && s !== "BEGIN" && s !== "COMMIT");
}

async function copy(cliSessionId: string | null) {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  await conn.db.ready;
  const db = conn.db;
  const product = await store.createProduct(`Shop ${Math.random()}`);
  const todo = await store.createTodo(product.id, "The rehearsal Do", BY_HUMAN);
  const session = await store.createSession("todo", todo.id, "Do rehearsal", "do");
  await db.prepare("UPDATE sessions SET cli_session_id = ? WHERE id = ?").run(cliSessionId, session.id);
  return { db, store, session };
}

async function run(db: Awaited<ReturnType<typeof copy>>["db"], session: string, cli: string): Promise<void> {
  await db.prepare("BEGIN").run();
  try {
    for (const s of statements(session, cli)) await db.prepare(s).all();
    await db.prepare("COMMIT").run();
  } catch (e) {
    await db.prepare("ROLLBACK").run();
    throw e;
  }
}

describe("the rehearsal Do's CLI id put back (AFK-1939)", () => {
  it("puts the id back where the copy forgot it, and a re-run changes nothing", async () => {
    const { db, store, session } = await copy(null);
    await run(db, session.id, CLI);
    expect((await store.getSession(session.id))!.cliSessionId).toBe(CLI);
    await run(db, session.id, CLI);
    expect((await store.getSession(session.id))!.cliSessionId).toBe(CLI);
  });

  it("refuses, changing nothing, where the session holds another CLI id", async () => {
    const other = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";
    const { db, store, session } = await copy(other);
    await expect(run(db, session.id, CLI)).rejects.toThrow(/refused: the copy holds 1 rows/);
    expect((await store.getSession(session.id))!.cliSessionId).toBe(other);
  });

  it("refuses where the copy has no such session", async () => {
    const { db } = await copy(null);
    await expect(run(db, "11111111-1111-1111-1111-111111111111", CLI)).rejects.toThrow(/refused: the copy holds 0 rows/);
  });
});
