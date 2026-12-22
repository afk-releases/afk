import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AfkToolSpec, ChangeItem } from "../domain/declared-tools";
import type { TerraformTargetSpec } from "../domain/releases";

/**
 * afk's own tools (AFK-1001) as declared tools: declared on the user's card,
 * gated by each step's jobs, run on afk's server, and recorded, with what a
 * minted token is kept out of the record. Terraform runs against the stub
 * Terraform Cloud and real git, DNS against stand-in nameservers on
 * loopback, Microsoft's sign-in against its stub, and kubectl is a script.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-afk-tools-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));
vi.mock("../agent-images/prune", async (orig) => ({ ...(await orig<typeof import("../agent-images/prune")>()), digestsInUse: async () => new Set<string>() }));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/docs")), ...(await import("../store/bound/products")), ...(await import("../store/bound/sessions")), ...(await import("../store/bound/todo-writes")), ...(await import("../store/bound/tools")) };
const { BY_HUMAN } = await import("../domain/todos");
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { confirmDelivery, evaluateDelivery } = await import("../delivery/deliver");
const { applyOutsideAfk, resetTfcStub } = await import("../delivery/tfc-stub");
const { declaredToolTools } = await import("../tools/declared-tools");
const { setAfkRunnerForTests } = await import("../declared-tools");
const { encodeResponse, encodeQuery, decode } = await import("./dns-wire");
const { setStubDns } = await import("./dns-stub");
const { checkDns, recordsInState, canon } = await import("./dns");
const { stubNet } = await import("./dns-stub");
const { onOneApp } = await import("./tokens");
const { heavyChanges } = await import("./terraform");
const { readStatement, shapeResult } = await import("./db-query");
const { registerStubGraphApp } = await import("./graph-stub");
const { argocdRun, readStubArgocd, stubIssue, writeStubArgocd } = await import("../delivery/argocd");
const { deliverySecretRef, readDeliverySecret } = await import("../delivery/secrets");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
function commit(cwd: string, file: string, text: string, message: string): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, ...AUTHOR, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

const file = (name: string, text: string) => {
  const p = path.join(sandbox.home, name);
  writeFileSync(p, text, { mode: 0o600 });
  return p;
};
const TFC_TOKEN = file("tfc-token", "a-tfc-token-for-the-stub");
const PLAN_TOKEN = file("tfc-plan", "a-plan-token");
const APPLY_TOKEN = file("tfc-apply", "an-apply-token");
const HUB_DELIVERER = file("hub-deliverer", "a-kubeconfig-that-installs-the-hub");
const HUB_RESTARTER = file("hub-restarter", "a-kubeconfig-that-restarts-the-hub");

/** kubectl's stand-in: says what it was asked, and answers the questions the drill asks. */
const KUBECTL = path.join(mkdtempSync(path.join(tmpdir(), "afk-kubectl-")), "kubectl");
const KUBE_LOG = path.join(sandbox.home, "kubectl.log");
writeFileSync(
  KUBECTL,
  [
    "#!/bin/sh",
    `echo "kubectl $*" >> '${KUBE_LOG}'`,
    'case "$*" in',
    '  *"get secret"*) echo \'{"type":"Opaque","data":{"url":"cG9zdGdyZXM6Ly8="}}\';;',
    '  *"get job"*) printf "1/";;',
    '  *"logs job/"*) echo "restored: 42 orders";;',
    '  *"buildctl du"*) printf "ID\\tSIZE\\nabc\\t1GB\\nShared:\\t0B\\nPrivate:\\t1GB\\nReclaimable:\\t1GB\\nTotal:\\t1GB\\n";;',
    '  *) echo "kubectl $*";;',
    "esac",
    "",
  ].join("\n"),
  { mode: 0o755 },
);
process.env.AFK_KUBECTL = KUBECTL;
const kubeLog = () => readFileSync(KUBE_LOG, "utf8");

const MAIN_TF = 'resource "aws_s3_bucket" "logs" {\n  bucket = "afk-logs"\n}\nresource "azurerm_kubernetes_cluster_node_pool" "work" {\n  vm_size = "Standard_D4"\n}\n';

