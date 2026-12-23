/**
 * A Delivery item holding afk's next release (AFK-14846): afk's own prepare
 * stamps the delivery whose item alone keeps the newest build back, the
 * first tick only, and the next release's hold and the item's pane read
 * that stamp. Built from the board's rows of 22 Dec 2026: hub-infra's
 * evaluation at afk-deploy d115556 in the release target's cluster, its item
 * 5037c817 stored at 10:49 and replaced on the same evaluation by 7f0c42a2
 * at 00:05, approved at 01:36.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec, TerraformJobTargetSpec } from "./domain/releases";

vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-next-hold-item-"));
});

// As proposed-deliveries-prepare.test.ts: the subject's git starts from a small process of the file's own (AFK-6046).
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

/** Staging's hold read as afk soaking its candidate again after a spell crossed its targets (AFK-12235), where a case sets `from`. */
const soak = vi.hoisted(() => ({ again: null as string | null }));
vi.mock("./delivery/candidates", async (original) => {
  const m = await original<typeof import("./delivery/candidates")>();
  const stagingHold: typeof m.stagingHold = async (...args) => {
    const hold = await m.stagingHold(...args);
    return soak.again && hold.candidate ? { ...hold, soak: { state: "again", from: soak.again } as never } : hold;
  };
  return { ...m, stagingHold };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/deferred-questions")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/release-builds")), ...(await import("./store/bound/chains")), ...(await import("./store/bound/ops")) };
const { startRepos, world } = await import("./proposed-deliveries-testing");
const { afkPrepareDue } = await import("./proposed-deliveries-prepare");
const { readNextHold, releaseWaitOf } = await import("./versions-read");
const { afkItemSubject } = await import("./afk-jobs");
const { forgetKept, keptReads } = await import("./releases-kept");
const { putReleaseHold } = await import("./release-hold");
const { withReleaseHeld } = await import("./tools/delivery");

beforeAll(startRepos);

afterEach(() => {
  soak.again = null;
  delete process.env.AFK_RELEASE_TARGET;
  delete process.env.AFK_HUB;
});

const SIGNED = { hub: { repository: "release/hub", digest: "sha256:1", tag: "t", signature: "sha256:s" } };
const BOTH = new Map<string, unknown>([["hub", {}], ["stg-hub", {}]]);

/** A hub whose lines name afk on both steps, hub-infra in hub's cluster, and a signed build staging is free to take. */
async function hub() {
  const w = await world();
  process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
  process.env.AFK_HUB = "1";
  // Staging installs into a cluster of its own, as afk-stg does, so a delivery to it holds nothing in hub's.
  const helm = (script: string, rung: "staging" | "production"): HelmTargetSpec =>
    ({ kind: "helm", repo: "deploy", script, context: rung === "staging" ? "stg" : "colima", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" }, place: { installation: rung === "staging" ? "Acme's staging" : "Acme's hub", rung, group: "acme" } }) as HelmTargetSpec;
  await db.putDeliveryTarget(w.product.id, "stg-hub", helm("deploy/hub/install.sh stg-hub", "staging"));
  await db.putDeliveryTarget(w.product.id, "hub", helm("deploy/hub/install.sh hub", "production"));
  const infra: TerraformJobTargetSpec = { kind: "terraform-job", repo: "deploy", directory: "terraform", context: "colima", cluster: "colima", namespace: "afk-terraform", credential: null, health: null };
  await db.putDeliveryTarget(w.product.id, "hub-infra", infra);
  // A target of the product outside hub's cluster.
  await db.putDeliveryTarget(w.product.id, "elsewhere", { ...infra, context: "other", cluster: "other" });
  await db.putDeliveryChain(w.product.id, "hub", { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [] }] }, "deploy", w.deploy0);
  const b = await db.startReleaseBuild({ productId: w.product.id, sha: w.afk0, cellId: "cell" });
  await db.finishReleaseBuild(b.id, { state: "built", images: SIGNED as never });
  /** One tick of afk's promotion at `at`, stamping as `promote.ts` does, at the tick's time. */
  const tick = async (at: string) =>
    await afkPrepareDue(w.product, await db.listReleaseBuilds(w.product.id, { limit: 20 }), BOTH, {
      woken: (subject, since) => db.opsWokenFor(w.product.id, "prepare", subject, since),
      stamp: async (subject) => void (await db.recordOpsWake(w.product.id, "prepare", subject, at)),
      refused: async () => false,
    });
  /** A Delivery item the ops manager stores on `d`. */
  const item = async (d: { target: string; version: string; changeText: string; sessionId: string | null }) =>
    await db.deferQuestion({
      productId: w.product.id,
      todoId: null,
      sessionId: d.sessionId!,
      question: `Deliver ${d.version.slice(0, 7)} to ${d.target}`,
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "afk", target: d.target, version: d.version, changeSet: d.changeText, what: "closes port 22" } },
    });
  return { ...w, build: b, tick, item };
}

