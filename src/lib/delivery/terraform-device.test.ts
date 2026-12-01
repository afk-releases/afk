import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerraformJobTargetSpec } from "../domain/releases";
import type { AskStep, Todo } from "../domain/todos";
import type { ClickOpRun, StoredClickOp } from "../domain/click-ops";
import { initRepo } from "../git-objects-testing";

/*
 * AFK-10226 (part 7a of the click ops plan): a terraform-job target whose
 * root signs in by device code, delivered by a click op whose run plans,
 * holds the plan to the pin and applies it. Criteria 1 and 4 here, and the
 * delivery's side of 2, 3 and 5; the run's own side is in
 * click-op-run.test.ts and click-op-terraform.test.ts.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-tf-device-"));
  process.env.AFK_HOME = home;
  process.env.AFK_TF_CLICK_OP_READ_MS = "20";
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const { bareRepoPath } = await import("../git-remote");
const { confirmDelivery, evaluateDelivery } = await import("./deliver");
const { CLICK_OP_WAIT_MS, deviceCodeRefusal, evaluateDeviceCode, executeDeviceCode, pinnedItems, verifyDeviceCode } = await import("./terraform-device");
const { runPlan } = await import("../click-op-plan");
const { NeverRan } = await import("./types");
const { executorJob, parseRootSpec } = await import("./terraform-executor");
const { setClickOps } = await import("../click-ops-switch");
const { listClickOpRuns, startClickOpRun, updateClickOpRun } = await import("../store/bound/click-op-runs");
const { setTodoState } = await import("../store/bound/todo-writes");
const { db, commit, mirror, policy, GIT_HEAVY_BOUND, OPS, until } = await import("./delivery-testing");
void sandbox;

const DEVICE = '{ "credential": { "kind": "device-code", "provider": "Stand-in", "account": "fixture-admin" } }\n';
const spec = (o: Partial<TerraformJobTargetSpec> = {}): TerraformJobTargetSpec => ({
  kind: "terraform-job",
  repo: "afk",
  directory: "roots/stand-in",
  context: "unused",
  namespace: "unused",
  credential: null,
  health: null,
  expectedChanges: "expected-changes",
  ...o,
});

describe("a root that signs in by device code (AFK-10226)", () => {
  it("names a person's device-code sign-in beside the executor's other kinds, and no Job of the executor's runs it: criterion 1", () => {
    const root = parseRootSpec(DEVICE, "job/spec.json");
    expect(root.credential).toEqual({ kind: "device-code", provider: "Stand-in", account: "fixture-admin" });
    expect(() => parseRootSpec('{ "credential": { "kind": "device-code", "provider": "Stand-in" } }', "job/spec.json")).toThrow(/account/);
    expect(() =>
      executorJob({ job: "j", namespace: "n", target: "t", mode: "save", root: "roots/stand-in", commit: "c", tree: "t", src: "s", plan: "p", source: "none" }, root),
    ).toThrow("roots/stand-in signs in by device code, in a click op's run alone: no Job of the executor's runs it");
  });

  it("refuses a root that changes a cluster afk delivers to, or names pools of its own cluster: criterion 4", () => {
    const none = { place: [], burst: [] };
    expect(deviceCodeRefusal(spec(), none)).toBeNull();
    expect(deviceCodeRefusal(spec({ cluster: "afk-devsquad" }), none)).toBe(
      "roots/stand-in can't sign in by device code: it changes cluster afk-devsquad, and a run that could end the cluster it runs on stays the person's own apply",
    );
    expect(deviceCodeRefusal(spec(), { place: [{ pool: "system" }], burst: [] })).toMatch(/names pools of the cluster its job runs on \(system\)/);
    expect(deviceCodeRefusal(spec(), { place: [], burst: ["azurerm_kubernetes_cluster_node_pool.cell"] })).toMatch(/names burst pools/);
  });

  it("reads the pinned list as the change set, a delete marked destructive", () => {
    expect(pinnedItems(["delete azurerm_role_assignment.cost_reader", "create terraform_data.setting", "import,update azurerm_resource_group.rg"], "roots/stand-in (by device code)")).toEqual([
      { adapter: "terraform", what: "azurerm_role_assignment.cost_reader", where: "roots/stand-in (by device code)", from: "exists", to: null, destructive: true },
      { adapter: "terraform", what: "terraform_data.setting", where: "roots/stand-in (by device code)", from: null, to: "create" },
      { adapter: "terraform", what: "azurerm_resource_group.rg", where: "roots/stand-in (by device code)", from: "exists", to: "import,update", detail: ["imports an existing resource; a later destroy of it deletes the real resource"] },
    ]);
    expect(() => pinnedItems(["create"], "x")).toThrow(/isn't an `<actions> <address>` line/);
  });
});

/** A world whose click op the test closes, with the run it says ran. */
function world(o: { closeAs?: "done" | "wont_do" | null; run?: Partial<ClickOpRun> | null; existing?: string | null } = {}) {
  const filed: { title: string; steps: AskStep[]; clickOp: unknown }[] = [];
  const planned: StoredClickOp[] = [];
  let now = 0;
  const todo = { id: "op-1", ref: "AFK-1", state: "open", outcome: null } as unknown as Todo;
  const closed: string[] = [];
  return {
    filed,
    planned,
    closed,
    advance: (ms: number) => (now += ms),
    w: {
      clickOpsOn: async () => true,
      plan: (c: StoredClickOp) => (planned.push(c), runPlan(c, { origin: "https://do-copy.example.test", env: process.env })),
      clickOpOf: async () => o.existing ?? null,
      file: async (f: { title: string; steps: AskStep[]; clickOp: unknown }) => (filed.push(f), todo),
      getTodo: async () => (o.closeAs ? { ...todo, state: "closed", outcome: o.closeAs } : todo) as Todo,
      runs: async () => (o.run ? [{ state: "done", accountFound: "fixture-admin", result: "Applied the plan that matched expected-changes.", plan: null, ...o.run } as ClickOpRun] : []),
      close: async (id: string) => void closed.push(id),
      sleep: async () => void (now += 3600_000),
      now: () => now,
    },
  };
}