/** A product with a Terraform Cloud step `infra` and a kubernetes step `stg`, an accepted Ops policy, an ops manager and a Do. */
async function world(policy = "```ops-schedule\ndeliver: stg by do, ops_manager\ndeliver: stg-hub by do, ops_manager\ndeliver: infra by do, ops_manager\ndeliver: prd by ops_manager, ask\ndeliver: workshop by do\ndeliver: testflight by do\ndeliver: m365 by do\n```") {
  const p = await db.createProduct(`afk tools ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const first = commit(repo.localPath, "aws/main.tf", MAIN_TF, "infra");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "infra");
  await prepareBare(bare, repo.localPath);
  const tf: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `aws-${product.slug}`, repo: "infra", directory: "aws", credential: TFC_TOKEN, config: null, health: null };
  await db.putDeliveryTarget(product.id, "infra", tf);
  for (const env of ["stg", "prd"]) {
    await db.putDeliveryTarget(product.id, env, {
      kind: "kubernetes",
      pointer: { repo: "infra", branch: env },
      sync: { by: "afk", context: "colima", namespace: `p-${env}`, credential: null },
      registry: null,
      config: null,
      migrations: null,
      health: null,
    });
  }
  await db.putDeliveryTarget(product.id, "stg-hub", { kind: "helm", repo: "infra", script: "deploy/hub/install.sh stg-hub", context: "stg-cluster", credential: HUB_DELIVERER, health: null, place: { installation: "Staging", rung: "staging", group: "afk", url: null } } as never);
  await db.setProductRole(product.id, "ops_manager", true);
  const doc = await db.createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", policy);
  await db.setDocAccepted(doc.id, true);
  const ops = await db.createSession("product", product.id, "Ops", "ops_manager");
  const todo = await db.createTodo(product.id, "Use afk's tools", BY_HUMAN);
  const doSession = await db.createSession("todo", todo.id, "Do", "do");
  const land = (text: string) => {
    const sha = commit(repo.localPath, "aws/main.tf", text, "change");
    git(bare, "fetch", "-q", repo.localPath, "+main:main");
    return sha;
  };
  const surface = (sessionId: string, approve?: ReturnType<typeof vi.fn>) => declaredToolTools({ productId: product.id, sessionId, approve: approve as never });
  const call = async (tools: ReturnType<typeof surface>, name: string, args: object) => {
    const out = await tools.find((t) => t.name === name)!.run(args as never);
    return typeof out === "string" && out.startsWith("{") ? JSON.parse(out) : out;
  };
  const declare = async (name: string, spec: AfkToolSpec) => {
    const approve = vi.fn(async () => ({ approved: true }));
    return call(surface(doSession.id, approve), "set_tool", { name, spec });
  };
  /** Deliver main to infra, as a delivery would, so there is a delivered version. */
  const deliverInfra = async () => {
    const world2 = {
      opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as never,
      getDoc: async () => ({ content: "```ops-schedule\ndeliver: infra by do\n```" }) as never,
    };
    const d = await evaluateDelivery(product, "infra", "main", { sessionId: doSession.id, job: "do" }, world2);
    const out = await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "infra" }, { sessionId: doSession.id, job: "do" }, undefined, { world: world2 });
    expect(out.state).toBe("delivered");
  };
  return { product, ops, doSession, first, land, surface, call, declare, deliverInfra };
}

const step = (name: string, credential: string | null, jobs = ["do", "ops_manager"]) => ({ step: name, context: null, namespace: null, credential, jobs });

beforeEach(() => {
  resetTfcStub();
  setAfkRunnerForTests(null);
  writeFileSync(KUBE_LOG, "");
});

describe("declaring afk's tools", () => {
  it("is the same card as a command tool's, with the tool's config in its lines", async () => {
    const w = await world();
    const approve = vi.fn(async () => ({ approved: true }));
    const spec: AfkToolSpec = { afk: "rollout-restart", description: "Restarts stg's api", config: { workloads: ["deployment/api"] }, steps: [step("stg", null)] };
    expect(await w.call(w.surface(w.doSession.id, approve), "set_tool", { name: "restart", spec })).toMatchObject({ approved: true });
    expect(approve).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "declaration",
        proposed: expect.arrayContaining([
          expect.stringMatching(/^afk's rollout-restart: Restarts one of the named workloads/),
          "restarts one of deployment/api, waiting up to 300s for its rollout",
          "on stg: colima/p-stg, as afk's own access to colima, not scoped; callable by do, ops_manager",
          "  workload (one of deployment/api): The workload to restart; deployment/api unless named",
        ]),
      }),
    );
  });

  it.each([
    ["a Terraform Cloud step with no token of its own", { afk: "terraform-plan", config: {}, steps: [step("infra", null)] }, /names a token of its own there/],
    ["a kubernetes tool on a Terraform step", { afk: "rollout-restart", config: { workloads: ["deployment/api"] }, steps: [step("infra", TFC_TOKEN)] }, /runs on a kubernetes one/],
    ["a DNS check on a kubernetes step", { afk: "dns-check", config: {}, steps: [step("stg", null)] }, /Terraform Cloud \(terraform\) one/],
    ["a token minted with no key", { afk: "mint-asc-token", config: { app: "123456789", scope: ["GET /v1/apps/123456789/builds"] }, steps: [step("stg", null)] }, /names the credential it signs with/],
    ["a scope off the named app", { afk: "mint-asc-token", config: { app: "123456789", scope: ["GET /v1/apps/999999999/builds"] }, steps: [step("stg", TFC_TOKEN)] }, /every scope entry reaches the app 123456789 alone/],
    ["a kubernetes tool on a helm step with no credential of its own", { afk: "rollout-restart", config: { workloads: ["deployment/afk-hub"] }, steps: [{ ...step("stg-hub", null), namespace: "afk" }] }, /names a credential of its own there/],
    ["a kubernetes tool on a helm step as its deliverer", { afk: "rollout-restart", config: { workloads: ["deployment/afk-hub"] }, steps: [{ ...step("stg-hub", HUB_DELIVERER), namespace: "afk" }] }, /the credential the step is delivered with/],
    ["a kubernetes tool on a helm step naming no namespace", { afk: "rollout-restart", config: { workloads: ["deployment/afk-hub"] }, steps: [step("stg-hub", HUB_RESTARTER)] }, /names the namespace of its workloads/],
    ["a restore drill on a helm step", { afk: "restore-drill", config: { namespace: "p-drill", image: "postgres:17", command: ["true"] }, steps: [{ ...step("stg-hub", HUB_RESTARTER), namespace: "afk" }] }, /helm target, and restore-drill runs on a kubernetes one/],
    ["a config that doesn't fit", { afk: "rollout-restart", config: { workloads: ["api"] }, steps: [step("stg", null)] }, /config doesn't fit/],
    ["a drill into the step's own namespace", { afk: "restore-drill", config: { namespace: "p-stg", image: "postgres:17", command: ["true"] }, steps: [step("stg", null)] }, /never the step's own namespace/],
    ["a registry prune naming a credential", { afk: "prune-registry", config: {}, steps: [step("stg", TFC_TOKEN)] }, /names no credential/],
    ["a Do on prd", { afk: "db-query", config: { service: "svc/pg", login: TFC_TOKEN }, steps: [step("prd", null)] }, /only the ops manager may call a tool there/],
  ] as const)("refuses %s", async (_, spec, refusal) => {
    const w = await world();
    const approve = vi.fn();
    await expect(w.surface(w.doSession.id, approve).find((t) => t.name === "set_tool")!.run({ name: "t", spec: { description: "d", ...spec } } as never)).rejects.toThrow(refusal);
    expect(approve).not.toHaveBeenCalled();
  });

  it("keeps plan and apply on different credentials on one step", async () => {
    const w = await world();
    await w.declare("plan", { afk: "terraform-plan", description: "plans", config: {}, steps: [step("infra", PLAN_TOKEN)] });
    await expect(w.declare("apply", { afk: "terraform-apply", description: "applies", config: {}, steps: [step("infra", PLAN_TOKEN, ["ops_manager"])] })).rejects.toThrow(/plan and apply name different credentials/);
    expect(await w.declare("apply", { afk: "terraform-apply", description: "applies", config: {}, steps: [step("infra", APPLY_TOKEN, ["ops_manager"])] })).toMatchObject({ approved: true });
  });
});

describe("calling afk's tools", () => {
  it("refuses a job the step doesn't allow, and records it", async () => {
    const w = await world();
    await w.declare("apply", { afk: "terraform-apply", description: "applies", config: {}, steps: [step("infra", APPLY_TOKEN, ["ops_manager"])] });
    const out = await w.call(w.surface(w.doSession.id), "call_tool", { tool: "apply", step: "infra" });
    expect(out).toMatchObject({ state: "refused", reason: expect.stringMatching(/callable by ops_manager, and this session is do/) });
  });

  it("plans a commit on main as a plan-only run, never applied, and refuses one off main", async () => {
    const w = await world();
    await w.declare("plan", { afk: "terraform-plan", description: "plans", config: {}, steps: [step("infra", PLAN_TOKEN)] });
    const out = await w.call(w.surface(w.doSession.id), "call_tool", { tool: "plan", step: "infra" });
    expect(out.state).toBe("ok");
    expect(out.command).toEqual(["afk:terraform-plan"]);
    expect(out.output).toContain("never applied");
    expect(out.output).toContain("create aws_s3_bucket.logs");
    // Plan-only: nothing applied, so planning again still creates it.
    expect((await w.call(w.surface(w.doSession.id), "call_tool", { tool: "plan", step: "infra" })).output).toContain("create aws_s3_bucket.logs");

    const repo = (await db.getProduct(w.product.id))!.repos[0];
    git(repo.localPath, "checkout", "-q", "-b", "side");
    const side = commit(repo.localPath, "aws/main.tf", "# off main\n", "side");
    git(bareRepoPath(w.product.slug, "infra"), "fetch", "-q", repo.localPath, "+side:side");
    // The checkout goes back to main, as the lander's always is: afk's remote mirrors the checkout's branch as main (AFK-2617).
    git(repo.localPath, "checkout", "-q", "main");
    const off = await w.call(w.surface(w.doSession.id), "call_tool", { tool: "plan", step: "infra", args: { version: side } });
    expect(off).toMatchObject({ state: "failed", output: expect.stringMatching(/not on main/) });
  });

  it("re-applies only the delivered version, and a plan that rolls a node pool waits on destroy, which asks", async () => {
    const w = await world();
    await w.declare("apply", { afk: "terraform-apply", description: "applies", config: {}, steps: [step("infra", APPLY_TOKEN, ["ops_manager"])] });
    const none = await w.call(w.surface(w.ops.id), "call_tool", { tool: "apply", step: "infra" });
    expect(none).toMatchObject({ state: "failed", output: expect.stringMatching(/received no delivery/) });

    await w.deliverInfra();
    expect((await w.call(w.surface(w.ops.id), "call_tool", { tool: "apply", step: "infra" })).output).toMatch(/no changes: nothing applied/);
    // Main moves on, and a re-apply still plans the delivered version: nothing new reaches the step.
    w.land(MAIN_TF.replace("Standard_D4", "Standard_D16"));
    expect((await w.call(w.surface(w.ops.id), "call_tool", { tool: "apply", step: "infra" })).output).toMatch(/no changes/);

    // Drift: the pool was resized by hand. Putting it back rolls its nodes, so it waits on destroy.
    applyOutsideAfk("acme", `aws-${w.product.slug}`, MAIN_TF.replace("Standard_D4", "Standard_D8"));
    const held = await w.call(w.surface(w.ops.id), "call_tool", { tool: "apply", step: "infra" });
    expect(held.state).toBe("failed");
    expect(held.output).toContain("update azurerm_kubernetes_cluster_node_pool.work (rolls nodes)");
    expect(held.output).toMatch(/nothing applied: it deletes, replaces or rolls azurerm_kubernetes_cluster_node_pool.work\. Call again with destroy: true/);

    const approve = vi.fn(async () => ({ approved: true }));
    const done = await w.call(w.surface(w.ops.id, approve), "call_tool", { tool: "apply", step: "infra", args: { destroy: true } });
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ kind: "call", asks: ["destroy"], lines: expect.arrayContaining(["as " + APPLY_TOKEN]) }));
    expect(done.state).toBe("ok");
    expect((await w.call(w.surface(w.ops.id), "call_tool", { tool: "apply", step: "infra" })).output).toMatch(/no changes/);
  });

  it("applies nothing while the step is held, but never against its own call (AFK-2554)", async () => {
    const w = await world();
    await w.declare("apply", { afk: "terraform-apply", description: "applies", config: {}, steps: [step("infra", APPLY_TOKEN, ["ops_manager"])] });
    await w.deliverInfra();
    const other = await db.recordToolCall({ productId: w.product.id, tool: "plan", step: "infra", args: {}, command: ["afk:terraform-plan"], sessionId: null, job: "do", state: "running" });
    expect(await w.call(w.surface(w.ops.id), "call_tool", { tool: "apply", step: "infra" })).toMatchObject({ state: "failed", output: expect.stringMatching(/^infra is held, so nothing is applied: plan is running on infra/) });
    await db.finishToolCall(other.id, { state: "ok", exitCode: 0, output: "" });
    // A standing evaluation: its saved plan is what an apply's evaluate would supersede.
    const ev = await db.recordEvaluation({ productId: w.product.id, target: "infra", version: "0".repeat(40), changes: [], changeText: "~", pins: {}, sessionId: w.ops.id, job: "ops_manager" });
    expect((await w.call(w.surface(w.ops.id), "call_tool", { tool: "apply", step: "infra" })).output).toMatch(/held, so nothing is applied: an ops_manager session evaluated infra/);
    await db.updateDelivery(ev.id, { state: "superseded" });
    expect((await w.call(w.surface(w.ops.id), "call_tool", { tool: "apply", step: "infra" })).output).toMatch(/no changes: nothing applied/);
  });

  it("asks before deleting what the delivered version doesn't have", async () => {
    const w = await world();
    await w.declare("apply", { afk: "terraform-apply", description: "applies", config: {}, steps: [step("infra", APPLY_TOKEN, ["ops_manager"])] });
    await w.deliverInfra();
    applyOutsideAfk("acme", `aws-${w.product.slug}`, `${MAIN_TF}resource "aws_s3_bucket" "extra" {\n  bucket = "extra"\n}\n`);
    const held = await w.call(w.surface(w.ops.id), "call_tool", { tool: "apply", step: "infra" });
    expect(held.output).toMatch(/delete aws_s3_bucket.extra \(destructive\)/);
    const declined = await w.call(w.surface(w.ops.id, vi.fn(async () => ({ approved: false, reason: "not today" }))), "call_tool", { tool: "apply", step: "infra", args: { destroy: true } });
    expect(declined).toMatchObject({ state: "declined", reason: "not today" });
  });

  it("restarts a named workload and waits for its rollout", async () => {
    const w = await world();
    await w.declare("restart", { afk: "rollout-restart", description: "restarts", config: { workloads: ["deployment/api", "statefulset/couchdb"] }, steps: [step("stg", null)] });
    const out = await w.call(w.surface(w.doSession.id), "call_tool", { tool: "restart", step: "stg", args: { workload: "statefulset/couchdb" } });
    expect(out.state).toBe("ok");
    expect(kubeLog()).toContain("--context colima -n p-stg rollout restart statefulset/couchdb");
    expect(kubeLog()).toContain("rollout status statefulset/couchdb --timeout=300s");
    expect((await w.call(w.surface(w.doSession.id), "call_tool", { tool: "restart", step: "stg", args: { workload: "deployment/web" } })).state).toBe("refused");
    // Of two, a call names which.
    expect((await w.call(w.surface(w.doSession.id), "call_tool", { tool: "restart", step: "stg" })).state).toBe("refused");
  });

  it("restarts its one workload where a call names none, as the soak calls it (AFK-5517)", async () => {
    const w = await world();
    await w.declare("restart-one", { afk: "rollout-restart", description: "restarts", config: { workloads: ["deployment/afk-hub"] }, steps: [step("stg", null)] });
    const out = await w.call(w.surface(w.doSession.id), "call_tool", { tool: "restart-one", step: "stg" });
    expect(out.state).toBe("ok");
    expect(kubeLog()).toContain("--context colima -n p-stg rollout restart deployment/afk-hub");
  });

  it("restarts a helm step's workload as the credential its declaration names, in the step's own cluster (AFK-5517)", async () => {
    const w = await world();
    await w.declare("restart-hub", { afk: "rollout-restart", description: "restarts", config: { workloads: ["deployment/afk-hub"] }, steps: [{ ...step("stg-hub", HUB_RESTARTER, ["ops_manager", "afk"]), namespace: "afk" }] });
    const out = await w.call(w.surface(w.ops.id), "call_tool", { tool: "restart-hub", step: "stg-hub" });
    expect(out.state).toBe("ok");
    expect(kubeLog()).toContain("--context stg-cluster -n afk rollout restart deployment/afk-hub");
  });

  it("drills a restore in the scratch namespace, copying the named Secrets in and emptying it before and after", async () => {
    const w = await world();
    await w.declare("drill", {
      afk: "restore-drill",
      description: "drills",
      config: { namespace: "p-drill", image: "postgres:17-alpine", command: ["sh", "-c", "restore && count"], secrets: ["backup-creds"] },
      steps: [step("prd", null, ["ops_manager"])],
    });
    const out = await w.call(w.surface(w.ops.id), "call_tool", { tool: "drill", step: "prd" });
    expect(out).toMatchObject({ state: "ok", output: expect.stringContaining("restored: 42 orders") });
    const log = kubeLog().split("\n");
    const empties = log.filter((l) => l.includes("-n p-drill delete jobs,pods,secrets -l afk.dev/drill=true"));
    expect(empties).toHaveLength(2);
    expect(log.findIndex((l) => l.includes("-n p-prd get secret backup-creds"))).toBeGreaterThan(log.indexOf(empties[0]));
    expect(log.at(-2)).toContain("delete jobs,pods,secrets");
  });

  it("says what BuildKit holds without apply, and prunes to the keep window with it, on afk's own access only", async () => {
    const w = await world();
    await w.declare("buildkit", { afk: "prune-buildkit", description: "prunes", config: { workload: "deployment/buildkitd" }, steps: [{ ...step("stg", null), namespace: "buildkit" }] });
    const du = await w.call(w.surface(w.doSession.id), "call_tool", { tool: "buildkit", step: "stg" });
    expect(du.output).toBe("buildctl du\nShared:\t0B\nPrivate:\t1GB\nReclaimable:\t1GB\nTotal:\t1GB");
    const approve = vi.fn(async () => ({ approved: true }));
    await w.call(w.surface(w.doSession.id, approve), "call_tool", { tool: "buildkit", step: "stg", args: { apply: true } });
    expect(kubeLog()).toContain("exec -n buildkit deployment/buildkitd -- buildctl prune --keep-duration 168h");
  });

  it("prunes this product's builds only as a dry run unless apply", async () => {
    const w = await world();
    await w.declare("prune", { afk: "prune-registry", description: "prunes", config: {}, steps: [step("workshop", null)] });
    const out = await w.call(w.surface(w.doSession.id), "call_tool", { tool: "prune", step: "workshop" });
    expect(out).toMatchObject({ state: "ok", output: expect.stringContaining(`products/${w.product.slug}/**: 0 build(s) recorded, 0 kept, 0 to delete (a dry run: nothing deleted)`) });
  });
});

describe("minted tokens", () => {
  it("hands an App Store Connect token with Apple's scope claim to the caller, and keeps only its fingerprint", async () => {
    const w = await world();
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const key = file("asc-key.json", JSON.stringify({ keyId: "ABC123DEFG", issuerId: "69a6de70-0000-47e3-e053-5b8c7c11a4d1", p8: privateKey.export({ type: "pkcs8", format: "pem" }) }));
    await w.declare("asc", { afk: "mint-asc-token", description: "mints", config: { app: "1234567890", scope: ["GET /v1/apps/1234567890/builds"], minutes: 10 }, steps: [step("testflight", key)] });
    const out = await w.call(w.surface(w.doSession.id), "call_tool", { tool: "asc", step: "testflight" });
    expect(out.state).toBe("ok");
    const token = out.result.token as string;
    const [h, p, s] = token.split(".");
    expect(verify("sha256", Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"))).toBe(true);
    const claims = JSON.parse(Buffer.from(p, "base64url").toString());
    expect(claims).toMatchObject({ iss: "69a6de70-0000-47e3-e053-5b8c7c11a4d1", aud: "appstoreconnect-v1", scope: ["GET /v1/apps/1234567890/builds"] });
    expect(claims.exp - claims.iat).toBe(600);
    const [recorded] = await db.listToolCalls(w.product.id, { tool: "asc" });
    expect(recorded.output).toMatch(/sha256:[0-9a-f]{16}/);
    expect(recorded.output).not.toContain(token);
    expect(JSON.stringify(recorded)).not.toContain(s);
  });

  it("mints a Graph token by a certificate's client assertion, and the stand-in refuses another certificate", async () => {
    const w = await world();
    const dir = mkdtempSync(path.join(tmpdir(), "afk-graph-"));
    const cert = (cn: string) => {
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(dir, `${cn}.key`), "-out", path.join(dir, `${cn}.pem`), "-days", "2", "-subj", `/CN=${cn}`], { cwd: dir, stdio: "ignore" });
      return { certificate: readFileSync(path.join(dir, `${cn}.pem`), "utf8"), key: readFileSync(path.join(dir, `${cn}.key`), "utf8") };
    };
    const good = cert("good");
    const other = cert("other");
    rmSync(dir, { recursive: true, force: true });
    const clientId = "0b5c4e0f-1d0e-4f5a-9c2e-3a1b2c3d4e5f";
    registerStubGraphApp(clientId, good.certificate);
    const config = { tenant: "dev-squad.com", clientId, authority: "stub://login" };
    await w.declare("graph", { afk: "mint-graph-token", description: "mints", config, steps: [step("m365", file("graph-good.json", JSON.stringify(good)))] });
    const out = await w.call(w.surface(w.doSession.id), "call_tool", { tool: "graph", step: "m365" });
    expect(out.state).toBe("ok");
    expect(out.result.token.split(".")).toHaveLength(3);
    expect(out.output).not.toContain(out.result.token);

    await w.declare("graph2", { afk: "mint-graph-token", description: "mints", config, steps: [step("m365", file("graph-other.json", JSON.stringify(other)))] });
    const refused = await w.call(w.surface(w.doSession.id), "call_tool", { tool: "graph2", step: "m365" });
    expect(refused).toMatchObject({ state: "failed", output: expect.stringMatching(/AADSTS700027/) });
    expect(refused.result).toBeUndefined();
  });
});

describe("an App Store Connect scope entry on one app (AFK-2194)", () => {
  it.each([
    "GET /v1/apps/1234567890/builds",
    "GET /v1/builds?filter[app]=1234567890",
    "GET /v1/builds?filter[processingState]=VALID,PROCESSING&filter[app]=1234567890",
    "PATCH /v1/apps/1234567890",
  ])("passes %s", (entry) => expect(onOneApp(entry, "1234567890")).toBe(true));

  it.each([
    ["a second app in filter[app]'s list", "GET /v1/builds?filter[app]=1234567890,9999999999"],
    ["an app whose id begins with this one's", "GET /v1/apps/12345678901/builds"],
    ["the app named only in an unrelated parameter", "GET /v1/builds?filter[preReleaseVersion]=1234567890"],
    ["a write to a filtered collection, whose body names the app", "POST /v1/betaGroups?filter[app]=1234567890"],
    ["a collection not known to take filter[app]", "GET /v1/devices?filter[app]=1234567890"],
    ["an encoded filter beside the real one", "GET /v1/builds?filter[app]=1234567890&filter%5Bapp%5D=9999999999"],
    ["a fragment before the query", "GET /v1/builds#?filter[app]=1234567890"],
    ["a path parameter that climbs out", "GET /v1/apps/1234567890/..;/9999999999/builds"],
    ["one resource fetched by id, which ignores the filter", "GET /v1/builds/abc123?filter[app]=1234567890"],
    ["a dot segment", "GET /v1/apps/1234567890/../9999999999/builds"],
    ["a second question mark", "GET /v1/builds?filter[app]=1234567890?filter[app]=9999999999"],
    ["another app filtered on this app's path", "GET /v1/apps/1234567890/builds?filter[app]=9999999999"],
    ["a property of the object prototype as a collection", "GET /v1/constructor?filter[app]=1234567890"],
    ["the app filter spelled as a list key", "GET /v1/builds?filter[app]=1234567890&filter[app][]=9999999999"],
    ["the app filter in another case", "GET /v1/builds?filter[app]=1234567890&filter[APP]=9999999999"],
  ])("refuses %s", (_, entry) => expect(onOneApp(entry, "1234567890")).toBe(false));
});

describe("an ArgoCD token stored as a delivery secret (AFK-1081)", () => {
  /** A stand-in ArgoCD with the project `shop`: `admin` mints, `deliver` syncs `shop-argo`, which follows infra's `argo` branch. */
  const argo = (product: { slug: string }) => {
    const state = readStubArgocd("stub://argocd");
    state.projects.shop = { roles: { admin: { can: ["projects"], tokens: [] }, deliver: { can: ["applications"], tokens: [] } } };
    state.apps["shop-argo"] = { project: "shop", repo: bareRepoPath(product.slug, "infra"), branch: "argo", revision: null };
    const admin = stubIssue(state, "shop", "admin", 86400, "seed-admin");
    writeStubArgocd("stub://argocd", state);
    return file(`argocd-admin-${product.slug}.json`, JSON.stringify({ token: admin }));
  };
  // The suite's delivery secrets outlive a run, so each run's are its own.
  const run = Math.random().toString(36).slice(2, 8);
  const config = { server: "stub://argocd", project: "shop", role: "deliver", days: 30, secret: `argocd-deliver-${run}` };
  const policyWorld = {
    opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as never,
    getDoc: async () => ({ content: "```ops-schedule\ndeliver: argo by ops_manager\n```" }) as never,
  };

  it("mints before the target exists, stores the token where no record or caller sees it, and a delivery to the target reads it", async () => {
    const w = await world();
    const admin = argo(w.product);
    await w.declare("argocd-token", { afk: "mint-argocd-token", description: "mints", config, steps: [step("argo", admin, ["ops_manager"])] });
    const refused = await w.call(w.surface(w.doSession.id), "call_tool", { tool: "argocd-token", step: "argo" });
    expect(refused.state).toBe("refused");

    const out = await w.call(w.surface(w.ops.id), "call_tool", { tool: "argocd-token", step: "argo" });
    const ref = deliverySecretRef(w.product.clientId, config.secret);
    expect(out).toMatchObject({ state: "ok", output: expect.stringContaining(`as ${ref}: id afk-${config.secret}-`) });
    expect(out.output).toMatch(/expiring 20\d\d-\d\d-\d\dT[\d:.]+Z, sha256:[0-9a-f]{16}/);
    expect(out.result).toBeUndefined();
    const held = await readDeliverySecret(ref);
    const claims = JSON.parse(Buffer.from(held.token.split(".")[1], "base64url").toString());
    expect(claims).toMatchObject({ sub: "proj:shop:deliver", jti: held.id });
    expect(claims.exp - claims.iat).toBe(30 * 86400);
    expect(held.expires_at).toBe(new Date(claims.exp * 1000).toISOString());
    expect(JSON.stringify(out)).not.toContain(held.token);
    const rows = await db.listToolCalls(w.product.id, { tool: "argocd-token" });
    expect(JSON.stringify(rows)).not.toContain(held.token.split(".")[2]);

    // The target, declared after the mint, names the secret, and its delivery syncs with the token.
    const product = (await db.getProduct(w.product.id))!;
    await db.putDeliveryTarget(product.id, "argo", {
      kind: "kubernetes",
      pointer: { repo: "infra", branch: "argo" },
      sync: { by: "argocd", app: "shop-argo", server: "stub://argocd", credential: ref },
      registry: null,
      config: null,
      migrations: null,
      health: null,
    });
    const as = { sessionId: w.ops.id, job: "ops_manager" } as const;
    const d = await evaluateDelivery(product, "argo", "main", as, policyWorld);
    const delivered = await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "argo" }, as, undefined, { world: policyWorld });
    expect(delivered.state).toBe("delivered");
    expect(readStubArgocd("stub://argocd").apps["shop-argo"].revision).toBe(w.first);
  });

  it("replaces only when told to, and revokes the token it replaced", async () => {
    const w = await world();
    const admin = argo(w.product);
    await w.declare("argocd-token", { afk: "mint-argocd-token", description: "mints", config: { ...config, secret: `argocd-replaced-${run}` }, steps: [step("argo", admin, ["ops_manager"])] });
    const ops = w.surface(w.ops.id);
    expect((await w.call(ops, "call_tool", { tool: "argocd-token", step: "argo" })).state).toBe("ok");
    const ref = deliverySecretRef(w.product.clientId, `argocd-replaced-${run}`);
    const first = await readDeliverySecret(ref);
    const again = await w.call(ops, "call_tool", { tool: "argocd-token", step: "argo" });
    expect(again).toMatchObject({ state: "failed", output: expect.stringMatching(/holds a token already .*replace=true/) });
    expect((await readDeliverySecret(ref)).token).toBe(first.token);

    const replaced = await w.call(ops, "call_tool", { tool: "argocd-token", step: "argo", args: { replace: true } });
    expect(replaced).toMatchObject({ state: "ok", output: expect.stringContaining(`revoked the token it replaced: ${first.id}, issued-at ${first.iat}, with argocd proj role delete-token shop deliver ${first.iat}`) });
    const second = await readDeliverySecret(ref);
    expect(second.token).not.toBe(first.token);
    expect((await argocdRun("stub://argocd", first.token, ["app", "get", "shop-argo", "-o", "json"])).out).toMatch(/revoked or was never issued/);
    expect((await argocdRun("stub://argocd", second.token, ["app", "get", "shop-argo", "-o", "json"])).ok).toBe(true);
    // The token it stores can't mint: deliver is no admin.
    expect((await argocdRun("stub://argocd", second.token, ["proj", "role", "create-token", "shop", "deliver", "-e", "1d", "-t"])).out).toMatch(/PermissionDenied/);
  });

  it("refuses a term past 365 days, and the stand-in off the tier", async () => {
    const w = await world();
    await expect(w.declare("t", { afk: "mint-argocd-token", description: "mints", config: { ...config, days: 400 }, steps: [step("argo", TFC_TOKEN, ["ops_manager"])] })).rejects.toThrow(/days: Too big/);
    const vitest = process.env.VITEST;
    delete process.env.VITEST;
    try {
      expect((await argocdRun("stub://argocd", "x", ["app", "get", "a"])).out).toMatch(/this afk is not the tier/);
    } finally {
      process.env.VITEST = vitest;
    }
  });
});

