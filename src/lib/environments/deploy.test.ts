import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * Deploying an environment (AFK-637) against real git, off a hub: the dev
 * server deploys nowhere (AFK-2282), so a deploy fails at once and says why.
 * A deploy in a cell is `cells/environments.test.ts`'s.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-env-"));
  process.env.AFK_HOME = home;
  process.env.AFK_ENVIRONMENTS = "1";
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/environments")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { deployEnvironment, environmentDeploysInFlight } = await import("./deploy");
const { DEV_SERVER_PLACE } = await import("./place");
const { assembleProductContext } = await import("../context");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...args], { cwd, encoding: "utf8" }).trim();
}

const MANIFEST = [
  "apiVersion: apps/v1",
  "kind: Deployment",
  "metadata: { name: web }",
  "spec: { template: { spec: { containers: [{ name: web, image: nginx, env: [{ name: SHA, value: '${sha}' }] }] } } }",
  "---",
  "apiVersion: networking.k8s.io/v1",
  "kind: Ingress",
  "metadata: { name: web }",
  "spec: { rules: [{ host: '${host}' }] }",
  "",
].join("\n");

async function world(env: string, files: Record<string, string> = { "deploy/web.yaml": MANIFEST }) {
  const p = await db.createProduct(`env ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  for (const [f, t] of Object.entries({ ".afk/environment.yaml": env, ...files })) {
    mkdirSync(path.dirname(path.join(repo.localPath, f)), { recursive: true });
    writeFileSync(path.join(repo.localPath, f), t);
  }
  git(repo.localPath, "add", ".");
  git(repo.localPath, "commit", "-qm", "init");
  const product = (await db.getProduct(p.id))!;
  await prepareBare(bareRepoPath(product.slug, "app"), repo.localPath);
  return { product, sha: git(repo.localPath, "rev-parse", "HEAD") };
}

describe("deploying an environment", () => {
  it("fails on the dev server, which deploys nowhere, saying so (AFK-2282)", async () => {
    const { product, sha } = await world("manifests: deploy/\n");
    const { queued, done } = await deployEnvironment(product, "integration", { requestedBy: "landing" });
    expect(queued).toMatchObject({ state: "deploying", sha });
    const ended = await done;
    expect(ended.state).toBe("failed");
    expect(ended.output).toContain(DEV_SERVER_PLACE);
  });

  it("reads interrupted once afk boots again where it restarted during the deploy (AFK-1118, AFK-2013)", async () => {
    const { product, sha } = await world("manifests: deploy/\n");
    await db.startEnvironmentDeploy(product.id, "integration", { namespace: "ns", sha, requestedBy: "landing" });
    expect((await db.getEnvironment(product.id, "integration"))?.state).toBe("deploying");
    expect((await environmentDeploysInFlight.takeOver()).lost).toBeGreaterThanOrEqual(1);
    expect(await db.getEnvironment(product.id, "integration")).toMatchObject({ state: "interrupted", step: null, output: "afk restarted during this deploy" });
  });
});

describe("the briefing", () => {
  it("tells a Do no integration follows main, and to prove on a copy, with or without follows_main (AFK-5519, AFK-10070)", async () => {
    for (const file of ["manifests: deploy/\n", "follows_main: false\nmanifests: deploy/\n"]) {
      const { product } = await world(file);
      const text = await assembleProductContext(product.id);
      expect(text).toContain(
        "Environments (.afk/environment.yaml): no integration follows main, so a landing deploys nothing. Before landing, a Do proves the change on a copy of its own at the head of the pushed branch: pinned_copy, or own_environment, a copy that follows the branch, torn down once the landing lands.",
      );
      expect(text).not.toContain("Environments (.afk/environment.yaml): integration");
      expect(text).not.toContain("copies run nowhere");
      expect(text).not.toMatch(/integration → /);
      expect(text).not.toContain("demo");
    }
  });
});
