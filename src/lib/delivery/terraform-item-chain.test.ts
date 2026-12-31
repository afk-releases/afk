/**
 * afk's promotions past a Delivery item on a Terraform target (AFK-15276),
 * tick by tick on a real store and real git, from the board's rows of 30 and
 * 31 Dec 2026: hub-infra's delivery 7a0e77a9 with its item cd9db39a unanswered,
 * afk's own evaluation 2ae2cba3 of hub at the commit staging runs, and the
 * next signed build waiting for staging. The picks, the holds, the gate and
 * the confirming calls are afk's own; what an install script does to a
 * cluster is a stand-in, and so is the prepare's writing of afk-deploy.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec, TerraformJobTargetSpec } from "../domain/releases";
import type { TargetAdapter } from "./types";

vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-terraform-item-"));
});

// The subject's git starts from a small process of the file's own (AFK-6046).
vi.mock("node:child_process", async (actual) => (await import("../exec-relay-testing")).execFileStandIn(await actual()));

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

/** What each helm target's cluster runs, by target: an install moves it to its version. */
const runs = vi.hoisted(() => new Map<string, string>());
vi.mock("./helm", async (original) => {
  const helmTarget: TargetAdapter = {
    async evaluate(ctx) {
      const from = runs.get(ctx.target.name) ?? null;
      return { items: from === ctx.version ? [] : [{ adapter: "workload", what: "release", where: ctx.target.name, from, to: ctx.version }], pins: {} };
    },
    execute: async (ctx) => void runs.set(ctx.target.name, ctx.version),
    verify: async () => {},
  };
  return { ...(await original<typeof import("./helm")>()), helmTarget };
});

