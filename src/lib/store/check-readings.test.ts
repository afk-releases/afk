import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/*
 * AFK-10240: a check run's readings are kept on its row once it ends, and
 * each check's newest on main is read back: a scheduled run, or a run of a
 * landing that landed, never one whose landing failed. With a time, the
 * newest that ended at or before it. Runs that ended in one millisecond are
 * told apart by the order their readings were kept.
 */
describe("a check run's readings", () => {
  async function world() {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`readings ${Math.random().toString(36).slice(2)}`);
    await store.createProductRepo(product.id, "app");
    const landing = async (state: "landed" | "failed") => {
      const l = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "T-1", branch: "b", headSha: "a" });
      await store.updateLanding(l.id, state === "landed" ? { state, landedSha: "f" } : { state });
      return l.id;
    };
    /** One run of a check, ended at `at`, its readings kept as given. */
    const run = async (o: { name?: string; landingId?: string | null; sha: string; at: string; value?: number; unread?: string }) => {
      const r = await store.startCheckRun({ productId: product.id, repoName: "app", landingId: o.landingId ?? null, name: o.name ?? "gate", trigger: o.landingId ? "land" : "schedule", sha: o.sha });
      await store.finishCheckRun(r.id, "passed", "ok", null, o.at);
      await store.recordCheckReadings(r.id, o.unread ? { unread: o.unread } : { readings: [{ name: "answers correct", value: o.value ?? 0, unit: "share", target: 0.9, better: "higher" }] });
      return r.id;
    };
    return { conn, store, product, landing, run };
  }

  it("reads each check's newest on main, and the newest at or before a time", async () => {
    const { store, product, landing, run } = await world();
    const landed = await landing("landed");
    const failed = await landing("failed");
    await run({ sha: "s1", at: "2026-11-01T09:00:00.000Z", value: 0.8 });
    await run({ landingId: landed, sha: "s2", at: "2026-11-10T09:00:00.000Z", value: 0.85 });
    // A landing that failed never counts as main, however new.
    await run({ landingId: failed, sha: "s3", at: "2026-11-20T09:00:00.000Z", value: 0.1 });
    await run({ name: "other", sha: "s4", at: "2026-11-05T09:00:00.000Z", unread: "the file isn't JSON" });
    // A run whose check declares no readings keeps none, and isn't read.
    const plain = await store.startCheckRun({ productId: product.id, repoName: "app", landingId: null, name: "plain", trigger: "schedule", sha: "s5" });
    await store.finishCheckRun(plain.id, "passed", "ok", null, "2026-11-21T09:00:00.000Z");

    const now = await store.checkReadingsOnMain(product.id);
    expect(now.map((r) => [r.check, r.sha, r.trigger, r.at])).toEqual([
      ["gate", "s2", "land", "2026-11-10T09:00:00.000Z"],
      ["other", "s4", "schedule", "2026-11-05T09:00:00.000Z"],
    ]);
    expect(now[0]).toMatchObject({ repo: "app", readings: [{ name: "answers correct", value: 0.85, unit: "share", target: 0.9, better: "higher" }] });
    expect(now[1]).toMatchObject({ unread: "the file isn't JSON" });

    const then = await store.checkReadingsOnMain(product.id, "2026-11-09T00:00:00.000Z");
    expect(then.map((r) => [r.check, r.sha])).toEqual([["gate", "s1"], ["other", "s4"]]);
    expect(await store.checkReadingsOnMain(product.id, "2026-10-01T00:00:00.000Z")).toEqual([]);
  });

  it("takes the run whose readings were kept last among runs that ended in one millisecond", async () => {
    const { store, product, run } = await world();
    const at = "2026-11-10T09:00:00.000Z";
    const ids: string[] = [];
    // Enough runs at the same time that an order by their random ids can't pass by luck.
    for (let i = 0; i < 12; i++) ids.push(await run({ sha: `s${i}`, at, value: i }));
    const [newest] = await store.checkReadingsOnMain(product.id);
    expect(newest).toMatchObject({ runId: ids[11], sha: "s11" });
  });
});
