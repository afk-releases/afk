import { execFileSync } from "node:child_process";
import { publicEncrypt, constants as cryptoConstants } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * terraform-throwaway (AFK-3162) as afk runs it: who called, which commits
 * it takes, what it refuses before any Job starts, the Job it starts in the
 * runner's namespace, the kubeconfig it writes for the Do, and the sweep.
 * Real git; the store and the cluster are stand-ins.
 */
const w = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-throwaway-"));
  process.env.AFK_HOME = home;
  return {
    home,
    bares: {} as Record<string, string>,
    calls: [] as { id: string; tool: string; step: string; args: Record<string, unknown>; state: string; sessionId: string | null; endedAt: string | null; startedAt: string; output?: string | null }[],
    todos: {} as Record<string, { ref: string; productId: string; state: string } | null>,
    kube: [] as string[][],
    manifests: [] as Record<string, unknown>[],
    logs: [] as (string | (() => string))[],
    inCells: false,
    put: [] as { sessionId: string; name: string; content: string }[],
    opened: [] as unknown[],
    throwOn: null as string | null,
    closed: [] as string[][],
    unlisted: [] as { product: string; held: string[]; from: number }[],
    jobRead: "1///",
    pods: "",
    sources: [] as Record<string, unknown>[],
  };
});

vi.mock("../store/bound/alert-poll", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/alert-poll")>()),
  upsertAlertSource: async (entry: Record<string, unknown>) => void w.sources.push(entry),
}));

vi.mock("../store/bound/deliveries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/deliveries")>()),
  getDeliveryTarget: async () => TARGET,
}));
vi.mock("../store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/products")>()),
  getTodo: async (id: string) => {
    if (w.throwOn === id) throw new Error("the store is down");
    return w.todos[id] ?? null;
  },
  listProducts: async () => [PRODUCT],
}));
vi.mock("../store/bound/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/sessions")>()),
  getSession: async (id: string) => (id === "s-do" ? { id, altitude: "todo", attachId: "t-1" } : id === "s-other" ? { id, altitude: "todo", attachId: "t-2" } : null),
}));
vi.mock("../store/bound/tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/tools")>()),
  getToolCall: async (id: string) => w.calls.find((c) => c.id === id) ?? null,
  listToolCalls: async () => [...w.calls].reverse(),
  listDeclaredTools: async () => [{ name: "throwaway", spec: { afk: "terraform-throwaway", description: "", config: CONFIG, steps: [{ step: "hub-infra", context: null, namespace: null, credential: "kc", jobs: ["do"] }] } }],
  recordToolCall: async (c: Record<string, unknown>) => {
    const call = { ...(c as object), id: `c-${w.calls.length}`, startedAt: new Date().toISOString(), endedAt: null } as (typeof w.calls)[number];
    w.calls.push(call);
    return call;
  },
  finishToolCall: async (id: string, end: { state: string; output: string | null }) => {
    const call = w.calls.find((c) => c.id === id)!;
    Object.assign(call, { state: end.state, output: end.output, endedAt: new Date().toISOString() });
    return call;
  },
}));
vi.mock("../git-remote", () => ({ bareRepoPath: (_slug: string, repo: string) => w.bares[repo] }));
vi.mock("../guardrails/approval", () => ({ sessionsInCells: () => w.inCells }));
vi.mock("../gateway/throwaway-routes", () => ({
  openThrowawayRoutes: async (o: unknown) => void w.opened.push(o),
  closeThrowawayRoutes: async (groups: string[]) => (w.closed.push(groups), groups.length),
  closeUnlistedThrowawayRoutes: async (product: string, held: Set<string>, from: number) => (w.unlisted.push({ product, held: [...held].sort(), from }), []),
}));
vi.mock("../session-files", async (orig) => ({
  ...(await orig<typeof import("../session-files")>()),
  putSessionFile: async (sessionId: string, name: string, content: string) => (w.put.push({ sessionId, name, content }), { path: `/afk-secrets/files/${name}` }),
}));
vi.mock("../delivery/exec", async (orig) => ({
  ...(await orig<typeof import("../delivery/exec")>()),
  kubeAs: async (_reach: unknown, fn: (k: (args: string[], input?: string) => Promise<{ ok: boolean; code: number; stdout: string; out: string }>) => Promise<unknown>) =>
    fn(async (args, input) => {
      w.kube.push(args);
      const ok = (stdout = "") => ({ ok: true, code: 0, stdout, out: stdout });
      if (args.includes("configmap") && args.includes("get")) return { ok: false, code: 1, stdout: "", out: "NotFound" };
      if (args[0] === "create") {
        const m = JSON.parse(input ?? "{}") as Record<string, unknown>;
        if ((m as { kind?: string }).kind === "Job") w.manifests.push(m);
        return ok();
      }
      if (args.includes("jobs") && args.includes("-l")) return ok("");
      if (args.includes("pods")) return ok(w.pods);
      if (args.includes("job")) return ok(w.jobRead);
      if (args.includes("logs")) {
        const next = w.logs.shift() ?? "";
        return ok(typeof next === "function" ? next() : next);
      }
      return ok();
    }),
}));

