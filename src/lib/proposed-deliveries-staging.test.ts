/**
 * A chain with a staging step (AFK-5516) on real git: what a landing
 * proposes, the prepare wakes, and the Promotes a prepared hub release holds.
 * Split by subject from proposed-deliveries.test.ts (AFK-9052): the shared
 * world is in proposed-deliveries-testing.ts.
 */

import { BY_PLATFORM } from "./domain/todos";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { EvidenceItem } from "./domain/declared-tools";
import type { HelmTargetSpec, TerraformJobTargetSpec } from "./domain/releases";

vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-proposals-staging-"));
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

const db = { ...(await import("./store/bound/deferred-questions")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/ops")), ...(await import("./store/bound/products")), ...(await import("./store/bound/release-builds")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/chains")) };
const { startRepos, idle, world, noLines, lines, line } = await import("./proposed-deliveries-testing");
const { bareRepoPath } = await import("./git-remote");
const { confirmDue, EVALUATOR_GRACE_MS, lastPrepared, proposalsDue, releaseWaiters, waitersMetBy } = await import("./proposed-deliveries");
const { prepareDue, preparedStaging, preparedStagingDue } = await import("./proposed-deliveries-prepare");
const { dropReleaseHold, putReleaseHold, storedReleaseHold } = await import("./release-hold");
const { opsManagerTools } = await import("./tools/ops-manager");
const { climbing, climbsTo, HOLD_ENDS, promoteSince, promotionSubject, promotions, stagingHold, stagingStepFor, STALLED_AFTER_MS } = await import("./delivery/candidates");
const { heldAgainst } = await import("./delivery/gate");
const { releasePrep } = await import("./release-target");
const { promoteTask, stalledCandidateTask } = await import("./wakes");
const { buildRelease, carryingRelease } = await import("./cells/release");
const { docsOnlyPast } = await import("./delivery/verdicts");
const { carriesCommit } = await import("./place-carries");

beforeAll(startRepos);

afterEach(() => {
  delete process.env.AFK_RELEASE_TARGET;
});

/**
 * Where a chain has a staging step (AFK-5516): `stg-hub` on staging, then
 * `hub` on production, as afk's hub chain stands once AFK-5514 adds its
 * staging step. A landing proposes staging only while it is free, never the
 * step after it, and that step climbs only from what staging ran.
 */
