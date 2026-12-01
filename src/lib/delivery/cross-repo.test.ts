import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DocMeta } from "../domain/documents";
import type { KubernetesTargetSpec } from "../domain/releases";
import { branchTip, commitFiles, initRepo, writeCommit } from "../git-objects-testing";

/**
 * A target that takes its images from another of the product's repos
 * (AFK-1080): the version is a commit of the pointer repo, whose values name
 * the image repo's commit for each image. Real git, on a hub, whose cell
 * builds every delivery's images (AFK-1195); the cell's builds and copies,
 * the registry (oras) and ArgoCD are stand-ins that keep their state in
 * files or the sandbox.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-cross-repo-"));
  process.env.AFK_HOME = home;
  return {
    home,
    cellBuilds: [] as { target: string; platform: string; sha: string; images: string[]; previous: Record<string, string | null>; args: Record<string, Record<string, string>>; secrets?: Record<string, unknown> }[],
    cellCopies: [] as { source: string; target: string; tags: string[] }[],
    cellReads: [] as string[],
  };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

// A hub's cell (AFK-1195), where every delivery's images build: each image
// "builds" to a digest of its name, the commit's tree for its Dockerfile, the
// platform and its secrets' references, so a commit that changes nothing it
// reads reuses it, and its build answers that from its own Zot.
vi.mock("../cells/delivery-builds", async () => {
  const { createHash } = await import("node:crypto");
  return {
    buildForDeliveryInCell: async (d: { product: { slug: string }; target: string; platform: string; gitDir: string; sha: string; spec: { images: { name: string; dockerfile: string; args?: Record<string, string> }[] }; previous: (image: string) => string | null; secrets?: (image: string) => { id: string; ref: string }[] }) => {
      sandbox.cellBuilds.push({ target: d.target, platform: d.platform, sha: d.sha, images: d.spec.images.map((i) => i.name), previous: Object.fromEntries(d.spec.images.map((i) => [i.name, d.previous(i.name)])), args: Object.fromEntries(d.spec.images.map((i) => [i.name, i.args ?? {}])), secrets: Object.fromEntries(d.spec.images.map((i) => [i.name, d.secrets?.(i.name) ?? []])) });
      const images: Record<string, { ref: string; repository: string; digest: string }> = {};
      for (const i of d.spec.images) {
        const blob = execFileSync("git", ["rev-parse", `${d.sha}:${i.dockerfile}`], { cwd: d.gitDir, encoding: "utf8" }).trim();
        const refs = (d.secrets?.(i.name) ?? []).map((x) => x.ref).join();
        const digest = `sha256:${createHash("sha256").update(`${i.name}/${blob}/${d.platform}/${refs}`).digest("hex")}`;
        const repository = `zot.fixture.invalid/products/${d.product.slug}/delivery-${d.target}/${i.name}`;
        images[i.name] = { ref: `${repository}@${digest}`, repository, digest };
      }
      return { images, native: "linux/arm64", emulated: d.platform !== "linux/arm64", output: "", cell: "Fixture cell" };
    },
  };
});
// The secret a build mounts, read from OpenBao: only its field reaches the cell, and its value keys the build's arg (AFK-1168).
vi.mock("./secrets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./secrets")>()),
  readBuildSecret: async () => ({ field: "value", value: "fixture-signing-key-do-not-print" }),
}));
vi.mock("../cells/coordinator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cells/coordinator")>()),
  copyInCell: async (a: { source: string; target: string; tags?: string[] }) => {
    sandbox.cellCopies.push({ source: a.source, target: a.target, tags: a.tags ?? [] });
    return { digest: a.source.split("@")[1], output: "" };
  },
  // The target registry is read in the cell too (AFK-1195): it holds what the cell copied there, by tag.
  digestInCell: async (a: { ref: string }) => {
    sandbox.cellReads.push(a.ref);
    const at = a.ref.lastIndexOf(":");
    const [repo, tag] = [a.ref.slice(0, at), a.ref.slice(at + 1)];
    const copied = sandbox.cellCopies.filter((c) => c.target === repo && c.tags.includes(tag)).at(-1);
    return copied ? copied.source.split("@")[1] : null;
  },
}));

const db = { ...(await import("../store/bound/chains")), ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/environments")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { confirmDelivery, evaluateDelivery } = await import("./deliver");
const { valueAt } = await import("./kubernetes");
const { targetProblem, targetSpecSchema } = await import("./targets");
const { deliveryBuildArgProblem } = await import("./secrets");
const { parseEnvironmentSpec } = await import("../environments/spec");

// Every case delivers from a hub: the dev server builds no images (AFK-2282).
beforeEach(() => {
  vi.stubEnv("AFK_HUB", "1");
  return () => void vi.unstubAllEnvs();
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/**
 * A commit in the checkout at `cwd`, written in process (AFK-11633) as `git
 * add` and `git commit` by session made it: on main, its files in the work
 * tree too, or on `branch` off main's tip, the work tree left at main. Nothing
 * packs a checkout's objects, so each parent reads loose.
 */
function commit(cwd: string, files: Record<string, string>, message: string, branch?: string): string {
  if (!branch) return commitFiles(cwd, files, message);
  const dir = path.join(cwd, ".git");
  return writeCommit(dir, { files, message: `${message}\n`, parent: branchTip(dir), branch });
}