const db = { ...(await import("../store/bound/chains")), ...(await import("../store/bound/deferred-questions")), ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/ops")), ...(await import("../store/bound/release-builds")), ...(await import("../store/bound/sessions")) };
const { startRepos, world } = await import("../proposed-deliveries-testing");
const { policy } = await import("./delivery-testing");
const { parseOpsSchedule } = await import("../ops-schedule");
const { AFK_PROMOTION } = await import("./gate");
const { confirmDelivery, evaluateDelivery } = await import("./deliver");
const { platformPromoteWorld, promoteProduct } = await import("./promote");

beforeAll(startRepos);
afterEach(() => {
  delete process.env.AFK_RELEASE_TARGET;
  runs.clear();
});

const SIGNED = { hub: { repository: "release/hub", digest: "sha256:1", tag: "t", signature: "sha256:s" } };
const LINES = ["stg-hub", "hub", "hub-bundle", "acme-cell-fence"].map((t) => `deliver: ${t} by afk, ops_manager`).join("\n");

describe("afk's promotions past a Delivery item on hub-infra (AFK-15276)", () => {
  /** Staging runs `held`, hub's own evaluation at it stands with its lines met, and an item for `carded` waits on a person. */
  async function board(carded: "hub-infra" | "hub-bundle" | "tools") {
    const w = await world();
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
    const put = async (name: string, script: string, staging = false) => {
      const spec: HelmTargetSpec = { kind: "helm", repo: "deploy", script, context: staging ? "stg" : "acme", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" }, place: { installation: staging ? "Acme's staging" : "Acme's hub", rung: staging ? "staging" : "production", group: "acme" } } as HelmTargetSpec;
      await db.putDeliveryTarget(w.product.id, name, spec);
      runs.set(name, w.deploy0);
    };
    const infra: TerraformJobTargetSpec = { kind: "terraform-job", repo: "deploy", directory: "terraform", context: "acme", cluster: "acme", namespace: "afk-terraform", credential: null, health: null };
    await db.putDeliveryTarget(w.product.id, "hub-infra", infra);
    // A helm mate in no chain, for an item afk's own promotions never touch.
    await put("tools", "deploy/tools/install.sh hub");
    const release = (sha: string) => ({ "afk.commit": `${sha}\n`, "hub/release.json": JSON.stringify({ commit: sha }), "stg-hub/release.json": JSON.stringify({ commit: sha }) });
    const { sha: before } = await w.landDeploy({ ...release(w.afk0), "hub/values.yaml": "b: 2" });
    const { sha: held } = await w.landDeploy({ "hub/values.yaml": "b: 3" });
    const chains = { hub: ["stg-hub", "hub"], "hub-bundle": ["stg-hub-bundle", "hub-bundle"], "cell-fences": ["stg-cell-fence", "acme-cell-fence"] };
    const scripts: Record<string, string> = { hub: "deploy/hub/install.sh", "hub-bundle": "deploy/cluster-base/install.sh", "cell-fences": "deploy/cell/install.sh" };
    for (const [name, [staging, production]] of Object.entries(chains)) {
      await put(staging, `${scripts[name]} stg-hub`, true);
      await put(production, `${scripts[name]} hub`);
      await db.putDeliveryChain(w.product.id, name, { artefact: name, steps: [{ target: staging, gates: [] }, { target: production, gates: [] }] }, "deploy", w.deploy0);
      for (const [target, version] of [[staging, before], [production, before], [staging, held]]) {
        const d = await w.evaluated(target, version);
        const at = new Date().toISOString();
        await db.updateDelivery(d.id, { state: "delivered", confirmedAt: at, finishedAt: at });
        runs.set(target, version);
      }
    }
    const gates = policy(LINES);
    const hub = await evaluateDelivery(w.product, "hub", held, AFK_PROMOTION, gates);
    // The ops manager's evaluation, waiting on its stored item.
    const ops = await db.createSession("product", w.product.id, "Candidate held", "ops_manager");
    const d = await db.recordEvaluation({ productId: w.product.id, target: carded, version: before, changes: [], changeText: "- azurerm_network_security_rule.ssh_sitting[0]", pins: {}, sessionId: ops.id, job: "ops_manager" });
    const item = await db.deferQuestion({
      productId: w.product.id,
      todoId: null,
      sessionId: ops.id,
      question: `Deliver ${before.slice(0, 7)} to ${carded}`,
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "afk", target: carded, version: before, changeSet: d.changeText, what: "closes port 22" } },
    });
    // The next signed build, an afk commit staging doesn't run.
    const next = await w.land("afk", { "src/app.ts": "// app, next" });
    const build = await db.startReleaseBuild({ productId: w.product.id, sha: next, cellId: "cell" });
    await db.finishReleaseBuild(build.id, { state: "built", images: SIGNED as never });
    const real = await platformPromoteWorld();
    const accepted = { status: "accepted", schedule: parseOpsSchedule(`\`\`\`ops-schedule\n${LINES}\n\`\`\`\n`)!.schedule } as unknown as Awaited<ReturnType<typeof real.policy>>;
    let prepared = "";
    const tick = () =>
      promoteProduct(w.product, {
        ...real,
        policy: async () => accepted,
        evaluate: (p, target, version, who) => evaluateDelivery(p, target, version, who, gates),
        confirm: (p, id, carried, who) => confirmDelivery(p, id, carried, who, undefined, { world: gates }),
        // What the release train's prepare leaves: afk-deploy naming the build, and hub evaluated there as afk, through the gate.
        prepare: async (p, due) => {
          ({ sha: prepared } = await w.landDeploy(release(due.build!.sha)));
          const e = await evaluateDelivery(p, "hub", prepared, AFK_PROMOTION, gates);
          await db.prepareReleaseBuild(due.build!.id, { deployCommit: prepared, deliveryId: e.id });
        },
      });
    /** The newest delivery of `target` at `version`, by its state. */
    const stateAt = async (target: string, version: string) => (await db.listDeliveries(w.product.id, { target, version, limit: 1 }))[0]?.state ?? null;
    return { ...w, held, hub, d, item, tick, stateAt, prepared: () => prepared };
  }

  it("confirms hub, prepares and stages the next build, and promotes the bundle and the fence, while the item stands unanswered", async () => {
    const w = await board("hub-infra");
    for (let i = 0; i < 4; i++) await w.tick();
    expect((await db.getDelivery(w.hub.id))!.state).toBe("delivered");
    expect(w.prepared()).not.toBe("");
    expect(await w.stateAt("stg-hub", w.prepared())).toBe("delivered");
    expect(await w.stateAt("hub-bundle", w.held)).toBe("delivered");
    expect(await w.stateAt("acme-cell-fence", w.held)).toBe("delivered");
    // The item was never taken out: it and its evaluation stand as they did.
    expect((await db.getDelivery(w.d.id))!.state).toBe("evaluated");
    expect(await db.getDeferredQuestion(w.item.id)).toMatchObject({ answeredAt: null, withdrawnAt: null });
  });

  it("confirms and prepares nothing in the cluster while the item is on a helm mate", async () => {
    const w = await board("tools");
    for (let i = 0; i < 2; i++) await w.tick();
    expect((await db.getDelivery(w.hub.id))!.state).toBe("evaluated");
    expect(w.prepared()).toBe("");
    expect(await w.stateAt("acme-cell-fence", w.held)).toBeNull();
  });

  it("leaves an item on the step's own target standing where its promotion at a newer version is refused, and counts the try (AFK-15292)", async () => {
    const w = await board("hub-bundle");
    // The second tick falls inside the gap after the first's try, so it tries nothing.
    for (let i = 0; i < 2; i++) {
      await w.tick();
      expect(await db.getDelivery(w.d.id)).toEqual(w.d);
      expect(await db.getDeferredQuestion(w.item.id)).toMatchObject({ answeredAt: null, withdrawnAt: null });
      expect(await db.listDeliveries(w.product.id, { target: "hub-bundle", version: w.held, limit: null })).toMatchObject([
        { state: "refused", job: "afk_promotion", what: expect.stringMatching(/^afk's promotion: hub-bundle at /), judgement: expect.stringContaining("an evaluation now would void it") },
      ]);
    }
    // Still standing, the item holds its mates in the cluster.
    expect(await w.stateAt("acme-cell-fence", w.held)).toBeNull();
  });
});