const ctx = (log: string[] = []) => ({
  product: { id: "p1", slug: "fixture" },
  target: { name: "stand-in-root" },
  version: "0123456789abcdef0123456789abcdef01234567",
  prior: null,
  work: "/tmp",
  deliveryId: "d-1",
  log: (l: string) => void log.push(l),
}) as unknown as Parameters<typeof executeDeviceCode>[0];

const ROOT = parseRootSpec(DEVICE, "spec") as Parameters<typeof executeDeviceCode>[1]["root"];
const JUDGED = { items: pinnedItems(["create terraform_data.setting"], "x"), pins: {} };

describe("a device-code target's execute and verify (AFK-10226)", () => {
  // A copy serves the stand-in identity provider these roots sign in with.
  beforeEach(() => void vi.stubEnv("AFK_STAND_INS", "1"));
  afterEach(() => void vi.unstubAllEnvs());

  it("files a click op worded from the target, signed in by its provider as its account, and ends once it closes done", async () => {
    const t = world({ closeAs: "done", run: {} });
    const log: string[] = [];
    await executeDeviceCode(ctx(log), { spec: spec(), root: ROOT }, JUDGED, t.w);
    expect(t.filed).toHaveLength(1);
    expect(t.filed[0].title).toBe("Apply roots/stand-in at 0123456 for stand-in-root");
    expect(t.filed[0].clickOp).toMatchObject({
      effect: "stand-in-root runs roots/stand-in at 0123456: the 1 change pinned in expected-changes applied, and nothing else.",
      platform: "Stand-in",
      account: "fixture-admin",
      hosts: ["do-copy.example.test"],
      signIn: { kind: "device_code", provider: "Stand-in" },
      run: { repo: "afk", commit: "0123456789abcdef0123456789abcdef01234567", path: "roots/stand-in" },
      terraform: { target: "stand-in-root", directory: "roots/stand-in", expected: "expected-changes", delivery: "d-1" },
      approvers: "production",
    });
    expect(log.at(-1)).toBe("AFK-1 applied roots/stand-in, signed in as fixture-admin: Applied the plan that matched expected-changes.");
  });

  it("finds the click op a resumed delivery filed before, and files no other", async () => {
    const t = world({ closeAs: "done", run: {}, existing: "op-1" });
    await executeDeviceCode(ctx(), { spec: spec(), root: ROOT }, JUDGED, t.w);
    expect(t.filed).toEqual([]);
  });

  it("ends with nothing applied where the click op closes any other way: criterion 3's delivery", async () => {
    const t = world({ closeAs: "wont_do" });
    await expect(executeDeviceCode(ctx(), { spec: spec(), root: ROOT }, JUDGED, t.w)).rejects.toThrow("AFK-1 closed without its run applying roots/stand-in: nothing was applied");
  });

  it("closes its click op after a day with no run going", async () => {
    const t = world({ run: { state: "stopped", stopped: "plan" } });
    await expect(executeDeviceCode(ctx(), { spec: spec(), root: ROOT }, JUDGED, t.w)).rejects.toThrow(/waited a day with no run applying roots\/stand-in, so afk closed it/);
    expect(t.closed).toEqual(["op-1"]);
    expect(CLICK_OP_WAIT_MS).toBe(86_400_000);
  });

  it("files nothing where the pin names no change", async () => {
    const t = world();
    await executeDeviceCode(ctx(), { spec: spec(), root: ROOT }, { items: [], pins: {} }, t.w);
    expect(t.filed).toEqual([]);
  });

  it("verifies from the run's own fresh plan after its apply", async () => {
    const verified = (clean: boolean | null) =>
      world({ existing: "op-1", run: { plan: { signedIn: null, planned: null, matched: null, applying: null, applied: null, verified: clean === null ? null : { at: "t", clean } } } }).w;
    await expect(verifyDeviceCode(ctx(), spec(), JUDGED, verified(true))).resolves.toBeUndefined();
    await expect(verifyDeviceCode(ctx(), spec(), JUDGED, verified(false))).rejects.toThrow(/drift after the apply/);
    await expect(verifyDeviceCode(ctx(), spec(), JUDGED, verified(null))).rejects.toThrow(/planned nothing after its apply/);
  });
});