const world = {
  opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-17T00:00:00.000Z" }) as unknown as DocMeta,
  getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: stg by do\n```\n" }),
};
const DO = { sessionId: "sess-do", job: "do" };

/** oras and argocd as scripts over a state directory: tags as files holding a digest, and the app's revision. */
function standIns(state: string, pointerGit: string): { oras: string; argocd: string } {
  mkdirSync(path.join(state, "tags"), { recursive: true });
  const oras = path.join(state, "oras");
  writeFileSync(
    oras,
    `#!/bin/sh
S="${state}"
echo "$*" >> "$S/oras-calls"
last=""; for a in "$@"; do prev="$last"; last="$a"; done
key() { printf '%s' "$1" | tr '/:@' '___'; }
case "$1 $2" in
  "manifest fetch") f="$S/tags/$(key "$last")"; [ -f "$f" ] || { echo "manifest unknown: not found" >&2; exit 1; }; printf '{"digest":"%s"}' "$(cat "$f")" ;;
  "cp "*) digest="\${prev#*@}"; repo="\${last%:*}"; tags="\${last##*:}"
    for t in $(echo "$tags" | tr ',' ' '); do printf '%s' "$digest" > "$S/tags/$(key "$repo:$t")"; done ;;
esac
`,
    { mode: 0o755 },
  );
  const argocd = path.join(state, "argocd");
  writeFileSync(
    argocd,
    `#!/bin/sh
S="${state}"
case "$1 $2" in
  "app diff") exit 0 ;;
  "app get") case "$*" in *json*) printf '{"spec":{"project":"split"},"status":{"sync":{"revision":"%s","status":"Synced"},"health":{"status":"Healthy"}}}' "$(git -C "${pointerGit}" rev-parse refs/heads/stg)" ;; esac ;;
  "app wait") echo synced ;;
  "app manifests") rev=""; prev=""; for a in "$@"; do [ "$prev" = "--revision" ] && rev="$a"; prev="$a"; done
    for f in $(git -C "${pointerGit}" ls-tree -r --name-only "$rev" -- chart/templates); do git -C "${pointerGit}" show "$rev:$f"; echo "---"; done ;;