describe("a chain with a staging step (AFK-5516)", () => {
  async function staged() {
    const w = await world();
    const helm = (script: string, rung: "staging" | "production"): HelmTargetSpec =>
      ({ kind: "helm", repo: "deploy", script, context: "colima", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" }, place: { installation: rung === "staging" ? "Acme's staging" : "Acme's hub", rung, group: "acme" } }) as HelmTargetSpec;
    await db.putDeliveryTarget(w.product.id, "stg-hub", helm("deploy/hub/install.sh stg-hub", "staging"));
    await db.putDeliveryTarget(w.product.id, "hub", helm("deploy/hub/install.sh hub", "production"));
    await db.putDeliveryChain(w.product.id, "hub", { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [{ gate: "journeys-replayed" }] }] }, "deploy", w.deploy0);
    /** `target` delivered at `version`, finished `at`. */
    const delivered = async (target: string, version: string, at = new Date().toISOString()) => {
      const d = await w.evaluated(target, version);
      await db.updateDelivery(d.id, { state: "delivered", confirmedAt: at, finishedAt: at });
      return d;
    };
    return { ...w, delivered };
  }
  const notRefused = async () => false;
  const refused = async () => true;

  it("proposes the staging target and never the step after it, and holds staging's proposal while it holds a candidate", async () => {
    const w = await staged();
    const first = await w.landDeploy({ "stg-hub/values.yaml": "c: 1", "hub/values.yaml": "b: 2" });
    expect(first.proposed).toEqual(["stg-hub"]);
    // Nothing delivered there yet: free, and the wake says so.
    expect((await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).map((p) => [p.target, p.staging])).toEqual([["stg-hub", true]]);
    await w.delivered("stg-hub", first.sha);
    const second = await w.landDeploy({ "stg-hub/values.yaml": "c: 2" });
    expect(second.proposed).toEqual(["stg-hub"]);
    // The landing while staging holds its candidate proposes nothing due there.
    expect(await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).toEqual([]);
    expect((await db.listDeliveryProposals(w.product.id)).find((p) => p.target === "stg-hub")).toMatchObject({ commit: second.sha, wokenAt: null });
    // Free once its rounds refused the candidate, or once the step after it took it.
    expect((await proposalsDue(w.product, undefined, { now: Date.now(), refused })).map((p) => p.commit)).toEqual([second.sha]);
    await w.delivered("hub", first.sha);
    expect((await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).map((p) => p.commit)).toEqual([second.sha]);
  });

  it("leaves a pin move over the hub's script directory to the train, on staging and the hub alike (AFK-6527)", async () => {
    const w = await staged();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    // Both read by their images, as afk-deploy's declare them, so a pin move isn't passed over as a chart's alone.
    for (const name of ["stg-hub", "hub"]) {
      const t = (await db.getDeliveryTarget(w.product.id, name))!;
      await db.putDeliveryTarget(w.product.id, name, { ...t.spec, images: { repo: "afk", from: { hub: `${name}/values.yaml#image.tag` } } } as never);
    }
    // a1894c1's kind: a probe beside install.sh that install.sh never runs.
    const afk1 = await w.land("afk", { "deploy/hub/backup-reach.sh": "#!/bin/sh", "deploy/hub/backup-reach/probe.py": "# probe" });
    expect((await w.landDeploy({ "afk.commit": `${afk1}\n` })).proposed).toEqual([]);
  });

  it("promotes the step after staging from what staging ran, once its gates are met, and tells a candidate held a day", async () => {
    const w = await staged();
    const { sha } = await w.landDeploy({ "stg-hub/values.yaml": "c: 1" });
    const none = async () => ({ evidence: [] as EvidenceItem[] });
    expect(await promotions(w.product, none)).toEqual({ due: [], stalled: [], held: [] });
    const at = new Date().toISOString();
    await w.delivered("stg-hub", sha, at);
    expect(await promotions(w.product, none)).toEqual({ due: [{ chain: "hub", target: "hub", from: "stg-hub", version: sha, since: at, unmet: [], evaluated: null, deliveredBy: null, rearmedAt: null }], stalled: [], held: [] });
    // A line only an evaluation starts doesn't hold it; one that holds does, and a day on it is told.
    const asked: { target: string; version: string }[] = [];
    const holding = async (_p: unknown, step: { target: string; version: string }) => (asked.push(step), { evidence: [line("range", false, true), line("journeys-replayed: round 1 running", false)] });
    expect((await promotions(w.product, holding)).due).toEqual([]);
    expect(asked).toEqual([{ target: "hub", version: sha }]);
    expect((await promotions(w.product, holding, Date.now() + STALLED_AFTER_MS)).stalled).toMatchObject([{ target: "hub", version: sha, unmet: ["journeys-replayed: round 1 running"] }]);
    expect((await promotions(w.product, async () => ({ evidence: [line("range", false, true)] }))).due).toHaveLength(1);
    // Another asker's evaluation at that version: that asker carries it. Delivered: nothing is left.
    const evaluated = await w.evaluated("hub", sha, { job: "do" });
    expect(await promotions(w.product, none)).toEqual({ due: [], stalled: [], held: [] });
    await db.updateDelivery(evaluated.id, { state: "delivered", confirmedAt: at, finishedAt: at });
    expect(await promotions(w.product, none)).toEqual({ due: [], stalled: [], held: [] });
  });

  it("leaves afk's own evaluation of a climb to afk, empty or not, and tells it stalled, naming it, once it has stood a day unconfirmed (AFK-9950)", async () => {
    const w = await staged();
    const { sha } = await w.landDeploy({ "stg-hub/values.yaml": "c: 1" });
    const none = async () => ({ evidence: [] as EvidenceItem[] });
    await w.delivered("stg-hub", sha);
    // afk's evaluation, empty since an apply before it went through: a climb, which afk confirms, so never due.
    const afk = await w.evaluated("hub", sha, { job: "afk_promotion", empty: true });
    expect(await climbsTo(w.product, afk)).toBe(true);
    expect(await climbing(w.product, afk)).toBe(false);
    expect(await promotions(w.product, none)).toEqual({ due: [], stalled: [], held: [] });
    // Left a day, it reads stalled with `evaluated` set to it, and still never due.
    const later = await promotions(w.product, none, Date.now() + STALLED_AFTER_MS);
    expect(later.due).toEqual([]);
    expect(later.stalled).toMatchObject([{ target: "hub", version: sha, evaluated: afk.id, unmet: [`afk's evaluation ${afk.id.slice(0, 8)} has stood unconfirmed since ${afk.createdAt.slice(0, 16).replace("T", " ")} UTC`] }]);
    expect(stalledCandidateTask({ productName: "Acme", stalled: later.stalled })).toContain(`afk's evaluation ${afk.id.slice(0, 8)} has stood unconfirmed`);
    // Held for a person, the confirm wake carries it, so it is never told stalled.
    await db.updateDelivery(afk.id, { judgement: "afk's promotion waits on a person: x" });
    expect(await promotions(w.product, none, Date.now() + STALLED_AFTER_MS)).toEqual({ due: [], stalled: [], held: [] });
    // Once hub runs the version, nothing is a climb.
    await db.updateDelivery(afk.id, { state: "delivered", confirmedAt: new Date().toISOString(), finishedAt: new Date().toISOString() });
    expect(await climbsTo(w.product, afk)).toBe(false);
  });

  it("tells the ops manager when to set a target hold and how to lift it (AFK-9442)", () => {
    const tools = opsManagerTools("p", "s-ops");
    const words = (name: string) => tools.find((x) => x.name === name)!.description;
    expect(words("hold_releases")).toContain("With `targets`, on any product, it is a target hold instead (AFK-9442), beside the hold on new releases and never replacing it");
    expect(words("hold_releases")).toContain("Use it where a step must wait on something no gate reads");
    expect(words("lift_release_hold")).toContain("With `targets`, lift target holds instead (AFK-9442): the ones on the targets it names, or `true` for every one standing");
    expect(words("hold_releases")).toContain("each target keeps one hold, with its own `until` and `why` (AFK-9048)");
    expect(words("hold_releases")).toContain("when the hold lifts, by its event or by hand, the Promote for that step wakes you once more");
  });

  it("holds a promotion under the ops manager's target hold, beside the hold on new releases, until it lifts (AFK-9442)", async () => {
    const w = await staged();
    const { sha } = await w.landDeploy({ "stg-hub/values.yaml": "c: 1" });
    const none = async () => ({ evidence: [] as EvidenceItem[] });
    await w.delivered("stg-hub", sha);
    const tools = opsManagerTools(w.product.id, "s-ops");
    const tool = (name: string) => tools.find((x) => x.name === name)!;
    const grow = await db.createTodo(w.product.id, "Grow afk-pg's claims", { creator: "agent" });
    const set = JSON.parse((await tool("hold_releases").run({ until: "closes", ref: grow.ref, why: "afk-pg's claims grow before the next hub delivery", targets: ["hub"] } as never)) as string);
    expect(set).toMatchObject({ hold: { until: `${grow.ref} closes`, why: "afk-pg's claims grow before the next hub delivery.", targets: ["hub"] }, replaced: [] });
    // The hold on new releases is another row, untouched.
    expect(await storedReleaseHold(w.product.id)).toBeNull();
    expect(await promotions(w.product, none)).toMatchObject({ due: [], held: [{ target: "hub", version: sha, heldBy: `the ops manager holds hub until ${grow.ref} closes: afk-pg's claims grow before the next hub delivery.` }] });
    expect(JSON.parse((await tool("read_proposals").run({} as never)) as string).targetHolds).toMatchObject([{ targets: ["hub"] }]);
    await expect(tool("hold_releases").run({ until: "closes", ref: grow.ref, why: "x.", targets: ["nowhere"] } as never)).rejects.toThrow(/no delivery target nowhere/);
    // Lifted by its event, the promotion is due again; lifting it by hand then lifts nothing more, and nothing stands.
    await db.setTodoState(null, grow.id, "closed", "done");
    expect((await promotions(w.product, none)).due).toMatchObject([{ target: "hub", version: sha }]);
    expect(JSON.parse((await tool("lift_release_hold").run({ targets: true } as never)) as string).lifted).toEqual([]);
    expect(JSON.parse((await tool("read_proposals").run({} as never)) as string).targetHolds).toEqual([]);
  });

  it("names the session whose confirming call delivered the step before as the due step's deliverer, and none for a person's press (AFK-9220)", async () => {
    const w = await staged();
    const { sha } = await w.landDeploy({ "stg-hub/values.yaml": "c: 1" });
    const none = async () => ({ evidence: [] as EvidenceItem[] });
    const ran = await w.delivered("stg-hub", sha);
    // A person's press confirms with no session: nobody to wait on.
    expect((await promotions(w.product, none)).due).toMatchObject([{ target: "hub", version: sha, deliveredBy: null }]);
    await db.updateDelivery(ran.id, { confirmedBy: "s-ops" });
    expect((await promotions(w.product, none)).due).toMatchObject([{ target: "hub", version: sha, deliveredBy: "s-ops" }]);
  });

  it("passes over a version the user declined on the next step's card", async () => {
    const w = await staged();
    const { sha } = await w.landDeploy({ "stg-hub/values.yaml": "c: 1" });
    await w.delivered("stg-hub", sha);
    const d = await w.evaluated("hub", sha);
    await db.updateDelivery(d.id, { state: "declined", finishedAt: new Date().toISOString() });
    expect(await promotions(w.product, async () => ({ evidence: [] }))).toEqual({ due: [], stalled: [], held: [] });
  });

  it("passes over a step that runs past staging's candidate, and reads staging free once it does (AFK-6590)", async () => {
    const w = await staged();
    const first = await w.landDeploy({ "stg-hub/values.yaml": "c: 1" });
    await w.delivered("stg-hub", first.sha);
    const second = await w.landDeploy({ "hub/values.yaml": "b: 2" });
    const none = async () => ({ evidence: [] as EvidenceItem[] });
    const step = stagingStepFor(await db.listDeliveryChains(w.product.id), await db.listDeliveryTargets(w.product.id), "stg-hub")!;
    expect(await stagingHold(w.product, step, notRefused)).toMatchObject({ free: false });
    // hub runs a commit descended from the candidate, delivered before its chain held staging: nothing to climb to, and nothing told.
    await w.delivered("hub", second.sha);
    expect(await promotions(w.product, none)).toEqual({ due: [], stalled: [], held: [] });
    const holding = async () => ({ evidence: [line("journeys-replayed: round 1 running", false)] });
    expect(await promotions(w.product, holding, Date.now() + STALLED_AFTER_MS)).toEqual({ due: [], stalled: [], held: [] });
    // hub has taken the candidate, so staging is free for the next one.
    expect(await stagingHold(w.product, step, notRefused)).toMatchObject({ free: true, why: `hub has taken ${first.sha.slice(0, 7)}, the candidate stg-hub held` });
    // An evaluation of hub at the candidate is no climb, so the confirming wake carries it.
    expect(await climbing(w.product, { target: "hub", version: first.sha, job: "ops_manager" })).toBe(false);
    // Where hub runs an older commit, the candidate climbs as before.
    await w.delivered("hub", w.deploy0);
    expect((await promotions(w.product, none)).due).toMatchObject([{ target: "hub", version: first.sha }]);
    expect(await climbing(w.product, { target: "hub", version: first.sha, job: "ops_manager" })).toBe(true);
    expect(await stagingHold(w.product, step, notRefused)).toMatchObject({ free: false });
  });

  it("frees staging once its own release proof of the candidate failed, as a refusing round does, and holds it while the proof couldn't run (AFK-10322)", async () => {
    const w = await staged();
    const first = await w.landDeploy({ "stg-hub/values.yaml": "c: 1" });
    await w.delivered("stg-hub", first.sha);
    const second = await w.landDeploy({ "stg-hub/values.yaml": "c: 2" });
    const step = stagingStepFor(await db.listDeliveryChains(w.product.id), await db.listDeliveryTargets(w.product.id), "stg-hub")!;
    const soak = await import("./store/bound/soak-events");
    const run = async (round: number, proof: { state: "passed" | "failed" | "running" | "unrun"; todo: string | null; cause: "spent" | "cap" | null } | null) => {
      const e = (await soak.claimSoakEvent({ productId: w.product.id, target: "stg-hub", version: first.sha, kind: "load", round }))!;
      await soak.endSoakEvent(e.id, { state: "passed", load: 1, proof });
    };
    // Couldn't run, for the day's count or the key's cap: staging holds the candidate, and the landing's proposal waits.
    await run(1, { state: "unrun", todo: null, cause: "spent" });
    expect(await stagingHold(w.product, step, notRefused)).toMatchObject({ free: false });
    expect(await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).toEqual([]);
    // Failed, read by the newest run that reported a proof past one that printed none: free, saying why, and the newer commit is due.
    await run(2, { state: "failed", todo: "PRF-7", cause: null });
    await run(3, null);
    expect(await stagingHold(w.product, step, notRefused)).toMatchObject({ free: true, why: `stg-hub's release proof of ${first.sha.slice(0, 7)} failed (PRF-7)` });
    expect((await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).map((p) => p.commit)).toEqual([second.sha]);
  });

  it("on a hub, orders the newest built release onto staging whenever it is free, waiting todo or not, once per build", async () => {
    const w = await staged();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    const b = await db.startReleaseBuild({ productId: w.product.id, sha: w.afk0, cellId: "cell" });
    await db.finishReleaseBuild(b.id, { state: "built" });
    const builds = async () => db.listReleaseBuilds(w.product.id, { limit: 20 });
    // No todo waits on it, and it is due all the same, naming staging.
    expect(await prepareDue(w.product, await builds(), { prepared: async () => false, woken: async () => false, itemsNow: noLines, refused: notRefused })).toMatchObject({ build: { id: b.id }, waiters: [], staging: "stg-hub" });
    expect(await prepareDue(w.product, await builds(), { prepared: async () => false, woken: async (id) => id === b.id, itemsNow: noLines, refused: notRefused })).toBeNull();
    // Prepared and on staging: nothing more to order.
    const { sha: deployB } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "stg-hub/values.yaml": "release: b", "hub/values.yaml": "release: b" });
    await db.prepareReleaseBuild(b.id, { deployCommit: deployB, deliveryId: null });
    await w.delivered("stg-hub", deployB);
    expect(await prepareDue(w.product, await builds(), { prepared: async () => true, woken: async () => false, itemsNow: noLines, refused: notRefused })).toBeNull();
    // A newer build waits while staging holds B, and is due once hub has taken B.
    await new Promise((r) => setTimeout(r, 5));
    const c = await db.startReleaseBuild({ productId: w.product.id, sha: w.afk0, cellId: "cell" });
    await db.finishReleaseBuild(c.id, { state: "built" });
    expect(await prepareDue(w.product, await builds(), { prepared: async () => false, woken: async () => false, itemsNow: noLines, refused: notRefused })).toBeNull();
    await w.delivered("hub", deployB);
    expect(await prepareDue(w.product, await builds(), { prepared: async () => false, woken: async () => false, itemsNow: noLines, refused: notRefused })).toMatchObject({ build: { id: c.id }, staging: "stg-hub" });
    // The release commit's landing proposes neither step: the train orders staging, and hub climbs from it.
    expect((await w.landDeploy({ "afk.commit": `${w.afk0}\n# again\n` })).proposed).toEqual([]);
  });

  it("on a hub, raises no new staging candidate for a commit that changes only docs/store/, whose waits the build before it meets (AFK-6172)", async () => {
    const w = await staged();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    // afk's own repo, as the platform product's: a docs/store/-only commit is carried past (`docsCarried`).
    process.env.AFK_HISTORY_PLATFORM = w.product.slug;
    try {
      const repo = w.product.repos.find((r) => r.name === "afk")!;
      const code = await w.land("afk", { "src/app.ts": "// app, changed" });
      const b = await db.startReleaseBuild({ productId: w.product.id, sha: code, cellId: "cell" });
      await db.finishReleaseBuild(b.id, { state: "built" });
      const builds = async () => db.listReleaseBuilds(w.product.id, { limit: 20 });
      const woken = async (id: string) => id === b.id;
      // The build is due once, and woken for.
      expect(await prepareDue(w.product, await builds(), { prepared: async () => false, woken: async () => false, itemsNow: noLines, refused: notRefused })).toMatchObject({ build: { id: b.id }, staging: "stg-hub" });
      expect(await prepareDue(w.product, await builds(), { prepared: async () => false, woken, itemsNow: noLines, refused: notRefused })).toBeNull();
      // The lander's export of the store lands, and the train builds nothing for it: the woken build carries it.
      const docs = await w.land("afk", { "docs/store/README.md": "# the store, re-exported" });
      const bare = bareRepoPath(w.product.slug, "afk");
      const carrier = (p: typeof w.product, r: typeof repo, sha: string) =>
        carryingRelease(p, r, sha, { builds: (id) => db.listReleaseBuilds(id, { limit: 20 }), cellOf: async () => "cell", docsOnly: (base, c) => docsOnlyPast(bare, base, c) });
      const cellBuild = async () => {
        throw new Error("a docs/store/-only commit is built");
      };
      expect(await buildRelease(w.product, repo, docs, { buildInCellImages: cellBuild, cellOf: async () => "cell", carrier })).toMatchObject({ id: b.id });
      expect(await db.releaseBuildOf(w.product.id, docs)).toBeNull();
      // So no new candidate is raised, and no Candidate for staging wake falls due.
      expect(await prepareDue(w.product, await builds(), { prepared: async () => false, woken, itemsNow: noLines, refused: notRefused })).toBeNull();
      // A wait at the docs-only commit reads the build that carries it: Prepare's and Releases' waiters, a delivery wait on hub, and an install.
      const t = await w.waiting("Waits on the export", "hub", "afk", docs);
      expect((await releaseWaiters(w.product, "hub", code)).map((x) => x.todoId)).toEqual([t.id]);
      const { sha: deployB } = await w.landDeploy({ "afk.commit": `${code}\n` });
      expect((await waitersMetBy(w.product, (await db.getDeliveryTarget(w.product.id, "hub"))!, deployB)).map((x) => x.todoId)).toEqual([t.id]);
      expect(await carriesCommit(code, docs, [bare], { docs: true })).toBe(true);
      expect(await carriesCommit(code, docs, [bare])).toBe(false);
      // A code commit past it is built, and carries nothing back: the release before it doesn't meet a wait on it.
      const later = await w.land("afk", { "src/app.ts": "// app, changed again", "docs/store/README.md": "# again" });
      expect(await carrier(w.product, repo, later)).toBeNull();
      const t2 = await w.waiting("Waits on code", "hub", "afk", later);
      expect((await releaseWaiters(w.product, "hub", code)).map((x) => x.todoId)).not.toContain(t2.id);
      expect(await carriesCommit(code, later, [bare], { docs: true })).toBe(false);
      // Off afk's own product, a docs/store/ commit is carried by nothing but its descendants.
      process.env.AFK_HISTORY_PLATFORM = "afk";
      expect((await releaseWaiters(w.product, "hub", code)).map((x) => x.todoId)).toEqual([]);
    } finally {
      delete process.env.AFK_HISTORY_PLATFORM;
    }
  });

  it("on a hub, promotes hub at the prepared commit staging ran, confirming the prepare's own evaluation, and tells it held a day", async () => {
    const w = await staged();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    const b = await db.startReleaseBuild({ productId: w.product.id, sha: w.afk0, cellId: "cell" });
    await db.finishReleaseBuild(b.id, { state: "built" });
    const builds = async () => db.listReleaseBuilds(w.product.id, { limit: 20 });
    expect(await prepareDue(w.product, await builds(), { prepared: async () => false, woken: async () => false, itemsNow: noLines, refused: notRefused })).toMatchObject({ build: { id: b.id }, staging: "stg-hub" });
    // What prepare_release leaves: afk-deploy naming the release, and the hub evaluated from it as the ops manager's.
    const { sha: deploy } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "stg-hub/values.yaml": "release: b", "hub/values.yaml": "release: b" });
    const prepared = await w.evaluated("hub", deploy);
    await db.prepareReleaseBuild(b.id, { deployCommit: deploy, deliveryId: prepared.id });
    // Not yet on staging: hub has nothing to climb from.
    expect(await promotions(w.product, noLines)).toEqual({ due: [], stalled: [], held: [] });
    const at = new Date().toISOString();
    await w.delivered("stg-hub", deploy, at);
    // Its gates met: the Promote names hub at that commit, with the evaluation to confirm, and the confirming wake leaves it to that.
    const met = await promotions(w.product, noLines);
    expect(met).toEqual({ due: [{ chain: "hub", target: "hub", from: "stg-hub", version: deploy, since: at, unmet: [], evaluated: prepared.id, deliveredBy: null, rearmedAt: null }], stalled: [], held: [] });
    expect(promoteTask({ productName: w.product.name, promotions: met.due })).toContain(`hub at ${deploy.slice(0, 12)}, which stg-hub runs`);
    // A step left for a reason the role waits on goes on a target hold, which wakes it once at its lift (AFK-9048).
    expect(promoteTask({ productName: w.product.name, promotions: met.due })).toContain("leave it with hold_releases and `targets`, naming what lifts it, rather than writing that down");
    expect(promoteTask({ productName: w.product.name, promotions: met.due })).toContain("you are woken for it once more when the hold lifts");
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: async () => null, woken: async () => false })).toEqual([]);
    // A line the prepare's evaluation started and that still holds: not due, and told once it has held a day.
    const holding = lines(line("range", false, true));
    expect((await promotions(w.product, holding)).due).toEqual([]);
    const held = await promotions(w.product, holding, Date.now() + STALLED_AFTER_MS);
    expect(held.stalled).toMatchObject([{ target: "hub", version: deploy, unmet: ["range"], evaluated: prepared.id }]);
    expect(stalledCandidateTask({ productName: w.product.name, stalled: held.stalled })).toContain(`${deploy.slice(0, 12)} has waited on stg-hub`);
    // An evaluation of the hub at another version is no climb: the confirming wake still carries it.
    const other = await w.evaluated("hub", w.deploy0);
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: async () => null, woken: async () => false })).map((d) => d.id)).toEqual([other.id]);
  });

  it("on a hub, a person's Prepare is due staging at the prepared commit once per prepared delivery, soak or not, until staging runs it (AFK-6850)", async () => {
    const w = await staged();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    // Staging soaks an older candidate hub hasn't taken.
    await w.delivered("stg-hub", w.deploy0);
    const b = await db.startReleaseBuild({ productId: w.product.id, sha: w.afk0, cellId: "cell" });
    await db.finishReleaseBuild(b.id, { state: "built" });
    const builds = async () => db.listReleaseBuilds(w.product.id, { limit: 20 });
    const unwoken = async () => false;
    const [chains, targets] = await Promise.all([db.listDeliveryChains(w.product.id), db.listDeliveryTargets(w.product.id)]);
    /** Where staging has got to, as the route reads it from the prepared release Releases holds. */
    const said = async (woken: (id: string) => Promise<boolean> = unwoken) => {
      const p = await lastPrepared(await builds());
      return p && preparedStaging(w.product, { deliveryId: p.delivery.id, deployCommit: p.build.deployCommit, state: p.delivery.state, by: p.delivery.job === "ops_manager" ? "ops_manager" : null }, chains, targets, woken);
    };
    // Nothing prepared yet: nothing due, and nothing to say.
    expect(await preparedStagingDue(w.product, await builds(), unwoken)).toBeNull();
    expect(await said()).toBeNull();
    // A person's Prepare: afk-deploy names the release, and the hub is evaluated from it as nobody's session.
    const { sha: deploy } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "stg-hub/values.yaml": "release: b", "hub/values.yaml": "release: b" });
    const hub = await db.recordEvaluation({ productId: w.product.id, target: "hub", version: deploy, changes: [{ adapter: "helm", what: "release", where: "hub", from: "a", to: "b" } as never], changeText: "~ release", pins: {}, sessionId: null, job: null });
    await db.prepareReleaseBuild(b.id, { deployCommit: deploy, deliveryId: hub.id });
    expect(await preparedStagingDue(w.product, await builds(), unwoken)).toMatchObject({ build: { id: b.id }, deliveryId: hub.id, commit: deploy, targets: ["stg-hub"] });
    expect(await said()).toEqual({ target: "stg-hub", commit: deploy, at: "waiting" });
    // Once woken for that delivery, never again, and the pop-out says so.
    const woken = async (id: string) => id === hub.id;
    expect(await preparedStagingDue(w.product, await builds(), woken)).toBeNull();
    expect(await said(woken)).toMatchObject({ at: "woken" });
    // The ops manager evaluates staging at the prepared commit: that holds the wake, and the pop-out reads evaluating.
    const stg = await w.evaluated("stg-hub", deploy);
    expect(await preparedStagingDue(w.product, await builds(), unwoken)).toBeNull();
    expect(await said()).toMatchObject({ at: "evaluating" });
    await db.updateDelivery(stg.id, { state: "running", confirmedAt: new Date().toISOString() });
    expect(await preparedStagingDue(w.product, await builds(), unwoken)).toBeNull();
    expect(await said()).toMatchObject({ at: "delivering" });
    // Every way a delivery ends short of delivered is said by name, never as another.
    for (const state of ["failed", "refused", "declined", "interrupted"] as const) {
      await db.updateDelivery(stg.id, { state, finishedAt: new Date().toISOString() });
      expect(await said(woken)).toMatchObject({ at: state });
    }
    // A superseded evaluation says nothing: the prepared delivery's wake speaks.
    await db.updateDelivery(stg.id, { state: "superseded" });
    expect(await said(woken)).toMatchObject({ at: "woken" });
    // Staging has run the prepared commit: nothing is due.
    await w.delivered("stg-hub", deploy);
    expect(await preparedStagingDue(w.product, await builds(), unwoken)).toBeNull();
    expect(await said()).toEqual({ target: "stg-hub", commit: deploy, at: "delivered" });
    // Once the hub delivery is no longer evaluated, nothing.
    await db.updateDelivery(hub.id, { state: "superseded" });
    expect(await preparedStagingDue(w.product, await builds(), unwoken)).toBeNull();
    expect(await said()).toBeNull();
  });

  it("keeps the prepare wake as today where the release target's chain has no staging step", async () => {
    const w = await world();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    const b = await db.startReleaseBuild({ productId: w.product.id, sha: w.afk0, cellId: "cell" });
    await db.finishReleaseBuild(b.id, { state: "built" });
    // No todo waits on it, so nothing is due, as before AFK-5516.
    expect(await prepareDue(w.product, await db.listReleaseBuilds(w.product.id, { limit: 20 }), { prepared: async () => false, woken: async () => false, itemsNow: noLines, refused: notRefused })).toBeNull();
    await w.waiting("Check the hub", "hub", "afk", w.afk0);
    expect(await prepareDue(w.product, await db.listReleaseBuilds(w.product.id, { limit: 20 }), { prepared: async () => false, woken: async () => false, itemsNow: noLines, refused: notRefused })).toMatchObject({ build: { id: b.id }, staging: null });
  });
});

