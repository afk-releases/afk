import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * An environment's deploy queue and its kept report are one per process
 * (Verification standard 2.15): Next loads `deploy.ts` once per bundle, so
 * two copies loaded under `vi.resetModules` must share both, or a route's
 * deploy would run beside the hub clock's and a route's read ask the cell
 * again. Its own file, because it resets the module registry.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-env-deploy-global-"));
  process.env.AFK_ENVIRONMENTS = "1";
  process.env.AFK_HUB = "1";
});

const place = {
  kind: "cell" as const,
  cellId: "cell-1",
  environments: { cell: "cell-1", domain: "cell-1.afk.example.com", ingress: "gateway", gateway: { name: "environments", namespace: "afk-cell-cell-1" } },
};
vi.mock("./place", async (actual) => ({ ...((await actual()) as Record<string, unknown>), placeOfClient: () => place, placeOfClientNow: async () => place }));

/** What the cell was asked: each deploy, held until the case ends it, and each report. */
const cell = vi.hoisted(() => ({ deploys: [] as (() => void)[], reports: 0 }));
vi.mock("../cells/environments", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  deployInCell: () => new Promise((resolve) => cell.deploys.push(() => resolve({}))),
  actInCell: async (_names: unknown, _product: unknown, _env: string, action: string) => {
    if (action === "env-report") cell.reports++;
    return action === "env-report" ? { report: { door: "https://door" } } : {};
  },
}));

const db = await import("../store/bound/products");
const { bareRepoPath, prepareBare } = await import("../git-remote");

async function product() {
  const p = await db.createProduct(`deploy global ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
  mkdirSync(path.join(repo.localPath, "deploy"), { recursive: true });
  writeFileSync(path.join(repo.localPath, ".afk/environment.yaml"), "manifests: deploy/\n");
  writeFileSync(path.join(repo.localPath, "deploy/web.yaml"), "kind: ConfigMap\n");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...a], { cwd: repo.localPath, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "init");
  const fresh = (await db.getProduct(p.id))!;
  await prepareBare(bareRepoPath(fresh.slug, "app"), repo.localPath);
  return { product: fresh, sha: git("rev-parse", "HEAD") };
}

async function twoCopies() {
  vi.resetModules();
  const one = await import("./deploy");
  vi.resetModules();
  const two = await import("./deploy");
  expect(two.deployEnvironment).not.toBe(one.deployEnvironment);
  return { one, two };
}

describe("deploy.ts's state across bundles (rule 2.15)", () => {
  it("queues one copy's deploy behind the other's, on one queue", async () => {
    const { one, two } = await twoCopies();
    const { product: p, sha } = await product();
    const first = await one.deployEnvironment(p, "do-copy-0123456-abcd", { sha, requestedBy: "session:s1", holder: "session:s1" });
    await vi.waitFor(() => expect(cell.deploys).toHaveLength(1));
    const second = await two.deployEnvironment(p, "do-copy-0123456-abcd", { sha, requestedBy: "session:s1", holder: "session:s1", again: true });
    await new Promise((r) => setTimeout(r, 50));
    // Still the one: the second copy waits on the first copy's queue.
    expect(cell.deploys).toHaveLength(1);
    cell.deploys[0]();
    await first.done;
    await vi.waitFor(() => expect(cell.deploys).toHaveLength(2));
    cell.deploys[1]();
    expect((await second.done).state).toBe("deployed");
  });

  it("asks the cell for an environment's report once, whichever copy reads it", async () => {
    const { one, two } = await twoCopies();
    const { product: p } = await product();
    const before = cell.reports;
    expect(await one.environmentReport(p, "do-copy-0123456-abcd")).toEqual({ door: "https://door" });
    expect(await two.environmentReport(p, "do-copy-0123456-abcd")).toEqual({ door: "https://door" });
    expect(cell.reports - before).toBe(1);
  });
});