describe("a Delivery item holding afk's next release (AFK-14846)", () => {
  it("is stamped at the first tick that found it holding the newest build, kept by the delivery when another item replaces it, and read until it is answered", async () => {
    forgetKept();
    const w = await hub();
    const d = await w.evaluated("hub-infra", w.deploy0);
    // With no item standing, afk takes the newest build.
    expect(await w.tick("2026-12-22T10:48:00.000Z")).toMatchObject({ build: { id: w.build.id } });
    const first = await w.item(d);
    // 10:50, the first tick after the item was stored at 10:49: afk would take the build but for it.
    expect(await w.tick("2026-12-22T10:50:00.000Z")).toBeNull();
    expect(await w.tick("2026-12-22T10:51:00.000Z")).toBeNull();
    expect(await db.opsFirstWoken(w.product.id, "prepare", [afkItemSubject(d.id)])).toEqual(new Map([[afkItemSubject(d.id), "2026-12-22T10:50:00.000Z"]]));
    // 00:05: the ops manager stores 7f0c42a2 on the same evaluation in 5037c817's place.
    await db.withdrawDeferredQuestion(first.id, "stored again after the sitting");
    const second = await w.item(d);
    expect(await w.tick("2026-12-23T00:06:00.000Z")).toBeNull();
    expect(await db.opsWokenFor(w.product.id, "prepare", afkItemSubject(d.id), "2026-12-22T10:51:00.000Z")).toBe(false);
    const since = "2026-12-22T10:50:00.000Z";
    expect(await readNextHold(w.product.id)).toEqual({ kind: "item", items: [{ delivery: d.id, target: "hub-infra", version: w.deploy0, since, item: second.id }] });
    expect(await releaseWaitOf(second)).toBe(since);
    expect(await releaseWaitOf((await db.getDeferredQuestion(first.id))!)).toBeNull();
    // 01:36: approved. An accepted item waits on its identical call, and is no longer "on approval of".
    await db.answerDeferredQuestion(second.id, ["Accept"], null);
    expect(await readNextHold(w.product.id)).toBeNull();
    expect(await releaseWaitOf((await db.getDeferredQuestion(second.id))!)).toBeNull();
    // The kept reading Releases takes drops on the answer: read with the item as it stood before it, the pane line is gone too.
    expect(await releaseWaitOf(second)).toBeNull();
  });

  it("leads with staging's own holds, then the release hold, and only then the item", async () => {
    forgetKept();
    const w = await hub();
    const d = await w.evaluated("hub-infra", w.deploy0);
    await w.item(d);
    expect(await w.tick("2026-12-22T10:50:00.000Z")).toBeNull();
    const kind = async () => (await readNextHold(w.product.id))?.kind ?? null;
    expect(await kind()).toBe("item");
    const stg = await w.evaluated("stg-hub", w.deploy0);
    await db.updateDelivery(stg.id, { state: "running", confirmedAt: new Date().toISOString() });
    expect(await kind()).toBe("running");
    await db.updateDelivery(stg.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect(await kind()).toBe("holds");
    soak.again = "2026-12-22T09:00:00.000Z";
    expect(await kind()).toBe("soaking-again");
    soak.again = null;
    const took = await w.evaluated("hub", w.deploy0, { job: "afk-promotion" });
    await db.updateDelivery(took.id, { state: "delivered", confirmedAt: new Date().toISOString(), finishedAt: new Date().toISOString() });
    expect(await kind()).toBe("item");
    await putReleaseHold(w.product.id, { until: { kind: "time", at: new Date(Date.now() + 3_600_000).toISOString() }, why: "The cells move to a new pool first.", setAt: new Date().toISOString(), setBy: null });
    expect(await kind()).toBe("release-hold");
  });

  it("names the item holding longest first, each with its own time, and counts nothing a running delivery also holds", async () => {
    forgetKept();
    const w = await hub();
    const infra = await w.evaluated("hub-infra", w.deploy0);
    const a = await w.item(infra);
    expect(await w.tick("2026-12-22T10:50:00.000Z")).toBeNull();
    const fence = await w.evaluated("fence", w.deploy0);
    const b = await w.item(fence);
    expect(await w.tick("2026-12-22T11:00:00.000Z")).toBeNull();
    const hold = await readNextHold(w.product.id);
    expect(hold).toEqual({
      kind: "item",
      items: [
        { delivery: infra.id, target: "hub-infra", version: w.deploy0, since: "2026-12-22T10:50:00.000Z", item: a.id },
        { delivery: fence.id, target: "fence", version: w.deploy0, since: "2026-12-22T11:00:00.000Z", item: b.id },
      ],
    });
    expect(await releaseWaitOf(b)).toBe("2026-12-22T11:00:00.000Z");
    // A delivery running in the cluster holds the prepare too: the row reads as it does at main, and the tick stamps nothing new.
    forgetKept();
    const running = await w.evaluated("elsewhere", w.deploy0);
    await db.putDeliveryTarget(w.product.id, "elsewhere", { kind: "terraform-job", repo: "deploy", directory: "terraform", context: "colima", cluster: "colima", namespace: "afk-terraform", credential: null, health: null });
    await db.updateDelivery(running.id, { state: "running", confirmedAt: new Date().toISOString() });
    expect(await readNextHold(w.product.id)).toBeNull();
  });

  it("counts no Question naming the delivery and no role's verdict wait, and stamps nothing for them", async () => {
    forgetKept();
    const w = await hub();
    const d = await w.evaluated("hub-infra", w.deploy0);
    // A role put the change set to the user in its own words: a Question naming the delivery holds the prepare, but is no item.
    const named = await db.deferQuestion({ productId: w.product.id, todoId: null, sessionId: d.sessionId!, question: `May I deliver ${d.id.slice(0, 8)}?`, options: [{ label: "Yes" }, { label: "No" }] });
    expect(await w.tick("2026-12-22T10:50:00.000Z")).toBeNull();
    expect(await db.opsWokenFor(w.product.id, "prepare", afkItemSubject(d.id))).toBe(false);
    expect(await readNextHold(w.product.id)).toBeNull();
    await db.withdrawDeferredQuestion(named.id, "asked again");
    expect(await w.tick("2026-12-22T10:51:00.000Z")).toMatchObject({ build: { id: w.build.id } });
  });

  it("tells the asker whose item it stores on a target in the release target's cluster that afk prepares no release meanwhile, and no one else", async () => {
    const w = await hub();
    const stored = JSON.stringify({ stored: true, note: "Stored in their Inbox." });
    const holds = "While this item stands, afk prepares no new release of hub, so staging takes no new build until it is answered.";
    for (const target of ["hub-infra", "hub"]) expect(JSON.parse(await withReleaseHeld(w.product, target, stored))).toEqual({ stored: true, note: "Stored in their Inbox.", holds });
    expect(await withReleaseHeld(w.product, "elsewhere", stored)).toBe(stored);
    delete process.env.AFK_RELEASE_TARGET;
    expect(await withReleaseHeld(w.product, "hub-infra", stored)).toBe(stored);
  });

  it("reads nothing for an item on a target outside the release target's cluster", async () => {
    forgetKept();
    const w = await hub();
    const d = await w.evaluated("elsewhere", w.deploy0);
    const q = await w.item(d);
    expect(await releaseWaitOf(q)).toBeNull();
    expect(keptReads(`versions-hold:${w.product.id}`)).toBe(0);
  });
});