/**
 * The prepare wakes wait on the ops manager session that has the release in
 * hand (AFK-5658): no wake for any build while a prepare runs, and on the
 * staging arm none while the session that prepared it, or delivered its
 * staging step, is mid-turn inside its grace, or a hold at the prepared
 * commit stands on staging.
 */
describe("the prepare wakes wait on the session that has the release in hand (AFK-5658)", () => {
  const notRefused = async () => false;
  const unwoken = async () => false;
  const unprepared = async () => false;
  /** The ops manager's session `s-ops`, the asker of every evaluation `world` records, mid-turn. */
  const busy = (id: string) => id === "s-ops";
  const idle = () => false;

  async function staged(opts: { staging?: boolean } = { staging: true }) {
    const w = await world();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    if (opts.staging) {
      const helm = (script: string, rung: "staging" | "production"): HelmTargetSpec =>
        ({ kind: "helm", repo: "deploy", script, context: "colima", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" }, place: { installation: rung === "staging" ? "Acme's staging" : "Acme's hub", rung, group: "acme" } }) as HelmTargetSpec;
      await db.putDeliveryTarget(w.product.id, "stg-hub", helm("deploy/hub/install.sh stg-hub", "staging"));
      await db.putDeliveryTarget(w.product.id, "hub", helm("deploy/hub/install.sh hub", "production"));
      await db.putDeliveryChain(w.product.id, "hub", { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [{ gate: "journeys-replayed" }] }] }, "deploy", w.deploy0);
    }
    const build = async (sha: string) => {
      await new Promise((r) => setTimeout(r, 5));
      const b = await db.startReleaseBuild({ productId: w.product.id, sha, cellId: "cell" });
      await db.finishReleaseBuild(b.id, { state: "built" });
      return b;
    };
    const builds = async () => db.listReleaseBuilds(w.product.id, { limit: 20 });
    const due = async (midTurn: (id: string) => boolean = idle, now = Date.now()) => await prepareDue(w.product, await builds(), { prepared: unprepared, woken: unwoken, itemsNow: noLines, refused: notRefused, now, midTurn });
    const stagingDue = async (midTurn: (id: string) => boolean = idle, now = Date.now()) => await preparedStagingDue(w.product, await builds(), unwoken, midTurn, now);
    /** What prepare_release leaves for `b`: afk-deploy naming it, and hub evaluated from it as the ops manager's. */
    const prepared = async (b: { id: string }, tag: string) => {
      const { sha: deploy } = await w.landDeploy({ "afk.commit": `${w.afk0}\n# ${tag}\n`, "stg-hub/values.yaml": `release: ${tag}`, "hub/values.yaml": `release: ${tag}` });
      const hub = await w.evaluated("hub", deploy);
      await db.prepareReleaseBuild(b.id, { deployCommit: deploy, deliveryId: hub.id });
      return { deploy, hub: (await db.getDelivery(hub.id))! };
    };
    return { ...w, build, builds, due, stagingDue, prepared };
  }

  it("tells of no build while a prepare runs, on either arm, and of the build once it ends", async () => {
    const w = await staged();
    const b = await w.build(w.afk0);
    expect(await w.due()).toMatchObject({ build: { id: b.id }, staging: "stg-hub" });
    // This process's step: nothing, for this build or any.
    releasePrep().step = "landing afk-deploy";
    try {
      expect(await w.due()).toBeNull();
    } finally {
      releasePrep().step = null;
    }
    // The prepare's own landing on afk-deploy holds it; another todo's landing there doesn't.
    const other = await db.createLanding({ productId: w.product.id, repoName: "deploy", sessionId: "s-do", ref: "T-1", branch: "fix", headSha: "0".repeat(40) });
    expect(await w.due()).toMatchObject({ build: { id: b.id } });
    const release = await db.createLanding({ productId: w.product.id, repoName: "deploy", sessionId: null, ref: "release", branch: "release", headSha: "0".repeat(40) });
    expect(await w.due()).toBeNull();
    await db.updateLanding(release.id, { state: "landed" });
    await db.updateLanding(other.id, { state: "landed" });
    expect(await w.due()).toMatchObject({ build: { id: b.id } });

    // With no staging step, a build todos wait on: the same.
    const plain = await staged({ staging: false });
    const c = await plain.build(plain.afk0);
    await plain.waiting("Check the hub", "hub", "afk", plain.afk0);
    expect(await plain.due()).toMatchObject({ build: { id: c.id }, staging: null });
    const prep = await db.createLanding({ productId: plain.product.id, repoName: "deploy", sessionId: null, ref: "release", branch: "release", headSha: "0".repeat(40) });
    expect(await plain.due()).toBeNull();
    await db.updateLanding(prep.id, { state: "running" });
    expect(await plain.due()).toBeNull();
    await db.updateLanding(prep.id, { state: "landed" });
    expect(await plain.due()).toMatchObject({ build: { id: c.id } });
  });

  it("holds both staging wakes, for a newer build too, while the preparer is mid-turn inside its grace, and then while staging holds the prepared commit", async () => {
    const w = await staged();
    const b = await w.build(w.afk0);
    const { deploy, hub } = await w.prepared(b, "b");
    // AFK-8715: a newer build finishes 6 s after the prepare's hub evaluation.
    const c = await w.build(w.afk0);
    const evaluatedAt = Date.parse(hub.createdAt);
    expect(await w.due(busy)).toBeNull();
    expect(await w.stagingDue(busy)).toBeNull();
    // An idle preparer hears its wake at its turn end, so the wakes go.
    expect(await w.due(idle)).toMatchObject({ build: { id: c.id }, staging: "stg-hub" });
    expect(await w.stagingDue(idle)).toMatchObject({ deliveryId: hub.id, commit: deploy, targets: ["stg-hub"] });
    // A preparer that stops short of staging: the wakes go once the grace is out.
    const out = evaluatedAt + EVALUATOR_GRACE_MS;
    expect(await w.due(busy, out)).toMatchObject({ build: { id: c.id } });
    expect(await w.stagingDue(busy, out)).toMatchObject({ deliveryId: hub.id });
    // The preparer evaluates staging at the prepared commit: that evaluation holds both, idle and past the grace.
    const stg = await w.evaluated("stg-hub", deploy);
    expect(await w.due(idle, out)).toBeNull();
    expect(await w.stagingDue(idle, out)).toBeNull();
    // Running holds them too.
    await db.updateDelivery(stg.id, { state: "running", confirmedAt: new Date().toISOString() });
    expect(await w.due(idle, out)).toBeNull();
    expect(await w.stagingDue(idle, out)).toBeNull();
    // An evaluation of staging at another commit is no hold on the prepared one.
    await db.updateDelivery(stg.id, { state: "superseded" });
    await w.evaluated("stg-hub", w.deploy0);
    expect(await w.stagingDue(idle, out)).toMatchObject({ deliveryId: hub.id });
  });

  it("holds both staging wakes for a grace after a staging delivery at the prepared commit fails, while its session is mid-turn", async () => {
    const w = await staged();
    const b = await w.build(w.afk0);
    const { deploy, hub } = await w.prepared(b, "b");
    const stg = await w.evaluated("stg-hub", deploy);
    const failedAt = Date.parse(hub.createdAt) + EVALUATOR_GRACE_MS;
    await db.updateDelivery(stg.id, { state: "failed", confirmedAt: new Date(failedAt - 60_000).toISOString(), finishedAt: new Date(failedAt).toISOString() });
    const c = await w.build(w.afk0);
    // AFK-8518: the session that delivered it reads the failure, mid-turn.
    expect(await w.due(busy, failedAt + 60_000)).toBeNull();
    expect(await w.stagingDue(busy, failedAt + 60_000)).toBeNull();
    expect(await w.due(idle, failedAt + 60_000)).toMatchObject({ build: { id: c.id } });
    expect(await w.stagingDue(idle, failedAt + 60_000)).toMatchObject({ deliveryId: hub.id, targets: ["stg-hub"] });
    expect(await w.stagingDue(busy, failedAt + EVALUATOR_GRACE_MS)).toMatchObject({ deliveryId: hub.id });
  });

  it("keeps the staging wake back once the grace is out where a hold set after the failure keeps the prepared build back, and not for a hold set before it", async () => {
    const w = await staged();
    const b = await w.build(w.afk0);
    const { deploy, hub } = await w.prepared(b, "b");
    const stg = await w.evaluated("stg-hub", deploy);
    const failedAt = Date.now() - EVALUATOR_GRACE_MS - 60_000;
    await db.updateDelivery(stg.id, { state: "failed", finishedAt: new Date(failedAt).toISOString() });
    const fix = await db.createTodo(w.product.id, "Zot on staging never reads Ready", { creator: "agent" });
    // A hold set before the failure, keeping newer builds back behind this prepare (AFK-5870): the wake goes.
    await putReleaseHold(w.product.id, { until: { kind: "closes", ref: fix.ref }, why: "Newer builds wait behind this prepare.", setAt: new Date(failedAt - 60_000).toISOString(), setBy: "s-ops" });
    expect(await w.stagingDue(busy)).toMatchObject({ deliveryId: hub.id, commit: deploy });
    // AFK-8518: the session that read the failure holds releases inside the grace, and once the grace is out no wake asks for staging again.
    await putReleaseHold(w.product.id, { until: { kind: "lands", ref: fix.ref }, why: "Zot on staging never reads Ready.", setAt: new Date(failedAt + 170_000).toISOString(), setBy: "s-ops" });
    expect(await w.stagingDue(busy)).toBeNull();
    expect(await w.stagingDue(idle)).toBeNull();
    // Lifted, the wake goes.
    await dropReleaseHold(w.product.id);
    expect(await w.stagingDue(idle)).toMatchObject({ deliveryId: hub.id });
  });
});