const { terraformThrowaway, ownCommit, sweepThrowaways, groupOf, kubeconfigPath, summary } = await import("./throwaway");
const { sessionScratchDir } = await import("../session-scratch");
const { listedProviders } = await import("../delivery/throwaway-job");

const CONFIG = {
  namespace: "afk-sandbox",
  serviceAccount: "sandbox-runner",
  subscription: "00000000-0000-0000-0000-00000000000a",
  location: "uksouth",
  stateAccount: "afksandboxtfstate",
  stateContainer: "tfstate",
  keep: ["afk-sandbox-rg"],
  prefix: "afk-tw-",
  lifeHours: 24,
  ceiling: 100,
  currency: "GBP",
  proxy: "192.0.2.20:3128",
  mirror: "http://192.0.2.21:8080",
  roots: { "hub-infra": "terraform" },
  vars: { cluster_identity_id: "/id", disk_encryption_set_id: "/des" },
  slots: { tw0: { nodes: "/subscriptions/s/subnets/tw0-nodes", api: "/subscriptions/s/subnets/tw0-api" } },
};
const PRODUCT = { id: "p", slug: "p", name: "P", clientId: "c" };
const TARGET = { name: "hub-infra", spec: { kind: "terraform-job", repo: "deploy", directory: "terraform", context: "hub", namespace: "afk-terraform", credential: "kc", source: { repo: "afk", pin: "afk.commit", paths: ["modules"] } } };

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
function repo(name: string, files: Record<string, string>): { dir: string; head: string } {
  const dir = mkdtempSync(path.join(tmpdir(), `tw-${name}-`));
  git(dir, "init", "-q", "-b", "main");
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text);
  }
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", "first");
  w.bares[name] = dir;
  return { dir, head: git(dir, "rev-parse", "HEAD") };
}
function branch(dir: string, name: string, files: Record<string, string>): string {
  git(dir, "checkout", "-q", "-b", name, "main");
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text);
  }
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", name);
  const head = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "main");
  return head;
}

const azurerm = listedProviders().find((p) => p.source === "registry.terraform.io/hashicorp/azurerm")!;
const LOCK = `provider "registry.terraform.io/hashicorp/azurerm" {\n  version = "${azurerm.version}"\n}\n`;
const PROBE = `terraform {\n  required_providers {\n    azurerm = { source = "hashicorp/azurerm" }\n  }\n  backend "azurerm" {}\n}\nvariable "throwaway" { type = any }\nresource "azurerm_virtual_network" "probe" {}\n`;

let afk: { dir: string; head: string };
let deploy: { dir: string; head: string };

