/**
 * On a hub, which built release a waiting todo needs prepared (AFK-1925),
 * and afk's own prepare of a hub's newest signed build (AFK-9441), on real
 * git. Split by subject from proposed-deliveries.test.ts (AFK-9052): the
 * shared world is in proposed-deliveries-testing.ts.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec } from "./domain/releases";

vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-proposals-prepare-"));
});

// The subject's git, through `run` in delivery/exec.ts, starts from a small process of the file's own (AFK-6046),
// since a fork of a worker holding PGlite costs several times one from a bare node: 663 of them a run (AFK-9667).
// The fixtures' two `execFileSync` calls stay forks of the worker.
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

// A prepare's keep asks the release's cell, which no case here has: kept at once (AFK-8275).
vi.mock("./cells/release", async (original) => ({ ...(await original<typeof import("./cells/release")>()), keepInCell: async () => "✓ kept", keepPinned: async () => null }));

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/deferred-questions")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/products")), ...(await import("./store/bound/release-builds")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/chains")), ...(await import("./store/bound/range-reviews")), ...(await import("./store/bound/docs")) };
const { startRepos, git, world, SPAWN_HEAVY_BOUND, noLines, lines, line } = await import("./proposed-deliveries-testing");
const { bareRepoPath } = await import("./git-remote");
const { lastPrepared, releaseWaiters } = await import("./proposed-deliveries");
const { afkPrepareDue, afkPrepareFailed, afkPreparesPast, afkSpentHeld, afkSupersedeSubject, SPENT_HELD_MS, signedBuild, prepareDue, preparedStaging, preparedStagingDue } = await import("./proposed-deliveries-prepare");
const { BY_PLATFORM } = await import("./domain/todos");
const { rangeReviewFixedMessage } = await import("./wakes");
const { afkPrepareSubject } = await import("./afk-jobs");
const { rangeLine } = await import("./delivery/range-gate");
const { incidentSubject, putReleaseHold } = await import("./release-hold");
const { opsManagerTools } = await import("./tools/ops-manager");
const { releasePrep } = await import("./release-target");

beforeAll(startRepos);

afterEach(() => {
  delete process.env.AFK_RELEASE_TARGET;
});

describe("on a hub, a built release a waiting todo needs is due its preparation", () => {
  it("is due for the newest built release a delivery wait on the release target reaches, once", async () => {
    const w = await world();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    const afk1 = await w.land("afk", { "src/app.ts": "// the fix a todo waits on" });
    const b = await db.startReleaseBuild({ productId: w.product.id, sha: w.afk0, cellId: "cell" });
    await db.finishReleaseBuild(b.id, { state: "built" });
    const t = await w.waiting("Check the fix on the hub", "hub", "afk", afk1);
    const builds = async () => db.listReleaseBuilds(w.product.id, { limit: 20 });
    const unprepared = async () => false;
    // The newest built release doesn't carry it yet.
    expect(await prepareDue(w.product, await builds(), { prepared: unprepared, woken: async () => false, itemsNow: noLines })).toBeNull();
    const b2 = await db.startReleaseBuild({ productId: w.product.id, sha: afk1, cellId: "cell" });
    await db.finishReleaseBuild(b2.id, { state: "built" });
    const due = await prepareDue(w.product, await builds(), { prepared: unprepared, woken: async () => false, itemsNow: noLines });
    expect(due).toMatchObject({ build: { id: b2.id }, waiters: [{ ref: t.ref, how: "waits" }] });
    expect(await prepareDue(w.product, await builds(), { prepared: unprepared, woken: async (id) => id === b2.id, itemsNow: noLines })).toBeNull();
    expect(await prepareDue(w.product, await builds(), { prepared: async () => true, woken: async () => false, itemsNow: noLines })).toBeNull();
    expect((await releaseWaiters(w.product, "hub", afk1)).map((x) => x.ref)).toEqual([t.ref]);
    delete process.env.AFK_RELEASE_TARGET;
    expect(await prepareDue(w.product, await builds(), { prepared: unprepared, woken: async () => false, itemsNow: noLines })).toBeNull();
  });
});

describe("on a hub, a newer build is due only for the waits the prepared release doesn't lift (AFK-4489)", () => {
  /**
   * Release A at afk1 prepared and evaluated as `hub` at the afk-deploy
   * commit pinning afk1, and a newer build B at afk2. `t` waits on afk1,
   * which A carries; a `t2`, where a test asks for one, on afk2, which only
   * B does.
   */
  async function prepared() {
    const w = await world();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    const afk1 = await w.land("afk", { "src/app.ts": "// the fix a todo waits on" });
    const a = await db.startReleaseBuild({ productId: w.product.id, sha: afk1, cellId: "cell" });
    await db.finishReleaseBuild(a.id, { state: "built" });
    const { sha: deployA } = await w.landDeploy({ "afk.commit": `${afk1}\n` });
    const delivery = await w.evaluated("hub", deployA);
    await db.prepareReleaseBuild(a.id, { deployCommit: deployA, deliveryId: delivery.id });
    const afk2 = await w.land("afk", { "src/app.ts": "// a later change" });
    await new Promise((r) => setTimeout(r, 5));
    const b = await db.startReleaseBuild({ productId: w.product.id, sha: afk2, cellId: "cell" });
    await db.finishReleaseBuild(b.id, { state: "built" });
    const t = await w.waiting("Check the fix on the hub", "hub", "afk", afk1);
    const due = async (itemsNow: Parameters<typeof prepareDue>[2]["itemsNow"] = noLines) =>
      prepareDue(w.product, await db.listReleaseBuilds(w.product.id, { limit: 20 }), { prepared: async () => false, woken: async () => false, itemsNow });
    return { w, a, b, t, afk2, delivery, due };
  }

  it("is due for nothing while the prepared release, its replay running, already lifts B's only waiter", async () => {
    const { due } = await prepared();
    expect(await due(lines(line("journeys-replayed", false)))).toBeNull();
    // A line a person or a clock lifts keeps it standing too: an acceptance, a soak.
    expect(await due(lines(line("journeys-accepted", false), line("soak", false)))).toBeNull();
  });

  it("is due for B where a todo waits on a commit only B carries, with that todo alone", async () => {
    const { w, b, t, afk2, due } = await prepared();
    const t2 = await w.waiting("Check the later change", "hub", "afk", afk2);
    const got = await due();
    expect(got).toMatchObject({ build: { id: b.id } });
    expect(got!.waiters.map((x) => x.ref)).toEqual([t2.ref]);
    expect(got!.waiters.some((x) => x.ref === t.ref)).toBe(false);
  });

  it("judges B as before where A holds a line only a new evaluation lifts, A is superseded, or nothing is prepared", async () => {
    const { a, b, t, delivery, due } = await prepared();
    // A failed replay.
    expect(await due(lines(line("journeys-replayed", false, true)))).toMatchObject({ build: { id: b.id }, waiters: [{ ref: t.ref }] });
    // A range whose review lapsed reads as no review, which only the next evaluation asks again.
    const lapsed = rangeLine(null, "3 commits");
    expect(lapsed.untilReevaluated).toBe(true);
    expect(await due(lines(line("range", lapsed.met, lapsed.untilReevaluated)))).toMatchObject({ build: { id: b.id } });
    // An override sets the line met, so A stands again.
    expect(await due(lines(line("journeys-replayed", true, true)))).toBeNull();
    await db.updateDelivery(delivery.id, { state: "superseded", finishedAt: new Date().toISOString() });
    expect(await due()).toMatchObject({ build: { id: b.id }, waiters: [{ ref: t.ref }] });
    await db.prepareReleaseBuild(a.id, { deployCommit: null, deliveryId: null });
    expect(await due()).toMatchObject({ build: { id: b.id }, waiters: [{ ref: t.ref }] });
  });

  it("refuses the ops manager's prepare while a card stands on a mate of the hub in its cluster, superseding and writing nothing (AFK-2419)", async () => {
    const { w, a, b, delivery } = await prepared();
    // `fence` installs into the hub's context, colima, and its evaluation waits on the user's card.
    const fence = await w.evaluated("fence", w.deploy0);
    await db.deferQuestion({
      productId: w.product.id,
      todoId: null,
      sessionId: fence.sessionId!,
      question: `Deliver ${fence.version.slice(0, 7)} to fence`,
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "afk", target: "fence", version: fence.version, changeSet: fence.changeText, what: "a change" } },
    });
    const deploy = bareRepoPath(w.product.slug, "deploy");
    const head = git(deploy, "rev-parse", "main");
    const { prepareRelease } = await import("./release-train");
    await expect(prepareRelease(b.id, { sessionId: "s-ops", job: "ops_manager" })).rejects.toThrow(
      new RegExp(`^an ops_manager session's evaluation of fence at [0-9a-f]{7} in colima, the cluster hub acts in, waits on the user's card, and anything applied to hub now would move the cluster under it \\(delivery ${fence.id}\\): prepare once it ends$`),
    );
    expect((await db.getReleaseBuild(a.id))!.deliveryId).toBe(delivery.id);
    expect((await db.getDelivery(delivery.id))!.state).toBe("evaluated");
    expect(git(deploy, "rev-parse", "main")).toBe(head);
    // Nothing was started, so a person's Prepare, which goes over the card as their evaluation does (gate.test.ts), isn't refused as one under way.
    expect(releasePrep().step).toBeNull();
  });

  it("is due for nothing while a delivery runs on the release target, and for B once it has ended", async () => {
    const { w, a, b, afk2, delivery, due } = await prepared();
    const t2 = await w.waiting("Check the later change", "hub", "afk", afk2);
    await db.updateDelivery(delivery.id, { state: "running" });
    expect(await due()).toBeNull();
    // And prepare_release refuses outright, before superseding anything.
    const { prepareRelease } = await import("./release-train");
    await expect(prepareRelease(b.id, { sessionId: "s-ops", job: "ops_manager" })).rejects.toThrow(new RegExp(`^a delivery to hub at [0-9a-f]{7} is running, asked by .* \\(delivery ${delivery.id}\\): prepare once it ends$`));
    expect((await db.getReleaseBuild(a.id))!.deliveryId).toBe(delivery.id);
    await db.updateDelivery(delivery.id, { state: "failed", finishedAt: new Date().toISOString() });
    expect(await due()).toMatchObject({ build: { id: b.id } });
    await db.updateDelivery(delivery.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect((await due())!.waiters.map((x) => x.ref)).toContain(t2.ref);
  });

  it("read_proposals names the prepared release, and lists for B only the todos it doesn't lift", async () => {
    const { w, a, b, t, afk2, delivery } = await prepared();
    const t2 = await w.waiting("Check the later change", "hub", "afk", afk2);
    const read = opsManagerTools(w.product.id, "s-ops").find((x) => x.name === "read_proposals")!;
    const { release } = JSON.parse((await read.run({} as never)) as string);
    expect(release).toMatchObject({
      buildId: b.id,
      prepared: false,
      waiting: [{ ref: t2.ref }],
      preparedRelease: { buildId: a.id, deliveryId: delivery.id, sha: a.sha, state: "evaluated", stands: true, unmet: null },
    });
    expect(release.waiting.some((x: { ref: string }) => x.ref === t.ref)).toBe(false);
  });

  /** 21 builds after B, the last of them built: A is 22 builds behind the newest, B 21. */
  async function bury(productId: string, sha: string) {
    let x = null as Awaited<ReturnType<typeof db.startReleaseBuild>> | null;
    for (let i = 0; i < 21; i++) {
      await new Promise((r) => setTimeout(r, 2));
      x = await db.startReleaseBuild({ productId, sha, cellId: "cell" });
      await db.finishReleaseBuild(x.id, { state: i === 20 ? "built" : "failed" });
    }
    return x!;
  }

  it("still reads A as prepared once more than 20 newer builds stand in front of it, in read_proposals and the sweep's prepare read (AFK-4358)", async () => {
    const { w, a, t, afk2, delivery } = await prepared();
    const c = await bury(w.product.id, afk2);
    expect((await db.listReleaseBuilds(w.product.id, { limit: 20 })).some((x) => x.id === a.id)).toBe(false);
    // The train reads each state's newest and the prepared one, wherever it sits (AFK-8983).
    const builds = await db.trainBuilds(w.product.id);
    expect(builds.at(-1)!.id).toBe(a.id);
    expect((await lastPrepared(builds))?.delivery.id).toBe(delivery.id);
    // B's only waiter is the one A lifts, so the sweep asks for no prepare.
    expect(await prepareDue(w.product, builds, { prepared: async () => false, woken: async () => false, itemsNow: noLines })).toBeNull();
    const read = opsManagerTools(w.product.id, "s-ops").find((x) => x.name === "read_proposals")!;
    const { release } = JSON.parse((await read.run({} as never)) as string);
    expect(release).toMatchObject({ buildId: c.id, waiting: [], preparedRelease: { buildId: a.id, deliveryId: delivery.id, state: "evaluated", stands: true } });
    expect(release.waiting.some((x: { ref: string }) => x.ref === t.ref)).toBe(false);
  });

  it("a prepare supersedes every release prepared before it, however far back (AFK-4358)", async () => {
    const { w, a, afk2, delivery } = await prepared();
    const c = await bury(w.product.id, afk2);
    const { supersedePrepared } = await import("./release-train");
    await supersedePrepared(c);
    expect((await db.getReleaseBuild(a.id))!.deliveryId).toBeNull();
    expect((await db.getDelivery(delivery.id))!.state).toBe("superseded");
  });
});