/**
 * A landing that changes only a step after staging (AFK-7071): the cells'
 * fences as afk-deploy's chain stands, `stg-cell-fence` on staging, then
 * `devsquad-cell-fence` and `globex-cell-fence` on production. The
 * landing proposes staging at its commit, staging takes it, empty where its
 * own inputs didn't change, and the next step's Promote falls due.
 */
describe("a landing that changes only a step after staging proposes staging (AFK-7071)", () => {
  async function fences() {
    const w = await world();
    const helm = (cell: string, rung: "staging" | "production"): HelmTargetSpec =>
      ({ kind: "helm", repo: "deploy", script: `deploy/cell/install.sh ${cell}`, context: "colima", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" }, place: { installation: `Acme's ${cell} cell`, rung, group: "acme" } }) as HelmTargetSpec;
    await db.putDeliveryTarget(w.product.id, "stg-cell-fence", helm("stg", "staging"));
    await db.putDeliveryTarget(w.product.id, "devsquad-cell-fence", helm("devsquad", "production"));
    await db.putDeliveryTarget(w.product.id, "globex-cell-fence", helm("globex", "production"));
    await db.putDeliveryChain(w.product.id, "cell-fences", { artefact: "cell-fence", steps: [{ target: "stg-cell-fence", gates: [] }, { target: "devsquad-cell-fence", gates: [] }, { target: "globex-cell-fence", gates: [] }] }, "deploy", w.deploy0);
    const delivered = async (target: string, version: string, at = new Date().toISOString()) => {
      const d = await w.evaluated(target, version);
      await db.updateDelivery(d.id, { state: "delivered", confirmedAt: at, finishedAt: at });
      return d;
    };
    return { ...w, delivered };
  }
  const notRefused = async () => false;
  const proposalFor = async (w: { product: { id: string } }, target: string) => (await db.listDeliveryProposals(w.product.id)).find((p) => p.target === target);

  it("proposes stg-cell-fence at a commit that changes only cells/devsquad, and the Promote for devsquad-cell-fence is due once staging runs it (the 66d5ecd case)", async () => {
    const w = await fences();
    const { sha, proposed } = await w.landDeploy({ "cells/devsquad/values.yaml": "pool:\n  next: 2" });
    // `fence` is the world's own target outside any chain, on the same cell's values.
    expect(proposed).toEqual(["fence", "stg-cell-fence"]);
    expect(await proposalFor(w, "stg-cell-fence")).toMatchObject({ commit: sha, wokenAt: null });
    expect(await proposalFor(w, "devsquad-cell-fence")).toBeUndefined();
    expect((await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).filter((p) => p.staging).map((p) => [p.target, p.commit])).toEqual([["stg-cell-fence", sha]]);
    expect(await promotions(w.product, noLines)).toEqual({ due: [], stalled: [], held: [] });
    const at = new Date().toISOString();
    await w.delivered("stg-cell-fence", sha, at);
    expect(await promotions(w.product, noLines)).toEqual({ due: [{ chain: "cell-fences", target: "devsquad-cell-fence", from: "stg-cell-fence", version: sha, since: at, unmet: [], evaluated: null, deliveredBy: null, rearmedAt: null }], stalled: [], held: [] });
  });

  it("proposes staging once for a landing that changes two later steps, or staging's own files and a later step's", async () => {
    const w = await fences();
    expect((await w.landDeploy({ "cells/devsquad/values.yaml": "a: 2", "cells/globex/values.yaml": "a: 2" })).proposed).toEqual(["fence", "stg-cell-fence"]);
    expect((await w.landDeploy({ "cells/stg/values.yaml": "a: 2", "cells/globex/values.yaml": "a: 3" })).proposed).toEqual(["stg-cell-fence"]);
    expect((await db.listDeliveryProposals(w.product.id)).filter((p) => p.target === "stg-cell-fence")).toHaveLength(1);
  });

  it("wakes to confirm an empty evaluation on staging that the step after it hasn't taken, and not once it has", async () => {
    const w = await fences();
    const { sha } = await w.landDeploy({ "cells/devsquad/values.yaml": "a: 2" });
    const empty = await w.evaluated("stg-cell-fence", sha, { empty: true });
    // Nobody waits on it, and it is due all the same: its confirm lets devsquad-cell-fence climb.
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: async () => null, woken: async () => false })).map((d) => d.id)).toEqual([empty.id]);
    expect(await confirmDue(w.product, { underWay: idle, evidenceNow: async () => "range: review running", woken: async () => false })).toEqual([]);
    // An empty evaluation on a production step is due only for a waiter, as before.
    const prd = await w.evaluated("globex-cell-fence", sha, { empty: true });
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: async () => null, woken: async () => false })).map((d) => d.id)).not.toContain(prd.id);
    // devsquad-cell-fence already runs it: nothing to climb to, so nothing to confirm.
    await w.delivered("devsquad-cell-fence", sha);
    expect((await confirmDue(w.product, { underWay: idle, evidenceNow: async () => null, woken: async () => false })).map((d) => d.id)).not.toContain(empty.id);
  });

  it("on a hub, a change to the hub's own files proposes stg-hub, due only while a todo waits on hub or stg-hub", async () => {
    async function hubOnly() {
      const w = await world();
      process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
      const helm = (script: string, rung: "staging" | "production"): HelmTargetSpec =>
        ({ kind: "helm", repo: "deploy", script, context: "colima", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" }, place: { installation: rung === "staging" ? "Acme's staging" : "Acme's hub", rung, group: "acme" } }) as HelmTargetSpec;
      await db.putDeliveryTarget(w.product.id, "stg-hub", helm("deploy/hub/install.sh stg-hub", "staging"));
      await db.putDeliveryTarget(w.product.id, "hub", helm("deploy/hub/install.sh hub", "production"));
      await db.putDeliveryChain(w.product.id, "hub", { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [] }] }, "deploy", w.deploy0);
      const landed = await w.landDeploy({ "hub/values.yaml": "b: 2" });
      const due = async () => (await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).map((p) => [p.target, p.commit]);
      return { ...w, ...landed, due };
    }
    const quiet = await hubOnly();
    expect(quiet.proposed).toEqual(["stg-hub"]);
    // Nobody waits: the hub's own files ride the next release (AFK-4445); and a wait on hub for a commit of afk is the prepare wake's.
    expect(await quiet.due()).toEqual([]);
    await quiet.waiting("Check the hub's app", "hub", "afk", quiet.afk0);
    expect(await quiet.due()).toEqual([]);
    const onHub = await hubOnly();
    await onHub.waiting("Check the hub's values", "hub", "deploy", onHub.sha);
    expect(await onHub.due()).toEqual([["stg-hub", onHub.sha]]);
    const onStg = await hubOnly();
    await onStg.waiting("Check staging's values", "stg-hub", "deploy", onStg.sha);
    expect(await onStg.due()).toEqual([["stg-hub", onStg.sha]]);
  });
});

