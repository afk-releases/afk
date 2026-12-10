import { describe, expect, it } from "vitest";
import { QUALITY_REGISTER_TITLE } from "../domain/sessions";
import { BY_HUMAN } from "../domain/todos";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/*
 * AFK-11279: the reads Metrics' Code health section makes of the three
 * code-health records: the `code-health` runs of the landings that landed
 * in a range, the recorded Verify asks in a range, every repo's settled
 * readings of main in a range and the one standing at its start, when each
 * record began for each product, and each product's Verification standard
 * and Quality register parsed.
 */
describe("Code health's reads", () => {
  async function world() {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`health ${Math.random().toString(36).slice(2)}`);
    await store.createProductRepo(product.id, "app");
    const todo = await store.createTodo(product.id, "A fixture todo", BY_HUMAN);
    /** A landing of `state` asked at `asked` and ended at `ended`, its `code-health` run keeping `kept`. */
    const landing = async (o: { state: "landed" | "failed"; asked: string; ended: string; kept: { readings: { name: string; value: number }[] } | { unread: string } }) => {
      const l = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: todo.ref, branch: "b", headSha: "a" });
      await store.updateLanding(l.id, o.state === "landed" ? { state: "landed", landedSha: "f" } : { state: "failed" });
      await conn.db.prepare("UPDATE landings SET created_at = ?, ended_at = ? WHERE id = ?").run(o.asked, o.ended, l.id);
      await run(l.id, o.ended, o.kept);
      return l.id;
    };
    /** One `code-health` run of the landing, ended at `ended`, in `state`, keeping `kept`. */
    const run = async (landingId: string, ended: string, kept: { readings: { name: string; value: number }[] } | { unread: string }, state: "passed" | "failed" = "passed") => {
      const r = await store.startCheckRun({ productId: product.id, repoName: "app", landingId, name: "code-health", trigger: "land", sha: "f" });
      await store.finishCheckRun(r.id, state, "ok", null, ended);
      await store.recordCheckReadings(r.id, "unread" in kept ? kept : { readings: kept.readings.map((x) => ({ ...x, unit: "functions", target: null, better: null })) });
    };
    return { conn, store, product, todo, landing, run };
  }

  const counted = (n: number, smelly: number) => ({ readings: [{ name: "functions new or changed", value: n }, { name: "functions with a smell", value: smelly }] });

  it("reads the landed landings' runs in a range with their counts, one with no reading as none, and when the count began", async () => {
    const { store, product, landing } = await world();
    // Before the count of new or changed functions: kept, but no start of the count.
    await landing({ state: "landed", asked: "2026-11-20T09:00:00.000Z", ended: "2026-11-20T09:30:00.000Z", kept: { readings: [{ name: "functions with a smell", value: 4 }] } });
    await landing({ state: "landed", asked: "2026-11-25T09:00:00.000Z", ended: "2026-11-25T09:30:00.000Z", kept: counted(12, 1) });
    // Asked six days before the range, landed inside it.
    await landing({ state: "landed", asked: "2026-11-27T09:00:00.000Z", ended: "2026-12-03T09:00:00.000Z", kept: { unread: "the reading timed out" } });
    await landing({ state: "failed", asked: "2026-12-03T09:00:00.000Z", ended: "2026-12-03T10:00:00.000Z", kept: counted(99, 9) });

    const rows = (await store.codeHealthLandedBetween("2026-11-23T00:00:00.000Z", "2026-12-07T00:00:00.000Z")).filter((r) => r.productId === product.id);
    expect(rows).toEqual([
      { productId: product.id, at: "2026-11-25T09:30:00.000Z", counts: { "functions new or changed": 12, "functions with a smell": 1 } },
      { productId: product.id, at: "2026-12-03T09:00:00.000Z", counts: null },
    ]);
    const began = (await store.codeHealthBegan()).find((b) => b.productId === product.id);
    expect(began).toEqual({ productId: product.id, counts: "2026-11-25T09:30:00.000Z", asks: null, readings: null });
  });

  it("counts a landing whose train ran the check more than once once, from its newest passed run that kept readings (AFK-11460)", async () => {
    const { store, product, landing, run } = await world();
    // Its last run went unread; of the passed runs that counted, the newest counts, and a failed rerun never does.
    const twice = await landing({ state: "landed", asked: "2026-11-25T09:00:00.000Z", ended: "2026-11-25T09:30:00.000Z", kept: { unread: "the reading timed out" } });
    await run(twice, "2026-11-25T09:10:00.000Z", counted(30, 3));
    await run(twice, "2026-11-25T09:20:00.000Z", counted(12, 1));
    await run(twice, "2026-11-25T09:25:00.000Z", counted(99, 9), "failed");
    const unread = await landing({ state: "landed", asked: "2026-11-26T09:00:00.000Z", ended: "2026-11-26T09:30:00.000Z", kept: { unread: "the reading timed out" } });
    await run(unread, "2026-11-26T09:20:00.000Z", { unread: "no room" });

    const rows = (await store.codeHealthLandedBetween("2026-11-23T00:00:00.000Z", "2026-12-07T00:00:00.000Z")).filter((r) => r.productId === product.id);
    expect(rows).toEqual([
      { productId: product.id, at: "2026-11-25T09:30:00.000Z", counts: { "functions new or changed": 12, "functions with a smell": 1 } },
      { productId: product.id, at: "2026-11-26T09:30:00.000Z", counts: null },
    ]);
  });

  it("reads the recorded asks in a range, each with whether code health refused it, and when they began", async () => {
    const { conn, store, product, todo } = await world();
    const ask = async (at: string, refusedBy: ("code_health" | "secrets")[]) => {
      await store.recordVerifyAsk({ productId: product.id, todoId: todo.id, repoName: "app", headSha: at, outcome: refusedBy.length ? "refused" : "opened", refusedBy, unexplained: null });
      await conn.db.prepare("UPDATE verify_asks SET asked_at = ? WHERE product_id = ? AND head_sha = ?").run(at, product.id, at);
    };
    await ask("2026-11-24T09:00:00.000Z", []);
    await ask("2026-11-25T09:00:00.000Z", ["secrets", "code_health"]);
    await ask("2026-11-26T09:00:00.000Z", ["secrets"]);
    expect(await store.verifyAsksBetween("2026-11-25T00:00:00.000Z", "2026-11-27T00:00:00.000Z")).toEqual([
      { productId: product.id, askedAt: "2026-11-25T09:00:00.000Z", refusedForHealth: true },
      { productId: product.id, askedAt: "2026-11-26T09:00:00.000Z", refusedForHealth: false },
    ]);
    expect((await store.codeHealthBegan()).find((b) => b.productId === product.id)?.asks).toBe("2026-11-24T09:00:00.000Z");
  });

  it("reads every repo's settled readings of main in a range, oldest first, and when they began", async () => {
    const { store, product } = await world();
    const counts = { filesRead: 1, filesUnread: 0, functionsRead: 2, functionsPast: 1, filesPast: 0, changedWithFindings: 1, filesWithFindings: 1, hotspots: [], peakBytes: null };
    const read = async (id: string, at: string, keep: "read" | "failed" | "running") => {
      await store.startMainReading({ id, productId: product.id, repo: "app", at });
      if (keep === "read") await store.keepMainReading(id, at, "s", counts);
      if (keep === "failed") await store.failMainReading(id, at, "no room");
    };
    await read(`${product.id}-1`, "2026-11-20T03:00:00.000Z", "failed");
    await read(`${product.id}-2`, "2026-11-25T03:00:00.000Z", "read");
    await read(`${product.id}-3`, "2026-11-26T03:00:00.000Z", "running");
    const rows = await store.mainReadingsBetween("2026-11-21T00:00:00.000Z", "2026-11-27T00:00:00.000Z");
    expect(rows.filter((r) => r.productId === product.id)).toMatchObject([{ id: `${product.id}-2`, state: "read", counts: { ...counts, peakBytes: null } }]);
    expect((await store.codeHealthBegan()).find((b) => b.productId === product.id)?.readings).toBe("2026-11-20T03:00:00.000Z");
  });

  it("reads each repo's newest settled reading started before a time, its newer failure in its place, and one row a repo (AFK-13691)", async () => {
    const { store, product } = await world();
    await store.createProductRepo(product.id, "site");
    const counts = { filesRead: 1, filesUnread: 0, functionsRead: 2, functionsPast: 1, filesPast: 0, changedWithFindings: 1, filesWithFindings: 1, hotspots: [], peakBytes: null };
    const read = async (id: string, repo: string, at: string, keep: "read" | "failed" | "running") => {
      await store.startMainReading({ id: `${product.id}-${id}`, productId: product.id, repo, at });
      if (keep === "read") await store.keepMainReading(`${product.id}-${id}`, at, "s", counts);
      if (keep === "failed") await store.failMainReading(`${product.id}-${id}`, at, "no room");
    };
    // The quiet repo, read once weeks before and never since: its reading stands.
    await read("site-1", "site", "2026-10-28T03:00:00.000Z", "read");
    // The busy repo: read, then a failure after it, then a mark still running, then a reading after the time.
    await read("app-1", "app", "2026-11-18T03:00:00.000Z", "read");
    await read("app-2", "app", "2026-11-19T03:00:00.000Z", "failed");
    await read("app-3", "app", "2026-11-20T03:00:00.000Z", "running");
    await read("app-4", "app", "2026-11-25T03:00:00.000Z", "read");
    const rows = (await store.mainReadingsStandingAt("2026-11-23T00:00:00.000Z")).filter((r) => r.productId === product.id);
    expect(rows.map((r) => [r.repo, r.id, r.state])).toEqual([
      ["site", `${product.id}-site-1`, "read"],
      ["app", `${product.id}-app-2`, "failed"],
    ]);
    expect(rows[0]).toMatchObject({ state: "read", counts: { ...counts, peakBytes: null } });
    // Before the busy repo's first reading, only the quiet one's stands.
    expect((await store.mainReadingsStandingAt("2026-11-01T00:00:00.000Z")).filter((r) => r.productId === product.id).map((r) => r.repo)).toEqual(["site"]);
  });

  it("parses each product's Verification standard and its Quality register, saying whether the register is accepted", async () => {
    const { store, product } = await world();
    await store.createDoc({ productId: product.id }, "Verification standard", "## Code health\n\nAdopted from afk's starter version 1.\n");
    const register = await store.createDoc({ productId: product.id, roleJob: "tech_lead" }, QUALITY_REGISTER_TITLE, "| # | Quality | Target | Owner |\n|---|---|---|---|\n| Q1 | Code health | 97% | Tech lead |\n");
    const read = async () => (await store.codeHealthPolicyReadings((c) => c.includes("Code health"), (c) => c.length))[product.id];
    expect(await read()).toEqual({ standard: true, register: { parsed: expect.any(Number), accepted: false } });
    await store.setDocAccepted(register.id, true);
    expect((await read()).register?.accepted).toBe(true);
  });
});
