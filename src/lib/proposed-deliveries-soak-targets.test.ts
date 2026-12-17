/**
 * A blip on staging crossing the register's targets in a candidate's soak
 * soaks the candidate again once (AFK-12235), and a crossing after that frees
 * staging for afk's prepare of a newer build (AFK-11798), on real git and the
 * store, as staging's weekly node-OS window left nine failed probes of
 * stg-hub among 1,277 on 29 Nov 2026. The shared world is in
 * proposed-deliveries-testing.ts.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlaceTally } from "./domain/delivery-chains";
import type { HelmTargetSpec } from "./domain/releases";

vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-proposals-soak-targets-"));
});

// The subject's git, through `run` in delivery/exec.ts, starts from a small process of the file's own (AFK-6046).
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

// A prepare's keep asks the release's cell, which no case here has: kept at once (AFK-8275).
vi.mock("./cells/release", async (original) => ({ ...(await original<typeof import("./cells/release")>()), keepInCell: async () => "✓ kept", keepPinned: async () => null }));

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/release-builds")), ...(await import("./store/bound/chains")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/place-readings")), ...(await import("./store/bound/soak-events")), ...(await import("./store/bound/resoaks")) };
const { startRepos, world } = await import("./proposed-deliveries-testing");
const { afkPrepareDue } = await import("./proposed-deliveries-prepare");
const { stagingHold, stagingStepFor } = await import("./delivery/candidates");
const { soakEvidence } = await import("./delivery/soak");
const { resoakCandidate } = await import("./delivery/staging-rounds");
const { stalledCandidateTask } = await import("./wakes");
const { platformSoakWorld } = await import("./delivery/soak-world");
const { parseSoakLine } = await import("./ops-schedule");
const { OPS_POLICY_TITLE, QUALITY_REGISTER_TITLE } = await import("./domain/sessions");

beforeAll(startRepos);

afterEach(() => {
  delete process.env.AFK_RELEASE_TARGET;
});

const H = 3_600_000;
const URL = "https://stg.example.test/api/version";
const SIGNED = { hub: { repository: "release/hub", digest: "sha256:1", tag: "t", signature: "sha256:s" } };
const BOTH = new Map<string, unknown>([["hub", {}], ["stg-hub", {}]]);
const notRefused = async () => false;

describe("a blip crossing the register's targets in staging's soak soaks the candidate again once, then frees staging for a newer build (AFK-11798, AFK-12235)", () => {
  async function hub(again = "") {
    const w = await world();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    const helm = (script: string, rung: "staging" | "production"): HelmTargetSpec =>
      ({ kind: "helm", repo: "deploy", script, context: "colima", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" }, place: { installation: rung === "staging" ? "Acme's staging" : "Acme's hub", rung, group: "acme" } }) as HelmTargetSpec;
    await db.putDeliveryTarget(w.product.id, "stg-hub", helm("deploy/hub/install.sh stg-hub", "staging"));
    await db.putDeliveryTarget(w.product.id, "hub", helm("deploy/hub/install.sh hub", "production"));
    await db.putDeliveryChain(w.product.id, "hub", { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [{ gate: "soak" }, { gate: "journeys-replayed" }] }] }, "deploy", w.deploy0);
    const policy = await db.createDoc({ productId: w.product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, `\`\`\`ops-schedule\nsoak: stg-hub 2h, rounds 3, load 4${again}\nprobe: stg-hub ${URL}\n\`\`\`\n`);
    await db.setDocAccepted(policy.id, true);
    const register = await db.createDoc({ productId: w.product.id, roleJob: "tech_lead" }, QUALITY_REGISTER_TITLE, "targets: Q1 1 s p95; Q2 2 s p95; Q5 0.1% of a route's requests in a day\n");
    await db.setDocAccepted(register.id, true);
    const build = async (sha: string) => {
      await new Promise((r) => setTimeout(r, 5));
      const b = await db.startReleaseBuild({ productId: w.product.id, sha, cellId: "cell" });
      await db.finishReleaseBuild(b.id, { state: "built", images: SIGNED as never });
      return b;
    };
    const delivered = async (target: string, version: string, finishedAt: Date) => {
      const d = await w.evaluated(target, version);
      await db.updateDelivery(d.id, { state: "delivered", confirmedAt: finishedAt.toISOString(), finishedAt: finishedAt.toISOString() });
      return d;
    };
    /** One hour's probes of stg-hub, `requests` of them (57 a minute's worth), `errors` failed with a 503. */
    const probes = async (hourMs: number, version: string, errors: number, requests = 57) => {
      const t = (status: string, n: number): PlaceTally => {
        const histogram = new Array(30).fill(0);
        histogram[0] = n;
        return { productId: w.product.id, target: "stg-hub", url: URL, hour: new Date(hourMs).toISOString(), version, status, requests: n, errors: status === "503" ? n : 0, histogram, bytes: 0, bytesMax: 0 };
      };
      await db.addPlaceTallies(errors ? [t("200", requests - errors), t("503", errors)] : [t("200", requests)]);
    };
    const step = async () => stagingStepFor(await db.listDeliveryChains(w.product.id), await db.listDeliveryTargets(w.product.id), "stg-hub")!;
    const due = async () => await afkPrepareDue(w.product, await db.listReleaseBuilds(w.product.id, { limit: 20 }), BOTH, { woken: async () => false, refused: notRefused });
    /** The soak's own lines for `version` on stg-hub, delivered at `since`, as hub's soak gate reads them. */
    const soakLines = async (version: string, since: Date) => {
      const place = (await db.listDeliveryTargets(w.product.id)).find((t) => t.name === "stg-hub")!;
      const line = parseSoakLine(`stg-hub 2h, rounds 3, load 4${again}`);
      if (typeof line === "string") throw new Error(line);
      return await soakEvidence({ product: w.product, line, place, version, since, probeUrls: [URL], at: new Date() }, platformSoakWorld);
    };
    const targetsLine = async (version: string, since: Date) => (await soakLines(version, since)).find((e) => e.key === "soak:targets")!;
    /** The staging tick's re-soak, with no delivery, restart or press. */
    const tick = async () => await resoakCandidate(w.product, await step(), Date.now());
    return { ...w, build, delivered, probes, step, due, soakLines, targetsLine, tick };
  }

  /** A candidate soaking on stg-hub since 20 hours ago, with nine failed probes three hours ago among 1,277 since it arrived, as on 29 Nov. */
  async function blipped(w: Awaited<ReturnType<typeof hub>>, hourNow = Math.floor(Date.now() / H) * H) {
    const b = await w.build(w.afk0);
    const { sha: candidate } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "stg-hub/values.yaml": "release: b" });
    await db.prepareReleaseBuild(b.id, { deployCommit: candidate, deliveryId: null });
    const since = new Date(hourNow - 20 * H);
    await w.delivered("stg-hub", candidate, since);
    const blip = hourNow - 3 * H;
    // 19 quiet hours of 57 beside the blip's 194 make 1,277.
    for (let h = hourNow - 20 * H; h < hourNow; h += H) await w.probes(h, candidate, h === blip ? 9 : 0, h === blip ? 194 : 57);
    return { candidate, since, hourNow, blip };
  }

  const when = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const spell = (blip: number) => `soaked again after: GET ${URL}: 9 of 1,277 requests failed with a 5xx or no answer (0.7%), over Q5's 0.1%, the newest in the hour from ${when(blip)}`;

  it("soaks the crossed candidate again once the spell's hour has ended, with no press, and counts its whole floor again from that hour's end", async () => {
    const w = await hub();
    const { candidate, since, hourNow, blip } = await blipped(w);
    const short = candidate.slice(0, 7);
    // The crossing reads soaked again next, and staging holds the candidate.
    expect(await w.targetsLine(candidate, since)).toMatchObject({
      met: false,
      label: "targets: stg-hub crossed the register's targets in the soak: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%; afk soaks it again once the hour of the spell has ended and no probe fails",
    });
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: false, why: `stg-hub holds ${short}, a candidate hub hasn't taken yet` });
    // The tick records one re-soak from the end of the blip's hour, and only one.
    await w.tick();
    await w.tick();
    const resoaks = await db.resoaksOf(w.product.id, "stg-hub", candidate);
    expect(resoaks.map((r) => [r.n, r.startedAt])).toEqual([[1, new Date(blip + H).toISOString()]]);
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({
      free: false,
      why: `stg-hub holds ${short}, which afk soaks again from ${when(blip + H)} after a spell crossed its targets, and hub hasn't taken it yet`,
      soak: { state: "again", from: new Date(blip + H).toISOString() },
    });
    // The floor and the targets read the place from the re-soak's start: the floor met once two hours have passed, the clean hours within.
    const lines = Object.fromEntries((await w.soakLines(candidate, since)).map((e) => [e.key, e]));
    const soaked = Date.now() - (blip + H);
    expect(lines.soak).toMatchObject({ met: true, label: expect.stringMatching(new RegExp(`^soaked again on stg-hub \\d+h( \\d+m)? of its floor 2h, from ${when(blip + H)}, after a spell crossed its targets$`)) });
    expect(soaked).toBeGreaterThanOrEqual(2 * H);
    expect(lines["soak:targets"]).toMatchObject({
      met: true,
      label: `targets: stg-hub within the register's Q1 1 s, Q2 2 s and Q5 0.1% since afk soaked it again from ${when(blip + H)}: 1 route read`,
      detail: [spell(blip)],
    });
    expect(hourNow).toBe(blip + 3 * H);
  });

  it("frees staging at a crossing after the re-soak, and prepares the newer signed build, which soaks within the targets once staged", async () => {
    const w = await hub();
    const { candidate, since, hourNow, blip } = await blipped(w);
    await w.tick();
    // A second spell, in the hour before this one.
    await w.probes(hourNow - H, candidate, 9);
    await w.tick();
    expect(await db.resoaksOf(w.product.id, "stg-hub", candidate)).toHaveLength(1);
    expect(await w.targetsLine(candidate, since)).toMatchObject({
      met: false,
      label: `targets: stg-hub crossed the register's targets again after afk soaked it again from ${when(blip + H)}: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%`,
    });
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({
      free: true,
      why: `stg-hub's soak of ${candidate.slice(0, 7)} crossed the register's targets again after afk soaked it again: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%`,
      soak: { state: "crossed-again", from: new Date(blip + H).toISOString() },
    });
    // The Candidate held wake says staging is free meanwhile, and why.
    const hold = await stagingHold(w.product, await w.step(), notRefused);
    const stalled = { target: "hub", from: "stg-hub", version: candidate, since: since.toISOString(), unmet: ["targets: crossed again"], stagingFree: hold.why };
    expect(stalledCandidateTask({ productName: "Acme", stalled: [stalled] })).toContain(`A candidate on Acme's chain has waited a day or more for its next step. Staging is free for a newer build meanwhile, since ${hold.why}:`);
    expect(stalledCandidateTask({ productName: "Acme", stalled: [{ ...stalled, stagingFree: undefined }] })).toContain("A candidate on Acme's chain has waited a day or more for its next step, so staging takes no newer version meanwhile:");
    const later = await w.land("afk", { "src/later.ts": "// later" });
    const c = await w.build(later);
    const prepared = await w.due();
    expect(prepared).toMatchObject({ build: { id: c.id }, staging: "stg-hub" });
    expect(prepared!.superseding).toBeUndefined();
    // Staged, the newer build soaks afresh: its own line reads the hour it arrived in, clear of the blips'.
    const { sha: newer } = await w.landDeploy({ "afk.commit": `${later}\n`, "stg-hub/values.yaml": "release: c" });
    const stagedAt = new Date(Math.max(hourNow, Date.now() - 60_000));
    await w.delivered("stg-hub", newer, stagedAt);
    await w.probes(hourNow, newer, 0);
    expect(await w.targetsLine(newer, stagedAt)).toMatchObject({ met: true });
  });

  it("frees staging at the first crossing where the soak: line says again 0, as before", async () => {
    const w = await hub(", again 0");
    const { candidate, since } = await blipped(w);
    await w.tick();
    expect(await db.resoaksOf(w.product.id, "stg-hub", candidate)).toEqual([]);
    expect(await w.targetsLine(candidate, since)).toMatchObject({ met: false, label: "targets: stg-hub crossed the register's targets in the soak: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%" });
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: true, why: `stg-hub's soak of ${candidate.slice(0, 7)} crossed the register's targets: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%` });
  });

  it("sets aside the blip inside a declared maintenance window: within with 4h set aside, nothing soaked again or freed, the floor counted outside it (AFK-12236)", async () => {
    // The hour is read once, so the window and the blip can't fall in different hours.
    const hourNow = Math.floor(Date.now() / H) * H;
    const at = new Date(hourNow - 3 * H);
    const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][at.getUTCDay()];
    const w = await hub(`, maintenance ${day} ${at.toISOString().slice(11, 16)} 4h`);
    const { candidate, since, blip } = await blipped(w, hourNow);
    expect(blip).toBe(at.getTime());
    const lines = Object.fromEntries((await w.soakLines(candidate, since)).map((e) => [e.key, e]));
    expect(lines["soak:targets"]).toMatchObject({ met: true, label: "targets: stg-hub within the register's Q1 1 s, Q2 2 s and Q5 0.1% in the soak: 1 route read, 4h set aside for its maintenance window" });
    // The window's hours so far are set aside, so the floor counts the 17 before it, and any past its end should the hour turn.
    expect(lines.soak).toMatchObject({ met: true, label: expect.stringMatching(/^soaked 17h( \d+m)? on stg-hub of its floor 2h, not counting (3h( \d+m)?|4h) in its maintenance window$/) });
    await w.tick();
    expect(await db.resoaksOf(w.product.id, "stg-hub", candidate)).toEqual([]);
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: false, why: `stg-hub holds ${candidate.slice(0, 7)}, a candidate hub hasn't taken yet` });
  });

  it("prepares nothing, and the crossed candidate stays off hub, where no newer signed build stands", async () => {
    const w = await hub(", again 0");
    const { candidate, since } = await blipped(w);
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: true });
    expect(await w.due()).toBeNull();
    expect(await w.targetsLine(candidate, since)).toMatchObject({ met: false });
  });

  it("keeps staging held, and soaks nothing again, while a Production approver's override of the crossed line, or of a failed proof, stands on hub", async () => {
    const w = await hub();
    const { candidate } = await blipped(w);
    await db.recordDeliveryOverride({ productId: w.product.id, target: "hub", version: candidate, gate: "soak:targets", reason: "the node-OS window's blip", by: null });
    await w.tick();
    expect(await db.resoaksOf(w.product.id, "stg-hub", candidate)).toEqual([]);
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: false });
    // So does it past the re-soak: a second crossing's override keeps staging held too.
    await db.recordResoak({ productId: w.product.id, target: "stg-hub", version: candidate, n: 1, startedAt: new Date(Math.floor(Date.now() / H) * H - 2 * H).toISOString(), why: "an earlier spell" });
    await w.probes(Math.floor(Date.now() / H) * H - H, candidate, 9);
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: false });
    const c = await w.build(await w.land("afk", { "src/later.ts": "// later" }));
    expect((await w.due())?.build?.id).not.toBe(c.id);
    // A failed release proof frees it again, the targets line's override letting nothing else on, until the proof's own override stands too.
    const e = (await db.claimSoakEvent({ productId: w.product.id, target: "stg-hub", version: candidate, kind: "load", round: 1 }))!;
    await db.endSoakEvent(e.id, { state: "passed", load: 1, proof: { state: "failed", todo: "PRF-7", cause: null } });
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: true, why: `stg-hub's release proof of ${candidate.slice(0, 7)} failed (PRF-7)` });
    await db.recordDeliveryOverride({ productId: w.product.id, target: "hub", version: candidate, gate: "soak:proof", reason: "a known proof fault", by: null });
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: false });
  });

  it("frees staging on a failed release proof that no override lets on (AFK-10322)", async () => {
    const w = await hub();
    const b = await w.build(w.afk0);
    const { sha: candidate } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "stg-hub/values.yaml": "release: b" });
    await db.prepareReleaseBuild(b.id, { deployCommit: candidate, deliveryId: null });
    await w.delivered("stg-hub", candidate, new Date(Date.now() - 2 * H));
    const e = (await db.claimSoakEvent({ productId: w.product.id, target: "stg-hub", version: candidate, kind: "load", round: 1 }))!;
    await db.endSoakEvent(e.id, { state: "passed", load: 1, proof: { state: "failed", todo: "PRF-7", cause: null } });
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: true, why: `stg-hub's release proof of ${candidate.slice(0, 7)} failed (PRF-7)` });
    await db.recordDeliveryOverride({ productId: w.product.id, target: "hub", version: candidate, gate: "soak:proof", reason: "a known proof fault", by: null });
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: false });
  });

  it("frees staging on a crash a load run reported, which its soak:crashes line never forgets, until an override of that line stands (AFK-12789)", async () => {
    const w = await hub();
    const b = await w.build(w.afk0);
    const { sha: candidate } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "stg-hub/values.yaml": "release: b" });
    await db.prepareReleaseBuild(b.id, { deployCommit: candidate, deliveryId: null });
    await w.delivered("stg-hub", candidate, new Date(Date.now() - 2 * H));
    const e = (await db.claimSoakEvent({ productId: w.product.id, target: "stg-hub", version: candidate, kind: "load", round: 1 }))!;
    await db.endSoakEvent(e.id, { state: "passed", load: 1, memoryMib: 400, crashes: 1, stalls: 0 });
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: true, why: `stg-hub's soak of ${candidate.slice(0, 7)} can't meet its soak:crashes line: crashes: 1 on stg-hub` });
    await db.recordDeliveryOverride({ productId: w.product.id, target: "hub", version: candidate, gate: "soak:crashes", reason: "a known crash", by: null });
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: false });
  });
});
