import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BY_HUMAN } from "../domain/todos";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/**
 * AFK-7032's step, run over carries the old lander moved: a todo's
 * recording that a landing of another branch carried goes back to the first
 * landing of its own branch after it ended, or is no longer carried where
 * that branch never landed since, and its journey waits to be recorded on
 * main where nothing of main's waits or records. A recording carried by its
 * own branch's landing is left alone, and a second run changes nothing.
 */
const SQL = readFileSync(path.join(__dirname, "pg-migrations/20261113223129_recordings-carried-back.sql"), "utf8");

describe("recordings carried by another branch's landing go back (AFK-7032)", () => {
  it("puts a moved carry back at its own branch's landing, clears one whose branch never landed, and queues main's recording once", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const db = conn.db;
    await db.ready;
    const product = await store.createProduct(`Carries ${Math.random()}`);
    const at = (minute: number) => new Date(Date.UTC(2026, 10, 13, 10, minute)).toISOString();
    const landing = async (ref: string, branch: string, landedSha: string, minute: number) => {
      const l = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref, branch, headSha: `head-${landedSha}` });
      await store.updateLanding(l.id, { state: "landed", landedSha });
      await db.prepare(`UPDATE landings SET ended_at = ? WHERE id = ?`).run(at(minute), l.id);
    };
    const recording = async (journeyId: string, todoId: string, branch: string, endedMinute: number, landedSha: string | null) => {
      const id = `rec-${Math.random()}`;
      await db
        .prepare(`INSERT INTO journey_recordings (id, journey_id, repo_name, todo_id, branch, state, sha, ended_at, landed_sha, landed_at) VALUES (?, ?, 'app', ?, ?, 'recorded', 'ran0001', ?, ?, ?)`)
        .run(id, journeyId, todoId, branch, at(endedMinute), landedSha, landedSha ? at(59) : null);
      return id;
    };
    const pays = await store.addJourney({ productId: product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
    const tips = await store.addJourney({ productId: product.id, title: "A guest tips", roles: ["Guest"], why: "Money." });
    const books = await store.addJourney({ productId: product.id, title: "A guest books", roles: ["Guest"], why: "Seats." });
    const todo = await store.createTodo(product.id, "Pay by card", BY_HUMAN);
    // The live order: its own branch landed first, then two more branches each carried it again.
    await landing(todo.ref, "driver", "own0001", 20);
    await landing(todo.ref, "tls", "tls0001", 30);
    await landing(todo.ref, "fixtures", "fix0001", 40);
    const moved = await recording(pays.id, todo.id, "driver", 10, "fix0001");
    // Carried by another branch, with its own branch never landed since: no longer carried.
    const orphan = await recording(tips.id, todo.id, "unlanded", 10, "tls0001");
    // Carried by its own branch's landing: left alone, and its journey queues nothing.
    const kept = await recording(books.id, todo.id, "driver", 10, "own0001");

    const run = async () => {
      for (const statement of SQL.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) await db.prepare(statement).run();
    };
    await run();

    const carry = async (id: string) => (await db.prepare(`SELECT landed_sha, landed_at FROM journey_recordings WHERE id = ?`).get(id)) as { landed_sha: string | null; landed_at: string | Date | null };
    const iso = (v: string | Date | null) => (v === null ? null : new Date(v).toISOString());
    const waiting = async () =>
      ((await db.prepare(`SELECT journey_id, reasons FROM journey_recordings WHERE todo_id IS NULL AND state = 'waiting' ORDER BY journey_id`).all()) as { journey_id: string; reasons: string }[])
        .filter((r) => [pays.id, tips.id, books.id].includes(r.journey_id))
        .map((r) => ({ journey: r.journey_id, reasons: JSON.parse(r.reasons) as string[] }));
    const expectAfter = async () => {
      expect({ ...(await carry(moved)), landed_at: iso((await carry(moved)).landed_at) }).toEqual({ landed_sha: "own0001", landed_at: at(20) });
      expect(await carry(orphan)).toEqual({ landed_sha: null, landed_at: null });
      expect((await carry(kept)).landed_sha).toBe("own0001");
      const reason = `${todo.ref} landed from a branch its accepted recording didn't run on`;
      expect(await waiting()).toEqual(
        [
          { journey: pays.id, reasons: [reason] },
          { journey: tips.id, reasons: [reason] },
        ].sort((a, b) => a.journey.localeCompare(b.journey)),
      );
    };
    await expectAfter();
    // Idempotent: a second run moves nothing and queues nothing more.
    await run();
    await expectAfter();
  });

  it("queues no second recording where main's already waits for the journey", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const db = conn.db;
    await db.ready;
    const product = await store.createProduct(`Carries ${Math.random()}`);
    const pays = await store.addJourney({ productId: product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
    const todo = await store.createTodo(product.id, "Pay by card", BY_HUMAN);
    const l = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: todo.ref, branch: "other", headSha: "head1" });
    await store.updateLanding(l.id, { state: "landed", landedSha: "oth0001" });
    await db.prepare(`INSERT INTO journey_recordings (id, journey_id, repo_name, todo_id, branch, state, sha, ended_at, landed_sha) VALUES ('r1', ?, 'app', ?, 'mine', 'recorded', 'ran0001', statement_timestamp(), 'oth0001')`).run(pays.id, todo.id);
    await db.prepare(`INSERT INTO journey_recordings (id, journey_id, repo_name, state, reasons) VALUES ('w1', ?, 'app', 'waiting', '["its test changed"]')`).run(pays.id);
    for (const statement of SQL.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) await db.prepare(statement).run();
    expect(((await db.prepare(`SELECT id, reasons FROM journey_recordings WHERE journey_id = ? AND todo_id IS NULL`).all(pays.id)) as { id: string; reasons: string }[])).toEqual([{ id: "w1", reasons: '["its test changed"]' }]);
    expect(((await db.prepare(`SELECT landed_sha FROM journey_recordings WHERE id = 'r1'`).get()) as { landed_sha: string | null }).landed_sha).toBeNull();
  });
});