describe("a delivery of a device-code target, end to end (AFK-10226)", () => {
  it("evaluates to the pinned list with nothing planned, files a click op on confirming, and is delivered once its run applies and verifies", async () => {
    vi.stubEnv("AFK_STAND_INS", "1");
    vi.stubEnv("AFK_URL", "https://do-copy.example.test");
    await setClickOps(true);
    try {
      const p = await db.createProduct(`stand-in ${Math.random().toString(36).slice(2)}`);
      const repo = await db.createProductRepo(p.id, "afk");
      mkdirSync(repo.localPath, { recursive: true });
      initRepo(repo.localPath);
      commit(repo.localPath, "roots/stand-in/main.tf", 'resource "terraform_data" "setting" {}\n', "root");
      commit(repo.localPath, "roots/stand-in/expected-changes", "# the one change\ncreate terraform_data.setting\n", "pin");
      const sha = commit(repo.localPath, "roots/stand-in/job/spec.json", DEVICE, "job");
      const product = (await db.getProduct(p.id))!;
      await mirror(bareRepoPath(product.slug, "afk"), repo.localPath);
      await db.putDeliveryTarget(product.id, "stand-in-root", spec());
      const gate = policy("deliver: stand-in-root by ops_manager");

      const d = await evaluateDelivery(product, "stand-in-root", "main", OPS, gate);
      expect(d.version).toBe(sha);
      expect(d.changes).toEqual([{ adapter: "terraform", what: "terraform_data.setting", where: "roots/stand-in (by device code)", from: null, to: "create" }]);
      expect(d.pins).toEqual({ expected: "roots/stand-in/expected-changes", expectedLines: "1", signIn: "Stand-in" });

      const out = confirmDelivery(product, d.id, { changeSet: d.changeText, what: "the stand-in root" }, OPS, undefined, { world: gate });
      let op: Todo | undefined;
      await until(async () => !!(op = (await db.listOpenHolds(product.id)).find((t) => t.clickOp?.terraform?.delivery === d.id)));
      expect(op!.clickOp).toMatchObject({ platform: "Stand-in", account: "fixture-admin", run: { commit: sha, path: "roots/stand-in" } });
      // What the run's watch writes once the pod signs in, plans, matches, applies and plans afresh, and the click op closing done.
      const run = (await startClickOpRun(op!.id, { id: "p-jo", name: "Jo Park" }))!;
      await updateClickOpRun(run.id, {
        state: "done",
        result: "Applied the plan that matched expected-changes.",
        plan: { signedIn: "a", planned: { at: "b", lines: [{ line: "create terraform_data.setting", pinned: true }], missing: [] }, matched: { at: "b", match: true }, applying: "c", applied: "d", verified: { at: "e", clean: true } },
        ended: true,
      });
      await setTodoState(null, op!.id, "closed", "done", "check", null);
      const ended = await out;
      expect(ended.state).toBe("delivered");
      expect(ended.delivery.output).toContain("the run's fresh plan after its apply changes nothing");
      // The confirming call's recheck reads the pin again, and says so rather than the evaluation's line twice.
      expect((ended.delivery.output ?? "").split("\n").filter((l) => l.includes("so afk plans nothing here"))).toHaveLength(1);
      expect(ended.delivery.output).toContain(`read roots/stand-in/expected-changes again at ${sha.slice(0, 7)}: 1 line pinned in roots/stand-in/expected-changes`);
      expect((await listClickOpRuns(op!.id)).map((r) => r.state)).toEqual(["done"]);
    } finally {
      vi.unstubAllEnvs();
      await setClickOps(false);
    }
  }, GIT_HEAVY_BOUND);
});

