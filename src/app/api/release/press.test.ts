// AFK-4610: Install now on a hub answers within 2 s whatever the gate
// evaluation costs. The press refuses only on the chain step as Releases
// keeps it; the fresh judgement and the confirm run behind the answer, and
// the panel shows the step from the moment the press is accepted.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/domain/jobs";
import type { HelmTargetSpec } from "@/lib/domain/releases";

const state = vi.hoisted(() => ({
  actor: null as Actor | null,
  /** The chain step's unmet lines as Releases keeps them, or null where the reading is still on its way. */
  kept: [] as { key: string; label: string; met: boolean }[] | null,
  /** Each fresh judgement the press asked for: settle it to let the press go on. */
  fresh: [] as { resolve: (v: { evidence: { key: string; label: string; met: boolean }[]; chained: boolean }) => void }[],
  /** Each confirming call, with the step hook it was given. */
  confirms: [] as { deliveryId: string; who: unknown; onStep?: (s: string) => void; resolve: (v: unknown) => void }[],
}));

vi.mock("@/lib/delivery/deliver", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/delivery/deliver")>();
  return {
    ...real,
    evidenceItemsNow: () => new Promise((resolve) => state.fresh.push({ resolve })),
    confirmDelivery: (_p: unknown, deliveryId: string, _c: unknown, who: unknown, _a: unknown, opts: { onStep?: (s: string) => void } = {}) =>
      new Promise((resolve) => state.confirms.push({ deliveryId, who, onStep: opts.onStep, resolve })),
  };
});
vi.mock("@/lib/releases-read", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/releases-read")>();
  return { ...real, keptStepWaits: async () => state.kept };
});
vi.mock("@/lib/actor", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/actor")>();
  return { ...real, actorFrom: async () => state.actor };
});

const db = { ...(await import("@/lib/store/bound/deliveries")), ...(await import("@/lib/store/bound/products")), ...(await import("@/lib/store/bound/release-builds")), ...(await import("@/lib/store/bound/roles")) };
const { signInOnHub } = await import("@/lib/hub-sign-in");
const { killSwitchEngaged } = await import("@/lib/kill-switch");
const { recordKillSwitchAct } = await import("@/lib/store/bound/kill-switch");
const { gateState } = await import("@/lib/approvals");
const { hubReleaseSummary } = await import("@/lib/release-train");
const { POST } = await import("./route");

const RUNNING = "1".repeat(40);
const SHA = "0123456789ab".padEnd(40, "c");
const DEPLOY = "d".repeat(40);

let deliveryId = "";
const press = () => POST(new Request("http://hub.test/api/release", { method: "POST", body: JSON.stringify({ install: deliveryId }) }));
const settle = () => new Promise((r) => setTimeout(r, 20));
const approvals = async (name: string) => (await gateState(`release:${SHA}`, "production", { kind: "all" })).approvals.map((a) => a.name).filter((n) => n === name);