describe("the DNS check", () => {
  it("reads and writes the wire's records", () => {
    const q = encodeQuery(7, "_dmarc.Example.test.", "TXT");
    const r = decode(
      encodeResponse(q, {
        aa: true,
        rcode: 0,
        answers: [
          { name: "_dmarc.example.test", type: "TXT", ttl: 60, data: `v=DMARC1; p=reject;${"x".repeat(300)}` },
          { name: "example.test", type: "MX", ttl: 60, data: "10 mail.example.test" },
          { name: "example.test", type: "AAAA", ttl: 60, data: "2001:db8::1" },
        ],
        authority: [{ name: "example.test", type: "NS", ttl: 60, data: "ns1.example.test" }],
        additional: [],
      }),
    );
    expect(r).toMatchObject({ id: 7, aa: true, rcode: 0 });
    expect(r.answers.map((a) => a.data)).toEqual([`v=DMARC1; p=reject;${"x".repeat(300)}`, "10 mail.example.test", "2001:db8:0:0:0:0:0:1"]);
    expect(r.authority).toEqual([{ name: "example.test", type: "NS", ttl: 60, data: "ns1.example.test" }]);
  });

  it("reads Route 53's and Azure DNS's records out of a state", () => {
    const out = recordsInState([
      { type: "aws_route53_zone", name: "z", attributes: { name: "acme.uk", zone_id: "Z1", name_servers: ["ns-1.awsdns-01.org", "ns-2.awsdns-02.co.uk"] } },
      { type: "aws_route53_record", name: "mx", attributes: { zone_id: "Z1", name: "acme.uk", type: "MX", records: ["0 ."] } },
      { type: "aws_route53_record", name: "txt", attributes: { zone_id: "Z1", name: "acme.uk", type: "TXT", records: ["v=spf1 -all"] } },
      { type: "aws_route53_record", name: "alias", attributes: { zone_id: "Z1", name: "www.acme.uk", type: "A", alias: [{ name: "x" }] } },
      { type: "azurerm_dns_zone", name: "az", attributes: { name: "dev-squad.com", name_servers: ["ns1-01.azure-dns.com."] } },
      { type: "azurerm_dns_txt_record", name: "t", attributes: { zone_name: "dev-squad.com", name: "@", record: [{ value: "hello" }] } },
      { type: "azurerm_dns_a_record", name: "a", attributes: { zone_name: "dev-squad.com", name: "afk", records: ["20.1.2.3"] } },
    ]);
    expect(out.zones).toEqual([
      { name: "acme.uk", nameservers: ["ns-1.awsdns-01.org", "ns-2.awsdns-02.co.uk"], key: "Z1" },
      { name: "dev-squad.com", nameservers: ["ns1-01.azure-dns.com"], key: "dev-squad.com" },
    ]);
    expect(out.records).toEqual([
      { zone: "acme.uk", name: "acme.uk", type: "MX", values: ["0 ."] },
      { zone: "acme.uk", name: "acme.uk", type: "TXT", values: ["v=spf1 -all"] },
      { zone: "dev-squad.com", name: "dev-squad.com", type: "TXT", values: ["hello"] },
      { zone: "dev-squad.com", name: "afk.dev-squad.com", type: "A", values: ["20.1.2.3"] },
    ]);
    expect(out.skipped).toEqual([expect.stringMatching(/alias/)]);
    expect(canon("TXT", '"v=DMARC1; " "p=reject;"')).toBe("v=DMARC1; p=reject;");
    // A null MX reads `0 .` in code and `0 ` off the wire.
    expect(canon("MX", "0 .")).toBe(canon("MX", "0 "));
  });

  const STUB = (txt: string, delegated = ["ns1.fixture.test", "ns2.fixture.test"]) => ({
    servers: {
      "a.parent.test": { zones: { test: delegated.map((d) => ({ name: "fixture.test", type: "NS", data: d })) } },
      "ns1.fixture.test": { zones: { "fixture.test": [{ name: "fixture.test", type: "TXT", data: "v=spf1 -all" }, { name: "www.fixture.test", type: "A", data: "10.0.0.1" }, { name: "fixture.test", type: "MX", data: "0 ." }] } },
      "ns2.fixture.test": { zones: { "fixture.test": [{ name: "fixture.test", type: "TXT", data: txt }, { name: "www.fixture.test", type: "A", data: "10.0.0.1" }, { name: "fixture.test", type: "MX", data: "0 ." }] } },
    },
  });
  const ZONE = { name: "fixture.test", nameservers: ["ns1.fixture.test", "ns2.fixture.test"], key: "Z" };
  const RECORDS = [
    { zone: "fixture.test", name: "fixture.test", type: "TXT" as const, values: ["v=spf1 -all"] },
    { zone: "fixture.test", name: "www.fixture.test", type: "A" as const, values: ["10.0.0.1"] },
    { zone: "fixture.test", name: "fixture.test", type: "MX" as const, values: ["0 ."] },
  ];

  it("finds every record at every nameserver, and the delegation at the parent, over the wire", async () => {
    setStubDns(STUB("v=spf1 -all"));
    const out = await checkDns([ZONE], RECORDS, await stubNet());
    expect(out).toEqual({
      ok: true,
      lines: ["ok delegation of fixture.test at a.parent.test", "ok 3 record(s) of fixture.test at ns1.fixture.test", "ok 3 record(s) of fixture.test at ns2.fixture.test"],
    });
  });

  it("says which nameserver disagrees with the code, and a delegation that names others", async () => {
    setStubDns(STUB("v=spf1 include:old -all", ["ns1.fixture.test", "ns9.elsewhere.test"]));
    const out = await checkDns([ZONE], RECORDS, await stubNet());
    expect(out.ok).toBe(false);
    expect(out.lines).toContain(
      "MISMATCH delegation of fixture.test at a.parent.test: it names [ns1.fixture.test, ns9.elsewhere.test], the zone's nameservers are [ns1.fixture.test, ns2.fixture.test]",
    );
    expect(out.lines).toContain("MISMATCH TXT fixture.test at ns2.fixture.test: it answers [v=spf1 include:old -all], the code says [v=spf1 -all]");
    setStubDns(null);
  });

  it("checks what a Terraform Cloud step applied, as a declared tool", async () => {
    const w = await world();
    w.land(
      [
        'resource "aws_route53_zone" "fixture" {\n  name = "fixture.test"\n  zone_id = "Z1"\n  name_servers = ["ns1.fixture.test", "ns2.fixture.test"]\n}',
        'resource "aws_route53_record" "spf" {\n  zone_id = "Z1"\n  name = "fixture.test"\n  type = "TXT"\n  records = ["v=spf1 -all"]\n}',
        'resource "aws_route53_record" "www" {\n  zone_id = "Z1"\n  name = "www.fixture.test"\n  type = "A"\n  records = ["10.0.0.1"]\n}',
        "",
      ].join("\n"),
    );
    await w.deliverInfra();
    setStubDns(STUB("v=spf1 -all"));
    await w.declare("dns", { afk: "dns-check", description: "checks", config: { resolver: "stub" }, steps: [step("infra", PLAN_TOKEN)] });
    const out = await w.call(w.surface(w.doSession.id), "call_tool", { tool: "dns", step: "infra" });
    expect(out).toMatchObject({ state: "ok" });
    expect(out.output).toContain("ok 2 record(s) of fixture.test at ns2.fixture.test");
    setStubDns(null);
  });
});

