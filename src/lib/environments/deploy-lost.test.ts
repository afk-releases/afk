import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * A deploy in a cell whose task the cell's agent lost (AFK-1210, AFK-2013):
 * it reads `interrupted`, so a hub's sweep deploys the commit again. The
 * rejection is made by another copy of the mailbox module, as the route
 * that hears the agent holds one apart from the clock that deploys.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-env-lost-"));
  process.env.AFK_ENVIRONMENTS = "1";
});

const cell = vi.hoisted(() => ({
  kind: "cell" as const,
  cellId: "cell-1",
  environments: { cell: "devsquad", domain: "cell.afk.example.com", ingress: "gateway", gateway: { name: "environments", namespace: "afk-cell-devsquad" } },
}));
vi.mock("./place", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  placeOfClient: () => cell,
  placeOfClientNow: async () => cell,
}));
const lost = vi.hoisted(() => ({ error: null as unknown, or: null as unknown }));
vi.mock("../cells/environments", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  deployInCell: async () => {
    throw lost.error;
  },
}));

const db = { ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { deployEnvironment } = await import("./deploy");
// The copy deploy.ts was loaded with: the clock's.
const { LostTaskError } = await import("../dial-out/mailbox");

async function product() {
  const p = await db.createProduct(`lost ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
  mkdirSync(path.join(repo.localPath, "deploy"), { recursive: true });
  writeFileSync(path.join(repo.localPath, ".afk/environment.yaml"), "manifests: deploy/\n");
  writeFileSync(path.join(repo.localPath, "deploy/web.yaml"), "kind: ConfigMap\n");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...a], { cwd: repo.localPath, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "init");
  const fresh = (await db.getProduct(p.id))!;
  await prepareBare(bareRepoPath(fresh.slug, "app"), repo.localPath);
  return fresh;
}

describe("a deploy whose cell task was lost (AFK-2013)", () => {
  it("reads interrupted where another copy of the mailbox made the rejection, and failed where the cell refused", async () => {
    // The route's copy: a second load of the module, as a separate bundle holds one.
    vi.resetModules();
    const other = await import("../dial-out/mailbox");
    const box = other.mailbox<{ taskId: string }>(`deploy-lost-${Math.random()}`, { timedOut: () => "timed out", couldNot: "couldn't" });
    const asked = box.ask("cell-1", "env-install", 60_000, (taskId) => ({ taskId }));
    const [handed] = await box.poll("cell-1", 0);
    // The agent held it once (AFK-4589), so missing from its hello now is a restart that lost it.
    box.lost("cell-1", new Set([handed.taskId]), () => "held");
    box.lost("cell-1", new Set(), (action) => `the cell's agent restarted while it ran this ${action}, and lost it`);
    lost.error = await asked.catch((e: unknown) => e);
    // Not the class deploy.ts knows: an instanceof check would miss it.
    expect(lost.error instanceof LostTaskError).toBe(false);

    const p = await product();
    const { done } = await deployEnvironment(p, "integration", { requestedBy: "main" });
    const ended = await done;
    expect(ended.state).toBe("interrupted");
    expect(ended.output).toContain("and lost it");

    lost.error = new Error("helm upgrade: Error: INSTALLATION FAILED");
    const again = await (await deployEnvironment(p, "integration", { requestedBy: "main" })).done;
    expect(again.state).toBe("failed");
  });
});
