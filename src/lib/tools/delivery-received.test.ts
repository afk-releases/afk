import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * `list_deliveries` says what each target last received, however far past
 * the page of deliveries that was, and lists the product's environments as
 * afk last deployed them, with the commit's subject and todo (AFK-10239).
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-list-received-"));
});

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/environments")), ...(await import("../store/bound/products")) };
const { deliveryTools } = await import("./delivery");

type Listed = {
  targets: { name: string; lastReceived: { version: string; delivery: string; finishedAt: string } | null }[];
  deliveries: { delivery: string }[];
  environments: { name: string; state: string; sha: string | null; subject: string | null; todo: string | null; deployedAt: string | null }[];
};

async function listed(productId: string): Promise<Listed> {
  const tools: HarnessTool[] = deliveryTools({ productId, sessionId: "sess-ops", approve: async () => ({ approved: true }) });
  return JSON.parse(await (tools.find((t) => t.name === "list_deliveries") as TextTool).run({} as never)) as Listed;
}

const ITEM = { adapter: "workload" as const, what: "release bundle", where: "fixture", from: "0.1", to: "0.2" };
const SPEC = { kind: "helm" as const, repo: "app", script: "deploy/install.sh", context: "fixture", credential: "unused", health: null };

/** A delivery to `target` of `version`, ended `state` at `finishedAt`. */
async function delivered(productId: string, target: string, version: string, finishedAt: string, state: "delivered" | "failed" = "delivered") {
  const d = await db.recordEvaluation({ productId, target, version, changes: [ITEM], changeText: "", pins: {}, sessionId: "sess-ops", job: "ops_manager" });
  return (await db.updateDelivery(d.id, { state, finishedAt }))!;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("list_deliveries' last received and environments (AFK-10239)", () => {
  it("gives each target its newest delivered delivery past the page, null for one that received none, and each environment's commit", async () => {
    const p = await db.createProduct(`list received ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "app");
    mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
    git(repo.localPath, "init", "-q", "-b", "main");
    writeFileSync(path.join(repo.localPath, ".afk/environment.yaml"), "manifests: deploy/\n");
    git(repo.localPath, "add", ".");
    git(repo.localPath, "-c", "user.name=t", "-c", "user.email=fixture@app.localhost", "commit", "-q", "-m", "The fixture deploys (FIX-1)\n\nAfk-Todo: FIX-1");
    const sha = git(repo.localPath, "rev-parse", "HEAD");
    for (const t of ["stg", "prd", "never"]) await db.putDeliveryTarget(p.id, t, SPEC);

    const prd = await delivered(p.id, "prd", "1".repeat(40), "2026-11-01T00:00:00.000Z");
    // A later failed delivery to prd received nothing.
    await delivered(p.id, "prd", "2".repeat(40), "2026-11-02T00:00:00.000Z", "failed");
    let stg = prd;
    for (let i = 0; i < 11; i++) stg = await delivered(p.id, "stg", i.toString(16).repeat(40), `2026-11-10T00:00:${String(i).padStart(2, "0")}.000Z`);

    const integration = await db.startEnvironmentDeploy(p.id, "integration", { namespace: "fixture", sha, requestedBy: "lander" });
    await db.updateEnvironment(integration.id, { state: "deployed" });
    await db.startEnvironmentDeploy(p.id, "do-abc1234-0f", { namespace: "fixture-copy", sha: "f".repeat(40), requestedBy: "session:sess-do" });

    const answer = await listed(p.id);
    expect(answer.deliveries).toHaveLength(10);
    expect(answer.deliveries.map((d) => d.delivery)).not.toContain(prd.id);
    const lasts = Object.fromEntries(answer.targets.map((t) => [t.name, t.lastReceived]));
    expect(lasts).toEqual({
      prd: { version: "1".repeat(40), delivery: prd.id, finishedAt: "2026-11-01T00:00:00.000Z" },
      stg: { version: "a".repeat(40), delivery: stg.id, finishedAt: "2026-11-10T00:00:10.000Z" },
      never: null,
    });

    const envs = Object.fromEntries(answer.environments.map((e) => [e.name, e]));
    expect(envs.integration).toMatchObject({ state: "deployed", sha, subject: "The fixture deploys (FIX-1)", todo: "FIX-1" });
    expect(envs.integration.deployedAt).not.toBeNull();
    // A copy's commit the checkout lacks reads with no subject or todo, and a deploy not yet ended has no time.
    expect(envs["do-abc1234-0f"]).toEqual({ name: "do-abc1234-0f", state: "deploying", sha: "f".repeat(40), subject: null, todo: null, deployedAt: null });
  });
});