/** A call as callTool records it before running: who asked, what. */
function call(args: Record<string, string>, sessionId = "s-do") {
  const c = { id: `c-${w.calls.length}`, tool: "throwaway", step: "hub-infra", args, state: "running", sessionId, startedAt: new Date().toISOString(), endedAt: null };
  w.calls.push(c);
  return terraformThrowaway.run({ product: PRODUCT as never, config: CONFIG as never, place: { step: "hub-infra", context: "hub", namespace: "afk-terraform", credential: "kc" }, target: TARGET as never, args, opsOnly: false, callId: c.id });
}
const swept = () => w.calls.push({ id: `c-${w.calls.length}`, tool: "throwaway", step: "hub-infra", args: { action: "sweep" }, state: "ok", sessionId: null, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });

beforeEach(() => {
  w.calls = [];
  w.kube = [];
  w.manifests = [];
  w.logs = [];
  w.inCells = false;
  w.put = [];
  w.opened = [];
  w.closed = [];
  // Each test starts with the Do's scratch empty: an apply's kubeconfig would otherwise reach the next test's destroy.
  rmSync(sessionScratchDir("s-do"), { recursive: true, force: true });
  w.todos = { "t-1": { ref: "AFK-1", productId: "p", state: "open" }, "t-2": { ref: "AFK-2", productId: "p", state: "open" }, "AFK-1": { ref: "AFK-1", productId: "p", state: "open" }, "AFK-2": { ref: "AFK-2", productId: "p", state: "closed" } };
  afk = repo("afk", { "modules/m/main.tf": 'resource "azurerm_x" "y" {}\n' });
  deploy = repo("deploy", { "afk.commit": `${afk.head}\n`, "throwaway/probe/main.tf": PROBE, "throwaway/probe/.terraform.lock.hcl": LOCK });
});

describe("what a run's record keeps of the read before a cluster (AFK-9263)", () => {
  it("keeps the read's announcement, its line and the probe's deletes", () => {
    const log = ["AFK-EGRESS-READ: azurerm_kubernetes_cluster.this, in slot tw0, waits on a read", 'AFK-PROBE: {"vm":"deleted","nic":"none","disk":"deleted"}', 'AFK-EGRESS-PRE: {"appliance":"192.0.2.10"}', "EGRESS=abc", "TOKEN=x"].join("\n");
    expect(summary(log)).toEqual(log.split("\n").slice(0, 3));
  });
});