/**
 * A hub release prepared for Install now holds what must wait for its
 * press (AFK-5746): every cell fence, the cluster-base bundle at the
 * prepared commit, and the release target at any other commit (AFK-8034).
 * Each is held, never due or stalled, so neither a Promote nor a Candidate
 * held wake goes out for it, and is due once the press has delivered the
 * release.
 */
describe("a prepared hub release holds the Promotes that wait for its press (AFK-5746)", () => {
  async function onHub() {
    const w = await world();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    const helm = (script: string, rung: "staging" | "production"): HelmTargetSpec =>
      ({ kind: "helm", repo: "deploy", script, context: "colima", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" }, place: { installation: rung === "staging" ? "Acme's staging" : "Acme's hub", rung, group: "acme" } }) as HelmTargetSpec;
    const put = (name: string, script: string, rung: "staging" | "production") => db.putDeliveryTarget(w.product.id, name, helm(script, rung));
    await put("stg-hub", "deploy/hub/install.sh stg-hub", "staging");
    await put("hub", "deploy/hub/install.sh hub", "production");
    await put("stg-hub-bundle", "deploy/cluster-base/install.sh stg-hub", "staging");
    await put("hub-bundle", "deploy/cluster-base/install.sh hub", "production");
    await put("stg-cell-fence", "deploy/cell/install.sh stg", "staging");
    await put("devsquad-cell-fence", "deploy/cell/install.sh devsquad", "production");
    const chain = (name: string, steps: string[]) => db.putDeliveryChain(w.product.id, name, { artefact: name, steps: steps.map((target) => ({ target, gates: [] })) }, "deploy", w.deploy0);
    await chain("hub", ["stg-hub", "hub"]);
    await chain("hub-bundle", ["stg-hub-bundle", "hub-bundle"]);
    await chain("cell-fences", ["stg-cell-fence", "devsquad-cell-fence"]);
    const delivered = async (target: string, version: string, at = new Date().toISOString()) => {
      const d = await w.evaluated(target, version);
      await db.updateDelivery(d.id, { state: "delivered", confirmedAt: at, finishedAt: at });
      return d;
    };
    /** What Prepare leaves: a built release, and the hub evaluated at `tip` from it. */
    const prepare = async (tip: string) => {
      const b = await db.startReleaseBuild({ productId: w.product.id, sha: w.afk0, cellId: "cell" });
      await db.finishReleaseBuild(b.id, { state: "built" });
      const d = await w.evaluated("hub", tip);
      await db.prepareReleaseBuild(b.id, { deployCommit: tip, deliveryId: d.id });
      return d;
    };
    return { ...w, delivered, prepare };
  }
  const climbs = (r: { due: { target: string }[]; stalled: { target: string }[]; held: { target: string }[] }) => ({ due: r.due.map((p) => p.target).sort(), stalled: r.stalled.map((p) => p.target).sort(), held: r.held.map((p) => p.target).sort() });
  afterEach(() => {
    releasePrep().step = null;
  });

  it("holds hub-bundle at the prepared tip and devsquad-cell-fence while the release waits on its press, never stalled, and both are due once it has delivered", async () => {
    const w = await onHub();
    const { sha: tip } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "hub/values.yaml": "release: b" });
    const long = new Date(Date.now() - 2 * STALLED_AFTER_MS).toISOString();
    await w.delivered("stg-hub-bundle", tip, long);
    await w.delivered("stg-cell-fence", tip, long);
    // Nothing prepared: both climb.
    expect(climbs(await promotions(w.product, noLines))).toEqual({ due: ["devsquad-cell-fence", "hub-bundle"], stalled: [], held: [] });
    // Prepared for Install now at the same tip: both held, by that release, and not stalled however long they wait.
    const prepared = await w.prepare(tip);
    const waiting = await promotions(w.product, noLines, Date.now() + STALLED_AFTER_MS);
    expect(climbs(waiting)).toEqual({ due: [], stalled: [], held: ["devsquad-cell-fence", "hub-bundle"] });
    expect(waiting.held[0].heldBy).toBe(`afk ${w.afk0.slice(0, 7)}'s release, prepared for Install now at ${tip.slice(0, 7)} (delivery ${prepared.id.slice(0, 8)}), waits on its press`);
    // A gate of the step's own still reads in `unmet`, and the release holds it all the same.
    expect(climbs(await promotions(w.product, lines(line("soak", false)), Date.now() + STALLED_AFTER_MS))).toEqual({ due: [], stalled: [], held: ["devsquad-cell-fence", "hub-bundle"] });
    expect(waiting.held.every((p) => p.unmet.length === 0)).toBe(true);
    // Installing: still held.
    await db.updateDelivery(prepared.id, { state: "running", confirmedAt: new Date().toISOString() });
    expect((await promotions(w.product, noLines)).held.map((p) => p.heldBy)).toEqual([`afk ${w.afk0.slice(0, 7)}'s release, prepared for Install now at ${tip.slice(0, 7)} (delivery ${prepared.id.slice(0, 8)}), is installing`, expect.stringContaining("is installing")]);
    // Delivered by the press: both due again, so the Promote wake goes.
    await db.updateDelivery(prepared.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect(climbs(await promotions(w.product, noLines))).toEqual({ due: ["devsquad-cell-fence", "hub-bundle"], stalled: [], held: [] });
  });

  it("lets hub-bundle at another commit climb, and holds the fences while a preparation still runs, before its evaluation", async () => {
    const w = await onHub();
    const { sha: older } = await w.landDeploy({ "hub/hub.env": "A=1" });
    await w.delivered("stg-hub-bundle", older);
    await w.delivered("stg-cell-fence", older);
    // The preparation is writing afk-deploy: no tip yet, so only the fence waits.
    releasePrep().step = "landing afk-deploy";
    const preparing = await promotions(w.product, noLines);
    expect(climbs(preparing)).toEqual({ due: ["hub-bundle"], stalled: [], held: ["devsquad-cell-fence"] });
    expect(preparing.held[0].heldBy).toBe("a hub release is being prepared for Install now: landing afk-deploy");
    // Evaluated at a newer tip: the bundle at the older commit still climbs, and the fence waits.
    releasePrep().step = null;
    const { sha: tip } = await w.landDeploy({ "hub/values.yaml": "release: c" });
    const prepared = await w.prepare(tip);
    expect(climbs(await promotions(w.product, noLines))).toEqual({ due: ["hub-bundle"], stalled: [], held: ["devsquad-cell-fence"] });
    // Superseded by nothing newer: the fence climbs.
    await db.updateDelivery(prepared.id, { state: "superseded" });
    expect(climbs(await promotions(w.product, noLines))).toEqual({ due: ["devsquad-cell-fence", "hub-bundle"], stalled: [], held: [] });
  });

  it("holds hub at the version staging ran while a person's Prepare waits at a later commit, so no Promote supersedes it (AFK-8034)", async () => {
    const w = await onHub();
    const { sha: a } = await w.landDeploy({ "hub/values.yaml": "release: a" });
    await w.delivered("stg-hub", a);
    // Staging ran A and hub's gates at A read met, as overrides leave them: hub climbs to A.
    expect(climbs(await promotions(w.product, noLines))).toEqual({ due: ["hub"], stalled: [], held: [] });
    // A person's Prepare evaluates hub at B, a later commit, as nobody's session.
    const { sha: b } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "hub/values.yaml": "release: b" });
    const build = await db.startReleaseBuild({ productId: w.product.id, sha: w.afk0, cellId: "cell" });
    await db.finishReleaseBuild(build.id, { state: "built" });
    const prepared = await db.recordEvaluation({ productId: w.product.id, target: "hub", version: b, changes: [{ adapter: "helm", what: "release", where: "hub", from: "a", to: "b" } as never], changeText: "~ release", pins: {}, sessionId: null, job: null });
    await db.prepareReleaseBuild(build.id, { deployCommit: b, deliveryId: prepared.id });
    // hub at A is held by that release, never due nor stalled, however long A has waited.
    const waiting = await promotions(w.product, noLines, Date.now() + STALLED_AFTER_MS);
    expect(climbs(waiting)).toEqual({ due: [], stalled: [], held: ["hub"] });
    expect(waiting.held[0]).toMatchObject({ target: "hub", version: a, heldBy: expect.stringContaining(`at ${b.slice(0, 7)} (delivery ${prepared.id.slice(0, 8)}), waits on its press`) });
    // Installing: passed over, as any running delivery to hub is.
    await db.updateDelivery(prepared.id, { state: "running", confirmedAt: new Date().toISOString() });
    expect(climbs(await promotions(w.product, noLines))).toEqual({ due: [], stalled: [], held: [] });
    // Superseded, nothing stands prepared: hub at A climbs as before.
    await db.updateDelivery(prepared.id, { state: "superseded" });
    expect(climbs(await promotions(w.product, noLines))).toEqual({ due: ["hub"], stalled: [], held: [] });
    // While a preparation still runs, before it is evaluated, hub at A waits too.
    releasePrep().step = "landing afk-deploy";
    expect(climbs(await promotions(w.product, noLines))).toEqual({ due: [], stalled: [], held: ["hub"] });
  });

  it("wakes a devsquad-cell-fence Promote spent before the prepare once more after the press, and not again at the next tick (AFK-7776)", async () => {
    const w = await onHub();
    const { sha: tip } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "hub/values.yaml": "release: d" });
    const MIN = 60_000;
    const at = (ago: number) => new Date(Date.now() - ago).toISOString();
    await w.delivered("stg-cell-fence", tip, at(60 * MIN));
    // The sweep's own reading of a due fence: woken for it since `promoteSince`, as dueWakeFor asks.
    const fence = async () => (await promotions(w.product, noLines)).due.find((p) => p.target === "devsquad-cell-fence");
    const woken = async () => {
      const p = (await fence())!;
      return await db.opsWokenFor(w.product.id, "promote", promotionSubject(p), promoteSince(p, null));
    };
    expect(await woken()).toBe(false);
    await db.recordOpsWake(w.product.id, "promote", promotionSubject((await fence())!), at(50 * MIN));
    // Never held: once per subject.
    expect(await woken()).toBe(true);
    // Left undelivered, then held by a release prepared at the tip: no Promote while it waits.
    const prepared = await w.prepare(tip);
    expect(climbs(await promotions(w.product, noLines)).held).toContain("devsquad-cell-fence");
    // The press delivers it: due again, re-armed from the press, so the wake goes once more.
    const pressed = at(10 * MIN);
    await db.updateDelivery(prepared.id, { state: "delivered", confirmedAt: at(20 * MIN), finishedAt: pressed });
    expect(await fence()).toMatchObject({ rearmedAt: pressed });
    expect(await woken()).toBe(false);
    await db.recordOpsWake(w.product.id, "promote", promotionSubject((await fence())!), at(5 * MIN));
    // The next tick: that wake counts.
    expect(await woken()).toBe(true);
  });

  it("holds a hub-infra Promote while a Delivery item on hub stands in its cluster, and re-arms it once that delivery ends (AFK-7776)", async () => {
    const w = await onHub();
    const infra = (directory: string, rung: "staging" | "production"): TerraformJobTargetSpec =>
      ({ kind: "terraform-job", repo: "deploy", directory, context: "colima", cluster: rung === "production" ? "colima" : "stg", namespace: "afk-terraform", credential: null, health: null, place: { installation: rung === "staging" ? "Acme's staging" : "Acme's hub", rung, group: "acme" } }) as TerraformJobTargetSpec;
    await db.putDeliveryTarget(w.product.id, "stg-hub-infra", infra("staging/terraform", "staging"));
    await db.putDeliveryTarget(w.product.id, "hub-infra", infra("terraform", "production"));
    await db.putDeliveryChain(w.product.id, "hub-infra", { artefact: "hub-infra", steps: [{ target: "stg-hub-infra", gates: [] }, { target: "hub-infra", gates: [] }] }, "deploy", w.deploy0);
    const { sha } = await w.landDeploy({ "terraform/main.tf": "# changed", "hub/values.yaml": "release: e" });
    await w.delivered("stg-hub-infra", sha, new Date(Date.now() - 60_000).toISOString());
    const infraOf = async () => {
      const r = await promotions(w.product, noLines);
      return { due: r.due.find((p) => p.target === "hub-infra"), held: r.held.find((p) => p.target === "hub-infra") };
    };
    expect((await infraOf()).due).toMatchObject({ rearmedAt: null });
    await db.recordOpsWake(w.product.id, "promote", promotionSubject((await infraOf()).due!));
    // The ops manager's evaluation of hub waits on the user's Delivery item: hub-infra is held by it, naming its delivery, and wakes nobody.
    const hub = await w.evaluated("hub", sha);
    await db.deferQuestion({
      productId: w.product.id,
      todoId: null,
      sessionId: hub.sessionId!,
      question: `Deliver ${sha.slice(0, 7)} to hub`,
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "afk", target: "hub", version: sha, changeSet: hub.changeText, what: "a change" } },
    });
    const held = await infraOf();
    expect(held.due).toBeUndefined();
    expect(held.held?.heldBy).toContain(`(delivery ${hub.id})`);
    // Accepted, the delivery runs and ends: hub-infra is due again, re-armed from its end, so one wake goes after it.
    const ended = new Date().toISOString();
    await db.updateDelivery(hub.id, { state: "delivered", confirmedAt: ended, finishedAt: ended });
    const after = (await infraOf()).due!;
    expect(after.rearmedAt).toBe(ended);
    expect(await db.opsWokenFor(w.product.id, "promote", promotionSubject(after), promoteSince(after, null))).toBe(false);
  });

  it("re-arms on the end of exactly the holds heldAgainst refuses an evaluation on (AFK-7776)", () => {
    const ops = { sessionId: null, job: "ops_manager" };
    for (const [why, end] of Object.entries(HOLD_ENDS)) {
      const hold = { why, target: "mate", by: { sessionId: "s-other", job: "do", ref: null }, until: null, id: "x", version: null, says: why } as Parameters<typeof heldAgainst>[0][number];
      expect([why, heldAgainst([hold], ops, "step") !== null]).toEqual([why, end !== null]);
    }
  });

  it("re-arms hub-bundle on a mate's delivery only where it ran or a stored Delivery item or question stood on it before it ended (AFK-9048)", async () => {
    const w = await onHub();
    const { sha } = await w.landDeploy({ "hub/values.yaml": "release: f" });
    const MIN = 60_000;
    const at = (ago: number) => new Date(Date.now() - ago).toISOString();
    await w.delivered("stg-hub-bundle", sha, at(60 * MIN));
    const bundle = async () => (await promotions(w.product, noLines)).due.find((p) => p.target === "hub-bundle")!;
    const woken = async () => {
      const p = await bundle();
      return await db.opsWokenFor(w.product.id, "promote", promotionSubject(p), promoteSince(p, null));
    };
    await db.recordOpsWake(w.product.id, "promote", promotionSubject(await bundle()), at(50 * MIN));
    expect(await woken()).toBe(true);
    // 9ae250db's case: an evaluation of a mate that failed before it ran held nothing, so it wakes nobody.
    const failed = await w.evaluated("devsquad-cell-fence", sha);
    await db.updateDelivery(failed.id, { state: "failed", finishedAt: new Date().toISOString() });
    expect(await bundle()).toMatchObject({ rearmedAt: null });
    expect(await woken()).toBe(true);
    // Superseded with no item put on it: nothing stood, nothing re-arms.
    const bare = await w.evaluated("devsquad-cell-fence", sha);
    await db.updateDelivery(bare.id, { state: "superseded", finishedAt: new Date().toISOString() });
    expect(await bundle()).toMatchObject({ rearmedAt: null });
    // Superseded under a stored Delivery item nobody answered: the item held the step, so its end re-arms it once.
    const carded = await w.evaluated("devsquad-cell-fence", sha);
    await db.deferQuestion({
      productId: w.product.id,
      todoId: null,
      sessionId: carded.sessionId!,
      question: `Deliver ${sha.slice(0, 7)} to devsquad-cell-fence`,
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "afk", target: "devsquad-cell-fence", version: sha, changeSet: carded.changeText, what: "a change" } },
    });
    expect((await promotions(w.product, noLines)).held.map((p) => p.target)).toContain("hub-bundle");
    const ended = new Date(Date.now() + 1).toISOString();
    await db.updateDelivery(carded.id, { state: "superseded", finishedAt: ended });
    expect(await bundle()).toMatchObject({ rearmedAt: ended });
    expect(await woken()).toBe(false);
    await db.recordOpsWake(w.product.id, "promote", promotionSubject(await bundle()));
    expect(await woken()).toBe(true);
    // A question with no card that names the evaluation by its id held it as the item did.
    const named = await w.evaluated("devsquad-cell-fence", sha);
    await db.deferQuestion({ productId: w.product.id, todoId: null, sessionId: named.sessionId!, question: `Shall I confirm delivery ${named.id.slice(0, 8)} on devsquad-cell-fence?`, options: [{ label: "Yes" }, { label: "No" }] });
    const answered = new Date(Date.now() + 2).toISOString();
    await db.updateDelivery(named.id, { state: "superseded", finishedAt: answered });
    expect(await bundle()).toMatchObject({ rearmedAt: answered });
  });

  it("re-arms hub-bundle on a hub-infra delivery only where it ran or its item was accepted, never on a wait nobody answered (AFK-15276)", async () => {
    const w = await onHub();
    await db.putDeliveryTarget(w.product.id, "hub-infra", { kind: "terraform-job", repo: "deploy", directory: "terraform", context: "colima", cluster: "colima", namespace: "afk-terraform", credential: null, health: null });
    const { sha } = await w.landDeploy({ "hub/values.yaml": "release: g" });
    await w.delivered("stg-hub-bundle", sha, new Date(Date.now() - 3_600_000).toISOString());
    const bundle = async () => (await promotions(w.product, noLines)).due.find((p) => p.target === "hub-bundle");
    /** A hub-infra evaluation put to a person by an item, or by a Question naming it. */
    const asked = async (item: boolean) => {
      const d = await w.evaluated("hub-infra", sha);
      const q = await db.deferQuestion({
        productId: w.product.id,
        todoId: null,
        sessionId: d.sessionId!,
        question: item ? `Deliver ${sha.slice(0, 7)} to hub-infra` : `Shall I confirm delivery ${d.id.slice(0, 8)} on hub-infra?`,
        options: [{ label: "Accept" }, { label: "Decline" }],
        ...(item ? { card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery" as const, product: "afk", target: "hub-infra", version: sha, changeSet: d.changeText, what: "a change" } } } : {}),
      });
      return { d, q };
    };
    let ms = 0;
    const end = async (id: string, state: "declined" | "superseded" | "delivered") => {
      const at = new Date(Date.now() + ++ms * 10).toISOString();
      await db.updateDelivery(id, { state, finishedAt: at, ...(state === "delivered" ? { confirmedAt: at } : {}) });
      return at;
    };
    // Unanswered, the item leaves the step due, so its end is news to nobody: declined, withdrawn or a Question alike.
    const declined = await asked(true);
    expect(await bundle()).toMatchObject({ rearmedAt: null });
    await db.answerDeferredQuestion(declined.q.id, ["Decline"], null);
    await end(declined.d.id, "declined");
    const withdrawn = await asked(true);
    await db.withdrawDeferredQuestion(withdrawn.q.id, "taken back");
    await end(withdrawn.d.id, "superseded");
    const named = await asked(false);
    await db.answerDeferredQuestion(named.q.id, ["Accept"], null);
    await end(named.d.id, "superseded");
    expect(await bundle()).toMatchObject({ rearmedAt: null });
    // Accepted, it held the step until it ended, though it never ran.
    const accepted = await asked(true);
    await db.answerDeferredQuestion(accepted.q.id, ["Accept"], null);
    expect(await bundle()).toBeUndefined();
    const spent = await end(accepted.d.id, "superseded");
    expect(await bundle()).toMatchObject({ rearmedAt: spent });
    // One that ran held it as any delivery in the cluster does.
    const ran = await w.evaluated("hub-infra", sha);
    const over = await end(ran.id, "delivered");
    expect(await bundle()).toMatchObject({ rearmedAt: over });
  });

  it("leaves hub-bundle under the ops manager's hold on it while a mate delivers, wakes it once when the hold lifts, and keeps another target's hold apart (AFK-9048)", async () => {
    const w = await onHub();
    const { sha } = await w.landDeploy({ "hub/values.yaml": "release: g" });
    const MIN = 60_000;
    const at = (ago: number) => new Date(Date.now() - ago).toISOString();
    await w.delivered("stg-hub-bundle", sha, at(60 * MIN));
    const tools = opsManagerTools(w.product.id, "s-ops");
    const tool = (name: string) => tools.find((x) => x.name === name)!;
    const read = async () => await promotions(w.product, noLines);
    const bundle = async () => (await read()).due.find((p) => p.target === "hub-bundle");
    const woken = async () => {
      const p = (await bundle())!;
      return await db.opsWokenFor(w.product.id, "promote", promotionSubject(p), promoteSince(p, null));
    };
    await db.recordOpsWake(w.product.id, "promote", promotionSubject((await bundle())!), at(50 * MIN));
    // AFK-8702's case: the step is left until the todo that makes its namespace closes.
    const split = await db.createTodo(w.product.id, "Make namespace afk-bootstrap", { creator: "agent" });
    const set = JSON.parse((await tool("hold_releases").run({ until: "closes", ref: split.ref, why: "namespace afk-bootstrap is missing", targets: ["hub-bundle"] } as never)) as string);
    expect(set).toMatchObject({ hold: { until: `${split.ref} closes`, targets: ["hub-bundle"] }, replaced: [] });
    // Another step left for another event keeps its own until and why, and leaves hub-bundle's standing.
    const fix = await db.createTodo(w.product.id, "Fix the fence's state read", { creator: "agent" });
    await tool("hold_releases").run({ until: "closes", ref: fix.ref, why: "the state read fails its evaluation", targets: ["devsquad-cell-fence"] } as never);
    expect((await read()).held.find((p) => p.target === "hub-bundle")).toMatchObject({ heldBy: `the ops manager holds hub-bundle until ${split.ref} closes: namespace afk-bootstrap is missing.` });
    // hub, a mate in its cluster, delivers meanwhile: the step stays held, so no re-arm wakes the role.
    await w.delivered("hub", sha);
    expect(await bundle()).toBeUndefined();
    // The todo closes: the step is due again, re-armed from the close, so one wake goes, and none at the tick after.
    await db.setTodoState(BY_PLATFORM, split.id, "closed", "done");
    const closedAt = (await db.getTodo(split.id))!.closedAt!;
    expect(await bundle()).toMatchObject({ rearmedAt: closedAt });
    expect(await woken()).toBe(false);
    await db.recordOpsWake(w.product.id, "promote", promotionSubject((await bundle())!));
    expect(await woken()).toBe(true);
    // Left again, then lifted by hand: the row stays with its lift, which re-arms the step once more.
    const again = await db.createTodo(w.product.id, "Grow the bundle's quota", { creator: "agent" });
    await tool("hold_releases").run({ until: "closes", ref: again.ref, why: "the bundle's quota is short", targets: ["hub-bundle"] } as never);
    expect(await bundle()).toBeUndefined();
    const lifted = JSON.parse((await tool("lift_release_hold").run({ targets: ["hub-bundle"] } as never)) as string).lifted;
    expect(lifted).toMatchObject([{ until: `${again.ref} closes`, targets: ["hub-bundle"] }]);
    expect(await woken()).toBe(false);
    // devsquad-cell-fence's hold still stands, alone.
    expect(JSON.parse((await tool("read_proposals").run({} as never)) as string).targetHolds).toMatchObject([{ until: `${fix.ref} closes`, targets: ["devsquad-cell-fence"] }]);
  });

  it("reads a target hold AFK-9442 stored as one row a product for each target it names, until a hold of the target's own replaces or lifts it (AFK-9048)", async () => {
    const w = await onHub();
    const { sha } = await w.landDeploy({ "hub/values.yaml": "release: h" });
    const MIN = 60_000;
    const at = (ago: number) => new Date(Date.now() - ago).toISOString();
    await w.delivered("stg-hub-bundle", sha, at(60 * MIN));
    await w.delivered("stg-cell-fence", sha, at(60 * MIN));
    const { getSetting, setSetting } = await import("./store/bound/settings");
    // The row as AFK-9442's hold_releases wrote it before this change: one a product, its targets sharing one event.
    const old = await db.createTodo(w.product.id, "Make namespace afk-bootstrap", { creator: "agent" });
    await setSetting(`target-hold:${w.product.id}`, JSON.stringify({ until: { kind: "closes", ref: old.ref }, why: "namespace afk-bootstrap is missing.", setAt: at(30 * MIN), setBy: "s-old", targets: ["hub-bundle", "devsquad-cell-fence"] }));
    const tools = opsManagerTools(w.product.id, "s-ops");
    const tool = (name: string) => tools.find((x) => x.name === name)!;
    const heldBy = async () => Object.fromEntries((await promotions(w.product, noLines)).held.map((p) => [p.target, p.heldBy]));
    const words = (target: string, ref: string, why: string) => `the ops manager holds ${target} until ${ref} closes: ${why}`;
    expect(await heldBy()).toEqual({ "hub-bundle": words("hub-bundle", old.ref, "namespace afk-bootstrap is missing."), "devsquad-cell-fence": words("devsquad-cell-fence", old.ref, "namespace afk-bootstrap is missing.") });
    // A hold set on one target replaces that target's alone: the other still reads the old row.
    const quota = await db.createTodo(w.product.id, "Grow the bundle's quota", { creator: "agent" });
    await tool("hold_releases").run({ until: "closes", ref: quota.ref, why: "the bundle's quota is short", targets: ["hub-bundle"] } as never);
    expect(await heldBy()).toEqual({ "hub-bundle": words("hub-bundle", quota.ref, "the bundle's quota is short."), "devsquad-cell-fence": words("devsquad-cell-fence", old.ref, "namespace afk-bootstrap is missing.") });
    // Lifted by hand, the other gets a row of its own with its lift, reads unheld, and is re-armed from the lift.
    const lifted = JSON.parse((await tool("lift_release_hold").run({ targets: ["devsquad-cell-fence"] } as never)) as string).lifted;
    expect(lifted).toMatchObject([{ until: `${old.ref} closes`, targets: ["devsquad-cell-fence"] }]);
    const own = JSON.parse((await getSetting(`target-hold:${w.product.id}:devsquad-cell-fence`))!);
    expect(own).toMatchObject({ targets: ["devsquad-cell-fence"], liftedAt: expect.any(String) });
    expect(Object.keys(await heldBy())).toEqual(["hub-bundle"]);
    expect((await promotions(w.product, noLines)).due.find((p) => p.target === "devsquad-cell-fence")).toMatchObject({ rearmedAt: own.liftedAt });
  });

  it("holds nothing for an evaluation of hub that no Prepare made, nor off a hub's release product", async () => {
    const w = await onHub();
    const { sha } = await w.landDeploy({ "hub/values.yaml": "release: c" });
    await w.delivered("stg-cell-fence", sha);
    // The ops manager's evaluation of hub for a values-only change waits on the user's card: no release is prepared, so the fence climbs.
    await w.evaluated("hub", sha);
    expect(climbs(await promotions(w.product, noLines))).toEqual({ due: ["devsquad-cell-fence"], stalled: [], held: [] });
    await w.prepare(sha);
    expect(climbs(await promotions(w.product, noLines))).toEqual({ due: [], stalled: [], held: ["devsquad-cell-fence"] });
    delete process.env.AFK_RELEASE_TARGET;
    expect(climbs(await promotions(w.product, noLines))).toEqual({ due: ["devsquad-cell-fence"], stalled: [], held: [] });
  });
});

