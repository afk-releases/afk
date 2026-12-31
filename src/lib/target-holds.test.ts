import { BY_PLATFORM } from "./domain/todos";
import { describe, expect, it, vi } from "vitest";
import type { Delivery } from "./domain/declared-tools";
import type { DeliveryTarget, HelmTargetSpec, TerraformJobTargetSpec } from "./domain/releases";

/**
 * Who holds a delivery target (AFK-2554), on a real store: each hold `holds`
 * reads, the order it returns them in, and the call it leaves out for a tool
 * asking about its own step.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-holds-"));
  process.env.AFK_HOME = home;
  return { home };
});

const db = { ...(await import("./store/bound/deferred-questions")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/ops")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/tools")) };
const { holds, holdScope, LANDER_GRACE_MS } = await import("./target-holds");
const { heldAgainst } = await import("./delivery/gate");

const MIN = 60_000;
const SHA = "a".repeat(40);

async function world() {
  const product = await db.createProduct(`holds ${Math.random().toString(36).slice(2)}`);
  const spec: TerraformJobTargetSpec = { kind: "terraform-job", repo: "deploy", directory: "terraform", context: "colima", namespace: "afk-terraform", credential: null, health: null };
  await db.putDeliveryTarget(product.id, "hub-infra", spec);
  await db.putDeliveryTarget(product.id, "other", { ...spec, directory: "other" });
  const on = new Set<string>();
  const stillOn = async (id: string) => on.has(id);
  const evaluated = (target: string, sessionId: string, job: string) =>
    db.recordEvaluation({ productId: product.id, target, version: SHA, changes: [], changeText: "~ a change", pins: {}, sessionId, job });
  /** A stored card putting `d` to the user, as `confirmDelivery` draws it. */
  const card = (d: Delivery) =>
    db.deferQuestion({
      productId: product.id,
      todoId: null,
      sessionId: d.sessionId!,
      question: `Deliver ${d.version.slice(0, 7)} to ${d.target}`,
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "afk", target: d.target, version: d.version, changeSet: d.changeText, what: "a change" } },
    });
  const read = (target = "hub-infra", opts: Parameters<typeof holds>[2] = {}) => holds(product, target, { on: stillOn, ...opts });
  return { product, on, read, evaluated, card };
}