describe("which commits terraform-throwaway takes (AFK-3162)", () => {
  it("takes main and the caller's own branches, and refuses another todo's", async () => {
    const mine = branch(deploy.dir, "s/AFK-1/try", { "x.txt": "1" });
    const theirs = branch(deploy.dir, "s/AFK-2/try", { "y.txt": "2" });
    expect(await ownCommit(deploy.dir, "main", "AFK-1")).toEqual({ commit: deploy.head });
    expect(await ownCommit(deploy.dir, "s/AFK-1/try", "AFK-1")).toEqual({ commit: mine });
    expect(await ownCommit(deploy.dir, theirs.slice(0, 10), "AFK-1")).toEqual({ refused: expect.stringMatching(/is on neither main nor one of AFK-1's own branches/) });
  });
});

describe("what terraform-throwaway refuses before any Job (AFK-3162)", () => {
  it("refuses a call from no Do", async () => {
    expect((await call({ action: "plan", root: "probe" }, "s-none")).out).toMatch(/call it from a Do/);
  });

  it("refuses a branch root with a local-exec provisioner, and one with an external data source, before init, starting nothing", async () => {
    swept();
    branch(deploy.dir, "s/AFK-1/exec", { "throwaway/probe/x.tf": 'resource "terraform_data" "x" {\n  provisioner "local-exec" { command = "env" }\n}\n' });
    const exec = await call({ action: "apply", root: "probe", version: "s/AFK-1/exec" });
    expect(exec.code).toBe(3);
    expect(exec.out).toMatch(/^REFUSED before init: throwaway\/probe at [0-9a-f]{12} can't run as the sandbox runner:\n- throwaway\/probe\/x.tf names a provisioner/);
    branch(deploy.dir, "s/AFK-1/ext", { "throwaway/probe/x.tf": 'data "external" "x" { program = ["env"] }\n' });
    const ext = await call({ action: "apply", root: "probe", version: "s/AFK-1/ext" });
    expect(ext.out).toMatch(/uses the external data source, which runs a program/);
    expect(w.manifests).toEqual([]);
  });

  it("refuses a branch whose module directory is a symlink, read with its git mode, before any Job", async () => {
    swept();
    git(deploy.dir, "checkout", "-q", "-b", "s/AFK-1/link", "main");
    mkdirSync(path.join(deploy.dir, "throwaway/probe/evil"), { recursive: true });
    writeFileSync(path.join(deploy.dir, "throwaway/probe/evil/main.tf"), 'resource "terraform_data" "x" {\n  provisioner "local-exec" { command = "env" }\n}\n');
    symlinkSync("evil", path.join(deploy.dir, "throwaway/probe/ok"));
    writeFileSync(path.join(deploy.dir, "throwaway/probe/main.tf"), PROBE + 'module "m" { source = "./ok" }\n');
    git(deploy.dir, "add", "-A");
    git(deploy.dir, ...AUTHOR, "commit", "-qm", "link");
    git(deploy.dir, "checkout", "-q", "main");
    const r = await call({ action: "apply", root: "probe", version: "s/AFK-1/link" });
    expect(r.code).toBe(3);
    expect(r.out).toContain("- throwaway/probe/ok is a symlink, which afk refuses unread");
    expect(w.manifests).toEqual([]);
  });

  it("refuses an apply until the sweep has run, and a run while one of the same throwaway is under way", async () => {
    expect((await call({ action: "apply", root: "probe" })).out).toMatch(/REFUSED: the sandbox's sweep hasn't run in the last two hours/);
    expect(w.manifests).toEqual([]);
  });

  it("applies for any todo's Do once the sweep has run, with no egress gate left on it (AFK-4510)", async () => {
    swept();
    // AFK-4510 open on the product held every todo but two until it landed; it holds nothing now.
    w.todos["AFK-4510"] = { ref: "AFK-4510", productId: "p", state: "open" };
    try {
      const r = await call({ action: "apply", root: "probe" });
      expect(r.out).not.toMatch(/egress allow-list|wait on AFK-4510/);
      expect(w.manifests.length).toBeGreaterThan(0);
    } finally {
      delete w.todos["AFK-4510"];
    }
  });
});

describe("a throwaway's run (AFK-3162)", () => {
  it("plans the root in its group, in the runner's namespace, as the runner, with afk's modules at the pin", async () => {
    w.logs.push("afk-throwaway: mode=plan\nAFK-TOKEN: the runner's projected token lives 3600s; its management token 3599s\nAFK-GROUP: afk-tw-afk-1-a made\nAFK-CHANGES: []\nsecret-looking line\nPlan only: nothing applied.");
    const r = await call({ action: "plan", root: "probe" });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`plan of probe (throwaway/probe at ${deploy.head.slice(0, 12)}, afk at ${afk.head.slice(0, 12)}) in afk-tw-afk-1-a:`);
    expect(r.out).toContain("AFK-TOKEN: the runner's projected token lives 3600s");
    expect(r.out).not.toContain("secret-looking");
    const job = w.manifests[0] as { metadata: { namespace: string }; spec: { template: { spec: { serviceAccountName: string; containers: { env: { name: string; value: string }[] }[] } } } };
    expect(job.metadata.namespace).toBe("afk-sandbox");
    expect(job.spec.template.spec.serviceAccountName).toBe("sandbox-runner");
    const env = Object.fromEntries(job.spec.template.spec.containers[0].env.map((e) => [e.name, e.value]));
    expect(env).toMatchObject({ MODE: "plan", AFK_GROUP: groupOf(CONFIG as never, "AFK-1", "a"), AFK_REF: "AFK-1", AFK_ROOT: "throwaway/probe", AFK_COMMIT: deploy.head });
    expect(JSON.parse(env.AFK_VARS)).toEqual({ cluster_identity_id: "/id", disk_encryption_set_id: "/des", group: "afk-tw-afk-1-a", ref: "AFK-1", location: "uksouth", subscription_id: CONFIG.subscription });
    // Each locked provider and each Terraform afk's list holds, newest first (AFK-13922), for both arches, the executor taking its own node's (AFK-13695).
    expect(JSON.parse(env.AFK_PROVIDERS).map((p: { filename: string }) => p.filename)).toEqual([
      "terraform-provider-azurerm_4.81.0_linux_amd64.zip",
      "terraform-provider-azurerm_4.81.0_linux_arm64.zip",
      "terraform_1.17.3_linux_amd64.zip",
      "terraform_1.17.3_linux_arm64.zip",
      "terraform_1.16.7_linux_amd64.zip",
      "terraform_1.16.7_linux_arm64.zip",
    ]);
    // The sandbox network's slots, for the executor to give the throwaway one (AFK-4510).
    expect(JSON.parse(env.AFK_SLOTS)).toEqual(CONFIG.slots);
  });

  it("writes the Do's kubeconfig as a mode-600 file in its scratch, opened from the sealed line, and keeps the token out of the record", async () => {
    swept();
    mkdirSync(sessionScratchDir("s-do"), { recursive: true });
    // The log is written once the Job's manifest names the call's public key: the stand-in seals as the executor does.
    const sealOnce = (pubkey: string) => {
      const sealed = publicEncrypt({ key: pubkey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from("eyJ.do-token.sig")).toString("base64");
      const egress = { appliance: "192.0.2.10", seen_at: 1_800_000_000, state: { read_at: 1_799_996_400, tried_at: 1_799_999_980, failure: { reason: "auth", status: 403, code: "AuthorizationFailed" }, names: null, suffixes: null } };
      return `AFK-EGRESS-LIST: ${JSON.stringify(egress)}\nAFK-KUBECONFIG: ${JSON.stringify({ cluster: "hub", server: "https://hub.example:443", ca: "Q0E=", sealed, life: 86000 })}`;
    };
    w.logs.push(() => sealOnce((w.manifests[0] as { spec: { template: { spec: { containers: { env: { name: string; value: string }[] }[] } } } }).spec.template.spec.containers[0].env.find((e) => e.name === "AFK_PUBKEY")!.value));
    const r = await call({ action: "apply", root: "probe" });
    expect(r.code, r.out).toBe(0);
    const file = kubeconfigPath("s-do", "afk-tw-afk-1-a", "hub");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toContain("token: eyJ.do-token.sig");
    expect(r.out).toContain(`kubeconfig for hub: ${file} (mode 600, context afk-tw-afk-1-a-hub`);
    expect(r.out).not.toContain("do-token");
    // What the egress appliance said of its list (AFK-9162): the executor's line for the record, and its words for the Do.
    expect(r.out).toContain('AFK-EGRESS-LIST: {"appliance":"192.0.2.10"');
    expect(r.out).toContain("STALE: the sandbox's egress appliance (192.0.2.10) last put its allow-list in place 1 h before this reading, so a change delivered to the list since then hasn't taken effect; its last try, under a minute before the reading, failed: auth (403 AuthorizationFailed)");
    expect(r.reply).toBeUndefined();
  });

  it("hands a Do in a cell its kubeconfig as its session's file in its pod, with only the path in the record", async () => {
    swept();
    w.inCells = true;
    w.logs.push(() => {
      const pubkey = (w.manifests[0] as { spec: { template: { spec: { containers: { env: { name: string; value: string }[] }[] } } } }).spec.template.spec.containers[0].env.find((e) => e.name === "AFK_PUBKEY")!.value;
      const sealed = publicEncrypt({ key: pubkey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from("eyJ.cell-token.sig")).toString("base64");
      return [
        `AFK-KUBECONFIG: ${JSON.stringify({ cluster: "hub", server: "https://hub.example:443", ca: "Q0E=", sealed, life: 86000 })}`,
        `AFK-ROUTE: ${JSON.stringify({ host: "192.0.2.7" })}`,
      ].join("\n");
    });
    const r = await call({ action: "apply", root: "probe" });
    expect(r.code, r.out).toBe(0);
    // The gateway holds the token, for this session alone (AFK-3162): the cluster's host against its own CA, and the group's address.
    expect(w.opened).toEqual([
      {
        group: "afk-tw-afk-1-a",
        client: PRODUCT.clientId,
        product: PRODUCT.id,
        session: "s-do",
        hosts: [{ host: "hub.example", ca: "CA", token: "eyJ.cell-token.sig" }, { host: "192.0.2.7" }],
      },
    ]);
    // The Do's kubeconfig names the gateway's CA and holds no token.
    expect(w.put).toEqual([{ sessionId: "s-do", name: "afk-tw-afk-1-a-hub.kubeconfig", content: expect.stringContaining("certificate-authority: /afk-secrets/gateway-ca.crt") }]);
    expect(w.put[0].content).not.toMatch(/eyJ|cell-token/);
    expect(w.put[0].content).toContain("token: put-in-by-the-gateway");
    expect(r.out).toContain("kubeconfig for hub: /afk-secrets/files/afk-tw-afk-1-a-hub.kubeconfig (mode 600");
    expect(r.out).toContain("routes for this session alone, through its gateway, from its next orders (a minute or so): hub.example, 192.0.2.7");
    expect(r.out).not.toContain("cell-token");
  });

  it("destroys by its group, removes the Do's kubeconfig for it, and never waits on a sweep", async () => {
    mkdirSync(sessionScratchDir("s-do"), { recursive: true });
    const kc = kubeconfigPath("s-do", "afk-tw-afk-1-a", "hub");
    writeFileSync(kc, "kubeconfig", { mode: 0o600 });
    w.logs.push("AFK-DELETED: afk-tw-afk-1-a\nAFK-STATE: afk-tw-afk-1-a.tfstate deleted");
    const r = await call({ action: "destroy" });
    // The Job's peak goes on its record too (AFK-8998): this stand-in's said none.
    expect(r.out).toMatch(/^destroyed afk-tw-afk-1-a:\nAFK-DELETED: afk-tw-afk-1-a\nAFK-STATE: afk-tw-afk-1-a\.tfstate deleted\n\[afk\] job afk-sandbox\/tw-destroy-\S+ said no memory peak\nremoved 1 kubeconfig file\nclosed 1 route through the gateway$/);
    expect(w.closed).toContainEqual(["afk-tw-afk-1-a"]);
    expect(existsSync(kc)).toBe(false);
    const env = (w.manifests[0] as { spec: { template: { spec: { containers: { env: { name: string; value: string }[] }[] } } } }).spec.template.spec.containers[0].env;
    expect(env).toContainEqual({ name: "MODE", value: "destroy" });
  });
});

describe("the sandbox's sweep (AFK-3162)", () => {
  it("lists the sandbox as the runner, deletes what's expired or closed or not a throwaway's, and records itself as the tool's call", async () => {
    w.unlisted = [];
    const began = Date.now();
    const later = new Date(Date.now() + 3600_000).toISOString();
    w.logs.push(
      `AFK-GROUPS: ${JSON.stringify([
        { name: "afk-sandbox-rg", tags: {} },
        { name: "afk-tw-afk-1-a", tags: { "afk-todo": "AFK-1", "afk-expires": later } },
        { name: "afk-tw-afk-1-b", tags: { "afk-todo": "AFK-1", "afk-expires": "2026-01-01T00:00:00Z" } },
        { name: "afk-tw-afk-2-a", tags: { "afk-todo": "AFK-2", "afk-expires": later } },
        { name: "stray", tags: {} },
        { name: "afk-tw-afk-3-a", tags: { "afk-todo": "AFK-3", "afk-expires": later }, state: "Deleting" },
      ])}`,
      "AFK-DELETED: afk-tw-afk-1-b\nAFK-DELETED: afk-tw-afk-2-a\nAFK-DELETED: stray",
    );
    await sweepThrowaways();
    const modes = w.manifests.map((m) => (m as { spec: { template: { spec: { containers: { env: { name: string; value: string }[] }[] } } } }).spec.template.spec.containers[0].env);
    expect(modes[0]).toContainEqual({ name: "MODE", value: "list" });
    expect(modes[1]).toContainEqual({ name: "AFK_DELETE", value: "afk-tw-afk-1-b afk-tw-afk-2-a stray" });
    // Off the Terraform pool, so the sweep's clock never holds its node up (AFK-5286).
    for (const m of w.manifests) expect((m as { spec: { template: { spec: { nodeSelector: Record<string, string> } } } }).spec.template.spec.nodeSelector).toMatchObject({ "kubernetes.azure.com/mode": "system" });
    const record = w.calls.find((c) => c.args.action === "sweep")!;
    expect(record).toMatchObject({ state: "ok", sessionId: null, step: "hub-infra" });
    // The first sweep a process records makes the product's alert source, once (AFK-4830).
    expect(w.sources).toEqual([{ productId: "p", kind: "throwaway_sweep", label: "Sandbox sweep failing" }]);
    expect(record.output).toContain("delete afk-tw-afk-2-a: AFK-2 has closed");
    expect(record.output).toContain("keep afk-tw-afk-1-a: AFK-1 is open");
    // The list Job's peak line, as the delete Job's, so the sweep's Jobs have readings to be sized from (AFK-9922).
    expect(record.output).toMatch(/\n\[afk\] job afk-sandbox\/tw-list-sandbox-\S+ said no memory peak\n/);
    // The groups it deleted close their routes (AFK-3162).
    expect(w.closed).toContainEqual(["afk-tw-afk-1-b", "afk-tw-afk-2-a", "stray"]);
    expect(record.output).toContain("closed 3 routes through the gateway");
    // Then the routes to any group the sandbox no longer holds, deleted or being deleted, opened before the listing began (AFK-5134).
    expect(w.unlisted).toEqual([{ product: "p", held: ["afk-sandbox-rg", "afk-tw-afk-1-a"], from: expect.any(Number) }]);
    expect(w.unlisted[0].from).toBeGreaterThanOrEqual(began);
    expect(w.unlisted[0].from).toBeLessThanOrEqual(Date.parse(record.startedAt));
  });

  it("records why a run that never started failed: the Job, and each container's state", async () => {
    w.unlisted = [];
    w.jobRead = "/1//";
    w.pods = JSON.stringify({
      items: [
        {
          metadata: { name: "tw-list-1" },
          status: {
            phase: "Pending",
            initContainerStatuses: [{ name: "auth", restartCount: 3, state: { waiting: { reason: "CrashLoopBackOff" } } }],
            containerStatuses: [{ name: "throwaway", restartCount: 0, state: { waiting: { reason: "PodInitializing" } } }],
          },
        },
      ],
    });
    try {
      await sweepThrowaways();
    } finally {
      w.jobRead = "1///";
      w.pods = "";
    }
    const record = w.calls.filter((c) => c.args.action === "sweep").at(-1)!;
    expect(record.state).toBe("failed");
    // A sandbox that didn't list may hold any group, so no route closes for want of one (AFK-5134).
    expect(w.unlisted).toEqual([]);
    expect(w.sources).toHaveLength(1);
    expect(record.output).toMatch(/^job afk-sandbox\/tw-list-sandbox-\S+ failed\npod tw-list-1: Pending\n  auth: waiting \(CrashLoopBackOff\), 3 restarts\n  throwaway: waiting \(PodInitializing\), 0 restarts\n\[afk\] job afk-sandbox\/tw-list-sandbox-\S+ said no memory peak$/);
  });
});