esac
`,
    { mode: 0o755 },
  );
  return { oras, argocd };
}

/** A product split across two repos: `app` builds the images and declares them, `deploy` holds the chart and the values naming each image's commit. */
async function split() {
  const p = await db.createProduct(`split ${Math.random().toString(36).slice(2)}`);
  const app = await db.createProductRepo(p.id, "app");
  const deploy = await db.createProductRepo(p.id, "deploy");
  for (const r of [app, deploy]) {
    mkdirSync(r.localPath, { recursive: true });
    initRepo(r.localPath);
  }
  const decl = ["images:", "  web: { dockerfile: Dockerfile }", "  auth: { dockerfile: auth/Dockerfile }", "chart: { repo: deploy, path: chart }", ""].join("\n");
  const a1 = commit(app.localPath, { ".afk/environment.yaml": decl, Dockerfile: "FROM scratch # 1\n", "auth/Dockerfile": "FROM scratch # auth\n" }, "first");
  const a2 = commit(app.localPath, { Dockerfile: "FROM scratch # 2\n" }, "web changes");
  const values = (web: string, auth: string, site = "") => `web:\n  tag: "${web}"\nauth:\n  tag: "${auth}"\nsite:\n  tag: "${site}"\n`;
  const d1 = commit(deploy.localPath, { "chart/Chart.yaml": "name: x\n", "chart/values-stg.yaml": values(a1, a1) }, "stg at a1");
  const d2 = commit(deploy.localPath, { "chart/values-stg.yaml": values(a2, a1) }, "stg at a2");
  const product = (await db.getProduct(p.id))!;
  await prepareBare(bareRepoPath(product.slug, "app"), app.localPath);
  await prepareBare(bareRepoPath(product.slug, "deploy"), deploy.localPath);
  const spec: KubernetesTargetSpec = {
    kind: "kubernetes",
    pointer: { repo: "deploy", branch: "stg" },
    sync: { by: "argocd", app: "split-stg", server: "argocd.invalid", credential: null },
    registry: { host: "registry.invalid", prefix: "delivered/split-stg", credential: null },
    config: null,
    migrations: null,
    health: null,
    images: { repo: "app", from: { web: "chart/values-stg.yaml#web.tag", auth: "chart/values-stg.yaml#auth.tag", site: "chart/values-stg.yaml#site.tag" } },
    platform: "linux/arm64",
  };
  await db.putDeliveryTarget(product.id, "stg", spec);
  const state = path.join(sandbox.home, `state-${product.slug}`);
  mkdirSync(state, { recursive: true });
  return { product, app, deploy, a1, a2, d1, d2, spec, state };
}

describe("a target whose images are in another repo (AFK-1080)", () => {
  it("builds each image at the commit the version's values name, copies it by digest tagged with that commit, and moves the pointer", async () => {
    const w = await split();
    const { oras, argocd } = standIns(w.state, bareRepoPath(w.product.slug, "deploy"));
    vi.stubEnv("AFK_ORAS", oras);
    vi.stubEnv("AFK_ARGOCD", argocd);
    try {
      const d = await evaluateDelivery(w.product, "stg", "main", DO, world);
      expect(d.version).toBe(w.d2);
      // web at a2, auth at a1; site's empty value is an image this version doesn't run.
      expect(sandbox.cellBuilds.slice(-2).flatMap((b) => b.images.map((i) => `${i}@${b.sha}`)).sort()).toEqual([`auth@${w.a1}`, `web@${w.a2}`]);
      const images = d.changes.filter((c) => c.adapter === "image");
      expect(images.map((i) => i.what).sort()).toEqual(["auth", "web"]);
      for (const i of images) {
        expect(i.to).toMatch(/^sha256:[0-9a-f]{64}$/);
        expect(i.where).toBe(`registry.invalid/delivered/split-stg/${i.what}`);
        // The change set shows each digest in full, and the commit it was built at.
        expect(d.changeText).toContain(i.to);
      }
      expect(d.changeText).toContain(`built from app at ${w.a2}, in cell Fixture cell for linux/arm64; tagged ${w.a2} and stg`);
      expect(d.changes.find((c) => c.adapter === "pointer")).toMatchObject({ what: "stg", where: "deploy", from: null, to: w.d2 });

      const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "stg at a2" }, DO, undefined, { world });
      expect(out.state).toBe("delivered");
      const web = images.find((i) => i.what === "web")!;
      // Copied in the cell by digest, tagged with the commit it was built at and the target, never the pointer's.
      const copied = sandbox.cellCopies.filter((c) => c.target.startsWith("registry.invalid/delivered/split-stg/web"));
      expect(copied.map((c) => c.source.split("@")[1])).toEqual([web.to]);
      expect(JSON.stringify(copied)).toContain(w.a2);
      expect(JSON.stringify(copied)).toContain("stg");
      expect(JSON.stringify(copied)).not.toContain(w.d2);
      expect(git(bareRepoPath(w.product.slug, "deploy"), "rev-parse", "refs/heads/stg")).toBe(w.d2);

      // A version whose values name a reused image under a new commit still tags that commit there.
      const a3 = commit(w.app.localPath, { "README.md": "nothing the images read\n" }, "docs");
      git(bareRepoPath(w.product.slug, "app"), "fetch", "-q", w.app.localPath, "+main:main");
      const d3 = commit(w.deploy.localPath, { "chart/values-stg.yaml": `web:\n  tag: "${a3}"\nauth:\n  tag: "${w.a1}"\nsite:\n  tag: ""\n` }, "stg at a3");
      git(bareRepoPath(w.product.slug, "deploy"), "fetch", "-q", w.deploy.localPath, "+main:main");
      const again = await evaluateDelivery(w.product, "stg", d3, DO, world);
      expect(again.changes.filter((c) => c.adapter === "image")).toMatchObject([{ what: "web", from: web.to, to: web.to }]);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("refuses integration, which no product keeps, and demo (AFK-10070, AFK-1869)", async () => {
    const w = await split();
    await expect(evaluateDelivery(w.product, "stg", "integration", DO, world)).rejects.toThrow(/keeps no integration environment \(AFK-10070\): deliver a commit/);
    await expect(evaluateDelivery(w.product, "stg", "demo", DO, world)).rejects.toThrow(/no demo environment any more \(AFK-1869\)/);
  }, 60_000);

  it("refuses a value naming a commit off the image repo's main", async () => {
    const w = await split();
    const side = commit(w.app.localPath, { Dockerfile: "FROM scratch # side\n" }, "side", "side");
    git(bareRepoPath(w.product.slug, "app"), "fetch", "-q", w.app.localPath, "+side:side");
    const d = commit(w.deploy.localPath, { "chart/values-stg.yaml": `web:\n  tag: "${side}"\nauth:\n  tag: "${w.a1}"\nsite:\n  tag: ""\n` }, "stg at side");
    git(bareRepoPath(w.product.slug, "deploy"), "fetch", "-q", w.deploy.localPath, "+main:main");
    await expect(evaluateDelivery(w.product, "stg", d, DO, world)).rejects.toThrow(/isn't on app's main/);
  }, 60_000);
});

describe("what an ArgoCD target's version changes beyond its app (AFK-1145)", () => {
  const PROJECT = (extra = "") =>
    ["apiVersion: argoproj.io/v1alpha1", "kind: AppProject", "metadata: { name: split, namespace: argocd }", "spec:", "  sourceRepos: [git@example.com:deploy.git]", "  destinations:", "    - { server: https://kubernetes.default.svc, namespace: split-stg }", extra, ""].join("\n");
  const STORE = (vault: string) =>
    ["apiVersion: external-secrets.io/v1", "kind: SecretStore", "metadata: { name: own }", "spec:", "  provider:", "    azurekv:", `      vaultUrl: https://${vault}.vault.azure.net`, "      authType: WorkloadIdentity", ""].join("\n");
  const READER = (store: string) =>
    ["apiVersion: external-secrets.io/v1", "kind: ExternalSecret", "metadata: { name: stripe }", "spec:", `  secretStoreRef: ${store}`, "  data: [{ secretKey: key, remoteRef: { key: stripe } }]", ""].join("\n");
  // Made at run time, so no value sits in the source for a secret scan to find.
  const fake = (n: number) => `fixture${n}`.repeat(3);
  const [OLD, NEW, TOKEN] = [Buffer.from(fake(1)).toString("base64"), Buffer.from(fake(2)).toString("base64"), fake(3)];
  const SECRET = (v: string) => ["apiVersion: v1", "kind: Secret", "metadata: { name: plain }", "data:", `  password: ${v}`, "stringData:", `  token: ${TOKEN}`, ""].join("\n");

  it("shows the AppProject's change, marked where it widens reach, and the stores, never a Secret's data", async () => {
    const w = await split();
    const { oras, argocd } = standIns(w.state, bareRepoPath(w.product.slug, "deploy"));
    vi.stubEnv("AFK_ORAS", oras);
    vi.stubEnv("AFK_ARGOCD", argocd);
    try {
      const sync = () => git(bareRepoPath(w.product.slug, "deploy"), "fetch", "-q", w.deploy.localPath, "+main:main");
      const base = commit(w.deploy.localPath, { "argocd/project.yaml": PROJECT(), "chart/templates/store.yaml": STORE("split-stg"), "chart/templates/reader.yaml": READER("{ kind: SecretStore, name: own }"), "chart/templates/plain.yaml": SECRET(OLD) }, "project and stores");
      sync();
      const first = await evaluateDelivery(w.product, "stg", base, DO, world);
      // A first delivery shows the project as new, and every store.
      expect(first.changes.find((c) => c.adapter === "project")).toMatchObject({ what: "AppProject/split", where: "deploy argocd/project.yaml", from: null, to: base.slice(0, 7) });
      expect(first.changes.filter((c) => c.adapter === "secrets").map((c) => [c.what, c.to])).toEqual([
        ["ExternalSecret/stripe", "reads SecretStore/own"],
        ["SecretStore/own", "azurekv authType=WorkloadIdentity vaultUrl=https://split-stg.vault.azure.net"],
      ]);
      expect((await confirmDelivery(w.product, first.id, { changeSet: first.changeText, what: "stg with its project" }, DO, undefined, { world })).state).toBe("delivered");

      // Nothing beyond the workload changes: no project or secrets item.
      const docs = commit(w.deploy.localPath, { "README.md": "docs\n" }, "docs");
      sync();
      const quiet = await evaluateDelivery(w.product, "stg", docs, DO, world);
      expect(quiet.changes.filter((c) => c.adapter === "project" || c.adapter === "secrets")).toEqual([]);

      const wide = commit(
        w.deploy.localPath,
        {
          "argocd/project.yaml": PROJECT("  clusterResourceWhitelist: [{ group: rbac.authorization.k8s.io, kind: ClusterRole }]"),
          "chart/templates/store.yaml": STORE("split-prd"),
          "chart/templates/reader.yaml": READER("{ kind: ClusterSecretStore, name: shared }"),
          "chart/templates/plain.yaml": SECRET(NEW),
        },
        "widen",
      );
      sync();
      const d = await evaluateDelivery(w.product, "stg", wide, DO, world);
      const project = d.changes.find((c) => c.adapter === "project")!;
      // From what stg runs: the docs commit was evaluated, never delivered.
      expect(project).toMatchObject({ from: base.slice(0, 7), to: wide.slice(0, 7) });
      expect(project.detail![0]).toBe("⚠ reach widened: clusterResourceWhitelist + rbac.authorization.k8s.io/ClusterRole");
      expect(d.changes.filter((c) => c.adapter === "secrets").map((c) => [c.what, c.from, c.to])).toEqual([
        ["ExternalSecret/stripe", "reads SecretStore/own", "reads ClusterSecretStore/shared (outside the app)"],
        ["SecretStore/own", "azurekv authType=WorkloadIdentity vaultUrl=https://split-stg.vault.azure.net", "azurekv authType=WorkloadIdentity vaultUrl=https://split-prd.vault.azure.net"],
      ]);
      // A Secret the app renders is never read: no value, before or after, reaches the change set or the record.
      for (const text of [first.changeText, d.changeText, JSON.stringify(d), JSON.stringify(first)]) {
        for (const value of [OLD, NEW, TOKEN, "Secret/plain"]) expect(text).not.toContain(value);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);
});

describe("a target's platform (AFK-1195)", () => {
  it("builds a target's images for the platform it declares, apart from the environment's, with its own last delivery as previous", async () => {
    const w = await split();
    await db.putDeliveryTarget(w.product.id, "stg", { ...w.spec, platform: "linux/amd64" });
    const { oras, argocd } = standIns(w.state, bareRepoPath(w.product.slug, "deploy"));
    vi.stubEnv("AFK_ORAS", oras);
    vi.stubEnv("AFK_ARGOCD", argocd);
    try {
      const d = await evaluateDelivery(w.product, "stg", "main", DO, world);
      const first = sandbox.cellBuilds.slice(-2);
      expect(first.map((b) => b.platform)).toEqual(["linux/amd64", "linux/amd64"]);
      // A first delivery has nothing of its own to carry.
      expect(first.flatMap((b) => Object.values(b.previous))).toEqual([null, null]);
      expect(d.pins["image.web"]).toMatch(new RegExp(`^zot\\.fixture\\.invalid/products/${w.product.slug}/delivery-stg/web@sha256:`));
      // The change set says where each image was built and for what.
      expect(d.changeText).toContain(`built from app at ${w.a2}, in cell Fixture cell for linux/amd64, emulated on linux/arm64; tagged ${w.a2} and stg`);
      const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "stg at a2, amd64" }, DO, undefined, { world });
      expect(out.state).toBe("delivered");

      // The next delivery's previous is what this one delivered, never an environment's build.
      const a3 = commit(w.app.localPath, { Dockerfile: "FROM scratch # 3\n" }, "web again");
      git(bareRepoPath(w.product.slug, "app"), "fetch", "-q", w.app.localPath, "+main:main");
      const d3 = commit(w.deploy.localPath, { "chart/values-stg.yaml": `web:\n  tag: "${a3}"\nauth:\n  tag: "${w.a1}"\nsite:\n  tag: ""\n` }, "stg at a3");
      git(bareRepoPath(w.product.slug, "deploy"), "fetch", "-q", w.deploy.localPath, "+main:main");
      await evaluateDelivery(w.product, "stg", d3, DO, world);
      const web = sandbox.cellBuilds.slice(-2).find((b) => b.images.includes("web"))!;
      expect(web.previous.web).toBe(d.pins["image.web"]);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("refuses to build for a target that declares no platform, rather than defaulting to the builder's", async () => {
    const w = await split();
    const { platform: _, ...old } = w.spec;
    await db.putDeliveryTarget(w.product.id, "stg", old as KubernetesTargetSpec);
    const { oras, argocd } = standIns(w.state, bareRepoPath(w.product.slug, "deploy"));
    vi.stubEnv("AFK_ORAS", oras);
    vi.stubEnv("AFK_ARGOCD", argocd);
    try {
      await expect(evaluateDelivery(w.product, "stg", "main", DO, world)).rejects.toThrow(/stg declares no platform/);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("on a hub, builds in the client's cell and copies exactly the digests the cell built", async () => {
    const w = await split();
    await db.putDeliveryTarget(w.product.id, "stg", { ...w.spec, platform: "linux/amd64" });
    const { oras, argocd } = standIns(w.state, bareRepoPath(w.product.slug, "deploy"));
    vi.stubEnv("AFK_ORAS", oras);
    vi.stubEnv("AFK_ARGOCD", argocd);
    vi.stubEnv("AFK_HUB", "1");
    sandbox.cellBuilds.length = 0;
    sandbox.cellCopies.length = 0;
    sandbox.cellReads.length = 0;
    try {
      const d = await evaluateDelivery(w.product, "stg", "main", DO, world);
      expect(sandbox.cellBuilds.map((b) => `${b.target} ${b.platform} ${b.images.join(",")}`).sort()).toEqual(["stg linux/amd64 auth", "stg linux/amd64 web"]);
      expect(d.changeText).toContain("in cell Fixture cell for linux/amd64, emulated on linux/arm64");
      const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "stg at a2, built in the cell" }, DO, undefined, { world });
      expect(out.state).toBe("delivered");
      // The hub never rebuilt: execute copied the judged digests, from the cell's own Zot.
      expect(sandbox.cellBuilds).toHaveLength(2);
      const judged = d.changes.filter((c) => c.adapter === "image").map((c) => c.to).sort();
      expect(sandbox.cellCopies.map((c) => c.source.split("@")[1]).sort()).toEqual(judged);
      expect(sandbox.cellCopies.every((c) => c.source.startsWith(`products/${w.product.slug}/delivery-stg/`))).toBe(true);
      // The hub read the target registry only through the cell, never with a credential of its own.
      expect(sandbox.cellReads.length).toBeGreaterThan(0);
      expect(sandbox.cellReads.every((r) => r.startsWith("registry.invalid/delivered/split-stg/"))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);
});

describe("a target's build secrets (AFK-1168)", () => {
  const VALUE = "fixture-signing-key-do-not-print";

  /** The split product at a version whose web Dockerfile declares the delivery build's arg, or doesn't. */
  async function signed(declares: boolean, inBao = true) {
    const w = await split();
    const a3 = commit(w.app.localPath, { Dockerfile: `FROM scratch # 3\n${declares ? "ARG AFK_DELIVERY_BUILD\n" : ""}RUN --mount=type=secret,id=bundle_signing_key true\n` }, "signs");
    git(bareRepoPath(w.product.slug, "app"), "fetch", "-q", w.app.localPath, "+main:main");
    commit(w.deploy.localPath, { "chart/values-stg.yaml": `web:\n  tag: "${a3}"\nauth:\n  tag: "${w.a1}"\nsite:\n  tag: ""\n` }, "stg at a3");
    git(bareRepoPath(w.product.slug, "deploy"), "fetch", "-q", w.deploy.localPath, "+main:main");
    const ref = inBao ? "openbao:delivery/split-stg/signing" : path.join(w.state, "signing.json");
    if (!inBao) writeFileSync(ref, JSON.stringify({ value: VALUE }), { mode: 0o600 });
    await db.putDeliveryTarget(w.product.id, "stg", { ...w.spec, buildSecrets: { web: { bundle_signing_key: ref } } });
    return { ...w, ref };
  }

  it("refuses an image whose Dockerfile doesn't declare the delivery build's arg, which keeps BuildKit from reusing an environment's unsigned step", async () => {
    const w = await signed(false);
    const { oras, argocd } = standIns(w.state, bareRepoPath(w.product.slug, "deploy"));
    vi.stubEnv("AFK_ORAS", oras);
    vi.stubEnv("AFK_ARGOCD", argocd);
    try {
      await expect(evaluateDelivery(w.product, "stg", "main", DO, world)).rejects.toThrow(/won't key it apart: stage 1 mounts a secret before it declares ARG AFK_DELIVERY_BUILD/);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("mounts the named secret in the target's own build of that image alone, names only its reference, and carries the target's own last delivery as previous", async () => {
    const w = await signed(true);
    const ref = w.ref;
    const { oras, argocd } = standIns(w.state, bareRepoPath(w.product.slug, "deploy"));
    vi.stubEnv("AFK_ORAS", oras);
    vi.stubEnv("AFK_ARGOCD", argocd);
    try {
      const d = await evaluateDelivery(w.product, "stg", "main", DO, world);
      const first = sandbox.cellBuilds.slice(-2);
      const web = first.find((b) => b.images.includes("web"))!;
      const auth = first.find((b) => b.images.includes("auth"))!;
      // The cell is told the secret's OpenBao key and field, never its value.
      expect(web.secrets).toEqual({ web: [{ id: "bundle_signing_key", ref, field: "value" }] });
      expect(auth.secrets).toEqual({ auth: [] });
      // Its arg keys the signed build apart in BuildKit's cache, and carries no value.
      expect(web.args.web.AFK_DELIVERY_BUILD).toMatch(/^stg:[0-9a-f]{32}$/);
      expect(auth.args.auth.AFK_DELIVERY_BUILD).toBeUndefined();
      expect(d.pins["image.web"]).toMatch(new RegExp(`/products/${w.product.slug}/delivery-stg/web@sha256:`));
      expect(web.previous.web).toBeNull();
      expect(d.changeText).toContain(`mounting build secret bundle_signing_key from ${ref}`);
      expect(d.changeText).not.toContain(VALUE);
      const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "stg at a2, signed" }, DO, undefined, { world });
      expect(out.state).toBe("delivered");
      expect(JSON.stringify(await db.listDeliveries(w.product.id))).not.toContain(VALUE);

      // The second delivery's previous is the first's image of web, never an environment's.
      const a4 = commit(w.app.localPath, { Dockerfile: "FROM scratch # 4\nARG AFK_DELIVERY_BUILD\nRUN --mount=type=secret,id=bundle_signing_key true\n" }, "web again");
      git(bareRepoPath(w.product.slug, "app"), "fetch", "-q", w.app.localPath, "+main:main");
      const d4 = commit(w.deploy.localPath, { "chart/values-stg.yaml": `web:\n  tag: "${a4}"\nauth:\n  tag: "${w.a1}"\nsite:\n  tag: ""\n` }, "stg at a4");
      git(bareRepoPath(w.product.slug, "deploy"), "fetch", "-q", w.deploy.localPath, "+main:main");
      await evaluateDelivery(w.product, "stg", d4, DO, world);
      expect(sandbox.cellBuilds.slice(-2).find((b) => b.images.includes("web"))!.previous.web).toBe(d.pins["image.web"]);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("refuses a build secret that isn't in OpenBao", async () => {
    const w = await signed(true, false);
    const { oras, argocd } = standIns(w.state, bareRepoPath(w.product.slug, "deploy"));
    vi.stubEnv("AFK_ORAS", oras);
    vi.stubEnv("AFK_ARGOCD", argocd);
    vi.stubEnv("AFK_HUB", "1");
    try {
      await expect(evaluateDelivery(w.product, "stg", "main", DO, world)).rejects.toThrow(/reads a build secret only from OpenBao/);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("reads whether each stage that mounts a secret declares the arg first, in that stage", () => {
    const ok = "FROM node:22 AS build\nARG AFK_DELIVERY_BUILD\nRUN --mount=type=secret,id=k sign\nFROM nginx\nCOPY --from=build /out /www\n";
    expect(deliveryBuildArgProblem(ok)).toBeNull();
    // Above the first FROM, or in another stage, it keys nothing.
    expect(deliveryBuildArgProblem("ARG AFK_DELIVERY_BUILD\nFROM node:22\nRUN --mount=type=secret,id=k sign\n")).toMatch(/stage 1 mounts a secret before/);
    expect(deliveryBuildArgProblem("FROM node:22 AS a\nARG AFK_DELIVERY_BUILD\nFROM node:22 AS b\nRUN --mount=type=secret,id=k sign\n")).toMatch(/stage 2 mounts a secret before/);
    expect(deliveryBuildArgProblem("FROM node:22\nRUN --mount=type=secret,id=k sign\nARG AFK_DELIVERY_BUILD\n")).toMatch(/stage 1/);
    // A mount continued over lines, among others, and an ARG with a default or beside another.
    expect(deliveryBuildArgProblem("FROM x\nARG A=1 AFK_DELIVERY_BUILD\nRUN --mount=type=cache,target=/c \\\n  --mount=type=secret,id=k sign\n")).toBeNull();
    expect(deliveryBuildArgProblem("FROM x\nRUN --mount=type=cache,target=/c \\\n  --mount=id=k,type=secret sign\n")).toMatch(/stage 1/);
    expect(deliveryBuildArgProblem("FROM x\nARG AFK_DELIVERY_BUILD\nRUN make\n")).toMatch(/mounts no secret/);
  });

  it("refuses a build secret for an image the target doesn't take, or with an id BuildKit wouldn't take", () => {
    const product = { name: "P", repos: [{ name: "deploy" }, { name: "app" }] } as never;
    const base = targetSpecSchema.parse({
      kind: "kubernetes",
      pointer: { repo: "deploy", branch: "stg" },
      sync: { by: "argocd", app: "a", server: "s", credential: null },
      registry: { host: "r", prefix: "p", credential: null },
      config: null,
      migrations: null,
      health: null,
      images: { repo: "app", from: { web: "chart/values.yaml#web.tag" } },
      platform: "linux/amd64",
      buildSecrets: { web: { bundle_signing_key: "openbao:delivery/afk/clients/c/signing" } },
    }) as KubernetesTargetSpec;
    expect(targetProblem(product, "stg", base)).toBeNull();
    expect(targetProblem(product, "stg", { ...base, buildSecrets: { api: { k: "x" } } })).toMatch(/takes no image api/);
    expect(() => targetSpecSchema.parse({ ...base, buildSecrets: { web: { "a,src=/etc/passwd": "x" } } })).toThrow();
    expect(() => targetSpecSchema.parse({ ...base, buildSecrets: { web: {} } })).toThrow();
  });
});

describe("a target afk rolls out itself (AFK-1080)", () => {
  /** The split product, its declaration deploying the pointer repo's manifests, which name the scheme. */
  async function rolledOut(context: string) {
    const w = await split();
    const decl = ["images:", "  web: { dockerfile: Dockerfile }", "  auth: { dockerfile: auth/Dockerfile }", "manifests: { repo: deploy, path: deploy/ }", ""].join("\n");
    const a3 = commit(w.app.localPath, { ".afk/environment.yaml": decl }, "deploys the manifests");
    git(bareRepoPath(w.product.slug, "app"), "fetch", "-q", w.app.localPath, "+main:main");
    const d3 = commit(
      w.deploy.localPath,
      { "deploy/web.yaml": "kind: ConfigMap\nmetadata: { name: web }\ndata: { url: \"${scheme}://${host}\", image: \"${image.web}\" }\n", "chart/values-stg.yaml": `web:\n  tag: "${a3}"\nauth:\n  tag: "${w.a1}"\nsite:\n  tag: ""\n` },
      "stg at a3, by manifests",
    );
    git(bareRepoPath(w.product.slug, "deploy"), "fetch", "-q", w.deploy.localPath, "+main:main");
    const spec: KubernetesTargetSpec = { ...w.spec, sync: { by: "afk", context, namespace: "split-stg", credential: null } };
    await db.putDeliveryTarget(w.product.id, "stg", spec);
    // A cluster with no namespace yet: kubectl answers every get with not found.
    const kubectl = path.join(w.state, "kubectl");
    writeFileSync(kubectl, `#!/bin/sh\necho "$*" >> "${w.state}/kubectl-calls"\necho 'Error from server (NotFound)' >&2\nexit 1\n`, { mode: 0o755 });
    return { ...w, d3, kubectl };
  }

  it("refuses, naming the target, where the declaration needs the scheme, which only an environment is filled with", async () => {
    const w = await rolledOut("elsewhere");
    const { oras } = standIns(w.state, bareRepoPath(w.product.slug, "deploy"));
    vi.stubEnv("AFK_ORAS", oras);
    vi.stubEnv("AFK_KUBECTL", w.kubectl);
    try {
      await expect(evaluateDelivery(w.product, "stg", w.d3, DO, world)).rejects.toThrow(/rendering stg: \$\{scheme\} isn't known yet[^]*only for an environment in a cell, never for a delivery target such as stg/);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);
});

describe("the declaration of a cross-repo target and a named build context", () => {
  it("reads a value at a dotted path", () => {
    expect(valueAt("backOffice:\n  tag: \"3f2a\"\nn: 7\n", "backOffice.tag")).toBe("3f2a");
    expect(valueAt("a: { b: 7 }\n", "a.b")).toBe("7");
    expect(valueAt("a: { b: [1] }\n", "a.b")).toBeNull();
    expect(valueAt("a: 1\n", "a.c")).toBeNull();
  });

  it("checks the image repo, the registry and each value's place", () => {
    const product = { name: "P", repos: [{ name: "deploy" }, { name: "app" }] } as never;
    const base = targetSpecSchema.parse({
      kind: "kubernetes",
      pointer: { repo: "deploy", branch: "stg" },
      sync: { by: "argocd", app: "a", server: "s", credential: null },
      registry: { host: "r", prefix: "p", credential: null },
      config: null,
      migrations: null,
      health: null,
      images: { repo: "app", from: { web: "chart/values.yaml#web.tag" } },
      platform: "linux/amd64",
    }) as KubernetesTargetSpec;
    expect(targetProblem(product, "stg", base)).toBeNull();
    expect(targetProblem(product, "stg", { ...base, registry: null })).toMatch(/names the registry/);
    expect(targetProblem(product, "stg", { ...base, images: { repo: "deploy", from: { web: "v.yaml#a" } } })).toMatch(/pointer's repo already/);
    expect(targetProblem(product, "stg", { ...base, images: { repo: "nope", from: { web: "v.yaml#a" } } })).toMatch(/no repo nope/);
    expect(() => targetSpecSchema.parse({ ...base, images: { repo: "app", from: { web: "values.yaml" } } })).toThrow();
    // A target declared before AFK-1080 reads as its pointer repo's own images.
    const { images: _, ...old } = base;
    expect((targetSpecSchema.parse(old) as KubernetesTargetSpec).images ?? null).toBeNull();
    // Every Kubernetes target says what its nodes run (AFK-1195), and only a platform afk builds for.
    const { platform: __, ...unplatformed } = base;
    expect(targetProblem(product, "stg", targetSpecSchema.parse(unplatformed))).toMatch(/names the platform its nodes run/);
    expect(() => targetSpecSchema.parse({ ...base, platform: "linux/riscv64" })).toThrow();
  });

  it("parses `previous` as an image's named context, and nothing else", () => {
    const spec = parseEnvironmentSpec("images:\n  web:\n    contexts: { previous: previous }\nmanifests: deploy/\n");
    expect(spec.kind === "cluster" && spec.images[0].contexts).toEqual({ previous: "previous" });
    expect(() => parseEnvironmentSpec("images:\n  web:\n    contexts: { previous: latest }\nmanifests: deploy/\n")).toThrow(/previous/);
  });
});

describe("the migrations of a target whose images are in another repo (AFK-11152)", () => {
  /**
   * The app repo's migrations command: it records its arguments and the
   * commit it runs at, and classes the ids the candidate lists. `honest`
   * marks an id with `drop` in it destructive; the other copy classes
   * everything additive.
   */
  const script = (state: string, honest: boolean) =>
    `#!/bin/sh\necho "$1 $2 $(git rev-parse HEAD)" >> "${state}/migrations-ran"\nprintf '['; sep=''\nfor id in $(git show "$2:migrations.txt"); do\n  d=false; ${honest ? `case "$id" in *drop*) d=true ;; esac` : ":"}\n  printf '%s{"id":"%s","destructive":%s,"statements":[]}' "$sep" "$id" "$d"; sep=','\ndone\necho ']'\n`;
  const values = (web: string, auth: string) => `web:\n  tag: "${web}"\nauth:\n  tag: "${auth}"\nsite:\n  tag: ""\n`;

  /** The split product with a migrating app: a3 holds the honest command, a4 the one that classes everything additive and a migration that drops. */
  async function migrating(chained: boolean, baselineValues?: (w: Awaited<ReturnType<typeof split>>, a3: string) => string) {
    const w = await split();
    const ran = path.join(w.state, "migrations-ran");
    const sync = (repo: "app" | "deploy") => git(bareRepoPath(w.product.slug, repo), "fetch", "-q", (repo === "app" ? w.app : w.deploy).localPath, "+main:main");
    const a3 = commit(w.app.localPath, { "migrate.sh": script(w.state, true), "migrations.txt": "0001_add_orders\n" }, "first migration");
    const a4 = commit(w.app.localPath, { "migrate.sh": script(w.state, false), "migrations.txt": "0001_add_orders\n0002_drop_carts\n" }, "drops carts");
    sync("app");
    const d3 = commit(w.deploy.localPath, { "chart/values-stg.yaml": baselineValues ? baselineValues(w, a3) : values(a3, w.a1) }, "stg at a3");
    const d4 = commit(w.deploy.localPath, { "chart/values-stg.yaml": values(a4, w.a1) }, "stg at a4");
    sync("deploy");
    const spec: KubernetesTargetSpec = { ...w.spec, migrations: { command: "sh migrate.sh", backup: null, rehearsal: null, image: "web" } };
    await db.putDeliveryTarget(w.product.id, "stg", spec);
    if (chained) await db.putDeliveryChain(w.product.id, "app", { artefact: "app", steps: [{ target: "stg", gates: [] }] }, "deploy", d3);
    return { ...w, ran, a3, a4, d3, d4, spec };
  }

  const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").replace(/\n$/, "").split("\n") : []);

  it("runs a chain step's command in the images repo at the commit its baseline, then its version, names, passed the image commits the head and the candidate name", async () => {
    const w = await migrating(true);
    const { oras, argocd } = standIns(w.state, bareRepoPath(w.product.slug, "deploy"));
    vi.stubEnv("AFK_ORAS", oras);
    vi.stubEnv("AFK_ARGOCD", argocd);
    try {
      // Before the step runs anything: the baseline d3 names a3, whose copy marks the drop destructive though the candidate's classes it additive.
      const first = await evaluateDelivery(w.product, "stg", w.d4, DO, world);
      expect(lines(w.ran)).toEqual([` ${w.a4} ${w.a3}`]);
      expect(first.changes.filter((c) => c.adapter === "migration")).toMatchObject([{ what: "0001_add_orders" }, { what: "0002_drop_carts", destructive: true }]);
      expect(first.changes.find((c) => c.what === "0001_add_orders")?.destructive).toBeUndefined();
      expect(first.output).toContain(`the migrations command runs in app at ${w.a3.slice(0, 7)}, which ${w.d3.slice(0, 7)} names for web, not the candidate's ${w.a4.slice(0, 7)}`);
      expect(first.output).toContain("names nothing yet, so the migrations command is passed no deployed commit of app");

      // Once the step runs d3, its command runs from what it runs, passed the commit the head names.
      const at3 = await evaluateDelivery(w.product, "stg", w.d3, DO, world);
      expect((await confirmDelivery(w.product, at3.id, { changeSet: at3.changeText, what: "stg at a3" }, DO, undefined, { world })).state).toBe("delivered");
      await evaluateDelivery(w.product, "stg", w.d4, DO, world);
      expect(lines(w.ran).at(-1)).toBe(`${w.a3} ${w.a4} ${w.a3}`);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 90_000);

  it("refuses where the checks' commit names no image commit, or holds no command, and never runs the candidate's copy", async () => {
    const empty = await migrating(true, (w) => values("", w.a1));
    await expect(evaluateDelivery(empty.product, "stg", empty.d4, DO, world)).rejects.toThrow(`the migrations command runs from the commit of app that ${empty.d3.slice(0, 7)} names for web, never the candidate's, and it names none: chart/values-stg.yaml#web.tag is empty at ${empty.d3.slice(0, 7)}`);
    expect(lines(empty.ran)).toEqual([]);
    // a1 has no migrate.sh: the command fails where it runs, naming that commit.
    const bare = await migrating(true, (w) => values(w.a1, w.a1));
    await expect(evaluateDelivery(bare.product, "stg", bare.d4, DO, world)).rejects.toThrow(`the migrations command failed in app at ${bare.a1.slice(0, 7)}`);
    expect(lines(bare.ran)).toEqual([]);
  }, 90_000);

  it("runs a target in no chain at the commit the version builds the image at, and refuses a version that doesn't run it", async () => {
    const w = await migrating(false);
    const { oras, argocd } = standIns(w.state, bareRepoPath(w.product.slug, "deploy"));
    vi.stubEnv("AFK_ORAS", oras);
    vi.stubEnv("AFK_ARGOCD", argocd);
    const d = await evaluateDelivery(w.product, "stg", w.d4, DO, world);
    expect(lines(w.ran)).toEqual([` ${w.a4} ${w.a4}`]);
    expect(d.changes.filter((c) => c.adapter === "migration").map((c) => c.destructive ?? false)).toEqual([false, false]);
    expect(d.output).toContain(`the migrations command runs in app at ${w.a4.slice(0, 7)}, where the version builds web`);
    const d5 = commit(w.deploy.localPath, { "chart/values-stg.yaml": values("", w.a1) }, "stg without web");
    git(bareRepoPath(w.product.slug, "deploy"), "fetch", "-q", w.deploy.localPath, "+main:main");
    await expect(evaluateDelivery(w.product, "stg", d5, DO, world)).rejects.toThrow(`chart/values-stg.yaml#web.tag is empty at ${d5.slice(0, 7)}, and stg's migrations are judged on web`);
    expect(lines(w.ran)).toHaveLength(1);
  }, 90_000);

  it("is declared with the image whose repo holds the migrations, and only on a target taking images", () => {
    const product = { name: "P", repos: [{ name: "deploy" }, { name: "app" }] } as never;
    const base = targetSpecSchema.parse({
      kind: "kubernetes",
      pointer: { repo: "deploy", branch: "stg" },
      sync: { by: "argocd", app: "a", server: "s", credential: null },
      registry: { host: "r", prefix: "p", credential: null },
      config: null,
      migrations: { command: "node migrate.mjs", backup: null, rehearsal: null, image: "web" },
      health: null,
      images: { repo: "app", from: { web: "chart/values.yaml#web.tag", auth: "chart/values.yaml#auth.tag" } },
      platform: "linux/amd64",
    }) as KubernetesTargetSpec;
    expect(targetProblem(product, "stg", base)).toBeNull();
    expect(targetProblem(product, "stg", { ...base, migrations: { ...base.migrations!, image: null } })).toBe("migrations: stg takes its images from app, so its migrations command runs there, and migrations.image names the image whose commit it runs at: one of web, auth");
    expect(targetProblem(product, "stg", { ...base, migrations: { ...base.migrations!, image: "site" } })).toBe("migrations.image: stg takes no image site from app; name one of web, auth");
    expect(targetProblem(product, "stg", { ...base, images: null })).toMatch(/takes no images from another repo, so its migrations command runs in deploy: drop image/);
    // A target without images declares its command as before.
    expect(targetProblem(product, "stg", { ...base, images: null, migrations: { command: "node migrate.mjs", backup: null, rehearsal: null } })).toBeNull();
  });
});
