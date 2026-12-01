import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * A client moved to another cell while one of its environments deploys
 * (AFK-9213): the deploy in flight read its cell at its start and ends
 * there, at the same commit the move asks for, so the move's request deploys
 * at its turn however that one ended, in the new cell. A request that shares
 * the deploy in flight, such as a copy re-aimed at the same head (AFK-7942),
 * still deploys once.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-env-cell-move-"));
  process.env.AFK_ENVIRONMENTS = "1";
  process.env.AFK_HUB = "1";
});

const placeOf = (cellId: string) => ({
  kind: "cell" as const,
  cellId,
  environments: { cell: cellId, domain: `${cellId}.afk.example.com`, ingress: "gateway", gateway: { name: "environments", namespace: `afk-cell-${cellId}` } },
});
const where = vi.hoisted(() => ({ cellId: "old" }));
vi.mock("./place", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  placeOfClient: () => placeOf(where.cellId),
  placeOfClientNow: async () => placeOf(where.cellId),
}));

/** Each deploy the cell was asked for, by the cell it went to, held until the test ends it. */
const theCells = vi.hoisted(() => ({
  deploys: [] as { cellId: string; end: (ok: boolean) => void }[],
  acts: [] as string[],
}));
vi.mock("../cells/environments", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  deployInCell: (d: { names: { place: { cellId: string } } }) =>
    new Promise((resolve, reject) => {
      theCells.deploys.push({ cellId: d.names.place.cellId, end: (ok) => (ok ? resolve({}) : reject(new Error("helm upgrade: Error: UPGRADE FAILED"))) });
    }),
  actInCell: async (_names: unknown, _product: unknown, _env: string, action: string) => {
    theCells.acts.push(action);
    return action === "env-logs" ? { missing: "ns" } : {};
  },
}));

/** The hub's listener for a client's move, as `hubEnvironmentsClock` joins it. */
const moved = vi.hoisted(() => ({ fn: null as ((move: { clientId: string; from: string | null; to: string | null }) => Promise<void>) | null }));
vi.mock("../cells/coordinator", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  onClientMoved: (_key: string, fn: (typeof moved)["fn"]) => {
    moved.fn = fn;
    return () => {};
  },
}));

const db = await import("../store/bound/products");
const { createClient } = await import("../store/bound/clients");
const { getEnvironment } = await import("../store/bound/environments");
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { deployEnvironment } = await import("./deploy");
const { hubEnvironmentsClock } = await import("./hub");
await hubEnvironmentsClock.onStart?.();

/** A product of a client of its own, so a move redeploys its environments alone. */
async function product() {
  const name = `cell move ${Math.random().toString(36).slice(2)}`;
  const p = await db.createProduct(name, { clientId: (await createClient(name)).id });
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

/** Wait until the cell has been asked for `n` deploys in all. */
async function deploysAsked(n: number) {
  await vi.waitFor(() => expect(theCells.deploys.length).toBe(n), { timeout: 5_000, interval: 5 });
}

async function moveTo(clientId: string, to: string) {
  const from = where.cellId;
  where.cellId = to;
  await moved.fn!({ clientId, from, to });
}

describe("a client moved to another cell while one of its environments deploys (AFK-9213)", () => {
  for (const ok of [true, false]) {
    it(`deploys it in the new cell once the deploy in flight has ended ${ok ? "deployed" : "failed"} in the old one`, async () => {
      where.cellId = "old";
      theCells.deploys.length = 0;
      const { product: p, sha } = await product();
      const first = await deployEnvironment(p, "integration", { requestedBy: "main" });
      await deploysAsked(1);
      expect(theCells.deploys[0].cellId).toBe("old");

      await moveTo(p.clientId, "new");
      theCells.deploys[0].end(ok);
      expect((await first.done).state).toBe(ok ? "deployed" : "failed");

      // The move's request runs, in the new cell, and the row reads deploying for it until it ends.
      await deploysAsked(2);
      expect(theCells.deploys[1].cellId).toBe("new");
      expect(await getEnvironment(p.id, "integration")).toMatchObject({ state: "deploying", sha, requestedBy: "cell move", output: expect.not.stringContaining("UPGRADE FAILED") });
      theCells.deploys[1].end(true);
      await vi.waitFor(async () => expect((await getEnvironment(p.id, "integration"))?.state).toBe("deployed"), { timeout: 5_000, interval: 5 });
      expect((await getEnvironment(p.id, "integration"))?.output).toContain(`runs ${sha.slice(0, 7)}`);
      expect(theCells.deploys).toHaveLength(2);
    });
  }

  it("deploys a copy re-aimed at the same head once, by the deploy in flight (AFK-7942)", async () => {
    where.cellId = "old";
    theCells.deploys.length = 0;
    const { product: p, sha } = await product();
    const first = await deployEnvironment(p, "do-afk-9213", { sha, requestedBy: "own environment", follows: "s/AFK-9213/one" });
    await deploysAsked(1);
    const again = await deployEnvironment(p, "do-afk-9213", { sha, requestedBy: "own environment", follows: "s/AFK-9213/two" });
    theCells.deploys[0].end(true);
    await first.done;
    expect(await again.done).toMatchObject({ state: "deployed", sha, follows: "s/AFK-9213/two" });
    expect(theCells.deploys).toHaveLength(1);
  });
});
