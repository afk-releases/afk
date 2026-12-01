import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec } from "../domain/releases";

/**
 * A helm target whose script also reaches other targets' clusters
 * (alsoReach, AFK-2146), as a cell's install reaches its hub's: the
 * script's KUBECONFIG lists the target's own kubeconfig first and each
 * other's after, written as that target is delivered, and afk's own calls
 * name the target's own alone. kubectl is a script that logs what it was
 * handed, fetch stands in for STS and EKS, and the delivery secrets are
 * files.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-also-reach-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { contextFor } = await import("./deliver");
const { helmTarget } = await import("./helm");
const { kubeAs } = await import("./exec");
const { alsoReachProblem, describeTarget, helmTargetSchema, targetProblem } = await import("./targets");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** A delivery secret holding a kubeconfig that says whose it is. */
function kubeconfigSecret(dir: string, who: string): string {
  const f = path.join(dir, `${who}.json`);
  writeFileSync(f, JSON.stringify({ kubeconfig: `apiVersion: v1\nkind: Config\n# ${who}\n` }));
  return f;
}

/** kubectl that logs its arguments, one call a line. */
function fakeKubectl(dir: string): { bin: string; calls: () => string[] } {
  mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "kubectl");
  writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${dir}/calls"\nexit 0\n`, { mode: 0o755 });
  return { bin, calls: () => (existsSync(path.join(dir, "calls")) ? readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n") : []) };
}

describe("a helm target's alsoReach declaration (AFK-2146)", () => {
  const product = { name: "afk", repos: [{ name: "fixture-deploy" }] } as never;
  const hub: HelmTargetSpec = { kind: "helm", repo: "fixture-deploy", script: "deploy/hub/install.sh hub", context: "fixture-hub", credential: "openbao:delivery/x/clients/c/hub", health: null };
  const cell = helmTargetSchema.parse({ ...hub, script: "deploy/cell/install.sh fixture", context: "fixture-cell", credential: "openbao:delivery/x/clients/c/cell", alsoReach: ["hub"] });
  const targets = [
    { name: "hub", spec: hub },
    { name: "edge", spec: { ...hub, context: "fixture-edge" } },
    { name: "twin", spec: { ...hub, context: "fixture-hub" } },
    { name: "own", spec: { ...hub, context: "fixture-cell" } },
    { name: "tf", spec: { kind: "terraform-job", repo: "fixture-deploy", directory: "t", context: "fixture-tf", namespace: "n", credential: null, health: null } as never },
  ];

  it("names other helm targets with contexts of their own, never itself, and never with a Job", () => {
    expect(cell.alsoReach).toEqual(["hub"]);
    expect(helmTargetSchema.safeParse({ ...cell, alsoReach: ["Not A Name"] }).success).toBe(false);
    expect(helmTargetSchema.safeParse({ ...cell, alsoReach: [] }).success).toBe(false);
    expect(helmTargetSchema.safeParse({ ...cell, alsoReach: null }).success).toBe(true);
    expect(targetProblem(product, "cell", cell)).toBeNull();
    expect(targetProblem(product, "cell", { ...cell, alsoReach: ["cell"] })).toMatch(/alsoReach names cell itself/);
    expect(targetProblem(product, "cell", { ...cell, job: { namespace: "afk-deliver-cell", serviceAccount: "afk-deliver-cell", like: "afk/afk-hub/afk" } })).toMatch(/drop job, or alsoReach/);

    expect(alsoReachProblem("cell", cell, targets)).toBeNull();
    expect(alsoReachProblem("cell", { ...cell, alsoReach: ["hub", "edge"] }, targets)).toBeNull();
    expect(alsoReachProblem("cell", { ...cell, alsoReach: ["cell"] }, targets)).toMatch(/names cell itself/);
    expect(alsoReachProblem("cell", { ...cell, alsoReach: ["hub", "hub"] }, targets)).toMatch(/names hub twice/);
    expect(alsoReachProblem("cell", { ...cell, alsoReach: ["nope"] }, targets)).toMatch(/this product has no delivery target nope/);
    expect(alsoReachProblem("cell", { ...cell, alsoReach: ["tf"] }, targets)).toMatch(/tf is a terraform-job target, and only a helm target's cluster is reached/);
    expect(alsoReachProblem("cell", { ...cell, alsoReach: ["own"] }, targets)).toMatch(/own's context fixture-cell is cell's own/);
    expect(alsoReachProblem("cell", { ...cell, alsoReach: ["hub", "twin"] }, targets)).toMatch(/twin and hub share the context fixture-hub/);
    expect(alsoReachProblem("hub", hub, targets)).toBeNull();
  });

  it("is a line of the card, with the context where the targets are known", () => {
    expect(describeTarget("cell", cell, targets)).toContain("its run also reaches hub's cluster (fixture-hub), as that target is delivered");
    expect(describeTarget("cell", cell)).toContain("its run also reaches hub's cluster, as that target is delivered");
    expect(describeTarget("hub", hub, targets).join("\n")).not.toContain("also reaches");
  });
});

describe("kubeAs with also (AFK-2146)", () => {
  it("hands the script both kubeconfigs, its own first, afk's kubectl its own alone, and removes both after", async () => {
    const dir = mkdtempSync(path.join(sandbox.home, "secrets-"));
    const k = fakeKubectl(mkdtempSync(path.join(sandbox.home, "kube-")));
    vi.stubEnv("AFK_KUBECTL", k.bin);
    let seen: { own: string; list: string[]; files: string[] } | null = null;
    await kubeAs({ context: "fixture-cell", credential: kubeconfigSecret(dir, "cell"), target: "cell", also: [{ context: "fixture-hub", credential: kubeconfigSecret(dir, "hub"), target: "hub" }] }, async (kc, env, scriptEnv) => {
      await kc(["get", "ns"]);
      const list = scriptEnv.KUBECONFIG.split(path.delimiter);
      seen = { own: env.KUBECONFIG, list, files: list.map((f) => readFileSync(f, "utf8")) };
    });
    const s = seen!;
    expect(s.list).toHaveLength(2);
    expect(s.list[0]).toBe(s.own);
    expect(s.files[0]).toContain("# cell");
    expect(s.files[1]).toContain("# hub");
    expect(k.calls()).toEqual([`--kubeconfig ${s.own} --context fixture-cell get ns`]);
    for (const f of s.list) expect(existsSync(f)).toBe(false);
    expect(existsSync(path.dirname(s.own))).toBe(false);
  });

  it("removes both when the run throws", async () => {
    const dir = mkdtempSync(path.join(sandbox.home, "secrets-"));
    let list: string[] = [];
    await expect(
      kubeAs({ context: "fixture-cell", credential: kubeconfigSecret(dir, "cell"), also: [{ context: "fixture-hub", credential: kubeconfigSecret(dir, "hub") }] }, async (_k, _env, scriptEnv) => {
        list = scriptEnv.KUBECONFIG.split(path.delimiter);
        throw new Error("the script failed");
      }),
    ).rejects.toThrow("the script failed");
    expect(list).toHaveLength(2);
    for (const f of list) expect(existsSync(f)).toBe(false);
  });

  it("puts afk's own kubeconfig first where the target names no credential, and leaves afk's own calls unnamed", async () => {
    const dir = mkdtempSync(path.join(sandbox.home, "secrets-"));
    await kubeAs({ context: "fixture-cell", credential: null, also: [{ context: "fixture-hub", credential: kubeconfigSecret(dir, "hub") }] }, async (_k, env, scriptEnv) => {
      expect(env.KUBECONFIG).toBeUndefined();
      const list = scriptEnv.KUBECONFIG.split(path.delimiter);
      expect(list[0]).toBe(path.join(process.env.HOME!, ".kube", "config"));
      expect(readFileSync(list[1], "utf8")).toContain("# hub");
    });
  });

  it("hands the script the target's own alone where there is nothing more to reach", async () => {
    const dir = mkdtempSync(path.join(sandbox.home, "secrets-"));
    await kubeAs({ context: "fixture-cell", credential: kubeconfigSecret(dir, "cell") }, async (_k, env, scriptEnv) => expect(scriptEnv).toEqual(env));
  });

  it("builds an EKS target's kubeconfig as that target is delivered: its role, its session name, its key", async () => {
    const HUB_ROLE = "arn:aws:iam::111111111111:role/afk-deliver-hub";
    const CREDS = { AccessKeyId: "ASIABOGUSSESSION0001", SecretAccessKey: "xxxxxxxxxxxxxxxxxxxx", SessionToken: "xxxxxxxx", Expiration: 1824800400 };
    const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const body = String(init.body ?? "");
      calls.push({ url, body, headers: init.headers as Record<string, string> });
      if (new URLSearchParams(body).get("Action") === "AssumeRole") return new Response(JSON.stringify({ AssumeRoleResponse: { AssumeRoleResult: { Credentials: CREDS } } }));
      if (url.endsWith("/clusters/fixture-hub")) {
        return new Response(JSON.stringify({ cluster: { status: "ACTIVE", endpoint: "https://HUB.gr7.eu-west-2.eks.amazonaws.com", certificateAuthority: { data: "LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0t" } } }));
      }
      return new Response("unknown", { status: 400 });
    });
    vi.stubEnv("AWS_WEB_IDENTITY_TOKEN_FILE", "");
    const k = fakeKubectl(mkdtempSync(path.join(sandbox.home, "kube-")));
    vi.stubEnv("AFK_KUBECTL", k.bin);
    const dir = mkdtempSync(path.join(sandbox.home, "secrets-"));
    const key = path.join(dir, "aws.json");
    writeFileSync(key, JSON.stringify({ aws_access_key_id: "AKIABOGUSKEY00000001", aws_secret_access_key: "xxxxxxxxxxxxxxxxxxxx" }));
    const eks = { cluster: "fixture-hub", region: "eu-west-2", roleArn: HUB_ROLE };
    let list: string[] = [];
    await kubeAs({ context: "fixture-cell", credential: kubeconfigSecret(dir, "cell"), target: "cell", also: [{ context: "fixture-hub", credential: key, eks, target: "hub" }] }, async (kc, env, scriptEnv) => {
      await kc(["get", "ns"]);
      list = scriptEnv.KUBECONFIG.split(path.delimiter);
      expect(list[0]).toBe(env.KUBECONFIG);
      const hub = JSON.parse(readFileSync(list[1], "utf8"));
      expect(hub).toMatchObject({ "current-context": "fixture-hub", contexts: [{ name: "fixture-hub" }], clusters: [{ cluster: { server: "https://HUB.gr7.eu-west-2.eks.amazonaws.com" } }] });
      expect(path.dirname(list[1]).startsWith(path.dirname(list[0]))).toBe(true);
    });
    expect(calls.map((c) => c.url)).toEqual(["https://sts.eu-west-2.amazonaws.com/", "https://eks.eu-west-2.amazonaws.com/clusters/fixture-hub"]);
    expect(new URLSearchParams(calls[0].body).get("RoleSessionName")).toBe("afk-deliver-hub");
    expect(new URLSearchParams(calls[0].body).get("RoleArn")).toBe(HUB_ROLE);
    expect(calls[0].headers.authorization).toContain("Credential=AKIABOGUSKEY00000001/");
    expect(k.calls()).toEqual([`--kubeconfig ${list[0]} --context fixture-cell get ns`]);
    for (const f of list) expect(existsSync(f)).toBe(false);
  });
});