describe("who holds a delivery target (AFK-2554)", () => {
  it("is nobody where nothing stands on it", async () => {
    const w = await world();
    expect(await w.read()).toEqual([]);
  });

  it("delivery: a delivery to it is running, and lifts once it ends", async () => {
    const w = await world();
    const d = await w.evaluated("hub-infra", "s-do", "do");
    await db.updateDelivery(d.id, { state: "running" });
    expect(await w.read()).toMatchObject([{ why: "delivery", id: d.id, by: { sessionId: "s-do", job: "do" }, until: null, version: SHA, says: expect.stringContaining("is running") }]);
    expect(await w.read("other")).toEqual([]);
    await db.updateDelivery(d.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect(await w.read()).toEqual([]);
  });

  it("tool: a declared tool's call runs on it as its step, except the call asking", async () => {
    const w = await world();
    const call = await db.recordToolCall({ productId: w.product.id, tool: "terraform-plan", step: "hub-infra", args: {}, command: ["plan"], sessionId: "s-ops", job: "ops_manager", state: "running" });
    expect(await w.read()).toMatchObject([{ why: "tool", id: call.id, by: { job: "ops_manager" }, says: expect.stringContaining("terraform-plan is running on hub-infra") }]);
    expect(await w.read("hub-infra", { exceptToolCall: call.id })).toEqual([]);
    await db.finishToolCall(call.id, { state: "ok", exitCode: 0, output: "" });
    expect(await w.read()).toEqual([]);
  });

  it("card: its evaluation waits on the user's card, its asker still on it or the ops manager", async () => {
    const w = await world();
    const mine = await w.evaluated("hub-infra", "s-do", "do");
    await w.card(mine);
    // Its Do has left: the card stands, but nothing it asked for holds the target.
    expect(await w.read()).toEqual([]);
    w.on.add("s-do");
    expect(await w.read()).toMatchObject([{ why: "card", id: mine.id, by: { sessionId: "s-do" }, says: expect.stringContaining("waits on the user's card") }]);
    // The ops manager's card holds though its wake has ended, since the card's answer revives it.
    const ops = await w.evaluated("hub-infra", "s-ops", "ops_manager");
    await w.card(ops);
    expect(await w.read()).toMatchObject([{ why: "card", id: ops.id, by: { job: "ops_manager" } }]);
  });

  it("card: a card any session of the ops manager stored for its evaluation holds it, until answered, spent or withdrawn (AFK-2784)", async () => {
    const w = await world();
    const d = await w.evaluated("hub-infra", "s-ops", "ops_manager");
    // A later wake of the role put the evaluation on the user's card; the session that evaluated it has ended.
    const later = await db.createSession("product", w.product.id, "Delivery ready", "ops_manager");
    const q = await w.card({ ...d, sessionId: later.id });
    expect(await w.read()).toMatchObject([{ why: "card", id: d.id, says: expect.stringContaining("waits on the user's card") }]);
    // Accepted and not yet spent, it holds, saying it waits on its identical call rather than on the user.
    await db.answerDeferredQuestion(q.id, ["Accept"], null);
    const [held] = await w.read();
    expect(held).toMatchObject({ why: "card", id: d.id, says: expect.stringContaining("was accepted on the user's card and waits for that Accept to be spent") });
    expect(held.says).not.toContain("waits on the user's card,");
    expect(await db.claimDeferredCard(q.id, "holder")).toBe(true);
    await db.spendDeferredClaim(q.id, "holder", async () => null);
    expect((await w.read()).map((h) => h.why)).toEqual(["evaluation"]);
    // Withdrawn, a fresh card of the role holds nothing either.
    const again = await w.card({ ...d, sessionId: later.id });
    expect((await w.read()).map((h) => h.why)).toEqual(["card"]);
    await db.withdrawDeferredQuestion(again.id, "taken back");
    expect((await w.read()).map((h) => h.why)).toEqual(["evaluation"]);
  });

  it("card: another role's card, or a Do's, for the ops manager's evaluation holds nothing as the ops manager's (AFK-2784)", async () => {
    const w = await world();
    await w.evaluated("hub-infra", "s-ops", "ops_manager");
    const lead = await db.createSession("product", w.product.id, "Tech lead", "tech_lead");
    const [d] = await db.evaluatedDeliveries(w.product.id);
    await w.card({ ...d, sessionId: lead.id });
    expect((await w.read()).map((h) => h.why)).toEqual(["evaluation"]);
  });

  it("evaluation: evaluated with no card, by a session still on it or by the ops manager", async () => {
    const w = await world();
    const d = await w.evaluated("hub-infra", "s-do", "do");
    expect(await w.read()).toEqual([]);
    w.on.add("s-do");
    expect(await w.read()).toMatchObject([{ why: "evaluation", id: d.id, version: SHA, says: expect.stringContaining("has not confirmed it yet") }]);
    const ops = await w.evaluated("hub-infra", "s-ops", "ops_manager");
    expect(await w.read()).toMatchObject([{ why: "evaluation", id: ops.id, by: { job: "ops_manager" } }]);
  });

  it("evaluation: afk's promotion, which no session is on, holds as the ops manager's does, named as afk's (AFK-9440)", async () => {
    const w = await world();
    const d = await db.recordEvaluation({ productId: w.product.id, target: "hub-infra", version: SHA, changes: [], changeText: "~ a change", pins: {}, sessionId: null, job: "afk_promotion" });
    expect(await w.read()).toMatchObject([{ why: "evaluation", id: d.id, says: `afk evaluated hub-infra at ${SHA.slice(0, 7)} and has not confirmed it yet (delivery ${d.id})` }]);
  });

  it("landing: a landing on its own repo is queued or running", async () => {
    const w = await world();
    const l = await db.createLanding({ productId: w.product.id, repoName: "deploy", sessionId: "s-do", ref: "T-1", branch: "fix", headSha: SHA });
    expect(await w.read()).toMatchObject([{ why: "landing", id: l.id, by: { ref: "T-1" }, says: expect.stringContaining("T-1's landing on deploy is queued") }]);
    await db.updateLanding(l.id, { state: "running" });
    expect(await w.read()).toMatchObject([{ why: "landing" }]);
    await db.updateLanding(l.id, { state: "landed", landedSha: SHA });
    expect(await w.read()).toEqual([]);
  });

  it("lander: the Do that landed its proposal is still on its todo, for 30 minutes, unless its todo waits on the target", async () => {
    const w = await world();
    const t = await db.createTodo(w.product.id, "a change to hub-infra", { creator: "agent" });
    const l = await db.createLanding({ productId: w.product.id, repoName: "deploy", sessionId: "s-do", ref: t.ref, branch: "fix", headSha: SHA });
    await db.updateLanding(l.id, { state: "landed", landedSha: SHA });
    await db.proposeDelivery(w.product.id, "hub-infra", SHA);
    const landedAt = Date.parse((await db.listDeliveryProposals(w.product.id))[0].landedAt);
    w.on.add("s-do");
    const until = new Date(landedAt + LANDER_GRACE_MS).toISOString();
    expect(await w.read("hub-infra", { now: landedAt + 29 * MIN })).toMatchObject([{ why: "lander", id: l.id, by: { sessionId: "s-do", ref: t.ref }, until }]);
    expect(await w.read("hub-infra", { now: landedAt + 31 * MIN })).toEqual([]);
    await db.setTodoAwait(BY_PLATFORM, t.id, { kind: "delivery", target: "hub-infra", repo: "deploy", commit: SHA });
    expect(await w.read("hub-infra", { now: landedAt + MIN })).toEqual([]);
  });

  it("returns every hold, in order, so none masks another", async () => {
    const w = await world();
    w.on.add("s-do");
    const d = await w.evaluated("hub-infra", "s-do", "do");
    await w.card(d);
    await db.createLanding({ productId: w.product.id, repoName: "deploy", sessionId: "s-x", ref: "T-2", branch: "b", headSha: SHA });
    await db.recordToolCall({ productId: w.product.id, tool: "terraform-plan", step: "hub-infra", args: {}, command: ["plan"], sessionId: null, job: "do", state: "running" });
    expect((await w.read()).map((h) => h.why)).toEqual(["tool", "card", "landing"]);
  });

  it("scopes one delivery at a time to the target where it names no cluster", () => {
    expect(holdScope("p1", { name: "hub-infra", spec: TF })).toBe("p1/hub-infra");
  });
});

const TF: TerraformJobTargetSpec = { kind: "terraform-job", repo: "deploy", directory: "terraform", context: "devsquad", namespace: "afk-terraform", credential: null, health: null };
const HELM: HelmTargetSpec = { kind: "helm", repo: "deploy", script: "deploy/hub/install.sh hub", context: "devsquad", credential: null, health: null };

describe("who holds a target in a cluster (AFK-2419)", () => {
  /**
   * Four targets whose jobs run in one context: hub and hub-bundle install
   * into it, hub-infra's root changes it, and gcp-infra's root changes
   * another cloud alone, so it names no cluster. A fifth, stg-hub, installs
   * into another cluster.
   */
  async function cluster() {
    const w = await world();
    const put = (name: string, spec: DeliveryTarget["spec"]) => db.putDeliveryTarget(w.product.id, name, spec);
    await put("hub", HELM);
    await put("hub-bundle", { ...HELM, script: "deploy/cluster-base/install.sh hub" });
    await put("hub-infra", { ...TF, cluster: "devsquad" });
    await put("gcp-infra", { ...TF, directory: "gcp" });
    await put("stg-hub", { ...HELM, context: "stg" });
    return w;
  }

  it("scopes one delivery at a time to the cluster a target changes: a helm target's context, a root's declared cluster", () => {
    const scope = (name: string, spec: DeliveryTarget["spec"]) => holdScope("p1", { name, spec });
    expect(scope("hub", HELM)).toBe("p1/cluster:devsquad");
    expect(scope("hub-bundle", HELM)).toBe(scope("hub", HELM));
    expect(scope("hub-infra", { ...TF, cluster: "devsquad" })).toBe(scope("hub", HELM));
    // Where a root's job runs says nothing of what it changes.
    expect(scope("gcp-infra", TF)).toBe("p1/gcp-infra");
    expect(scope("stg-hub", { ...HELM, context: "stg" })).toBe("p1/cluster:stg");
    // A target afk doesn't sync, and one of another kind, keep a scope of their own.
    expect(scope("app", { kind: "kubernetes", pointer: { repo: "deploy", branch: "prd" }, sync: { by: "argocd", app: "app", server: "https://argo", credential: null }, registry: null, config: null, migrations: null, health: null })).toBe("p1/app");
  });

  it("delivery: one running to a mate holds every target in the cluster, naming the mate, and lifts once it ends", async () => {
    const w = await cluster();
    const d = await w.evaluated("hub-bundle", "s-ops", "ops_manager");
    await db.updateDelivery(d.id, { state: "running" });
    for (const t of ["hub", "hub-infra"]) {
      expect(await w.read(t)).toMatchObject([{ why: "delivery", target: "hub-bundle", id: d.id, says: expect.stringContaining(`a delivery to hub-bundle at aaaaaaa is running in devsquad, the cluster ${t} acts in`) }]);
    }
    expect(await w.read("gcp-infra")).toEqual([]);
    expect(await w.read("stg-hub")).toEqual([]);
    await db.updateDelivery(d.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect(await w.read("hub")).toEqual([]);
  });

  it("card: one standing on a mate holds the cluster, until it is spent or declined", async () => {
    const w = await cluster();
    const d = await w.evaluated("hub", "s-ops", "ops_manager");
    const q = await w.card(d);
    expect(await w.read("hub-bundle")).toMatchObject([{ why: "card", target: "hub", id: d.id, says: expect.stringContaining("waits on the user's card, and anything applied to hub-bundle now would move the cluster under it") }]);
    expect(await w.read("gcp-infra")).toEqual([]);
    await db.answerDeferredQuestion(q.id, ["Accept"], null);
    expect(await w.read("hub-bundle")).toMatchObject([{ why: "card", target: "hub", accepted: true }]);
    expect(await db.claimDeferredCard(q.id, "holder")).toBe(true);
    await db.spendDeferredClaim(q.id, "holder", async () => null);
    // Spent, the evaluation goes on to its delivery; uncarded, it holds only its own target.
    expect(await w.read("hub-bundle")).toEqual([]);
    expect((await w.read("hub")).map((h) => h.why)).toEqual(["evaluation"]);
    const again = await w.card(d);
    expect((await w.read("hub-bundle")).map((h) => h.why)).toEqual(["card"]);
    await db.answerDeferredQuestion(again.id, ["Decline"], null);
    await db.updateDelivery(d.id, { state: "declined", finishedAt: new Date().toISOString() });
    expect(await w.read("hub-bundle")).toEqual([]);
  });

  it("card: an evaluation waiting on a role's verdict holds the cluster, worded as row W6, until the verdict settles (AFK-9443)", async () => {
    const w = await cluster();
    const d = await w.evaluated("hub", "", "afk_promotion");
    const { askDeliveryVerdict, judgeDeliveryVerdict } = await import("./store/bound/delivery-verdicts");
    const { verdict } = await askDeliveryVerdict({ productId: w.product.id, target: "hub", version: SHA, deliveryId: d.id, judge: "security_lead", digest: "d1", lines: ["RoleBinding/x in afk: a RoleBinding, which carries the fence"], askerJob: "afk_promotion", askerSessionId: null });
    expect(await w.read("hub-bundle")).toMatchObject([
      { why: "card", target: "hub", id: d.id, says: `afk's evaluation of hub at aaaaaaa in devsquad waits on the Security lead's verdict, and anything applied to hub-bundle now would move the cluster under it (delivery ${d.id})` },
    ]);
    expect(heldAgainst(await w.read("hub-bundle"), { sessionId: "s-ops", job: "ops_manager" }, "hub-bundle")).toMatchObject({ why: "card" });
    await judgeDeliveryVerdict(verdict.id, "approve", "Only tightens.", "Delivery", "s-sec");
    expect(await w.read("hub-bundle")).toEqual([]);
  });

  it("card: an item the ops manager stored on a Do's evaluation holds it and its cluster once the Do has gone (AFK-9218)", async () => {
    const w = await cluster();
    w.on.add("s-do");
    const d = await w.evaluated("hub", "s-do", "do");
    const ops = await db.createSession("product", w.product.id, "Delivery ready", "ops_manager");
    await w.card({ ...d, sessionId: ops.id });
    w.on.delete("s-do");
    // The hold's asker stays the evaluation's, so the role's own evaluations stay off it too.
    expect(await w.read("hub")).toMatchObject([{ why: "card", target: "hub", id: d.id, by: { sessionId: "s-do", job: "do" }, says: expect.stringContaining("waits on the user's card") }]);
    const asOps = { sessionId: ops.id, job: "ops_manager" };
    for (const mate of ["hub-bundle", "hub-infra"]) {
      const standing = await w.read(mate);
      expect(standing).toMatchObject([{ why: "card", target: "hub", id: d.id }]);
      expect(heldAgainst(standing, asOps, mate)).toMatchObject({ why: "card", id: d.id });
    }
    expect(heldAgainst(await w.read("hub"), asOps, "hub")).toMatchObject({ why: "card", id: d.id });
    expect(await w.read("gcp-infra")).toEqual([]);
  });

  it("card: an item the ops manager stored on an evaluation no session made holds it and its cluster (AFK-9218)", async () => {
    const w = await cluster();
    const d = await db.recordEvaluation({ productId: w.product.id, target: "hub", version: SHA, changes: [], changeText: "~ a change", pins: {}, sessionId: null, job: null });
    const ops = await db.createSession("product", w.product.id, "Delivery ready", "ops_manager");
    const q = await w.card({ ...d, sessionId: ops.id });
    for (const t of ["hub", "hub-bundle", "hub-infra"]) expect(await w.read(t)).toMatchObject([{ why: "card", target: "hub", id: d.id, by: { sessionId: null } }]);
    await db.withdrawDeferredQuestion(q.id, "taken back");
    expect(await w.read("hub-bundle")).toEqual([]);
  });

  it("card: an item a Do stored on another's evaluation holds only while that Do is on it (AFK-9218)", async () => {
    const w = await cluster();
    const d = await w.evaluated("hub", "s-other", "do");
    await w.card({ ...d, sessionId: "s-storer" });
    expect(await w.read("hub-bundle")).toEqual([]);
    w.on.add("s-storer");
    expect(await w.read("hub-bundle")).toMatchObject([{ why: "card", target: "hub", id: d.id }]);
  });

  describe("behind a terraform-job evaluation that waits (AFK-15276)", () => {
    /** The cluster with a kubernetes target afk syncs into it and a second root that changes it, and hub-infra evaluated by the ops manager. */
    async function infra() {
      const w = await cluster();
      await db.putDeliveryTarget(w.product.id, "app", { kind: "kubernetes", pointer: { repo: "deploy", branch: "prd" }, sync: { by: "afk", context: "devsquad", path: "app", credential: null }, registry: null, config: null, migrations: null, health: null } as unknown as DeliveryTarget["spec"]);
      await db.putDeliveryTarget(w.product.id, "pools", { ...TF, directory: "pools", cluster: "devsquad" });
      const d = await w.evaluated("hub-infra", "s-ops", "ops_manager");
      /** Each target `d` holds, by the hold's kind. */
      const held = async () => {
        const out: Record<string, string[]> = {};
        for (const t of ["hub", "hub-bundle", "app", "pools", "hub-infra"]) out[t] = (await w.read(t)).map((h) => h.why);
        return out;
      };
      return { ...w, d, held };
    }
    const PASSED = { hub: [], "hub-bundle": [], app: [], pools: ["card"], "hub-infra": ["card"] };
    const HELD = { hub: ["card"], "hub-bundle": ["card"], app: ["card"], pools: ["card"], "hub-infra": ["card"] };

    it("holds no helm or kubernetes mate on an unanswered item, stored or live, and still holds another root and itself", async () => {
      const w = await infra();
      const q = await w.card(w.d);
      expect(await w.held()).toEqual(PASSED);
      await db.withdrawDeferredQuestion(q.id, "taken back");
      const { openLiveItem } = await import("./live-delivery-items");
      const close = openLiveItem(w.d.id, { stop: new AbortController(), done: new Promise(() => {}) });
      try {
        expect(await w.held()).toEqual(PASSED);
      } finally {
        close();
      }
    });

    it("holds no helm or kubernetes mate on a Question naming it", async () => {
      const w = await infra();
      await db.deferQuestion({ productId: w.product.id, todoId: null, sessionId: "s-ops", question: `May I deliver ${w.d.id.slice(0, 8)}?`, options: [{ label: "Yes" }, { label: "No" }] });
      expect(await w.held()).toEqual(PASSED);
    });

    it("holds every mate once its item is accepted, until the Accept is spent", async () => {
      const w = await infra();
      const q = await w.card(w.d);
      await db.answerDeferredQuestion(q.id, ["Accept"], null);
      expect(await w.held()).toEqual(HELD);
      expect(await w.read("hub")).toMatchObject([{ why: "card", target: "hub-infra", accepted: true, id: w.d.id }]);
    });

    it("holds every mate while it waits on a role's verdict", async () => {
      const w = await infra();
      const { askDeliveryVerdict } = await import("./store/bound/delivery-verdicts");
      await askDeliveryVerdict({ productId: w.product.id, target: "hub-infra", version: SHA, deliveryId: w.d.id, judge: "ops_manager", digest: "d1", lines: ["a destroy"], askerJob: "ops_manager", askerSessionId: null });
      expect(await w.held()).toEqual(HELD);
    });

    it("holds every mate while it runs", async () => {
      const w = await infra();
      await db.updateDelivery(w.d.id, { state: "running" });
      expect((await w.read("hub")).map((h) => [h.why, h.target])).toEqual([["delivery", "hub-infra"]]);
    });
  });

  it("keeps tool calls, uncarded evaluations, landings and the lander's grace to their own target", async () => {
    const w = await cluster();
    await db.recordToolCall({ productId: w.product.id, tool: "terraform-plan", step: "hub-infra", args: {}, command: ["plan"], sessionId: "s-ops", job: "ops_manager", state: "running" });
    await w.evaluated("hub-infra", "s-ops", "ops_manager");
    expect((await w.read("hub-infra")).map((h) => h.why)).toEqual(["tool", "evaluation"]);
    expect(await w.read("hub")).toEqual([]);
  });
});

void sandbox;
