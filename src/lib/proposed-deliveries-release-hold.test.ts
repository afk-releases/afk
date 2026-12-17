/**
 * The ops manager's hold on new releases (AFK-5884) on real git. Split by
 * subject from proposed-deliveries.test.ts (AFK-9052): the shared world is in
 * proposed-deliveries-testing.ts.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec } from "./domain/releases";

vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-proposals-hold-"));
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

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/ops")), ...(await import("./store/bound/products")), ...(await import("./store/bound/release-builds")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/chains")) };
const { startRepos, world, SPAWN_HEAVY_BOUND, noLines } = await import("./proposed-deliveries-testing");
const { proposalsDue } = await import("./proposed-deliveries");
const { prepareDue, preparedStagingDue } = await import("./proposed-deliveries-prepare");
const { dropReleaseHold, incidentSubject, putReleaseHold, readReleaseHold, restoreReleaseHold, storedReleaseHold } = await import("./release-hold");
const { opsManagerTools } = await import("./tools/ops-manager");
const { releasePrep } = await import("./release-target");
const settings = await import("./store/bound/settings");

beforeAll(startRepos);

afterEach(() => {
  delete process.env.AFK_RELEASE_TARGET;
});

/**
 * The ops manager's hold on new releases (AFK-5884): while it stands, no
 * build is due a prepare or staging wake and no proposal on the release
 * chain's staging target is, bar an open incident among the waiters; it
 * lifts on its event, or 7 days after it was set; a person's Prepare and the
 * wake that stages a prepared release never read it.
 */
