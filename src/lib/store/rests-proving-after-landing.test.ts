import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/**
 * AFK-4932's step, run again over rests its own run never saw: a Do's
 * `blocked` rest still ahead on a todo landed since its card went on
 * Activity reads `proving`; a usage window's rest (its hour a session's
 * limit mark), a rest already due, one before any landing, and one on a
 * landing from before the card went on are left `blocked`.
 */
const SQL = readFileSync(path.join(__dirname, "pg-migrations/20261104141228_rests-proving-after-landing.sql"), "utf8");

describe("rests on landed todos read proving (AFK-4932)", () => {
  it("rewrites only a Do's own blocked rest still ahead on a todo landed since its card went on", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const product = await store.createProduct(`Rests ${Math.random()}`);
    const ahead = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();
    const resting = async (title: string, at: string, landed: "since" | "before" | "none") => {
      const t = await store.createTodo(product.id, title, BY_HUMAN);
      if (landed === "before") {
        const l = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: t.ref, branch: "b", headSha: "abc1234" });
        await store.updateLanding(l.id, { state: "landed", landedSha: "def5678" });
        await new Promise((r) => setTimeout(r, 5));
      }
      await store.setTodoOnActivity(BY_PLATFORM, t.id, true);
      if (landed === "since") {
        await new Promise((r) => setTimeout(r, 5));
        const l = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: t.ref, branch: "b", headSha: "abc1234" });
        await store.updateLanding(l.id, { state: "landed", landedSha: "def5678" });
      }
      await store.setTodoRest(BY_PLATFORM, t.id, { at, why: title, for: "blocked" });
      return t;
    };
    const soak = await resting("a soak after landing", ahead, "since");
    const window = await resting("a usage window after landing", ahead, "since");
    const session = await store.createSession("todo", window.id, "Do", "do");
    await store.markSessionLimited(session.id, "default", ahead);
    const due = await resting("a rest already due after landing", past, "since");
    const unlanded = await resting("dns settling before any landing", ahead, "none");
    const earlier = await resting("a rest after an earlier pass's landing", ahead, "before");

    for (const statement of SQL.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) {
      await conn.db.prepare(statement).run();
    }

    const purpose = async (id: string) => (await store.getTodo(id))!.restFor;
    expect(await purpose(soak.id)).toBe("proving");
    expect(await purpose(window.id)).toBe("blocked");
    expect(await purpose(due.id)).toBe("blocked");
    expect(await purpose(unlanded.id)).toBe("blocked");
    expect(await purpose(earlier.id)).toBe("blocked");
  });
});