describe("a delivery to a target with alsoReach (AFK-2146)", () => {
  /** fixture-deploy with a cell install script that records its KUBECONFIG and the files it lists, and guards a namespace. */
  async function world() {
    const p = await db.createProduct(`also reach ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "fixture-deploy");
    const state = mkdtempSync(path.join(sandbox.home, "state-"));
    mkdirSync(path.join(repo.localPath, "deploy/cell"), { recursive: true });
    git(repo.localPath, "init", "-q", "-b", "main");
    writeFileSync(
      path.join(repo.localPath, "deploy/cell/install.sh"),
      `#!/bin/sh
echo "$KUBECONFIG" > "${state}/kubeconfig-$AFK_DELIVERY_MODE"
echo "$KUBECONFIG" | tr ':' '\\n' | while read -r f; do cat "$f"; done > "${state}/files-$AFK_DELIVERY_MODE"
[ "$AFK_DELIVERY_MODE" = diff ] && echo "### afk-guard afk-cell-fixture"
[ -e "${state}/fail" ] && exit 3
exit 0
`,
      { mode: 0o755 },
    );
    git(repo.localPath, "add", ".");
    git(repo.localPath, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "commit", "-qm", "cell");
    const version = git(repo.localPath, "rev-parse", "HEAD");
    const product = (await db.getProduct(p.id))!;
    await prepareBare(bareRepoPath(product.slug, "fixture-deploy"), repo.localPath);
    await db.putDeliveryTarget(product.id, "hub", { kind: "helm", repo: "fixture-deploy", script: "deploy/hub/install.sh hub", context: "fixture-hub", credential: kubeconfigSecret(state, "hub"), health: null });
    const target = await db.putDeliveryTarget(product.id, "cell", {
      kind: "helm",
      repo: "fixture-deploy",
      script: "deploy/cell/install.sh fixture",
      context: "fixture-cell",
      credential: kubeconfigSecret(state, "cell"),
      health: null,
      alsoReach: ["hub"],
    });
    const k = fakeKubectl(path.join(state, "kube"));
    vi.stubEnv("AFK_KUBECTL", k.bin);
    return { product, target, version, state, k };
  }

  it("runs the script with both kubeconfigs, its own first, while afk's own kubectl names its own alone", async () => {
    const w = await world();
    const ctx = await contextFor(w.product, w.target, w.version, []);
    await helmTarget.evaluate(ctx);
    const list = readFileSync(path.join(w.state, "kubeconfig-diff"), "utf8").trim().split(path.delimiter);
    expect(list).toHaveLength(2);
    const files = readFileSync(path.join(w.state, "files-diff"), "utf8");
    expect(files.indexOf("# cell")).toBeGreaterThanOrEqual(0);
    expect(files.indexOf("# cell")).toBeLessThan(files.indexOf("# hub"));
    // The guard's marker went on as the cell alone.
    const calls = w.k.calls();
    expect(calls[0]).toBe(`--kubeconfig ${list[0]} --context fixture-cell get namespace afk-cell-fixture -o name`);
    expect(calls.every((c) => c.startsWith(`--kubeconfig ${list[0]} --context fixture-cell `) && !c.includes(list[1]))).toBe(true);
    for (const f of list) expect(existsSync(f)).toBe(false);
  });

  it("removes both kubeconfigs when the script fails", async () => {
    const w = await world();
    writeFileSync(path.join(w.state, "fail"), "");
    const ctx = await contextFor(w.product, w.target, w.version, [], "deadbeef-0000");
    await expect(helmTarget.execute(ctx, { items: [{ adapter: "workload", what: "release afk-cell", where: "afk-cell-fixture", from: null, to: "new" }], pins: {} })).rejects.toThrow(/exited 3/);
    const list = readFileSync(path.join(w.state, "kubeconfig-apply"), "utf8").trim().split(path.delimiter);
    expect(list).toHaveLength(2);
    for (const f of list) expect(existsSync(f)).toBe(false);
  });

  it("refuses to run where a target it names has gone", async () => {
    const w = await world();
    await db.removeDeliveryTarget(w.product.id, "hub");
    const ctx = await contextFor(w.product, w.target, w.version, []);
    await expect(helmTarget.evaluate(ctx)).rejects.toThrow(/cell's script can't reach what it names: alsoReach: this product has no delivery target hub/);
    expect(existsSync(path.join(w.state, "kubeconfig-diff"))).toBe(false);
  });
});
