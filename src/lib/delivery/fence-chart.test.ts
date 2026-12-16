/**
 * A production cell fence takes only a render staging's fence ran (AFK-11285),
 * on real git and the store: the c49d46f case, where staging's fence rendered
 * its candidate under one afk-cell chart and a release then moved both hubs
 * to another. Staging's candidate goes stale and is freed, afk's promotion
 * evaluates staging's fence again at main, and the production step waits
 * until staging has delivered under the chart the production hub names.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { EvidenceItem } from "../domain/declared-tools";
import type { HelmTargetSpec } from "../domain/releases";

vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-fence-chart-"));
});

// The subject's git, through `run` in delivery/exec.ts, starts from a small process of the file's own (AFK-6046).
vi.mock("node:child_process", async (actual) => (await import("../exec-relay-testing")).execFileStandIn(await actual()));

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/chains")) };
const { startRepos, world } = await import("../proposed-deliveries-testing");
const { promotions, stagingHold, stagingStepFor, staleStagingFences } = await import("./candidates");

beforeAll(startRepos);

afterEach(() => {
  delete process.env.AFK_RELEASE_TARGET;
});

const none = async () => ({ evidence: [] as EvidenceItem[] });
const notRefused = async () => false;
const values = (chart: string) => `cells:\n  chart:\n    version: ${chart}\n`;
/** What deploy/cell/install.sh prints of the chart it rendered. */
const fenceOutput = (chart: string) => `deploy/cell/install.sh stg from afk at aaa, which afk.commit names\nthe fence and the cell at afk-cell ${chart}, which the hub names (sha256:abc)\n`;

async function chained() {
  const w = await world();
  process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
  const helm = (script: string, rung: "staging" | "production", from?: string): HelmTargetSpec =>
    ({ kind: "helm", repo: "deploy", script, context: "colima", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" }, place: { installation: "Acme's", rung, group: "acme" }, ...(from ? { images: { repo: "afk", from: { hub: from } } } : {}) }) as HelmTargetSpec;
  await db.putDeliveryTarget(w.product.id, "stg-hub", helm("deploy/hub/install.sh stg-hub", "staging", "stg-hub/release.json#commit"));
  await db.putDeliveryTarget(w.product.id, "hub", helm("deploy/hub/install.sh hub", "production", "hub/release.json#commit"));
  await db.putDeliveryTarget(w.product.id, "stg-cell-fence", helm("deploy/cell/install.sh stg", "staging"));
  await db.putDeliveryTarget(w.product.id, "devsquad-cell-fence", helm("deploy/cell/install.sh devsquad", "production"));
  await db.putDeliveryChain(w.product.id, "hub", { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [] }] }, "deploy", w.deploy0);
  await db.putDeliveryChain(w.product.id, "cell-fences", { artefact: "cell-fences", steps: [{ target: "stg-cell-fence", gates: [] }, { target: "devsquad-cell-fence", gates: [] }] }, "deploy", w.deploy0);
  // Each delivery finishes a second after the one before, so which ended first never ties.
  let tick = Date.now();
  const later = () => new Date((tick += 1000)).toISOString();
  /** `target` delivered at `version`, with the output its script printed. */
  const delivered = async (target: string, version: string, output: string | null = null) => {
    const d = await w.evaluated(target, version);
    const at = later();
    await db.updateDelivery(d.id, { state: "delivered", output, confirmedAt: at, finishedAt: at });
    return d;
  };
  /** `target` recorded delivered at `version` with nothing executed, as deliver.ts records an empty change set (AFK-3125). */
  const recorded = (target: string, version: string) => delivered(target, version, `${target} already runs ${version.slice(0, 7)}: nothing changes, so nothing was executed`);
  /**
   * `target` delivered at `version` by a confirming call that went with an empty change set (AFK-14209): its deliverer
   * installed nothing, then verify and the check printed their lines, none naming a chart. `cut` leaves the output's
   * first line off, as a long round's tail does.
   */
  const installedNothing = async (target: string, version: string, cut = false) => {
    const d = await w.evaluated(target, version, { empty: true, job: "afk_promotion" });
    const lines = ["nothing changes, so nothing is installed", `deploy/cell/install.sh stg at ${version.slice(0, 7)}: nothing left to change`, "deploy/cell/install.sh stg (check):", "  fence probe: all 21 routes held", `✓ ${target} runs ${version.slice(0, 7)}`];
    const at = later();
    await db.updateDelivery(d.id, { state: "delivered", output: (cut ? lines.slice(1) : lines).join("\n"), confirmedAt: at, finishedAt: at });
    return d;
  };
  /** A release on both hubs: afk-deploy's commit naming `chart` in each hub's values. */
  const release = (n: string, chart: string) =>
    w.land("deploy", { "stg-hub/release.json": `{"commit":"${n}"}`, "hub/release.json": `{"commit":"${n}"}`, "stg-hub/values.yaml": values(chart), "hub/values.yaml": values(chart) });
  const step = async () => stagingStepFor(await db.listDeliveryChains(w.product.id), await db.listDeliveryTargets(w.product.id), "stg-cell-fence")!;
  return { ...w, delivered, recorded, installedNothing, later, release, step };
}