/**
 * A staging step's proposal at a prepared commit waits on the session that
 * holds the release (AFK-9626): a prepare's `release` landing proposes the
 * cells' fences' staging step beside staging's hub, and its wake waits while
 * the prepare runs, while the preparer has the release in hand
 * (`preparerHolds`), and while the session that delivered staging's hub at
 * that commit is mid-turn within its grace.
 */
describe("a staging step's proposal at a prepared commit waits on the session holding the release (AFK-9626)", () => {
  const notRefused = async () => false;
  /** The ops manager's session `s-ops`, the asker of every evaluation `world` records, mid-turn. */
  const busy = (id: string) => id === "s-ops";
  const idle = () => false;

  async function staged() {
    const w = await world();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    const helm = (script: string, rung: "staging" | "production", context: string): HelmTargetSpec =>
      ({ kind: "helm", repo: "deploy", script, context, credential: null, health: null, source: { repo: "afk", pin: "afk.commit" }, place: { installation: rung === "staging" ? "Acme's staging" : "Acme's hub", rung, group: "acme" } }) as HelmTargetSpec;
    await db.putDeliveryTarget(w.product.id, "stg-hub", helm("deploy/hub/install.sh stg-hub", "staging", "stg"));
    await db.putDeliveryTarget(w.product.id, "hub", helm("deploy/hub/install.sh hub", "production", "hub"));
    await db.putDeliveryTarget(w.product.id, "stg-fence", helm("deploy/cell/install.sh stg", "staging", "stg-cell"));
    await db.putDeliveryTarget(w.product.id, "fence", helm("deploy/cell/install.sh devsquad", "production", "cell"));
    await db.putDeliveryChain(w.product.id, "hub", { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [{ gate: "journeys-replayed" }] }] }, "deploy", w.deploy0);
    await db.putDeliveryChain(w.product.id, "fences", { artefact: "fence", steps: [{ target: "stg-fence", gates: [] }, { target: "fence", gates: [] }] }, "deploy", w.deploy0);
    const b = await db.startReleaseBuild({ productId: w.product.id, sha: w.afk0, cellId: "cell" });
    await db.finishReleaseBuild(b.id, { state: "built" });
    /** What prepare_release leaves: afk-deploy at a new commit, hub evaluated from it, and the fence's staging step proposed at it. */
    const prepared = async () => {
      const deploy = await w.land("deploy", { "stg/values.yaml": "release: b", "hub/values.yaml": "release: b" });
      await db.proposeDelivery(w.product.id, "stg-fence", deploy);
      const hub = await w.evaluated("hub", deploy);
      await db.prepareReleaseBuild(b.id, { deployCommit: deploy, deliveryId: hub.id });
      return { deploy, hub: (await db.getDelivery(hub.id))! };
    };
    const due = async (midTurn: (id: string) => boolean = idle, now = Date.now()) => (await proposalsDue(w.product, undefined, { now, refused: notRefused, midTurn })).map((p) => [p.target, p.commit]);
    return { ...w, prepared, due };
  }

  it("waits while a prepare runs, for a proposal landed since it began, and not for one landed before", async () => {
    const w = await staged();
    const before = await w.land("deploy", { "stg/values.yaml": "a: 2" });
    await db.proposeDelivery(w.product.id, "stg-fence", before, new Date(Date.now() - 60_000).toISOString());
    expect(await w.due()).toEqual([["stg-fence", before]]);
    releasePrep().step = "landing afk-deploy";
    releasePrep().since = Date.now() - 30_000;
    try {
      // Landed before the prepare began: it wakes as it does now.
      expect(await w.due(busy)).toEqual([["stg-fence", before]]);
      // The prepare's own landing replaces the proposal at a newer commit: it waits, whoever is mid-turn.
      const during = await w.land("deploy", { "stg/values.yaml": "a: 3" });
      await db.proposeDelivery(w.product.id, "stg-fence", during);
      expect(await w.due(idle)).toEqual([]);
    } finally {
      releasePrep().step = null;
      releasePrep().since = null;
    }
  });

  it("waits at the prepared commit while the preparer is mid-turn within its grace, and goes once it is idle or the grace is out", async () => {
    const w = await staged();
    const { deploy, hub } = await w.prepared();
    expect(await w.due(busy)).toEqual([]);
    expect(await w.due(idle)).toEqual([["stg-fence", deploy]]);
    expect(await w.due(busy, Date.parse(hub.createdAt) + EVALUATOR_GRACE_MS)).toEqual([["stg-fence", deploy]]);
    // The preparer's own evaluation of staging's hub at the commit holds it, idle and past the grace (AFK-9829's sighting).
    const stg = await w.evaluated("stg-hub", deploy);
    expect(await w.due(idle, Date.parse(hub.createdAt) + EVALUATOR_GRACE_MS)).toEqual([]);
    await db.updateDelivery(stg.id, { state: "superseded" });
    expect(await w.due(idle)).toEqual([["stg-fence", deploy]]);
  });

  it("waits from the end of staging's hub delivery at the commit while its confirmer is mid-turn, delivered or failed, and not for an evaluation nobody confirmed", async () => {
    for (const state of ["delivered", "failed"] as const) {
      const w = await staged();
      const { deploy } = await w.prepared();
      const stg = await w.evaluated("stg-hub", deploy);
      const end = Date.now();
      await db.updateDelivery(stg.id, { state, confirmedAt: new Date(end - 60_000).toISOString(), confirmedBy: "s-deliverer", finishedAt: new Date(end).toISOString() });
      const deliverer = (id: string) => id === "s-deliverer";
      expect(await w.due(deliverer, end + 60_000)).toEqual([]);
      // Ended, or idle: it goes; and once the grace from its end is out.
      expect(await w.due(idle, end + 60_000)).toEqual([["stg-fence", deploy]]);
      expect(await w.due(deliverer, end + EVALUATOR_GRACE_MS)).toEqual([["stg-fence", deploy]]);
      // The session that asked for it, mid-turn, isn't the one that delivered it, though it holds a failure as `preparerHolds` reads it (AFK-5658).
      expect(await w.due(busy, end + 60_000)).toEqual(state === "failed" ? [] : [["stg-fence", deploy]]);
    }
    // A refused evaluation names no confirmer, and holds nothing.
    const w = await staged();
    const { deploy } = await w.prepared();
    const stg = await w.evaluated("stg-hub", deploy);
    await db.updateDelivery(stg.id, { state: "refused", finishedAt: new Date().toISOString() });
    expect(await w.due((id) => id === "s-deliverer")).toEqual([["stg-fence", deploy]]);
  });

  it("wakes a proposal at another commit as it does now", async () => {
    const w = await staged();
    await w.prepared();
    const other = await w.land("deploy", { "stg/values.yaml": "a: 9" });
    await db.proposeDelivery(w.product.id, "stg-fence", other);
    expect(await w.due(busy)).toEqual([["stg-fence", other]]);
  });
});
