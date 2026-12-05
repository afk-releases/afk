import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TextTool } from "./harness-tool";

/**
 * The shape reading (AFK-2425): each kind it counts, read from git at a
 * commit or from the store as it stands, keyed so two readings compare.
 */
// Every execFile goes through the server's exec relay, as on the hub and in the lander's tests (AFK-13152).
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-shape-"));
});

const db = { ...(await import("./store/bound/chains")), ...(await import("./store/bound/credentials")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/egress")), ...(await import("./store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { compareShapes, itemsTouching, readRepoShape, readShape, shapeOfTree } = await import("./shape");
const { shapeTools } = await import("./tools/shape");
const { startsOf } = await import("./exec-relay-testing");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const commit = (cwd: string, message: string) => {
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
};
const write = (root: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    writeFileSync(path.join(root, p), text);
  }
};

const MANIFEST = [
  "apiVersion: apps/v1",
  "kind: Deployment",
  "metadata: { name: web, namespace: shop }",
  "---",
  "apiVersion: v1",
  "kind: Service",
  "metadata: { name: web }",
  "---",
  "apiVersion: apps/v1",
  "kind: StatefulSet",
  "metadata: { name: db }",
  "---",
  "apiVersion: apps/v1",
  "kind: DaemonSet",
  "metadata: { name: agent }",
  "---",
  "apiVersion: batch/v1",
  "kind: CronJob",
  "metadata: { name: nightly }",
  "---",
  "apiVersion: batch/v1",
  "kind: Job",
  "metadata: { name: migrate }",
  "",
].join("\n");

const TREE = {
  "Dockerfile": "FROM alpine:3\n",
  "worker/Containerfile": "FROM alpine:3\n",
  "worker/Containerfile.dockerignore": "node_modules\n",
  "charts/web/Chart.yaml": "apiVersion: v2\nname: web\nversion: 1.2.3\n",
  "charts/web/templates/deployment.yaml": "kind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\n",
  "compose.yml": "services:\n  app: { build: . }\n  cache: { image: redis:7 }\n",
  "deploy/app.yaml": MANIFEST,
  "deploy/broken.yaml": "kind: Deployment\nmetadata: { name: [\n",
  "config/settings.yaml": "not: a manifest\n",
  "README.md": "# app\n",
};

describe("shapeOfTree", () => {
  const { items, unread } = shapeOfTree("app", Object.entries(TREE).map(([p, text]) => ({ path: p, text })));
  const keys = items.map((i) => i.key);

  it("counts images by path, and not their ignore files", () => {
    expect(items.filter((i) => i.kind === "image").map((i) => [i.key, i.paths])).toEqual([
      ["image:app/Dockerfile", ["Dockerfile"]],
      ["image:app/worker/Containerfile", ["worker/Containerfile"]],
    ]);
  });

  it("counts a chart by its directory, and never reads its templates as manifests", () => {
    expect(items.filter((i) => i.kind === "chart")).toEqual([{ key: "chart:app/charts/web", kind: "chart", name: "web", repo: "app", paths: ["charts/web/"], detail: "version 1.2.3", from: "repo" }]);
    expect(keys.some((k) => k.includes("templates"))).toBe(false);
  });

  it("counts each Compose service", () => {
    expect(items.filter((i) => i.kind === "compose").map((i) => [i.key, i.detail])).toEqual([
      ["compose:app/compose.yml#app", "built"],
      ["compose:app/compose.yml#cache", "image redis:7"],
    ]);
  });

  it("counts every workload kind in a manifest, and nothing else in it", () => {
    expect(items.filter((i) => i.kind === "workload").map((i) => i.key)).toEqual([
      "workload:app/deploy/app.yaml#CronJob/nightly",
      "workload:app/deploy/app.yaml#DaemonSet/agent",
      "workload:app/deploy/app.yaml#Deployment/web",
      "workload:app/deploy/app.yaml#Job/migrate",
      "workload:app/deploy/app.yaml#StatefulSet/db",
    ]);
    expect(items.find((i) => i.key.endsWith("Deployment/web"))?.detail).toBe("Deployment in shop");
  });

  it("names a manifest that doesn't parse rather than guessing, and ignores YAML that names no workload", () => {
    expect(unread).toEqual(["deploy/broken.yaml"]);
    expect(keys.some((k) => k.includes("settings"))).toBe(false);
  });
});

describe("itemsTouching", () => {
  const shape = shapeOfTree("app", Object.entries(TREE).map(([p, text]) => ({ path: p, text })));

  it("maps a change's paths onto the items they touch, a chart by any file under it", () => {
    expect(itemsTouching(shape, "app", ["charts/web/templates/deployment.yaml", "Dockerfile", "README.md"]).map((i) => i.key)).toEqual(["chart:app/charts/web", "image:app/Dockerfile"]);
    expect(itemsTouching(shape, "other", ["Dockerfile"])).toEqual([]);
  });
});

describe("readRepoShape and compareShapes", () => {
  it("reads git at each commit through the exec relay, and two commits that add one Dockerfile differ by exactly that item", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-shape-repo-"));
    try {
      git(dir, "init", "-q", "-b", "main");
      write(dir, TREE);
      const first = commit(dir, "First");
      write(dir, { "api/Dockerfile": "FROM node:22\n" });
      const second = commit(dir, "Add api");
      const { result: a, forked, relayed } = await startsOf("git", () => readRepoShape(dir, "app", first));
      // cat-file --batch is relayed too, so no git forks from this thread (AFK-13152).
      expect(forked).toBe(0);
      expect(relayed).toBe(3);
      const b = await readRepoShape(dir, "app", second);
      expect(a.reading).toEqual({ repo: "app", commit: first, unread: ["deploy/broken.yaml"] });
      expect(a.items).toEqual(shapeOfTree("app", Object.entries(TREE).map(([p, text]) => ({ path: p, text }))).items);
      const change = compareShapes(a, b);
      expect(change.added.map((i) => i.key)).toEqual(["image:app/api/Dockerfile"]);
      expect(change.removed).toEqual([]);
      expect(change.changed).toEqual([]);
      // A cat-file that fails is said as before the move to execFile (AFK-13152).
      const bin = path.join(dir, ".bin");
      mkdirSync(bin);
      const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in "cat-file --batch") cat >/dev/null; exit 3;; esac\nexec ${real} "$@"\n`);
      chmodSync(path.join(bin, "git"), 0o755);
      const was = process.env.PATH;
      process.env.PATH = `${bin}:${was}`;
      try {
        await expect(readRepoShape(dir, "app", second)).rejects.toThrow(/^git cat-file exited 3$/);
      } finally {
        process.env.PATH = was;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the workloads of a rendered manifest past 512 KiB, and still skips a lockfile that size (AFK-8984)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-shape-repo-"));
    try {
      git(dir, "init", "-q", "-b", "main");
      const pad = Array.from({ length: 6_000 }, (_, i) => `  k${i}: ${"v".repeat(100)}`).join("\n");
      const rendered = `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: big\ndata:\n${pad}\n---\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: late\n`;
      expect(rendered.length).toBeGreaterThan(512 * 1024);
      write(dir, { "deploy/rendered.yaml": rendered, "pnpm-lock.yaml": `lockfileVersion: '9.0'\npackages:\n${pad}\n` });
      const at = commit(dir, "Big");
      const read = await readRepoShape(dir, "app", at);
      expect(read.items.map((i) => i.key)).toEqual(["workload:app/deploy/rendered.yaml#Deployment/late"]);
      expect(read.reading.unread).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says why it read nothing for a missing repo or commit", async () => {
    expect((await readRepoShape("/nowhere/at/all", "app")).reading.missing).toBe("no repo on disk");
    const dir = mkdtempSync(path.join(tmpdir(), "afk-shape-repo-"));
    try {
      git(dir, "init", "-q", "-b", "main");
      expect((await readRepoShape(dir, "app", "nope")).reading.missing).toBe("no commit nope");
      expect((await readRepoShape(dir, "app", "--output=x")).reading.missing).toMatch(/isn't a commit/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("calls a chart's new version a change, not an add", () => {
    const at = (version: string) => shapeOfTree("app", [{ path: "Chart.yaml", text: `name: web\nversion: ${version}\n` }]);
    const change = compareShapes(at("1.0.0"), at("1.1.0"));
    expect(change.added).toEqual([]);
    expect(change.changed.map((c) => [c.before.detail, c.after.detail])).toEqual([["version 1.0.0", "version 1.1.0"]]);
  });
});

describe("readShape and read_shape", () => {
  /** A product with one repo on afk's remote and one of each store kind. */
  async function aProduct() {
    const p = await db.createProduct(`shape ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "app");
    mkdirSync(repo.localPath, { recursive: true });
    git(repo.localPath, "init", "-q", "-b", "main");
    write(repo.localPath, TREE);
    const head = commit(repo.localPath, "First");
    const product0 = (await db.getProduct(p.id))!;
    await prepareBare(bareRepoPath(product0.slug, "app"), repo.localPath);
    await db.putDeliveryTarget(p.id, "infra", { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: "infra", repo: "app", directory: "deploy", credential: "/nowhere", config: null, health: null });
    await db.putDeliveryChain(p.id, "infra", { artefact: "the infrastructure", steps: [{ target: "infra", gates: [] }] }, "app", head);
    await db.putEgressEntry(p.id, "api.example.com", 443, { mode: "tunnel" }, "the app calls it", "a test");
    const file = path.join(process.env.AFK_HOME!, `cred-value-${p.id}`);
    writeFileSync(file, "s3cr3t-value\n");
    await db.createCredential({ productId: p.id }, "EXAMPLE_TOKEN", ["do"], file);
    return { product: (await db.getProduct(p.id))!, head, repo };
  }

  it("reads every repo at main and the store as it stands, naming credentials by variable alone", async () => {
    const { product, head } = await aProduct();
    const shape = await readShape(product);
    expect(shape.repos).toEqual([{ repo: "app", commit: head, unread: ["deploy/broken.yaml"] }]);
    const store = shape.items.filter((i) => i.from === "store");
    expect(store.map((i) => [i.key, i.repo])).toEqual([
      ["chain:infra", "app"],
      ["credential:EXAMPLE_TOKEN", null],
      ["egress:api.example.com:443", null],
      ["target:infra", "app"],
    ]);
    expect(store.find((i) => i.kind === "credential")?.detail).toBe("set on the product, for do");
    expect(JSON.stringify(shape)).not.toContain("s3cr3t");
    expect(JSON.stringify(shape)).not.toContain("cred-value");
  });

  it("read_shape compares a branch's commit with main, item by item", async () => {
    const { product, repo } = await aProduct();
    git(repo.localPath, "checkout", "-q", "-b", "add-api");
    write(repo.localPath, { "api/Dockerfile": "FROM node:22\n" });
    const branch = commit(repo.localPath, "Add api");
    git(bareRepoPath(product.slug, "app"), "fetch", "-q", repo.localPath, "add-api:refs/heads/s/AFK-1/add-api");
    const tool = shapeTools({ productId: product.id })[0] as TextTool;
    const out = JSON.parse(await tool.run({ at: { app: "s/AFK-1/add-api" }, against: { app: "main" } } as never));
    expect(out.repos[0].commit).toBe(branch);
    expect(out.added.map((i: { key: string }) => i.key)).toEqual(["image:app/api/Dockerfile"]);
    expect(out.removed).toEqual([]);
    const whole = JSON.parse(await tool.run({} as never));
    expect(whole.items.map((i: { kind: string }) => i.kind)).toEqual(expect.arrayContaining(["image", "chart", "workload", "compose", "target", "chain", "egress", "credential"]));
    await expect(tool.run({ at: { nope: "main" } } as never)).rejects.toThrow(/has no repo nope/);
  });
});