describe("the read-only query", () => {
  it("takes one SELECT and nothing else", () => {
    expect(readStatement("-- count\nSELECT count(*) FROM orders;")).toBe("-- count\nSELECT count(*) FROM orders");
    expect(() => readStatement("DELETE FROM orders")).toThrow(/takes one SELECT/);
    expect(() => readStatement("SELECT 1; DROP TABLE orders")).toThrow(/db-query takes one SELECT: there is more after its `;`/);
  });

  it("drops credential columns, caps rows, and on prd lets only numbers, booleans and dates out", () => {
    const columns = [
      { name: "id", type: 23 },
      { name: "email", type: 25 },
      { name: "password_hash", type: 25 },
    ];
    const rows = [1, 2, 3].map((id) => ({ id, email: `${id}@x.test`, password_hash: "secret" }));
    const stg = shapeResult(columns, rows, 2, null, 5);
    expect(stg.out).toBe('["id","email"]\n[1,"1@x.test"]\n[2,"2@x.test"]\n2 row(s) in 5 ms, cut at 2 rows\ndropped as credentials: password_hash');
    const prd = shapeResult(columns, rows, 2, "prd", 5);
    expect(prd).toMatchObject({ code: 3, out: expect.stringMatching(/^refused: on prd only aggregates leave .* email \(type 25\) is not\. Nothing was returned/) });
    expect(prd.out).not.toContain("x.test");
    const counts = shapeResult([{ name: "n", type: 20 }, { name: "day", type: 1082 }], [{ n: "42", day: new Date("2026-10-14T00:00:00Z") }], 10, "prd", 1);
    expect(counts.out).toBe('["n","day"]\n["42","2026-10-14T00:00:00.000Z"]\n1 row(s) in 1 ms');
  });
});

