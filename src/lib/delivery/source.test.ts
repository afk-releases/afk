import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { DocMeta } from "../domain/documents";
import type { HelmTargetSpec, TerraformJobTargetSpec } from "../domain/releases";

/**
 * An installation repo's targets (AFK-1049): the version is a commit of the
 * installation repo, whose pin file names the afk commit whose script,
 * chart and modules run. Real git; kubectl is a stand-in keeping its state
 * in files.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-source-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { evaluateDelivery } = await import("./deliver");
const { describeTarget, targetProblem, targetSpecSchema } = await import("./targets");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function commit(cwd: string, files: Record<string, string>, message: string, mode?: number): string {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), text, mode ? { mode } : undefined);
    git(cwd, "add", file);
  }
  git(cwd, ...AUTHOR, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

const world = {
  opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-17T00:00:00.000Z" }) as unknown as DocMeta,
  getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: hub by do\ndeliver: hub-infra by do\n```\n" }),
};
const DO = { sessionId: "sess-do", job: "do" };

/** A product with afk and an installation repo, each a real repo with its bare on afk's remote. */
async function installation(main = "main") {
  const p = await db.createProduct(`inst ${Math.random().toString(36).slice(2)}`);
  const afk = await db.createProductRepo(p.id, "afk");
  const inst = await db.createProductRepo(p.id, "afk-deploy");
  for (const r of [afk, inst]) {
    mkdirSync(r.localPath, { recursive: true });
    git(r.localPath, "init", "-q", "-b", main);
  }
  const log = path.join(sandbox.home, `log-${p.id}`);
  // What the directory holds is read while the script runs: nothing of the checkout outlives the call (AFK-4765).
  const script = (said: string) => `#!/bin/sh\necho "${said} $(cd "$1" && pwd) $(pwd)" >> "${log}"\ncat "$1/hub.env" > "${log}.env"\n`;
  const old = commit(afk.localPath, { "deploy/hub/install.sh": script("old"), "deploy/terraform/modules/hub/main.tf": "# old\n" }, "old", 0o755);
  const pinned = commit(afk.localPath, { "deploy/hub/install.sh": script("pinned"), "deploy/terraform/modules/hub/main.tf": "# pinned\n" }, "pinned", 0o755);
  commit(afk.localPath, { "deploy/hub/install.sh": script("newer") }, "newer", 0o755);
  const version = commit(inst.localPath, { "afk.commit": `${pinned}\n`, "hub/hub.env": "AFK_KUBE_CONTEXT=fixture\n", "terraform/main.tf": "# the root\n", "terraform/job/spec.json": '{ "credential": { "kind": "azure-workload-identity" } }\n' }, "installation");
  const product = (await db.getProduct(p.id))!;
  await prepareBare(bareRepoPath(product.slug, "afk"), afk.localPath);
  await prepareBare(bareRepoPath(product.slug, "afk-deploy"), inst.localPath);
  return { product, afk, inst, old, pinned, version, log };
}

/** Moves the installation's pin and lands it on its main. */
function repin(w: Awaited<ReturnType<typeof installation>>, to: string): string {
  const sha = commit(w.inst.localPath, { "afk.commit": `${to}\n` }, "repin");
  git(bareRepoPath(w.product.slug, "afk-deploy"), "fetch", "-q", w.inst.localPath, "+main:main");
  return sha;
}