describe("a production fence takes only a render staging's fence ran (AFK-11285)", () => {
  it("drives the c49d46f case: staging's candidate rendered under 0.3.377, then a release moves both hubs to 0.3.382", async () => {
    const w = await chained();
    const d1 = await w.release("r1", "0.3.377");
    await w.delivered("stg-hub", d1);
    await w.delivered("hub", d1);
    const c49 = await w.land("deploy", { "cells/stg/values.yaml": "a: 1" });
    await w.delivered("stg-cell-fence", c49, fenceOutput("0.3.377"));
    // Under one chart on both hubs, staging holds its candidate and the production step may take it.
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: false });
    expect(await staleStagingFences(w.product)).toEqual([]);
    expect((await promotions(w.product, none)).due).toMatchObject([{ target: "devsquad-cell-fence", version: c49 }]);

    // The prepare moves the chart, and staging's hub takes it: staging's candidate is stale, and freed.
    const d2 = await w.release("r2", "0.3.382");
    await w.delivered("stg-hub", d2);
    const stale = "stg-cell-fence's candidate " + c49.slice(0, 7) + " rendered afk-cell 0.3.377, and stg-hub names afk-cell 0.3.382 now";
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: true, why: stale });
    expect(await staleStagingFences(w.product)).toEqual([{ target: "stg-cell-fence", version: c49, why: stale }]);

    // The press: the hub names 0.3.382, and Dev Squad's step waits rather than take c49d46f under it.
    await w.delivered("hub", d2);
    const p = await promotions(w.product, none);
    expect(p.due).toEqual([]);
    expect(p.held).toMatchObject([{ target: "devsquad-cell-fence", version: c49, heldBy: `stg-cell-fence rendered ${c49.slice(0, 7)} under afk-cell 0.3.377, and hub names afk-cell 0.3.382, so devsquad-cell-fence goes only at a version stg-cell-fence has delivered under afk-cell 0.3.382` }]);

    // While afk's own evaluation of staging's fence stands, it isn't offered again.
    const again = await w.evaluated("stg-cell-fence", d2, { job: "afk_promotion" });
    expect(await staleStagingFences(w.product)).toEqual([]);
    // Delivered under the new chart, staging holds a fresh candidate, and the production step takes that.
    const at = w.later();
    await db.updateDelivery(again.id, { state: "delivered", output: fenceOutput("0.3.382"), confirmedAt: at, finishedAt: at });
    expect(await staleStagingFences(w.product)).toEqual([]);
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: false });
    expect((await promotions(w.product, none)).due).toMatchObject([{ target: "devsquad-cell-fence", version: d2 }]);
  });

  it("reads nothing stale while staging's hub is being delivered, and holds the production step while the hub is", async () => {
    const w = await chained();
    const d1 = await w.release("r1", "0.3.377");
    await w.delivered("stg-hub", d1);
    await w.delivered("hub", d1);
    const c49 = await w.land("deploy", { "cells/stg/values.yaml": "a: 1" });
    await w.delivered("stg-cell-fence", c49, fenceOutput("0.3.377"));
    const d2 = await w.release("r2", "0.3.382");
    const stg = await w.evaluated("stg-hub", d2);
    await db.updateDelivery(stg.id, { state: "running", confirmedAt: new Date().toISOString() });
    expect(await staleStagingFences(w.product)).toEqual([]);
    const hub = await w.evaluated("hub", d2);
    await db.updateDelivery(hub.id, { state: "running", confirmedAt: new Date().toISOString() });
    expect((await promotions(w.product, none)).held).toMatchObject([{ target: "devsquad-cell-fence", heldBy: `a delivery to hub runs, which moves the afk-cell chart a fence renders, so devsquad-cell-fence goes at ${c49.slice(0, 7)} once it has ended` }]);
  });
  it("reads a staging record with nothing executed as the render it stands on, so an unchanged chart neither holds nor restages", async () => {
    const w = await chained();
    const d1 = await w.release("r1", "0.3.377");
    await w.delivered("stg-hub", d1);
    await w.delivered("hub", d1);
    const c49 = await w.land("deploy", { "cells/stg/values.yaml": "a: 1" });
    await w.delivered("stg-cell-fence", c49, fenceOutput("0.3.377"));
    await w.delivered("devsquad-cell-fence", c49, fenceOutput("0.3.377"));
    // A landing that changes only production's cell values: staging's fence records it with nothing executed (AFK-7071).
    const only = await w.land("deploy", { "cells/devsquad/values.yaml": "b: 1" });
    await w.recorded("stg-cell-fence", only);
    expect(await staleStagingFences(w.product)).toEqual([]);
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: false });
    const p = await promotions(w.product, none);
    expect(p.held).toEqual([]);
    expect(p.due).toMatchObject([{ target: "devsquad-cell-fence", version: only }]);
  });

  it("reads a record made before staging's hub moved as the old render, and one made after as the hub's chart, so a restage that records empty is stale no more", async () => {
    const w = await chained();
    const d1 = await w.release("r1", "0.3.377");
    await w.delivered("stg-hub", d1);
    await w.delivered("hub", d1);
    const c49 = await w.land("deploy", { "cells/stg/values.yaml": "a: 1" });
    await w.delivered("stg-cell-fence", c49, fenceOutput("0.3.377"));
    const only = await w.land("deploy", { "cells/devsquad/values.yaml": "b: 1" });
    // More empty records in a row than one page of deliveries holds: the read pages back to the render that executed.
    for (let i = 0; i < 21; i++) await w.recorded("stg-cell-fence", only);
    const d2 = await w.release("r2", "0.3.382");
    await w.delivered("stg-hub", d2);
    await w.delivered("hub", d2);
    // Recorded under 0.3.377, before staging's hub moved: it stands on the render before it, which is stale.
    const stale = `stg-cell-fence's candidate ${only.slice(0, 7)} rendered afk-cell 0.3.377, and stg-hub names afk-cell 0.3.382 now`;
    expect(await staleStagingFences(w.product)).toEqual([{ target: "stg-cell-fence", version: only, why: stale }]);
    expect((await promotions(w.product, none)).held).toMatchObject([{ target: "devsquad-cell-fence", version: only }]);
    // afk's restage at main finds nothing to change under 0.3.382: that record stands on 0.3.382, so nothing is stale and the production step takes it.
    await w.recorded("stg-cell-fence", d2);
    expect(await staleStagingFences(w.product)).toEqual([]);
    const p = await promotions(w.product, none);
    expect(p.held).toEqual([]);
    expect(p.due).toMatchObject([{ target: "devsquad-cell-fence", version: d2 }]);
  });

  it("reads afk's restage that went and installed nothing as the hub's chart, so it restages once and the production step takes it (AFK-14209)", async () => {
    const w = await chained();
    const d1 = await w.release("r1", "0.3.377");
    await w.delivered("stg-hub", d1);
    await w.delivered("hub", d1);
    const b1a = await w.land("deploy", { "cells/stg/values.yaml": "a: 1" });
    await w.delivered("stg-cell-fence", b1a, fenceOutput("0.3.377"));
    const d2 = await w.release("r2", "0.3.382");
    await w.delivered("stg-hub", d2);
    await w.delivered("hub", d2);
    expect(await staleStagingFences(w.product)).toMatchObject([{ target: "stg-cell-fence", version: b1a }]);
    // afk's restage at main finds nothing to change under 0.3.382, and its confirming call goes: nothing is installed, then the check runs.
    await w.installedNothing("stg-cell-fence", d2);
    expect(await staleStagingFences(w.product)).toEqual([]);
    expect(await stagingHold(w.product, await w.step(), notRefused)).toMatchObject({ free: false });
    const p = await promotions(w.product, none);
    expect(p.held).toEqual([]);
    expect(p.due).toMatchObject([{ target: "devsquad-cell-fence", version: d2 }]);
    // A round whose output lost its first line to the tail it keeps still reads by its empty change set.
    const tip = await w.land("deploy", { "cells/devsquad/values.yaml": "c: 1" });
    await w.installedNothing("stg-cell-fence", tip, true);
    expect(await staleStagingFences(w.product)).toEqual([]);
    expect((await promotions(w.product, none)).due).toMatchObject([{ target: "devsquad-cell-fence", version: tip }]);
  });

  it("pages back past rounds that installed nothing to the render that executed, for one made before staging's hub moved (AFK-14209)", async () => {
    const w = await chained();
    const d1 = await w.release("r1", "0.3.377");
    await w.delivered("stg-hub", d1);
    await w.delivered("hub", d1);
    const c49 = await w.land("deploy", { "cells/stg/values.yaml": "a: 1" });
    await w.delivered("stg-cell-fence", c49, fenceOutput("0.3.377"));
    const only = await w.land("deploy", { "cells/devsquad/values.yaml": "b: 1" });
    // More such rounds in a row than one page of deliveries holds, every other one cut to its tail: the read pages back past each, by its change set, to the render that executed.
    for (let i = 0; i < 21; i++) await w.installedNothing("stg-cell-fence", only, i % 2 === 1);
    const d2 = await w.release("r2", "0.3.382");
    await w.delivered("stg-hub", d2);
    // Installed nothing before staging's hub moved: it stands on 0.3.377, the render before it, which is stale.
    const stale = `stg-cell-fence's candidate ${only.slice(0, 7)} rendered afk-cell 0.3.377, and stg-hub names afk-cell 0.3.382 now`;
    expect(await staleStagingFences(w.product)).toEqual([{ target: "stg-cell-fence", version: only, why: stale }]);
  });
});
