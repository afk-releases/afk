import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./index";
import { TEST_DB } from "./test-store";
import { fixBody, fixTitle } from "../flaky-tests";
import { PROOF_BODY } from "../release-proof";

/**
 * The step that records which part of afk filed a sessionless todo
 * (AFK-3213) moves only the rows each part's filing can be told by, and
 * leaves every other sessionless agent row as one filed before afk recorded
 * who filed.
 */
describe("the creator_part backfill (AFK-3213)", () => {
  it("moves the release train's, release proof's and the lander's rows, and nothing else", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const p = await store.createProduct(`Backfill ${Math.random()}`);
    const asBefore = { creator: "agent" as const };
    const train = await store.createTodo(p.id, "Changes asked on app release #1", asBefore, "A reviewer asked for changes.");
    const release = await store.openRecordRelease({ productId: p.id, repoName: "app", number: 1, url: "https://github.example/1", branch: "afk-release/1", sha: "a".repeat(40), baseSha: "b".repeat(40) });
    await store.closeRecordRelease(release.id, { state: "closed", todoId: train.id });
    // As release proof's todos read when the step ran, before AFK-5519 moved the proof to staging's board.
    const proof = await store.createTodo(p.id, "Release proof: afk 0123456", asBefore, PROOF_BODY.replace("This todo is this board's release proof", "This todo is afk-integration's release proof"));
    const test = { file: "src/lib/memo.test.ts", name: "a memo › reads once", message: null };
    const sighting = { landingId: "0123456789abcdef", branch: "s/AFK-9/x", todoRef: "AFK-9", check: "suite", at: new Date("2026-10-28T09:41:00Z") };
    const lander = await store.createTodo(p.id, fixTitle(test, "AFK"), asBefore, fixBody(test, sighting));
    // Only a title like the lander's, and only a body like release proof's: neither is certain, so neither moves.
    const titleOnly = await store.createTodo(p.id, "memo.test.ts › reads twice passes only on a retry", asBefore, "Seen by hand.");
    const proofLike = await store.createTodo(p.id, "Release proof: afk fedcba9", asBefore, "Written by hand.");
    const legacy = await store.createTodo(p.id, "An agent's todo from before", asBefore, "");

    const sql = readFileSync(path.join(__dirname, "pg-migrations/20261028032659_todos-creator-part.sql"), "utf8");
    for (const statement of sql.split(/;\s*$/m).map((s) => s.replace(/^--.*$/gm, "").trim()).filter((s) => s.startsWith("UPDATE"))) {
      await conn.db.prepare(statement).run();
    }

    const part = async (id: string) => (await store.getTodo(id))!.filerPart;
    expect(await part(train.id)).toBe("release_train");
    expect(await part(proof.id)).toBe("release_proof");
    expect(await part(lander.id)).toBe("lander");
    expect(await part(titleOnly.id)).toBeNull();
    expect(await part(proofLike.id)).toBeNull();
    expect(await part(legacy.id)).toBeNull();
  });
});