describe("a helm target with a source (AFK-1049)", () => {
  const spec: HelmTargetSpec = { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "fixture", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" } };

  it("runs the source repo's script at the commit the version pins, in the installation's checkout, with its directory", async () => {
    const w = await installation();
    await db.putDeliveryTarget(w.product.id, "hub", spec);
    const d = await evaluateDelivery(w.product, "hub", "main", DO, world);
    expect(d.version).toBe(w.version);
    expect(d.changes).toEqual([]);
    const [said, dir, cwd] = readFileSync(w.log, "utf8").trim().split(" ");
    expect(said).toBe("pinned");
    expect(dir).toBe(`${cwd}/hub`);
    expect(readFileSync(`${w.log}.env`, "utf8")).toContain("AFK_KUBE_CONTEXT=fixture");
    expect(existsSync(dir)).toBe(false);
  });

  it("refuses a pin that isn't on the source repo's main, or isn't a commit", async () => {
    const w = await installation();
    await db.putDeliveryTarget(w.product.id, "hub", spec);
    git(w.afk.localPath, "checkout", "-q", "-b", "side", w.old);
    const side = commit(w.afk.localPath, { "deploy/hub/install.sh": "#!/bin/sh\n" }, "side", 0o755);
    git(bareRepoPath(w.product.slug, "afk"), "fetch", "-q", w.afk.localPath, `+${side}:refs/heads/side`);
    repin(w, side);
    await expect(evaluateDelivery(w.product, "hub", "main", DO, world)).rejects.toThrow(/not on afk's main/);
    repin(w, "main");
    await expect(evaluateDelivery(w.product, "hub", "main", DO, world)).rejects.toThrow(/not a full commit of afk/);
  });

  it("delivers main and checks the pin is on the source's main where both repos' main is master (AFK-2617)", async () => {
    const w = await installation("master");
    expect(git(bareRepoPath(w.product.slug, "afk"), "symbolic-ref", "HEAD")).toBe("refs/heads/master");
    await db.putDeliveryTarget(w.product.id, "hub", spec);
    // `main` is the word for main, whatever the branch is called.
    const d = await evaluateDelivery(w.product, "hub", "main", DO, world);
    expect(d.version).toBe(w.version);
    expect(readFileSync(w.log, "utf8").trim().split(" ")[0]).toBe("pinned");
    git(w.afk.localPath, "checkout", "-q", "-b", "side", w.old);
    const side = commit(w.afk.localPath, { "deploy/hub/install.sh": "#!/bin/sh\n" }, "side", 0o755);
    git(bareRepoPath(w.product.slug, "afk"), "fetch", "-q", w.afk.localPath, `+${side}:refs/heads/side`);
    const sha = commit(w.inst.localPath, { "afk.commit": `${side}\n` }, "repin");
    git(bareRepoPath(w.product.slug, "afk-deploy"), "fetch", "-q", w.inst.localPath, "+master:master");
    await expect(evaluateDelivery(w.product, "hub", sha, DO, world)).rejects.toThrow(/not on afk's main/);
  });
});

describe("a terraform-job target with a source (AFK-1049)", () => {
  /** A kubectl that plays the cluster: it keeps what it was asked to create, and its job logs an empty plan. */
  function fakeKubectl(state: string): string {
    mkdirSync(state, { recursive: true });
    const bin = path.join(state, "kubectl");
    writeFileSync(
      bin,
      `#!/bin/sh
S="${state}"
while [ "$1" = --context ] || [ "$1" = --kubeconfig ]; do shift 2; done
case "$1 $2 $3" in
  "create -f -"*) in=$(cat); case "$in" in *'"kind":"Job"'*) printf '%s' "$in" > "$S/job.json" ;; *) printf '%s' "$in" > "$S/created.json" ;; esac; exit 0 ;;
esac
if [ "$1" = -n ]; then shift 2; fi
case "$1 $2" in
  "get job") echo "1/" ;;
  "get configmap") exit 1 ;;
  "logs job/"*) echo 'AFK-CHANGES: []' ;;
  *) exit 0 ;;
esac
`,
      { mode: 0o755 },
    );
    return bin;
  }

  it("packs the source's paths at the pinned commit beside the root, under the source's name, and names it in the job's AFK_SOURCE", async () => {
    const w = await installation();
    const spec: TerraformJobTargetSpec = {
      kind: "terraform-job", repo: "afk-deploy", directory: "terraform", context: "fixture", namespace: "afk-terraform", credential: null, health: null,
      source: { repo: "afk", pin: "afk.commit", paths: ["deploy/terraform/modules"] },
    };
    await db.putDeliveryTarget(w.product.id, "hub-infra", spec);
    const state = path.join(sandbox.home, `kube-${w.product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state));
    try {
      const d = await evaluateDelivery(w.product, "hub-infra", "main", DO, world);
      expect(d.changes).toEqual([]);
      const cm = JSON.parse(readFileSync(path.join(state, "created.json"), "utf8"));
      expect(cm.metadata.labels["afk.dev/source-commit"]).toBe(w.pinned);
      const out = path.join(state, "unpacked");
      mkdirSync(out, { recursive: true });
      for (const [key, b64] of Object.entries(cm.binaryData as Record<string, string>)) {
        writeFileSync(path.join(out, key), Buffer.from(b64, "base64"));
        execFileSync("tar", ["-xzf", key], { cwd: out });
      }
      expect(Object.keys(cm.binaryData).sort()).toEqual(["afk.tgz", "source.tgz"]);
      // The executor is this build's, never the pinned commit's (AFK-2016).
      expect(cm.data["entrypoint.sh"]).toBe(readFileSync(path.join(process.cwd(), "deploy/terraform/job/entrypoint.sh"), "utf8"));
      expect(readFileSync(path.join(out, "terraform/main.tf"), "utf8")).toBe("# the root\n");
      expect(readFileSync(path.join(out, "afk/deploy/terraform/modules/hub/main.tf"), "utf8")).toBe("# pinned\n");
      expect(existsSync(path.join(out, "afk/deploy/hub"))).toBe(false);
      const job = JSON.parse(readFileSync(path.join(state, "job.json"), "utf8"));
      expect(job.spec.template.spec.containers[0].env).toContainEqual({ name: "AFK_SOURCE", value: w.pinned });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("a source in a declaration (AFK-1049)", () => {
  const product = { name: "afk", repos: [{ name: "afk" }, { name: "afk-deploy" }] } as never;
  const helm = { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "c", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" } };
  const job = { kind: "terraform-job", repo: "afk-deploy", directory: "terraform", context: "c", namespace: "afk-terraform", credential: null, health: null, source: { repo: "afk", pin: "afk.commit", paths: ["deploy/terraform/modules"] } };

  it("stands on a product with both repos, and says on the card where the code comes from", () => {
    expect(targetProblem(product, "hub", targetSpecSchema.parse(helm))).toBeNull();
    expect(targetProblem(product, "hub-infra", targetSpecSchema.parse(job))).toBeNull();
    expect(describeTarget("hub", targetSpecSchema.parse(helm)).join("\n")).toContain("afk's at the commit afk-deploy's afk.commit names");
    expect(describeTarget("hub-infra", targetSpecSchema.parse(job)).join("\n")).toContain("deploy/terraform/modules of afk beside it");
  });

  it("refuses a source that is the delivered repo, isn't the product's, leaves the repo, or (for a job) packs nothing", () => {
    expect(targetProblem(product, "hub", targetSpecSchema.parse({ ...helm, source: { repo: "afk-deploy", pin: "afk.commit" } }))).toMatch(/delivered repo already/);
    expect(targetProblem(product, "hub", targetSpecSchema.parse({ ...helm, source: { repo: "other", pin: "afk.commit" } }))).toMatch(/no repo other/);
    expect(() => targetSpecSchema.parse({ ...helm, source: { repo: "afk", pin: "../afk.commit" } })).toThrow();
    expect(() => targetSpecSchema.parse({ ...job, source: { repo: "afk", pin: "afk.commit", paths: [] } })).toThrow();
  });

  it("takes a helm target's images from a file in the delivered repo, and says so on the card (AFK-1912)", () => {
    const images = { repo: "afk", from: { hub: "hub/release.json#commit" } };
    const spec = targetSpecSchema.parse({ ...helm, images });
    expect(targetProblem(product, "hub", spec)).toBeNull();
    expect(describeTarget("hub", spec).join("\n")).toContain("runs images built from afk at the commits the version names: hub at hub/release.json#commit; it carries a afk commit only once every one does");
    expect(targetProblem(product, "hub", targetSpecSchema.parse({ ...helm, images: { ...images, repo: "afk-deploy" } }))).toMatch(/delivered repo already/);
    expect(targetProblem(product, "hub", targetSpecSchema.parse({ ...helm, images: { ...images, repo: "other" } }))).toMatch(/no repo other/);
    expect(targetProblem(product, "hub", targetSpecSchema.parse({ ...helm, images: { repo: "afk", from: { hub: "hub/../release.json#commit" } } }))).toMatch(/isn't <file in afk-deploy>/);
    expect(() => targetSpecSchema.parse({ ...helm, images: { repo: "afk", from: { hub: "hub/release.txt#commit" } } })).toThrow();
    expect(() => targetSpecSchema.parse({ ...helm, images: { repo: "afk", from: {} } })).toThrow();
  });

  it("reads a declaration made before sources as having none", () => {
    const { source: _, ...old } = helm;
    expect((targetSpecSchema.parse(old) as HelmTargetSpec).source ?? null).toBeNull();
  });
});

describe("the pins at many commits (AFK-6186)", () => {
  it("reads each by one git, a missing or wrong pin as null, and leaves out what follows a blob it can't count", async () => {
    const { pinAt, pinsAt } = await import("./source");
    const repo = path.join(sandbox.home, `pins-${Math.random().toString(36).slice(2)}`);
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    const a = commit(repo, { "afk.pin": `${"a".repeat(40)}\n` }, "pins a");
    const b = commit(repo, { "afk.pin": `${"b".repeat(40)}\n` }, "pins b");
    const wrong = commit(repo, { "afk.pin": "not a commit\n" }, "pins nothing");
    const wide = commit(repo, { "afk.pin": "é".repeat(10) }, "pins in wide characters");
    const asks = [a, b, "f".repeat(40), wrong, wide, a.slice(0, 12)].map((c) => ({ pin: "afk.pin", commit: c }));
    const read = await pinsAt(repo, [...asks, { pin: "other.pin", commit: b }]);
    expect(read.get(`${a}:afk.pin`)).toBe("a".repeat(40));
    expect(read.get(`${b}:afk.pin`)).toBe("b".repeat(40));
    expect(read.get(`${"f".repeat(40)}:afk.pin`)).toBeNull();
    expect(read.get(`${wrong}:afk.pin`)).toBeNull();
    // Past a blob counted in bytes it can't follow, nothing is answered, so a caller asks again.
    expect(read.has(`${wide}:afk.pin`)).toBe(false);
    expect(read.has(`${a.slice(0, 12)}:afk.pin`)).toBe(false);
    // Each it answered is what `pinAt` answers.
    for (const c of [a, b, wrong]) expect(read.get(`${c}:afk.pin`)).toBe(await pinAt(repo, { repo: "afk", pin: "afk.pin" }, c));
    expect((await pinsAt(repo, [{ pin: "afk.pin", commit: a.slice(0, 12) }])).get(`${a.slice(0, 12)}:afk.pin`)).toBe("a".repeat(40));
  });
});