describe("the ops manager's hold on new releases (AFK-5884)", () => {
  const HOUR = 3_600_000;
  const notRefused = async () => false;
  const unwoken = async () => false;
  const unprepared = async () => false;

  async function released(opts: { staging?: boolean } = {}) {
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
    const due = async (now = Date.now()) => await prepareDue(w.product, await builds(), { prepared: unprepared, woken: unwoken, itemsNow: noLines, refused: notRefused, now });
    /** A hold set now, as the hold tool sets it. */
    const hold = async (until: Parameters<typeof putReleaseHold>[1]["until"], setAt = new Date().toISOString()) =>
      await putReleaseHold(w.product.id, { until, why: "Every recording fails in its cell.", setAt, setBy: "s-ops" });
    /** `ref`'s branch landed on `repo` at `sha`. */
    const landed = async (ref: string, repo: string, sha: string) => {
      const l = await db.createLanding({ productId: w.product.id, repoName: repo, sessionId: null, ref, branch: "fix", headSha: sha });
      await db.updateLanding(l.id, { state: "landed", landedSha: sha });
    };
    return { ...w, build, builds, due, hold, landed };
  }

  it("holds a build while the named landing is off main, and makes it due once a build carries it", async () => {
    const w = await released();
    await w.waiting("Check the hub", "hub", "afk", w.afk0);
    const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
    const b = await w.build(w.afk0);
    expect(await w.due()).toMatchObject({ build: { id: b.id } });
    await w.hold({ kind: "lands", ref: fix.ref });
    expect(await w.due()).toBeNull();
    // The fix lands on afk: the hold lifts, but the build in flight before it doesn't carry it, so it wakes nobody.
    const fixed = await w.land("afk", { "src/app.ts": "// fixed" });
    await w.landed(fix.ref, "afk", fixed);
    expect((await readReleaseHold(w.product.id))?.lifted).toMatchObject({ as: "landed" });
    expect(await w.due()).toBeNull();
    const c = await w.build(fixed);
    expect(await w.due()).toMatchObject({ build: { id: c.id }, staging: null });
  });

  it("makes a build due once the named todo closes, as won't do too", async () => {
    const w = await released();
    await w.waiting("Check the hub", "hub", "afk", w.afk0);
    const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
    const b = await w.build(w.afk0);
    await w.hold({ kind: "lands", ref: fix.ref });
    expect(await w.due()).toBeNull();
    await db.setTodoState(null, fix.id, "closed", "wont_do");
    expect((await readReleaseHold(w.product.id))?.lifted).toMatchObject({ as: "closed" });
    expect(await w.due()).toMatchObject({ build: { id: b.id } });
    // Until a todo closes: the same lift.
    const other = await db.createTodo(w.product.id, "Another", { creator: "agent" });
    await w.hold({ kind: "closes", ref: other.ref });
    expect(await w.due()).toBeNull();
    await db.setTodoState(null, other.id, "closed", "done");
    expect(await w.due()).toMatchObject({ build: { id: b.id } });
  });

  it("makes a build due at once with an open incident among its waiters, on both arms", async () => {
    const w = await released();
    const waiter = await w.waiting("Check the hub", "hub", "afk", w.afk0);
    const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
    const b = await w.build(w.afk0);
    await w.hold({ kind: "lands", ref: fix.ref });
    expect(await w.due()).toBeNull();
    await db.setTodoIncident(null, waiter.id, "The hub refuses every sign-in");
    expect(await w.due()).toMatchObject({ build: { id: b.id } });

    const s = await released({ staging: true });
    const sFix = await db.createTodo(s.product.id, "Fix the recording", { creator: "agent" });
    const sb = await s.build(s.afk0);
    expect(await s.due()).toMatchObject({ build: { id: sb.id }, staging: "stg-hub" });
    await s.hold({ kind: "closes", ref: sFix.ref });
    expect(await s.due()).toBeNull();
    // A waiter on the release target the build meets, an incident: past the hold.
    const sWaiter = await s.waiting("Check the hub", "hub", "afk", s.afk0);
    expect(await s.due()).toBeNull();
    await db.setTodoIncident(null, sWaiter.id, "The hub refuses every sign-in");
    expect(await s.due()).toMatchObject({ build: { id: sb.id }, staging: "stg-hub" });
  });

  it("lets no incident past it that waits on a target pinned beside the release target, on both arms, as Releases reads it (AFK-6069)", async () => {
    const w = await released();
    const waiter = await w.waiting("Check the fence", "fence", "afk", w.afk0);
    await db.setTodoIncident(null, waiter.id, "The cell refuses every session");
    const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
    const b = await w.build(w.afk0);
    // Counted as a waiter, so due with no hold.
    expect(await w.due()).toMatchObject({ build: { id: b.id }, waiters: [{ ref: waiter.ref }] });
    await w.hold({ kind: "lands", ref: fix.ref });
    expect(await w.due()).toBeNull();

    const s = await released({ staging: true });
    const sWaiter = await s.waiting("Check the fence", "fence", "afk", s.afk0);
    await db.setTodoIncident(null, sWaiter.id, "The cell refuses every session");
    const sFix = await db.createTodo(s.product.id, "Fix the recording", { creator: "agent" });
    await s.build(s.afk0);
    await s.hold({ kind: "closes", ref: sFix.ref });
    expect(await s.due()).toBeNull();
  });

  it("holds the release chain's staging proposal, unless an incident waits on what it carries, and marks it the release's", async () => {
    const w = await released({ staging: true });
    const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
    const { sha } = await w.landDeploy({ "stg-hub/values.yaml": "c: 1" });
    // The release train's staging target is due only while a todo waits on what it carries (AFK-4445).
    const waiter = await w.waiting("Check staging", "stg-hub", "deploy", sha);
    expect((await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).map((p) => [p.target, p.staging, p.release])).toEqual([["stg-hub", true, true]]);
    await w.hold({ kind: "closes", ref: fix.ref });
    expect(await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).toEqual([]);
    await db.setTodoIncident(null, waiter.id, "Staging refuses every sign-in");
    expect((await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).map((p) => p.commit)).toEqual([sha]);
    await db.setTodoIncident(null, waiter.id, null);
    expect(await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).toEqual([]);
    await db.setTodoState(null, fix.id, "closed", "done");
    expect((await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).map((p) => p.commit)).toEqual([sha]);
  });

  it("lifts on the next delivery to a target that ends delivered, at a time, and 7 days after it was set at most", async () => {
    const w = await released();
    await w.waiting("Check the hub", "hub", "afk", w.afk0);
    const b = await w.build(w.afk0);
    const setAt = new Date().toISOString();
    await w.hold({ kind: "delivered", target: "fence" }, setAt);
    expect(await w.due()).toBeNull();
    for (const state of ["failed", "refused", "declined", "interrupted"] as const) {
      const d = await w.evaluated("fence", w.deploy0);
      await db.updateDelivery(d.id, { state, finishedAt: new Date().toISOString() });
      expect(await w.due()).toBeNull();
    }
    const d = await w.evaluated("fence", w.deploy0);
    await db.updateDelivery(d.id, { state: "delivered", confirmedAt: new Date().toISOString(), finishedAt: new Date().toISOString() });
    expect((await readReleaseHold(w.product.id))?.lifted).toMatchObject({ as: "delivered" });
    expect(await w.due()).toMatchObject({ build: { id: b.id } });
    // A time: held before it, due at it.
    const at = Date.now() + 2 * HOUR;
    await w.hold({ kind: "time", at: new Date(at).toISOString() });
    expect(await w.due()).toBeNull();
    expect(await w.due(at)).toMatchObject({ build: { id: b.id } });
    // A todo that never lands: lifted at the 7-day bound, whichever event it waits on.
    const never = await db.createTodo(w.product.id, "Never lands", { creator: "agent" });
    await w.hold({ kind: "lands", ref: never.ref });
    expect(await w.due(Date.now() + 6 * 24 * HOUR)).toBeNull();
    expect(await w.due(Date.now() + 7 * 24 * HOUR + HOUR)).toMatchObject({ build: { id: b.id } });
    expect((await readReleaseHold(w.product.id, Date.now() + 7 * 24 * HOUR + HOUR))?.lifted).toMatchObject({ as: "bound" });
  });

  it("is set and lifted with the hold tools, and read_proposals shows it under release as the line words it, and null once lifted", async () => {
    const w = await released();
    const tools = opsManagerTools(w.product.id, "s-ops");
    const tool = (name: string) => tools.find((x) => x.name === name)!;
    const read = async () => JSON.parse((await tool("read_proposals").run({} as never)) as string).release;
    const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
    expect(await read()).toEqual({ hold: null });
    const set = JSON.parse((await tool("hold_releases").run({ until: "lands", ref: fix.ref, why: "Every recording fails in its cell until it lands" } as never)) as string);
    const stored = (await storedReleaseHold(w.product.id))!;
    const latest = new Date(Date.parse(stored.setAt) + 7 * 24 * HOUR).toISOString();
    expect(set).toEqual({ hold: { until: `${fix.ref} lands`, why: "Every recording fails in its cell until it lands.", setAt: stored.setAt, setBy: "s-ops", latest }, replaced: null });
    await w.build(w.afk0);
    expect((await read()).hold).toEqual(set.hold);
    // One at a time: the next replaces it, and says what it replaced.
    const again = JSON.parse((await tool("hold_releases").run({ until: "delivered", target: "fence", why: "The fence goes first." } as never)) as string);
    expect(again.replaced).toMatchObject({ until: `${fix.ref} lands` });
    expect((await read()).hold).toMatchObject({ until: "fence is next delivered", why: "The fence goes first." });
    // Refused: a closed todo, an unknown target, a time past or past the bound, a why over 200 characters.
    await db.setTodoState(null, fix.id, "closed", "done");
    await expect(tool("hold_releases").run({ until: "closes", ref: fix.ref, why: "x." } as never)).rejects.toThrow(/closed already/);
    await expect(tool("hold_releases").run({ until: "delivered", target: "nowhere", why: "x." } as never)).rejects.toThrow(/no delivery target nowhere/);
    await expect(tool("hold_releases").run({ until: "time", at: new Date(Date.now() - HOUR).toISOString(), why: "x." } as never)).rejects.toThrow(/passed/);
    await expect(tool("hold_releases").run({ until: "time", at: new Date(Date.now() + 8 * 24 * HOUR).toISOString(), why: "x." } as never)).rejects.toThrow(/within 7 days/);
    // A todo that already landed: the hold would lift at once, so the one standing stays.
    const landed = await db.createTodo(w.product.id, "Landed already", { creator: "agent" });
    await w.landed(landed.ref, "afk", w.afk0);
    await expect(tool("hold_releases").run({ until: "lands", ref: landed.ref, why: "x." } as never)).rejects.toThrow(/would lift as soon as it was set/);
    expect((await read()).hold).toMatchObject({ until: "fence is next delivered" });
    expect(JSON.parse((await tool("lift_release_hold").run({} as never)) as string).lifted).toMatchObject({ until: "fence is next delivered" });
    expect((await read()).hold).toBeNull();
    // Off the product a hub releases, there is nothing to hold.
    delete process.env.AFK_RELEASE_TARGET;
    await expect(tool("hold_releases").run({ until: "delivered", target: "fence", why: "x." } as never)).rejects.toThrow(/only the product a hub releases/);
  });

  it("never clears or overwrites a hold another session set between a read and a write (Verification standard 2.6)", async () => {
    const w = await released();
    const key = `release-hold:${w.product.id}`;
    const a = { until: { kind: "time" as const, at: new Date(Date.now() + HOUR).toISOString() }, why: "A.", setAt: "2026-11-16T08:00:00.000Z", setBy: "s-a" };
    const b = { ...a, why: "B.", setAt: "2026-11-16T08:01:00.000Z", setBy: "s-b" };
    // The wake's drop reads A, then B is written before its delete: the delete names the value it read, so B stays.
    await putReleaseHold(w.product.id, a);
    const read = await settings.getSetting(key);
    await putReleaseHold(w.product.id, b);
    expect(await settings.deleteSettingIf(key, read!)).toBe(false);
    expect(await storedReleaseHold(w.product.id)).toEqual(b);
    expect(await dropReleaseHold(w.product.id, a.setAt)).toBe(false);
    expect(await storedReleaseHold(w.product.id)).toEqual(b);
    // A wake that never came up puts A back only where no hold stands: B, set since, stays.
    await restoreReleaseHold(w.product.id, a);
    expect(await storedReleaseHold(w.product.id)).toEqual(b);
    expect(await dropReleaseHold(w.product.id, b.setAt)).toBe(true);
    await restoreReleaseHold(w.product.id, a);
    expect(await storedReleaseHold(w.product.id)).toEqual(a);
    // The hold tool judges a hold before writing it: one that would lift at once writes nothing, so the row is A as it was.
    const done = await db.createTodo(w.product.id, "Landed already", { creator: "agent" });
    await w.landed(done.ref, "afk", w.afk0);
    const before = await settings.getSetting(key);
    await expect(opsManagerTools(w.product.id, "s-ops").find((x) => x.name === "hold_releases")!.run({ until: "lands", ref: done.ref, why: "x." } as never)).rejects.toThrow(/would lift/);
    expect(await settings.getSetting(key)).toBe(before);
  });

  it("gives the foot of a Prepare button the hold while it stands, and nothing once it lifts or an incident waits on the build", async () => {
    const { standingHold } = await import("./release-train");
    const w = await released();
    const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
    expect(await standingHold(w.product, w.afk0)).toBeNull();
    await w.hold({ kind: "closes", ref: fix.ref });
    expect(await standingHold(w.product, w.afk0)).toMatchObject({ until: { kind: "closes", ref: fix.ref } });
    const waiter = await w.waiting("Check the hub", "hub", "afk", w.afk0);
    expect(await standingHold(w.product, w.afk0)).not.toBeNull();
    await db.setTodoIncident(null, waiter.id, "The hub refuses every sign-in");
    expect(await standingHold(w.product, w.afk0)).toBeNull();
    await db.setTodoIncident(null, waiter.id, null);
    expect(await standingHold(w.product, w.afk0)).not.toBeNull();
    await db.setTodoState(null, fix.id, "closed", "done");
    expect(await standingHold(w.product, w.afk0)).toBeNull();
  });

  /** A todo marked incident whose fix landed on `repo` at `sha`, closed at its landing as an incident's Do closes it, unless `open`. */
  async function incidentLanded(w: Awaited<ReturnType<typeof released>>, repo: string, sha: string, opts: { open?: boolean } = {}) {
    const t = await db.createTodo(w.product.id, "The hub refuses every sign-in", { creator: "agent" });
    await db.setTodoIncident(null, t.id, "The hub refuses every sign-in");
    await w.landed(t.ref, repo, sha);
    if (!opts.open) await db.setTodoState(null, t.id, "closed", "done");
    return t;
  }

  it("lets a build carrying an incident's landed commit past, open or closed, until the release target runs it (AFK-8011)", { timeout: SPAWN_HEAVY_BOUND }, async () => {
    const w = await released({ staging: true });
    const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
    await w.hold({ kind: "closes", ref: fix.ref });
    const b = await w.build(w.afk0);
    expect(await w.due()).toBeNull();
    // The incident's fix lands, and its todo is still open: the build in flight before it doesn't carry it, so it stays held.
    const fixed = await w.land("afk", { "src/app.ts": "// fixed" });
    const inc = await incidentLanded(w, "afk", fixed, { open: true });
    expect(await w.due()).toBeNull();
    const c = await w.build(fixed);
    expect(await w.due()).toMatchObject({ build: { id: c.id }, staging: "stg-hub" });
    // Closed at its landing, as an incident's Do closes it: still past the hold, with no delivery wait of its own.
    await db.setTodoState(null, inc.id, "closed", "done");
    expect(await w.due()).toMatchObject({ build: { id: c.id }, staging: "stg-hub" });
    // A delivery to the release target that doesn't run it yet changes nothing.
    const { sha: older } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "hub/values.yaml": "release: a" });
    const before = await w.evaluated("hub", older);
    await db.updateDelivery(before.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect(await w.due()).toMatchObject({ build: { id: c.id }, staging: "stg-hub" });
    // Once the release target runs it, the incident lets nothing past.
    const { sha: deploy } = await w.landDeploy({ "afk.commit": `${fixed}\n`, "hub/values.yaml": "release: c" });
    const hub = await w.evaluated("hub", deploy);
    await db.updateDelivery(hub.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect(await w.due()).toBeNull();
    const later = await w.land("afk", { "src/later.ts": "// later" });
    await w.build(later);
    expect(await w.due()).toBeNull();
  });

  it("lets one build past a standing hold for each incident's landed commit, not every build after it (AFK-8150)", { timeout: SPAWN_HEAVY_BOUND }, async () => {
    const w = await released({ staging: true });
    // The prepare wake's stamps, as the sweep records them: each subject, at the wake.
    const stamps = new Map<string, string>();
    const woken = async (subject: string, since?: string) => stamps.has(subject) && (!since || stamps.get(subject)! >= since);
    const due = async () => await prepareDue(w.product, await w.builds(), { prepared: unprepared, woken, itemsNow: noLines, refused: notRefused });
    const wake = (d: NonNullable<Awaited<ReturnType<typeof due>>>) => {
      const at = new Date().toISOString();
      for (const subject of [d.build.id, ...(d.pastHold?.incidents.map(incidentSubject) ?? [])]) stamps.set(subject, at);
    };
    const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
    await w.hold({ kind: "closes", ref: fix.ref });
    const fixed = await w.land("afk", { "src/app.ts": "// fixed" });
    const inc = await incidentLanded(w, "afk", fixed);
    const first = await w.build(fixed);
    const past = await due();
    expect(past).toMatchObject({ build: { id: first.id }, staging: "stg-hub", pastHold: { hold: { until: { kind: "closes", ref: fix.ref } }, incidents: [{ ref: inc.ref, repoName: "afk", sha: fixed, by: "landed" }] } });
    wake(past!);
    // The next build carries the same commit: held, since a wake already took that commit past this hold.
    const later = await w.land("afk", { "src/later.ts": "// later" });
    await w.build(later);
    expect(await due()).toBeNull();
    // A second incident's fix takes one more past, named alone.
    const again = await w.land("afk", { "src/again.ts": "// again" });
    const second = await incidentLanded(w, "afk", again);
    const third = await w.build(again);
    const next = await due();
    expect(next).toMatchObject({ build: { id: third.id }, pastHold: { incidents: [{ ref: second.ref, sha: again }] } });
    expect(next!.pastHold!.incidents).toHaveLength(1);
    wake(next!);
    await w.build(await w.land("afk", { "src/more.ts": "// more" }));
    expect(await due()).toBeNull();
    // A hold set since stamps nothing yet: the newest build carrying both goes past it once.
    await new Promise((r) => setTimeout(r, 5));
    await w.hold({ kind: "closes", ref: fix.ref });
    expect((await due())?.pastHold?.incidents.map((l) => l.ref).sort()).toEqual([inc.ref, second.ref].sort());
  });

  it("lets one build past a standing hold for the commit an open incident waits for, on both arms, and the line under Prepare shows the hold again once told (AFK-8150)", { timeout: SPAWN_HEAVY_BOUND }, async () => {
    const { standingHold } = await import("./release-train");
    for (const staging of [true, false]) {
      const w = await released({ staging });
      const stamps = new Map<string, string>();
      const woken = async (subject: string, since?: string) => stamps.has(subject) && (!since || stamps.get(subject)! >= since);
      const due = async () => await prepareDue(w.product, await w.builds(), { prepared: unprepared, woken, itemsNow: noLines, refused: notRefused });
      const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
      await w.hold({ kind: "closes", ref: fix.ref });
      const waiter = await w.waiting("Check the hub", "hub", "afk", w.afk0);
      await db.setTodoIncident(null, waiter.id, "The hub refuses every sign-in");
      const first = await w.build(w.afk0);
      const past = await due();
      expect(past).toMatchObject({ build: { id: first.id }, staging: staging ? "stg-hub" : null, pastHold: { standing: true, incidents: [{ ref: waiter.ref, repoName: "afk", sha: w.afk0, by: "waits" }] } });
      expect(await standingHold(w.product, first.sha)).toBeNull();
      // The wake goes out and stamps the waited commit beside the build, as the sweep does.
      const at = new Date().toISOString();
      for (const subject of [past!.build.id, ...past!.pastHold!.incidents.map(incidentSubject)]) stamps.set(subject, at);
      await db.recordOpsWake(w.product.id, "prepare", incidentSubject(past!.pastHold!.incidents[0]), at);
      expect(await standingHold(w.product, first.sha)).toMatchObject({ until: { kind: "closes", ref: fix.ref } });
      // The next build meets the same wait: held.
      await w.build(await w.land("afk", { "src/later.ts": "// later" }));
      expect(await due()).toBeNull();
    }
  });

  it("makes nothing due by an incident's landed commit that no hold would make due (AFK-8011)", { timeout: SPAWN_HEAVY_BOUND }, async () => {
    // No staging step: a build is due only for a delivery wait it meets, hold or not.
    const w = await released();
    const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
    const fixed = await w.land("afk", { "src/app.ts": "// fixed" });
    await incidentLanded(w, "afk", fixed);
    const c = await w.build(fixed);
    expect(await w.due()).toBeNull();
    await w.hold({ kind: "closes", ref: fix.ref });
    expect(await w.due()).toBeNull();
    // With a delivery wait the build meets, it is due past the hold, as with no hold.
    await w.waiting("Check the hub", "hub", "afk", w.afk0);
    expect(await w.due()).toMatchObject({ build: { id: c.id }, staging: null });
    // A build that doesn't carry it is held as before.
    const other = await released();
    const otherFix = await db.createTodo(other.product.id, "Fix the recording", { creator: "agent" });
    await other.waiting("Check the hub", "hub", "afk", other.afk0);
    await other.build(other.afk0);
    await other.hold({ kind: "closes", ref: otherFix.ref });
    const elsewhere = await other.land("afk", { "src/app.ts": "// fixed elsewhere" });
    await incidentLanded(other, "afk", elsewhere);
    expect(await other.due()).toBeNull();
  });

  it("lets the release chain's staging proposal past when it carries a closed incident's landed commit (AFK-8011)", { timeout: SPAWN_HEAVY_BOUND }, async () => {
    const w = await released({ staging: true });
    const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
    const { sha } = await w.landDeploy({ "stg-hub/values.yaml": "c: 1" });
    await w.waiting("Check staging", "stg-hub", "deploy", sha);
    await w.hold({ kind: "closes", ref: fix.ref });
    expect(await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).toEqual([]);
    await incidentLanded(w, "deploy", sha);
    expect((await proposalsDue(w.product, undefined, { now: Date.now(), refused: notRefused })).map((p) => p.commit)).toEqual([sha]);
  });

  it("drops the hold from the foot of a Prepare button for a build carrying a closed incident's landed commit (AFK-8011)", { timeout: SPAWN_HEAVY_BOUND }, async () => {
    const { standingHold } = await import("./release-train");
    const w = await released();
    const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
    await w.hold({ kind: "closes", ref: fix.ref });
    const fixed = await w.land("afk", { "src/app.ts": "// fixed" });
    await incidentLanded(w, "afk", fixed);
    expect(await standingHold(w.product, w.afk0)).not.toBeNull();
    expect(await standingHold(w.product, fixed)).toBeNull();
  });

  describe("a session's prepare under the hold (AFK-8275)", () => {
    const ops = { sessionId: "s-ops", job: "ops_manager" };
    const person = { sessionId: null, job: null, person: "Ada" };
    /** Prepare `buildId` as `who`, and wait for the background it starts to end, so the next prepare isn't refused as running. */
    const prepare = async (buildId: string, who: typeof ops | typeof person) => {
      const { prepareRelease } = await import("./release-train");
      await prepareRelease(buildId, who);
      expect(releasePrep().buildId).toBe(buildId);
      await vi.waitFor(() => expect(releasePrep().step).toBeNull(), { timeout: 30_000 });
    };
    const refused = /the ops manager's hold on new releases keeps afk [0-9a-f]{7} back: it stands until [A-Z]+-\d+ closes\. Every recording fails in its cell\. Where this prepare is meant, lift_release_hold first/;

    it("refuses a held build before it writes anything, and prepares it once the hold is lifted", async () => {
      const w = await released();
      await w.waiting("Check the hub", "hub", "afk", w.afk0);
      const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
      const b = await w.build(w.afk0);
      await w.hold({ kind: "closes", ref: fix.ref });
      const { prepareRelease } = await import("./release-train");
      const before = releasePrep().buildId;
      await expect(prepareRelease(b.id, ops)).rejects.toThrow(refused);
      expect(releasePrep()).toMatchObject({ step: null, buildId: before });
      await opsManagerTools(w.product.id, "s-ops").find((x) => x.name === "lift_release_hold")!.run({} as never);
      await prepare(b.id, ops);
    });

    it("prepares a held build with an open incident among the release target's waiters", async () => {
      const w = await released();
      const waiter = await w.waiting("Check the hub", "hub", "afk", w.afk0);
      const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
      const b = await w.build(w.afk0);
      await w.hold({ kind: "closes", ref: fix.ref });
      const { prepareRelease } = await import("./release-train");
      await expect(prepareRelease(b.id, ops)).rejects.toThrow(refused);
      await db.setTodoIncident(null, waiter.id, "The hub refuses every sign-in");
      // Told by the prepare wake already, as the wake stamps it before its session prepares: still past.
      await db.recordOpsWake(w.product.id, "prepare", incidentSubject({ repoName: "afk", sha: w.afk0 }), new Date().toISOString());
      await prepare(b.id, ops);
    });

    it("prepares a held build carrying an incident's landed commit the release target doesn't run yet", { timeout: SPAWN_HEAVY_BOUND }, async () => {
      const w = await released({ staging: true });
      const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
      await w.hold({ kind: "closes", ref: fix.ref });
      const fixed = await w.land("afk", { "src/app.ts": "// fixed" });
      const held = await w.build(w.afk0);
      const { prepareRelease } = await import("./release-train");
      await incidentLanded(w, "afk", fixed);
      await expect(prepareRelease(held.id, ops)).rejects.toThrow(refused);
      await prepare((await w.build(fixed)).id, ops);
    });

    it("tells its caller to deliver the staging target at the prepared commit where the chain has a staging step, and leaves Install now to the user elsewhere (AFK-8682)", { timeout: SPAWN_HEAVY_BOUND }, async () => {
      const hub = process.env.AFK_HUB;
      process.env.AFK_HUB = "1";
      try {
        for (const staging of [true, false]) {
          const w = await released({ staging });
          const b = await w.build(w.afk0);
          const out = JSON.parse((await opsManagerTools(w.product.id, "s-ops").find((x) => x.name === "prepare_release")!.run({ build_id: b.id } as never)) as string);
          await vi.waitFor(() => expect(releasePrep().step).toBeNull(), { timeout: 30_000 });
          expect(out.next).toBe(
            staging
              ? "Read read_proposals until `preparedRelease` shows this build's `deployCommit`, then deliver stg-hub at that commit as your Ops policy's `deliver:` line says. Confirm nothing on hub: its Promote wake moves it once stg-hub has run the commit and its gates pass."
              : "Install now is the user's press. Nothing more is yours on this release unless preparing fails.",
          );
        }
      } finally {
        if (hub === undefined) delete process.env.AFK_HUB;
        else process.env.AFK_HUB = hub;
      }
    });

    it("never reads the hold on a person's Prepare (AFK-5884)", async () => {
      const w = await released();
      const fix = await db.createTodo(w.product.id, "Fix the recording", { creator: "agent" });
      const b = await w.build(w.afk0);
      await w.hold({ kind: "closes", ref: fix.ref });
      await prepare(b.id, person);
    });
  });

  it("keeps one hold a product, the last set, and never holds the staging of a release a person prepared", async () => {
    const w = await released({ staging: true });
    const a = await db.createTodo(w.product.id, "A", { creator: "agent" });
    const b = await db.createTodo(w.product.id, "B", { creator: "agent" });
    await w.hold({ kind: "closes", ref: a.ref });
    await w.hold({ kind: "lands", ref: b.ref });
    expect((await storedReleaseHold(w.product.id))?.until).toEqual({ kind: "lands", ref: b.ref });
    // A person's Prepare: afk-deploy names the release, and staging is due its prepared commit, hold or not.
    const build = await w.build(w.afk0);
    const { sha: deploy } = await w.landDeploy({ "afk.commit": `${w.afk0}\n`, "stg-hub/values.yaml": "release: b", "hub/values.yaml": "release: b" });
    const hub = await db.recordEvaluation({ productId: w.product.id, target: "hub", version: deploy, changes: [{ adapter: "helm", what: "release", where: "hub", from: "a", to: "b" } as never], changeText: "~ release", pins: {}, sessionId: null, job: null });
    await db.prepareReleaseBuild(build.id, { deployCommit: deploy, deliveryId: hub.id });
    expect(await preparedStagingDue(w.product, await w.builds(), unwoken)).toMatchObject({ deliveryId: hub.id, commit: deploy, targets: ["stg-hub"] });
  });
});
