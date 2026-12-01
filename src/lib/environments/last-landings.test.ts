import { describe, expect, it, vi } from "vitest";

/*
 * AFK-8241: the Repos card's line for a repo's last landing counts and opens
 * only the runs of the attempt it ended on, never those of an attempt the
 * lander set aside on a base that moved.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-last-landings-"));
});

const db = { ...(await import("../store/bound/landings")), ...(await import("../store/bound/products")) };
const { lastLandings } = await import("./view");

describe("a repo's last landing on the Repos card", () => {
  it("lists only the checks of the attempt it landed from, an attempt set aside left out", async () => {
    const p = await db.createProduct(`shop ${Math.random().toString(36).slice(2)}`);
    await db.createProductRepo(p.id, "app");
    const landing = await db.createLanding({ productId: p.id, repoName: "app", sessionId: null, ref: "AFK-20", branch: "x", headSha: "a" });
    const ran = async (name: string, sha: string, state: "passed" | "failed") => {
      const r = await db.startCheckRun({ productId: p.id, repoName: "app", landingId: landing.id, name, trigger: "land", sha });
      await db.finishCheckRun(r.id, state, state === "failed" ? "red on a base that moved" : null);
    };
    // Its first attempt failed `suite` on a base carrying a landing that failed ahead; its last passed both.
    await ran("suite", "first", "failed");
    await ran("types", "first", "passed");
    await ran("suite", "last", "passed");
    await ran("types", "last", "passed");
    await db.updateLanding(landing.id, { state: "landed", landedSha: "last", result: { checkedOn: { sha: "last" }, checkedAgain: [{ shas: ["first"], carried: ["ahead"], moved: null }] } });

    const { app } = await lastLandings((await db.getProduct(p.id))!);
    expect(app.checks).toEqual([
      { name: "suite", state: "passed", output: null },
      { name: "types", state: "passed", output: null },
    ]);
  });

  it("counts the lander's scan of the commit a hand-back landed as the landing's own, once (AFK-10645)", async () => {
    const p = await db.createProduct(`shop ${Math.random().toString(36).slice(2)}`);
    await db.createProductRepo(p.id, "app");
    const landing = await db.createLanding({ productId: p.id, repoName: "app", sessionId: null, ref: "AFK-21", branch: "x", headSha: "a" });
    const ran = async (name: string, sha: string) => {
      const r = await db.startCheckRun({ productId: p.id, repoName: "app", landingId: landing.id, name, trigger: "land", sha });
      await db.finishCheckRun(r.id, "passed", null);
    };
    // As landing b0692431: an attempt set aside with its own hand-back's scan, the last attempt's checks, then the scan of the commit it landed.
    await ran("secrets", "first");
    await ran("copies", "first");
    await ran("secrets", "first-handed");
    await ran("secrets", "checked");
    await ran("copies", "checked");
    await ran("secrets", "handed");
    await db.updateLanding(landing.id, { state: "landed", landedSha: "handed", result: { checkedOn: { sha: "checked" }, checkedAgain: [{ shas: ["first", "first-handed"], carried: ["ahead"], moved: "ahead" }] } });

    const { app } = await lastLandings((await db.getProduct(p.id))!);
    expect(app.checks).toEqual([
      { name: "secrets", state: "passed", output: null },
      { name: "copies", state: "passed", output: null },
      { name: "secrets", state: "passed", output: null },
    ]);
  });
});