describe("on a hub, a wait on a target pinned at the release target's pin counts as a wait on the release (AFK-6069)", () => {
  it("is counted for a build past its commit until a standing prepared release or the release hub runs carries it, whatever main's pin says", async () => {
    const w = await world();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    // A target pinned at another file: no release moves it.
    await db.putDeliveryTarget(w.product.id, "elsewhere", { kind: "helm", repo: "deploy", script: "deploy/cell/install.sh elsewhere", context: "colima", credential: null, health: null, source: { repo: "afk", pin: "elsewhere.commit" } });
    const afk1 = await w.land("afk", { "src/app.ts": "// the fix a fence check waits on" });
    const t = await w.waiting("Check the fix on the fence", "fence", "afk", afk1);
    await w.waiting("Check the fix elsewhere", "elsewhere", "afk", afk1);
    const refs = async (sha: string) => (await releaseWaiters(w.product, "hub", sha)).map((x) => [x.ref, x.wait.target]);
    // A build before its commit doesn't carry it; one past it does.
    expect(await refs(w.afk0)).toEqual([]);
    expect(await refs(afk1)).toEqual([[t.ref, "fence"]]);
    const builds = async () => db.listReleaseBuilds(w.product.id, { limit: 20 });
    const a = await db.startReleaseBuild({ productId: w.product.id, sha: afk1, cellId: "cell" });
    await db.finishReleaseBuild(a.id, { state: "built" });
    expect(await prepareDue(w.product, await builds(), { prepared: async () => false, woken: async () => false, itemsNow: noLines })).toMatchObject({ build: { id: a.id }, waiters: [{ ref: t.ref, wait: { target: "fence" } }] });
    // A prepared at afk1 and standing, and a newer build B: A lifts the wait, so B is due for nothing.
    const { sha: deployA } = await w.landDeploy({ "afk.commit": `${afk1}\n` });
    const delivery = await w.evaluated("hub", deployA);
    await db.prepareReleaseBuild(a.id, { deployCommit: deployA, deliveryId: delivery.id });
    const afk2 = await w.land("afk", { "src/app.ts": "// a later change" });
    await new Promise((r) => setTimeout(r, 5));
    const b = await db.startReleaseBuild({ productId: w.product.id, sha: afk2, cellId: "cell" });
    await db.finishReleaseBuild(b.id, { state: "built" });
    const read = opsManagerTools(w.product.id, "s-ops").find((x) => x.name === "read_proposals")!;
    const waiting = async () => JSON.parse((await read.run({} as never)) as string).release.waiting;
    expect(await prepareDue(w.product, await builds(), { prepared: async () => false, woken: async () => false, itemsNow: noLines })).toBeNull();
    expect(await waiting()).toEqual([]);
    // Declined, A lifts nothing, though main's pin still names afk1: B is due for the wait, and read_proposals names its target.
    await db.updateDelivery(delivery.id, { state: "declined", finishedAt: new Date().toISOString() });
    expect(await prepareDue(w.product, await builds(), { prepared: async () => false, woken: async () => false, itemsNow: noLines })).toMatchObject({ build: { id: b.id }, waiters: [{ ref: t.ref }] });
    expect(await waiting()).toEqual([{ ref: t.ref, title: t.title, how: "waits", target: "fence" }]);
    // Once hub runs a release carrying afk1, only a delivery of fence's own is left.
    const installed = await w.evaluated("hub", deployA);
    await db.updateDelivery(installed.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect(await refs(afk2)).toEqual([]);
  });
});

describe("afk prepares a hub's newest signed build itself where both lines name afk (AFK-9441)", () => {
  const notRefused = async () => false;
  const SIGNED = { hub: { repository: "release/hub", digest: "sha256:1", tag: "t", signature: "sha256:s" } };
  const BOTH = new Map<string, unknown>([["hub", {}], ["stg-hub", {}]]);

  async function hub() {
    const w = await world();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    const helm = (script: string, rung: "staging" | "production"): HelmTargetSpec =>
      ({ kind: "helm", repo: "deploy", script, context: "colima", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" }, place: { installation: rung === "staging" ? "Acme's staging" : "Acme's hub", rung, group: "acme" } }) as HelmTargetSpec;
    await db.putDeliveryTarget(w.product.id, "stg-hub", helm("deploy/hub/install.sh stg-hub", "staging"));
    await db.putDeliveryTarget(w.product.id, "hub", helm("deploy/hub/install.sh hub", "production"));
    await db.putDeliveryChain(w.product.id, "hub", { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [{ gate: "journeys-replayed" }] }] }, "deploy", w.deploy0);
    const build = async (sha: string, images: Record<string, unknown> = SIGNED) => {
      await new Promise((r) => setTimeout(r, 5));
      const b = await db.startReleaseBuild({ productId: w.product.id, sha, cellId: "cell" });
      await db.finishReleaseBuild(b.id, { state: "built", images: images as never });
      return b;
    };
    /** afk's stamps and the wake's, as `ops_wakes` keeps them: each subject, when. */
    const stamps = new Map<string, string>();
    const woken = async (subject: string, since?: string) => stamps.has(subject) && (!since || stamps.get(subject)! >= since);
    const due = async (lines: ReadonlyMap<string, unknown> = BOTH) => await afkPrepareDue(w.product, await db.listReleaseBuilds(w.product.id, { limit: 20 }), lines, { woken, refused: notRefused });
    /** What afk's prepare stamps before it starts the release train's prepare (`platformPromoteWorld`'s `prepare`). */
    const tried = (d: NonNullable<Awaited<ReturnType<typeof due>>>) => {
      const at = new Date().toISOString();
      for (const s of [...(d.build ? [afkPrepareSubject(d.build.id)] : []), ...(d.handBack ? [afkPrepareSubject(d.handBack.build.id)] : []), ...(d.pastHold?.incidents.map(incidentSubject) ?? []), ...(d.superseding ?? []).map(afkSupersedeSubject)]) stamps.set(s, at);
    };
    const delivered = async (target: string, version: string) => {
      const d = await w.evaluated(target, version);
      await db.updateDelivery(d.id, { state: "delivered", confirmedAt: new Date().toISOString(), finishedAt: new Date().toISOString() });
      return d;
    };
    const landed = async (ref: string, sha: string) => {
      const l = await db.createLanding({ productId: w.product.id, repoName: "afk", sessionId: null, ref, branch: "fix", headSha: sha });
      await db.updateLanding(l.id, { state: "landed", landedSha: sha });
    };
    return { ...w, build, due, tried, stamps, delivered, landed };
  }

  it("prepares the newest signed build on a free staging, once, and only where both lines name afk", async () => {
    const w = await hub();
    const b = await w.build(w.afk0);
    expect(await w.due(new Map([["hub", {}]]))).toBeNull();
    expect(await w.due(new Map([["stg-hub", {}]]))).toBeNull();
    const d = await w.due();
    expect(d).toMatchObject({ build: { id: b.id }, release: "hub", staging: "stg-hub" });
    expect(d!.superseding).toBeUndefined();
    // Tried once: the stamp keeps the build from a second try.
    w.tried(d!);
    expect(await w.due()).toBeNull();
    // A newer signed build is the next one tried.
    const c = await w.build(w.afk0);
    expect(await w.due()).toMatchObject({ build: { id: c.id } });
  });

  it("never prepares an unsigned build or a dropped one, nor one staging or hub already carries", async () => {
    const w = await hub();
    const unsigned = await w.build(w.afk0, { hub: { repository: "release/hub", digest: "sha256:1", tag: "t" } });
    expect(await w.due()).toBeNull();
    expect(signedBuild((await db.getReleaseBuild(unsigned.id))!)).toBe(false);
    const signed = await w.build(w.afk0);
    expect(await w.due()).toMatchObject({ build: { id: signed.id } });
    await db.dropReleaseBuilds([signed.id]);
    expect(await w.due()).toBeNull();
    // A build hub already runs, the pin naming its sha, needs no prepare.
    const code = await w.land("afk", { "src/app.ts": "// changed" });
    const { sha: deploy } = await w.landDeploy({ "afk.commit": `${code}\n` });
    await w.delivered("hub", deploy);
    await w.build(code);
    expect(await w.due()).toBeNull();
  });

  it("skips a build whose range past what staging runs changes only docs/store", async () => {
    const w = await hub();
    process.env.AFK_HISTORY_PLATFORM = w.product.slug;
    try {
      const code = await w.land("afk", { "src/app.ts": "// changed" });
      const { sha: deploy } = await w.landDeploy({ "afk.commit": `${code}\n` });
      await w.delivered("stg-hub", deploy);
      await w.delivered("hub", deploy);
      const docs = await w.land("afk", { "docs/store/README.md": "# re-exported" });
      await w.build(docs);
      expect(await w.due()).toBeNull();
      const later = await w.land("afk", { "src/later.ts": "// later" });
      const b = await w.build(later);
      expect(await w.due()).toMatchObject({ build: { id: b.id } });
    } finally {
      delete process.env.AFK_HISTORY_PLATFORM;
    }
  });

  it("leaves a staging still soaking a candidate alone, and prepares the newest build once hub has taken it", async () => {
    const w = await hub();
    const b = await w.build(w.afk0);
    const { sha: deployB } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "stg-hub/values.yaml": "release: b" });
    await db.prepareReleaseBuild(b.id, { deployCommit: deployB, deliveryId: null });
    await w.delivered("stg-hub", deployB);
    // Staging runs B's commit: nothing to prepare for B, and a newer build waits.
    expect(await w.due()).toBeNull();
    const later = await w.land("afk", { "src/later.ts": "// later" });
    const c = await w.build(later);
    expect(await w.due()).toBeNull();
    await w.delivered("hub", deployB);
    expect(await w.due()).toMatchObject({ build: { id: c.id }, staging: "stg-hub" });
  });

  it("keeps a build a release hold keeps back, and lets an incident's fix past it once", { timeout: SPAWN_HEAVY_BOUND }, async () => {
    const w = await hub();
    const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
    await putReleaseHold(w.product.id, { until: { kind: "closes", ref: fix.ref }, why: "Every recording fails in its cell.", setAt: new Date().toISOString(), setBy: "s-ops" });
    await w.build(w.afk0);
    expect(await w.due()).toBeNull();
    const fixed = await w.land("afk", { "src/app.ts": "// fixed" });
    const inc = await db.createTodo(w.product.id, "The hub refuses every sign-in", { creator: "agent" });
    await db.setTodoIncident(null, inc.id, "The hub refuses every sign-in");
    await w.landed(inc.ref, fixed);
    const c = await w.build(fixed);
    const d = await w.due();
    expect(d).toMatchObject({ build: { id: c.id }, pastHold: { incidents: [{ ref: inc.ref, sha: fixed }] } });
    w.tried(d!);
    await w.build(await w.land("afk", { "src/later.ts": "// later" }));
    expect(await w.due()).toBeNull();
  });

  it("supersedes a candidate still soaking only for an incident's fix hub doesn't run yet, once per fix", { timeout: SPAWN_HEAVY_BOUND }, async () => {
    const w = await hub();
    const b = await w.build(w.afk0);
    const { sha: deployB } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "stg-hub/values.yaml": "release: b" });
    await db.prepareReleaseBuild(b.id, { deployCommit: deployB, deliveryId: null });
    await w.delivered("stg-hub", deployB);
    // A newer build with no fix in it waits for the soak.
    await w.build(await w.land("afk", { "src/later.ts": "// later" }));
    expect(await w.due()).toBeNull();
    // An incident's fix lands and builds: past the soaking candidate, which lacks it.
    const fixed = await w.land("afk", { "src/app.ts": "// fixed" });
    const inc = await db.createTodo(w.product.id, "The hub refuses every sign-in", { creator: "agent" });
    await db.setTodoIncident(null, inc.id, "The hub refuses every sign-in");
    await w.landed(inc.ref, fixed);
    const c = await w.build(fixed);
    const d = await w.due();
    expect(d).toMatchObject({ build: { id: c.id }, staging: "stg-hub", superseding: [{ ref: inc.ref, repoName: "afk", sha: fixed, by: "landed" }] });
    w.tried(d!);
    // Prepared and on staging: the next build carrying the same fix waits for that soak.
    const { sha: deployC } = await w.landDeploy({ "afk.commit": `${fixed}\n`, "stg-hub/values.yaml": "release: c" });
    await w.delivered("stg-hub", deployC);
    await w.build(await w.land("afk", { "src/more.ts": "// more" }));
    expect(await w.due()).toBeNull();
  });

  it("says afk stages the release it prepared, and wakes nobody for it", async () => {
    const w = await hub();
    const { sha: deploy } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "stg-hub/values.yaml": "release: b" });
    const d = await w.evaluated("hub", deploy, { job: "afk_promotion" });
    const [chains, targets] = await Promise.all([db.listDeliveryChains(w.product.id), db.listDeliveryTargets(w.product.id)]);
    const woken = async () => true;
    expect(await preparedStaging(w.product, { deliveryId: d.id, deployCommit: deploy, state: "evaluated", by: "afk" }, chains, targets, woken)).toEqual({ target: "stg-hub", commit: deploy, at: "waiting", byAfk: true });
    expect(await preparedStaging(w.product, { deliveryId: d.id, deployCommit: deploy, state: "evaluated", by: "ops_manager" }, chains, targets, woken)).toEqual({ target: "stg-hub", commit: deploy, at: "woken" });
  });

  it("hands a build adding a contracting store step to the ops manager until both places run its named step, and prepares the newest build before it", { timeout: SPAWN_HEAVY_BOUND }, async () => {
    const w = await hub();
    const STEPS = "src/lib/store/pg-migrations";
    const base = await w.land("afk", { [`${STEPS}/20261120000000_base.sql`]: "-- stops writing x\nSELECT 1;" });
    const a = await w.build(base);
    const { sha: runsOld } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "stg-hub/values.yaml": "release: 0" });
    await w.delivered("stg-hub", runsOld);
    await w.delivered("hub", runsOld);
    const drop = await w.land("afk", { [`${STEPS}/20261123000000_drop.sql`]: "-- contracts: 20261120000000 the release before writes no x\nALTER TABLE t DROP COLUMN x;" });
    const b = await w.build(drop);
    // Neither place runs the base step: B goes to the ops manager, and afk prepares A.
    const d = await w.due();
    expect(d).toMatchObject({ build: { id: a.id }, handBack: { build: { id: b.id }, step: `${STEPS}/20261123000000_drop.sql` } });
    w.tried(d!);
    const woken = async (subject: string) => w.stamps.has(subject);
    expect(await afkPrepareFailed((await db.getReleaseBuild(b.id))!, woken)).toBe(true);
    expect(await w.due()).toBeNull();
    // With nothing older to take, only the hand-back comes.
    const v = await hub();
    const vBase = await v.land("afk", { [`${STEPS}/20261120000000_base.sql`]: "SELECT 1;" });
    const { sha: vOld } = await v.landDeploy({ "afk.commit": `${v.afk0}\n`, "stg-hub/values.yaml": "release: 0" });
    await v.delivered("stg-hub", vOld);
    await v.delivered("hub", vOld);
    const vb = await v.build(await v.land("afk", { [`${STEPS}/20261123000000_drop.sql`]: "-- contracts: 20261120000000 why\nSELECT 1;" }));
    expect(await v.due()).toMatchObject({ build: null, handBack: { build: { id: vb.id } } });
    // Once both places run the named step, the build carrying the drop is afk's own.
    const { sha: runsBase } = await v.landDeploy({ "afk.commit": `${vBase}\n`, "stg-hub/values.yaml": "release: 1" });
    await v.delivered("stg-hub", runsBase);
    await v.delivered("hub", runsBase);
    const next = await v.due();
    expect(next).toMatchObject({ build: { id: vb.id } });
    expect(next!.handBack).toBeUndefined();
  });

  /**
   * AFK-10653: release A, at afk1, prepared by afk and evaluated as `hub` at
   * the afk-deploy commit pinning it, and afk's own evaluation of stg-hub
   * there held on a failed `range` line, whose review filed `fix`. The fix
   * lands as afk2 once A is built.
   */
  async function spent(opts: { job?: string; hubJob?: string; staged?: boolean; landing?: boolean; fix?: Record<string, string>; before?: (w: Awaited<ReturnType<typeof hub>>) => Promise<void> } = {}) {
    const w = await hub();
    await opts.before?.(w);
    const afk1 = await w.land("afk", { "src/app.ts": "// release A" });
    const a = await w.build(afk1);
    const { sha: deployA } = await w.landDeploy({ "afk.commit": `${afk1}\n`, "stg-hub/values.yaml": "release: a" });
    const hubEval = await w.evaluated("hub", deployA, { job: opts.hubJob ?? "afk_promotion" });
    await db.prepareReleaseBuild(a.id, { deployCommit: deployA, deliveryId: hubEval.id });
    /** afk's (or a session's) evaluation of stg-hub at the prepared commit, held on the failed range line. */
    const stage = async (job = opts.job ?? "afk_promotion") => {
      const d = await w.evaluated("stg-hub", deployA, { job });
      await db.setEvaluatedEvidence(d.id, [line("verified", true), { ...line("range", false, true), label: `range review: failed, filed as ${fix.ref}` }]);
      return d;
    };
    // As afk's prepare asks it: for the release target its evaluation is of (deliver.ts's askRangeReview).
    const review = await db.createRangeReview({ productId: w.product.id, chain: "hub", target: "hub", ranges: [{ repo: "deploy", from: w.deploy0, to: deployA, commits: 1 }], askedBy: null });
    const finding = { id: "F1", kind: "verification", severity: "major", rule: "Verification standard", where: "src/app.ts", why: "the release breaks sign-in", fix: "Fix it." } as const;
    expect(await db.endRangeReview(review.id, "failed", [finding], null)).toBe(true);
    const fix = await db.createTodo(w.product.id, "Sign-in breaks on the release", { creator: "agent" });
    await db.setRangeReviewFixes(review.id, [fix.ref]);
    const stg = opts.staged === false ? null : await stage();
    const afk2 = await w.land("afk", opts.fix ?? { "src/app.ts": "// sign-in fixed" });
    if (opts.landing !== false) await w.landed(fix.ref, afk2);
    const closeFix = async () => await db.setTodoState(BY_PLATFORM, fix.id, "closed", "done");
    const stagingDue = async () => await preparedStagingDue(w.product, await db.listReleaseBuilds(w.product.id, { limit: 20 }), async () => false);
    return { ...w, a, afk1, afk2, deployA, stg, stage, review, fix, closeFix, stagingDue };
  }

  it("prepares past afk's own staging evaluation a failed review spent, once every fix is done, only a build carrying them (AFK-10653)", async () => {
    const w = await spent();
    // afk's evaluation holds the prepare while the fix is open, a build carrying it or not.
    const c = await w.build(w.afk2);
    expect(await w.due()).toBeNull();
    await w.closeFix();
    expect(await w.due()).toMatchObject({ build: { id: c.id }, release: "hub", staging: "stg-hub" });
    // The staging arm still reads afk's evaluation as standing, so afk never evaluates stg-hub at the spent commit again.
    expect(await w.stagingDue()).toBeNull();
    // A newer build that doesn't carry the fix, built off an older afk, is no way past it.
    const v = await spent();
    await v.closeFix();
    await v.build(v.afk1);
    expect(await v.due()).toBeNull();
    const d = await v.build(v.afk2);
    expect(await v.due()).toMatchObject({ build: { id: d.id } });
  });

  it("goes past it with any newer build where the fix landed nothing on afk, and never where a session evaluated staging there (AFK-5658)", async () => {
    const w = await spent({ landing: false });
    await w.closeFix();
    const c = await w.build(w.afk1);
    expect(await w.due()).toMatchObject({ build: { id: c.id } });
    // A session's evaluation at the prepared commit holds afk's prepare, its review failed and its fixes done or not.
    const v = await spent({ job: "ops_manager" });
    await v.closeFix();
    await v.build(v.afk2);
    expect(await v.due()).toBeNull();
  });

  it("hands back the newest build carrying the fixes where it adds a contracting step, taking no older build without them", { timeout: SPAWN_HEAVY_BOUND }, async () => {
    const STEPS = "src/lib/store/pg-migrations";
    const w = await spent({
      // Both places run a release before the base step, so a fix adding a step that contracts on it goes to the ops manager.
      before: async (h) => {
        await h.land("afk", { [`${STEPS}/20261120000000_base.sql`]: "SELECT 1;" });
        const { sha: runsOld } = await h.landDeploy({ "afk.commit": `${h.afk0}\n`, "stg-hub/values.yaml": "release: 0" });
        await h.delivered("stg-hub", runsOld);
        await h.delivered("hub", runsOld);
      },
      fix: { [`${STEPS}/20261123000000_drop.sql`]: "-- contracts: 20261120000000 the release before writes no x\nSELECT 1;" },
    });
    await w.closeFix();
    const b = await w.build(w.afk2);
    // A, the build before it, adds no contracting step but lacks the fix: only the hand-back comes.
    expect(await w.due()).toMatchObject({ build: null, handBack: { build: { id: b.id } } });
  });

  it("keeps holding where another line only a new evaluation lifts is unmet, or a fix closed won't do (AFK-10653)", async () => {
    const w = await spent();
    await w.closeFix();
    await w.build(w.afk2);
    await db.setEvaluatedEvidence(w.stg!.id, [line("range", false, true), line("journeys-replayed", false, true)]);
    expect(await w.due()).toBeNull();
    const v = await spent();
    await db.setTodoState(BY_PLATFORM, v.fix.id, "closed", "wont_do");
    await v.build(v.afk2);
    expect(await v.due()).toBeNull();
  });

  /** The fix todo's Do parked on a delivery of `target` carrying `commit` (AFK-14162), as `wait_for` parks it. */
  const parkOn = async (w: Awaited<ReturnType<typeof spent>>, target: string, repo: string, commit: string) =>
    await db.setTodoWait(null, w.fix.id, { on: { kind: "delivery", target, repo, commit }, why: `waits on a ${target} release carrying ${commit.slice(0, 7)}` });

  it("prepares past it while the fix, with nothing of its own landed, waits open on a stg-hub release carrying a fix already on main (AFK-14162)", async () => {
    // afk2 landed under another todo before the review failed: the fix todo has nothing to land, and its Do parks on stg-hub.
    const w = await spent({ landing: false });
    await parkOn(w, "stg-hub", "afk", w.afk2);
    await w.build(w.afk1);
    expect(await w.due()).toBeNull();
    const c = await w.build(w.afk2);
    expect(await w.due()).toMatchObject({ build: { id: c.id }, release: "hub", staging: "stg-hub" });
    expect(await w.stagingDue()).toBeNull();
    // A wait on the release target itself reads the same.
    await parkOn(w, "hub", "afk", w.afk2);
    expect(await w.due()).toMatchObject({ build: { id: c.id } });
    // One on afk-deploy rides any prepare, so it bounds nothing.
    const v = await spent({ landing: false });
    await parkOn(v, "stg-hub", "deploy", v.deployA);
    const d = await v.build(v.afk1);
    expect(await v.due()).toMatchObject({ build: { id: d.id } });
  });

  it("bounds the build by an open fix's own landings beside its wait, and holds where the wait names no new commit on the chain (AFK-14162)", async () => {
    const w = await spent({ landing: false });
    const afk3 = await w.land("afk", { "src/rest.ts": "// the rest of the fix" });
    await w.landed(w.fix.ref, afk3);
    await parkOn(w, "stg-hub", "afk", w.afk2);
    await w.build(w.afk2);
    expect(await w.due()).toBeNull();
    const c = await w.build(afk3);
    expect(await w.due()).toMatchObject({ build: { id: c.id } });
    const v = await spent({ landing: false });
    await v.build(v.afk2);
    // No wait at all, as before.
    expect(await v.due()).toBeNull();
    // A wait off the release chain, or on its chain past the release target.
    await parkOn(v, "stg-cell-fence", "afk", v.afk2);
    expect(await v.due()).toBeNull();
    // The release target's chain runs on to a step past it, as Dev Squad's hub chain runs on to ghcr.
    await db.putDeliveryTarget(v.product.id, "ghcr", (await db.getDeliveryTarget(v.product.id, "hub"))!.spec);
    await db.putDeliveryChain(v.product.id, "hub", { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [] }, { target: "ghcr", gates: [] }] }, "deploy", v.deploy0);
    await parkOn(v, "ghcr", "afk", v.afk2);
    expect(await v.due()).toBeNull();
    // A wait on a commit the prepared build already carries, which the failed review read.
    await parkOn(v, "stg-hub", "afk", v.afk1);
    expect(await v.due()).toBeNull();
    // A commit afk's copy doesn't hold.
    await parkOn(v, "stg-hub", "afk", "0".repeat(40));
    expect(await v.due()).toBeNull();
  });

  it("reads afk's prepare held behind its spent staging evaluation once a newer signed build has stood the bound past the review (AFK-14162)", async () => {
    const w = await spent({ landing: false });
    const builds = async () => await db.listReleaseBuilds(w.product.id, { limit: 20 });
    const held = async (now: number) => await afkSpentHeld(w.product, await builds(), BOTH, now);
    // No build newer than the prepared one: nothing to take.
    expect(await held(Date.now() + 2 * SPENT_HELD_MS)).toBeNull();
    const first = await w.build(w.afk1);
    const newest = await w.build(w.afk2);
    // An unsigned build is none.
    await w.build(w.afk2, {});
    const firstEnd = (await builds()).find((b) => b.id === first.id)!.endedAt!;
    // The clock starts at the first newer build, which ended after the review.
    expect(await held(Date.parse(firstEnd) + SPENT_HELD_MS - 1)).toBeNull();
    expect(await held(Date.parse(firstEnd) + SPENT_HELD_MS)).toMatchObject({
      deliveryId: w.stg!.id,
      target: "stg-hub",
      release: "hub",
      commit: w.deployA,
      reviewId: w.review.id,
      fixTodos: [w.fix.ref],
      newest: { id: newest.id, sha: w.afk2 },
      since: firstEnd,
    });
    const later = Date.parse(firstEnd) + 2 * SPENT_HELD_MS;
    // Not where afk's lines leave the staging step out.
    expect(await afkSpentHeld(w.product, await builds(), new Map([["hub", {}]]), later)).toBeNull();
    // Nor while a release hold the role set keeps the newest build back.
    await putReleaseHold(w.product.id, { until: { kind: "closes", ref: w.fix.ref }, why: "Every recording fails in its cell.", setAt: new Date().toISOString(), setBy: "s-ops" });
    expect(await held(later)).toBeNull();
    // Nor once afk's own prepare goes past the evaluation.
    const v = await spent({ landing: false });
    await v.build(v.afk2);
    const vHeld = async () => await afkSpentHeld(v.product, await db.listReleaseBuilds(v.product.id, { limit: 20 }), BOTH, later);
    expect(await vHeld()).toMatchObject({ reviewId: v.review.id });
    await parkOn(v, "stg-hub", "afk", v.afk2);
    expect(await vHeld()).toBeNull();
    // Nor where a session evaluated staging there.
    const u = await spent({ job: "ops_manager" });
    await u.build(u.afk2);
    expect(await afkSpentHeld(u.product, await db.listReleaseBuilds(u.product.id, { limit: 20 }), BOTH, later)).toBeNull();
  });

  it("tells the role afk prepares past the review only where afk's own staging evaluation reads it spent, or will once afk stages its own release (AFK-10653)", async () => {
    const policy = (lines: string) => `\`\`\`ops-schedule\nsoak: 24h\nwindow: daily 00:00-00:00 UTC\nstg_health: https://stg.example/health\nexpiry_lead: 30d\nserves: none\n${lines}\`\`\``;
    const accept = async (productId: string, lines: string) => {
      const doc = await db.createDoc({ productId, roleJob: "ops_manager" }, "Ops policy", `${policy(lines)}\n`);
      await db.setDocAccepted(doc.id, true);
    };
    const w = await spent();
    await accept(w.product.id, "deliver: stg-hub by afk, ops_manager\ndeliver: hub by afk, ops_manager\n");
    await w.closeFix();
    expect(await afkPreparesPast(w.product, w.review)).toBe(true);
    expect(await afkPreparesPast(w.product, { ...w.review, id: "another-review" })).toBe(false);
    const v = await spent({ job: "ops_manager" });
    await accept(v.product.id, "deliver: stg-hub by afk, ops_manager\ndeliver: hub by afk, ops_manager\n");
    await v.closeFix();
    expect(await afkPreparesPast(v.product, v.review)).toBe(false);
    const u = await spent();
    await accept(u.product.id, "deliver: stg-hub by ops_manager\ndeliver: hub by afk, ops_manager\n");
    await u.closeFix();
    expect(await afkPreparesPast(u.product, u.review)).toBe(false);
    // A fix closed before its review failed tells before afk stages its own prepared release: afk's evaluation there reads the review spent next tick.
    const t = await spent({ staged: false });
    await accept(t.product.id, "deliver: stg-hub by afk, ops_manager\ndeliver: hub by afk, ops_manager\n");
    await t.closeFix();
    expect(await afkPreparesPast(t.product, t.review)).toBe(true);
    // One asked for the staging step reads the same; one of another chain doesn't.
    expect(await afkPreparesPast(t.product, { ...t.review, target: "stg-hub" })).toBe(true);
    expect(await afkPreparesPast(t.product, { ...t.review, chain: "cells" })).toBe(false);
    await t.stage();
    expect(await afkPreparesPast(t.product, t.review)).toBe(true);
    const b = await t.build(t.afk2);
    expect(await t.due()).toMatchObject({ build: { id: b.id } });
    // A release a session prepared, not staged yet, is the role's to carry on.
    const s2 = await spent({ staged: false, hubJob: "ops_manager" });
    await accept(s2.product.id, "deliver: stg-hub by afk, ops_manager\ndeliver: hub by afk, ops_manager\n");
    await s2.closeFix();
    expect(await afkPreparesPast(s2.product, s2.review)).toBe(false);
    const r = { target: "stg-hub", fixTodos: ["AFK-1"] };
    expect(rangeReviewFixedMessage(r, "afk a..b", true)).toContain("afk prepares the newest signed build carrying them");
    expect(rangeReviewFixedMessage(r, "afk a..b")).toContain("afk prepares nothing past this one, so prepare or evaluate a version carrying them");
  });

  it("reads only the reviews of the staging step's chain, whatever another chain's review to the commit says (AFK-10874)", async () => {
    const policy = "```ops-schedule\nsoak: 24h\nwindow: daily 00:00-00:00 UTC\nstg_health: https://stg.example/health\nexpiry_lead: 30d\nserves: none\ndeliver: stg-hub by afk, ops_manager\ndeliver: hub by afk, ops_manager\n```\n";
    /** The cluster-base bundle's review to the prepared commit, asked after the release's own, as a prepare whose pin move changes the bundle's inputs asks it. */
    const bundle = async (w: Awaited<ReturnType<typeof spent>>, state: "passed" | "failed") => {
      await new Promise((r) => setTimeout(r, 5));
      const r = await db.createRangeReview({ productId: w.product.id, chain: "hub-bundle", target: "stg-hub-bundle", ranges: [{ repo: "deploy", from: w.deploy0, to: w.deployA, commits: 1 }], askedBy: null });
      const finding = { id: "F1", kind: "verification", severity: "major", rule: "Verification standard", where: "deploy/cluster-base", why: "the bundle breaks", fix: "Fix it." } as const;
      expect(await db.endRangeReview(r.id, state, state === "failed" ? [finding] : [], null)).toBe(true);
      return r;
    };
    // A passed bundle review newer than the failed release Verify leaves the release Verify the one that spent afk's evaluation.
    const w = await spent();
    const doc = await db.createDoc({ productId: w.product.id, roleJob: "ops_manager" }, "Ops policy", policy);
    await db.setDocAccepted(doc.id, true);
    await bundle(w, "passed");
    await w.closeFix();
    const c = await w.build(w.afk2);
    expect(await w.due()).toMatchObject({ build: { id: c.id }, release: "hub", staging: "stg-hub" });
    expect(await afkPreparesPast(w.product, w.review)).toBe(true);
    // A newer failed bundle review whose fix is done spends nothing while the release Verify's own fix is open.
    const v = await spent();
    const b = await bundle(v, "failed");
    const bundleFix = await db.createTodo(v.product.id, "The bundle breaks", { creator: "agent" });
    await db.setRangeReviewFixes(b.id, [bundleFix.ref]);
    const afk3 = await v.land("afk", { "src/bundle.ts": "// bundle fixed" });
    await v.landed(bundleFix.ref, afk3);
    await db.setTodoState(BY_PLATFORM, bundleFix.id, "closed", "done");
    await v.build(afk3);
    expect(await v.due()).toBeNull();
  });

  it("reads afk's try failed where it is stamped and no delivery it named stands, and not while one does", async () => {
    const w = await hub();
    const b = await w.build(w.afk0);
    const woken = async (subject: string) => w.stamps.has(subject);
    expect(await afkPrepareFailed((await db.getReleaseBuild(b.id))!, woken)).toBe(false);
    w.tried((await w.due())!);
    expect(await afkPrepareFailed((await db.getReleaseBuild(b.id))!, woken)).toBe(true);
    const d = await w.evaluated("hub", w.deploy0, { job: "afk_promotion" });
    await db.prepareReleaseBuild(b.id, { deployCommit: w.deploy0, deliveryId: d.id });
    expect(await afkPrepareFailed((await db.getReleaseBuild(b.id))!, woken)).toBe(false);
    await db.updateDelivery(d.id, { state: "refused", finishedAt: new Date().toISOString() });
    expect(await afkPrepareFailed((await db.getReleaseBuild(b.id))!, woken)).toBe(true);
  });
});