beforeAll(async () => {
  const iss = `https://idp-${Math.random()}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "avery" }]));
  vi.stubEnv("NEXT_PUBLIC_AFK_VERSION", RUNNING);
  const tag = Math.random().toString(36).slice(2);
  await db.addGroupMapping({ value: `prd-${tag}`, scope: { kind: "all" }, role: "production", by: null });
  state.actor = await signInOnHub({ issuer: iss, subject: "lee", name: "Lee Hart", email: null, groups: [`prd-${tag}`], signedInAt: new Date().toISOString() });

  const p = await db.createProduct(`afk press ${tag}`);
  for (const name of ["afk", "afk-deploy"]) await db.createProductRepo(p.id, name);
  const spec: HelmTargetSpec = { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "hub", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" } };
  await db.putDeliveryTarget(p.id, "hub", spec);
  vi.stubEnv("AFK_RELEASE_TARGET", `${p.slug}/hub`);
  const build = await db.startReleaseBuild({ productId: p.id, sha: SHA, cellId: "cell-1" });
  await db.finishReleaseBuild(build.id, { state: "built" });
  const d = await db.recordEvaluation({ productId: p.id, target: "hub", version: DEPLOY, changes: [], changeText: "~ hub", pins: {}, sessionId: null, job: null });
  await db.prepareReleaseBuild(build.id, { deployCommit: DEPLOY, deliveryId: d.id });
  deliveryId = d.id;
});
afterAll(() => vi.unstubAllEnvs());

describe("Install now's press on a hub (AFK-4610)", () => {
  it("is refused on the gates Releases keeps, and judges nothing afresh on the request", async () => {
    state.kept = [{ key: "range", met: false, label: "range review: a release Verify is reading 6 commits since 531569f" }];
    const refused = await press();
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { unmet: string[] }).unmet).toEqual(["range review: a release Verify is reading 6 commits since 531569f"]);
    expect(state.fresh).toHaveLength(0);
    expect(await approvals("Lee Hart")).toEqual([]);
  });

  it("answers within 2 s while the fresh judgement is held open, and shows Installing with its step from then on", async () => {
    // A reading still on its way refuses nothing: the confirm judges afresh behind the answer.
    state.kept = null;
    const t0 = Date.now();
    const res = await press();
    expect(res.status).toBe(202);
    expect(Date.now() - t0).toBeLessThan(2000);
    await settle();
    expect(state.fresh).toHaveLength(1);

    const pending = await hubReleaseSummary();
    expect(pending?.phase).toBe("installing");
    expect(pending?.install).toMatchObject({ target: SHA.slice(0, 12), line: "judging the hub's gates" });
    expect(pending?.install?.startedAt).toBeTruthy();

    // A second press can't land on the same delivery meanwhile.
    const again = await press();
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toBe("Install now is already installing afk 0123456: the step shows on the panel");

    // The gates pass: the confirming call runs, and its judging is the step.
    state.fresh.shift()!.resolve({ evidence: [{ key: "range", label: "range review: passed", met: true }], chained: true });
    await settle();
    expect(state.confirms).toHaveLength(1);
    state.confirms[0].onStep!("judging the chain step");
    expect((await hubReleaseSummary())?.install?.line).toBe("judging the chain step");

    // Running, the delivery's own line takes over, and its end shows as the delivery does.
    await db.updateDelivery(deliveryId, { state: "running", confirmedAt: new Date().toISOString() });
    expect((await hubReleaseSummary())?.phase).toBe("installing");
    await db.updateDelivery(deliveryId, { state: "failed", output: "publishing images\n✗ the install pack is 2,261 KiB, more than its 900 KiB limit", finishedAt: new Date().toISOString() });
    state.confirms.shift()!.resolve({ state: "failed" });
    await settle();
    const failed = await hubReleaseSummary();
    expect(failed?.phase).toBe("failed");
    expect(failed?.failure?.reason).toBe("The hub delivery failed: the install pack is 2,261 KiB, more than its 900 KiB limit");
  });
});

describe("a press the fresh judgement refuses behind the answer (AFK-4610, AFK-4353)", () => {
  it("leaves the delivery evaluated with the gates in words, keeps the approval, and confirms on a press once they pass", async () => {
    const d = await db.getDelivery(deliveryId);
    const again = await db.recordEvaluation({ productId: d!.productId, target: "hub", version: DEPLOY, changes: [], changeText: "~ hub", pins: {}, sessionId: null, job: null });
    const build = (await db.listReleaseBuilds(d!.productId, { limit: 5 }))[0];
    await db.prepareReleaseBuild(build.id, { deployCommit: DEPLOY, deliveryId: again.id });
    deliveryId = again.id;
    state.kept = [];

    expect((await press()).status).toBe(202);
    await settle();
    state.fresh.shift()!.resolve({ evidence: [{ key: "journeys-replayed", label: "journeys replayed: 1 journey replaying against 0123456", met: false }], chained: true });
    await settle();
    expect(state.confirms).toHaveLength(0);
    expect((await db.getDelivery(deliveryId))?.state).toBe("evaluated");
    const summary = await hubReleaseSummary();
    expect(summary?.phase).toBe("available");
    expect(summary?.hub?.pressed?.error).toBe(
      "Install now didn't start: afk 0123456 waits on the hub's gates: journeys replayed: 1 journey replaying against 0123456. Your approval stands, so pressing again once they pass installs it.",
    );
    expect(await approvals("Lee Hart")).toEqual(["Lee Hart"]);

    expect((await press()).status).toBe(202);
    await settle();
    state.fresh.shift()!.resolve({ evidence: [], chained: true });
    await settle();
    expect(state.confirms.map((c) => c.deliveryId)).toEqual([deliveryId]);
  });
});

describe("a prepared release 21 builds behind the newest (AFK-4358)", () => {
  it("still offers Install now, and a press finds its build and confirms it", async () => {
    const d = await db.getDelivery(deliveryId);
    const productId = d!.productId;
    const prepared = (await db.listReleaseBuilds(productId, { limit: 5 }))[0];
    const again = await db.recordEvaluation({ productId, target: "hub", version: DEPLOY, changes: [], changeText: "~ hub", pins: {}, sessionId: null, job: null });
    await db.prepareReleaseBuild(prepared.id, { deployCommit: DEPLOY, deliveryId: again.id });
    deliveryId = again.id;
    for (let i = 0; i < 21; i++) {
      await new Promise((r) => setTimeout(r, 2));
      const b = await db.startReleaseBuild({ productId, sha: String(i % 10).repeat(40), cellId: "cell-1" });
      await db.finishReleaseBuild(b.id, { state: "failed" });
    }
    expect((await db.listReleaseBuilds(productId, { limit: 20 })).some((b) => b.id === prepared.id)).toBe(false);

    const summary = await hubReleaseSummary();
    expect(summary?.phase).toBe("available");
    expect(summary?.hub?.prepared).toMatchObject({ buildId: prepared.id, deliveryId: again.id, state: "evaluated" });

    state.kept = [];
    const before = state.confirms.length;
    expect((await press()).status).toBe(202);
    await settle();
    state.fresh.shift()!.resolve({ evidence: [], chained: true });
    await settle();
    expect(state.confirms.slice(before).map((c) => c.deliveryId)).toEqual([deliveryId]);
  });
});

// AFK-5520: preparing is the ops manager's alone, and Install now stays a Production approver's press, the switch thrown or not.
describe("a person's press on a hub once Prepare has left it (AFK-5520)", () => {
  it("refuses a person's Prepare, and leaves the prepared release as it was", async () => {
    const before = (await hubReleaseSummary())?.hub?.prepared;
    const newest = (await db.listReleaseBuilds((await db.getDelivery(deliveryId))!.productId, { limit: 1 }))[0];
    const res = await POST(new Request("http://hub.test/api/release", { method: "POST", body: JSON.stringify({ prepare: newest.id }) }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("say install: the ops manager prepares each hub release, and Install now installs the one it prepared");
    expect((await hubReleaseSummary())?.hub?.prepared).toMatchObject({ buildId: before!.buildId, deliveryId: before!.deliveryId, state: "evaluated" });
  });

  it("installs on a Production approver's press while the kill switch is thrown, as that person's press", async () => {
    await recordKillSwitchAct({ act: "engage", person: state.actor, why: "a press test" });
    try {
      expect((await killSwitchEngaged())?.act).toBe("engage");
      // The press before ends first, so this one isn't refused as under way.
      for (const c of state.confirms.splice(0)) c.resolve({ state: "evaluated" });
      await settle();
      state.kept = [];
      const res = await press();
      expect([res.status, await res.json()]).toEqual([202, { ok: true }]);
      await settle();
      state.fresh.shift()!.resolve({ evidence: [], chained: true });
      await settle();
      // A person is no job, and deliveryGate lets a person's press past the switch on `ask` and `ask-destructive` (gate.test.ts).
      expect(state.confirms.map((c) => [c.deliveryId, c.who])).toEqual([[deliveryId, expect.objectContaining({ sessionId: null, job: null, person: "Lee Hart" })]]);
    } finally {
      await recordKillSwitchAct({ act: "release", person: state.actor, why: "the press test ended" });
    }
  });
});