/*
 * AFK-12271: an AWS root names its IAM Identity Center sign-in and its
 * service hosts in its spec, and evaluate judges the click op a delivery
 * would file by the click op's own run plan, so it refuses at evaluate
 * whatever a run would refuse at Approve.
 */
describe("an AWS root's sign-in, judged at evaluate (AFK-12271)", () => {
  const AWS = { startUrl: "https://fixture.awsapps.com/start", region: "eu-west-2", accountId: "123456789012", role: "AdministratorAccess" };
  // `account` is the Identity Center user the run reads back; the 12-digit account is aws.accountId.
  const root = (credential: Record<string, unknown>) => parseRootSpec(JSON.stringify({ credential: { kind: "device-code", account: "fixture-admin", ...credential } }), "spec") as Parameters<typeof executeDeviceCode>[1]["root"];
  const awsRoot = root({ provider: "AWS", aws: AWS, hosts: ["iam.amazonaws.com", "s3.eu-west-2.amazonaws.com"] });
  let at: { product: { id: string; slug: string }; version: string };

  beforeEach(async () => {
    vi.stubEnv("AFK_STAND_INS", "1");
    if (at) return;
    const p = await db.createProduct(`aws root ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "afk");
    mkdirSync(repo.localPath, { recursive: true });
    initRepo(repo.localPath);
    const sha = commit(repo.localPath, "roots/stand-in/expected-changes", "create terraform_data.setting\n", "pin");
    const product = (await db.getProduct(p.id))!;
    await mirror(bareRepoPath(product.slug, "afk"), repo.localPath);
    at = { product: { id: product.id, slug: product.slug }, version: sha };
  }, GIT_HEAVY_BOUND);
  afterEach(() => void vi.unstubAllEnvs());

  const evaluate = (r: typeof awsRoot, w: ReturnType<typeof world>["w"]) => evaluateDeviceCode({ ...ctx(), ...at } as Parameters<typeof evaluateDeviceCode>[0], { spec: spec(), root: r }, { world: w as never });

  it("reads aws and hosts in a device-code spec, shaped by zod alone", () => {
    expect(awsRoot.credential).toEqual({ kind: "device-code", provider: "AWS", account: "fixture-admin", aws: AWS, hosts: ["iam.amazonaws.com", "s3.eu-west-2.amazonaws.com"] });
    expect(() => root({ provider: "AWS", aws: { ...AWS, role: undefined } })).toThrow(/aws\.role/);
    expect(() => root({ provider: "AWS", aws: { ...AWS, extra: "x" } })).toThrow(/aws/);
  });

  it("evaluates an AWS root, and execute files the click op evaluate judged, whose run plan signs in with AFK_AWS_* and reaches those hosts", async () => {
    const t = world({ closeAs: "done", run: {} });
    const judged = await evaluate(awsRoot, t.w);
    expect(judged.pins).toMatchObject({ signIn: "AWS" });
    await executeDeviceCode({ ...ctx(), ...at } as Parameters<typeof executeDeviceCode>[0], { spec: spec(), root: awsRoot }, judged, t.w);
    expect(t.planned).toHaveLength(2);
    expect(t.planned[1]).toEqual(t.planned[0]);
    const hosts = ["oidc.eu-west-2.amazonaws.com", "portal.sso.eu-west-2.amazonaws.com", "sts.eu-west-2.amazonaws.com", "iam.amazonaws.com", "s3.eu-west-2.amazonaws.com"];
    const filed = t.filed[0].clickOp as StoredClickOp;
    expect(filed).toEqual({ ...t.planned[0], platform: "AWS", hosts, signIn: { kind: "device_code", provider: "AWS", aws: AWS } });
    expect(filed.account).toBe("fixture-admin");
    const plan = runPlan(filed, { origin: "https://do-copy.example.test", env: {} });
    if ("refused" in plan) throw new Error(plan.refused);
    expect(plan.hosts).toEqual(hosts);
    expect(plan.env).toEqual({ AFK_AWS_START_URL: AWS.startUrl, AFK_AWS_REGION: "eu-west-2", AFK_AWS_ACCOUNT_ID: "123456789012", AFK_AWS_ROLE: "AdministratorAccess" });
    expect(t.filed[0].steps[0].text).toBe(
      "Sign in to AWS as fixture-admin in your own terminal through IAM Identity Center at https://fixture.awsapps.com/start (region eu-west-2), to account 123456789012 as role AdministratorAccess, and check out afk at `0123456789abcdef0123456789abcdef01234567`.".replace("0123456789abcdef0123456789abcdef01234567", at.version),
    );
  }, GIT_HEAVY_BOUND);

  it("ends NeverRan in the run plan's words, filing nothing, where execute's run plan refuses what evaluate's passed", async () => {
    const t = world();
    const judged = await evaluate(awsRoot, t.w);
    const refusing = { ...t.w, plan: () => ({ refused: "a run can't sign in to AWS yet: switched off" }) };
    const out = executeDeviceCode({ ...ctx(), ...at } as Parameters<typeof executeDeviceCode>[0], { spec: spec(), root: awsRoot }, judged, refusing);
    await expect(out).rejects.toBeInstanceOf(NeverRan);
    await expect(out).rejects.toThrow("stand-in-root can't run roots/stand-in by click op: a run can't sign in to AWS yet: switched off: nothing was applied");
    expect(t.filed).toEqual([]);
  }, GIT_HEAVY_BOUND);

  it("refuses an AWS root with no aws at evaluate, in the run plan's words, and files nothing", async () => {
    const t = world();
    await expect(evaluate(root({ provider: "AWS" }), t.w)).rejects.toThrow(
      "stand-in-root can't run roots/stand-in by click op: an AWS click op names its IAM Identity Center sign-in: aws's start_url, region, account_id and role",
    );
    expect(t.filed).toEqual([]);
  }, GIT_HEAVY_BOUND);

  it("refuses a bucket's own host at evaluate, in the run plan's words", async () => {
    const bucket = "afk-devsquad-management-tfstate.s3.eu-west-2.amazonaws.com";
    await expect(evaluate(root({ provider: "AWS", aws: AWS, hosts: [bucket] }), world().w)).rejects.toThrow(
      `stand-in-root can't run roots/stand-in by click op: a run signed in to AWS reaches AWS's hosts alone (oidc.eu-west-2.amazonaws.com, portal.sso.eu-west-2.amazonaws.com, sts.eu-west-2.amazonaws.com and its service endpoints, <service>.amazonaws.com or <service>.<region>.amazonaws.com with no further label), not ${bucket}`,
    );
  }, GIT_HEAVY_BOUND);

  it("refuses aws on an Azure root at evaluate", async () => {
    await expect(evaluate(root({ provider: "Azure", aws: AWS }), world().w)).rejects.toThrow("stand-in-root can't run roots/stand-in by click op: aws goes only with an AWS run, not Azure's");
  }, GIT_HEAVY_BOUND);

  it("still evaluates Azure and stand-in roots, and the click ops they file pass the run plan", async () => {
    for (const [r, hosts] of [
      [root({ provider: "Azure" }), ["login.microsoftonline.com", "management.azure.com", "graph.microsoft.com"]],
      [ROOT, ["do-copy.example.test"]],
    ] as const) {
      const t = world({ closeAs: "done", run: {} });
      const judged = await evaluate(r, t.w);
      await executeDeviceCode({ ...ctx(), ...at } as Parameters<typeof executeDeviceCode>[0], { spec: spec(), root: r }, judged, t.w);
      const filed = t.filed[0].clickOp as StoredClickOp;
      expect(filed.hosts).toEqual(hosts);
      expect(runPlan(filed, { origin: "https://do-copy.example.test", env: { AFK_STAND_INS: "1" } })).not.toHaveProperty("refused");
    }
  }, GIT_HEAVY_BOUND);
});