describe("Terraform's heavy changes", () => {
  it("counts a delete, a replace and a node pool's update, and not a create or an ordinary update", () => {
    const item = (what: string, to: string | null, destructive = false): ChangeItem => ({ adapter: "terraform", what, where: "w", from: "exists", to, ...(destructive ? { destructive } : {}) });
    expect(
      heavyChanges([
        item("aws_s3_bucket.a", null, true),
        item("aws_s3_bucket.b", "replace", true),
        item("azurerm_kubernetes_cluster_node_pool.work", "update"),
        item("module.hub.azurerm_kubernetes_cluster.this", "update"),
        item("aws_s3_bucket.c", "update"),
        { ...item("azurerm_kubernetes_cluster_node_pool.new", "create"), from: null },
        item("module.hub.module.cluster.aws_eks_cluster.this", "update"),
        item('module.hub.module.cluster.aws_eks_node_group.burst["cell"]', "update"),
      ]).map((i) => i.what),
    ).toEqual(["aws_s3_bucket.a", "aws_s3_bucket.b", "azurerm_kubernetes_cluster_node_pool.work", "module.hub.azurerm_kubernetes_cluster.this", "module.hub.module.cluster.aws_eks_cluster.this", 'module.hub.module.cluster.aws_eks_node_group.burst["cell"]']);
  });
});
