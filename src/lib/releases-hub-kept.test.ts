// First, so every module's own `promisify(execFile)` is of the counted one.
import { countOutside } from "./outside-count";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec } from "./domain/releases";

/**
 * Releases by place on a hub, while its kept readings stand (AFK-3922): a
 * look asks no cell, forks nothing and reads no more statements than a look
 * off a hub, though afk's release row leads it; and a cell's state is as this
 * server last heard its agent, however long ago its row was read.
 */
const hub = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-releases-hub-kept-"));
  return { asked: 0 };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));
// The stand-in cell's report, which nothing on the page asks for since afk-integration's proof line went (AFK-5519).
vi.mock("./environments/deploy", async (orig) => ({
  ...(await orig<typeof import("./environments/deploy")>()),
  environmentReport: async () => {
    hub.asked++;
    return {};
  },
}));
vi.mock("./release-evidence", () => ({
  releaseEvidence: async () => null,
  releaseEvidenceReads: async () => "",
  keptReleaseEvidence: async () => ({ value: null, at: new Date().toISOString(), refreshing: false }),
}));

const db = {
  ...(await import("./store/bound/cells")),
  ...(await import("./store/bound/deliveries")),
  ...(await import("./store/bound/products")),
  ...(await import("./store/bound/release-builds")),
};
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { keptReleases, AFK_RELEASE_GROUP } = await import("./releases-read");
const { forgetKept, keptReads, keptSettled } = await import("./releases-kept");
const { countStatements } = await import("./store/connection");
const { agentHeard, resetAgentGaps } = await import("./cells/agent-gap");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function commit(cwd: string, file: string, text: string): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, ...AUTHOR, "commit", "-qm", file);
  return git(cwd, "rev-parse", "HEAD");
}

/** afk on a hub: a built release ahead of what the hub runs, and one hosted cell. */
async function anAfk() {
  const p = await db.createProduct(`afk kept ${Math.random().toString(36).slice(2)}`);
  const repos: Record<string, string> = {};
  for (const name of ["afk", "afk-deploy"]) {
    const r = await db.createProductRepo(p.id, name);
    mkdirSync(r.localPath, { recursive: true });
    git(r.localPath, "init", "-q", "-b", "main");
    repos[name] = r.localPath;
  }
  const running = commit(repos.afk, "a.txt", "running");
  const built = commit(repos.afk, "a.txt", "built");
  commit(repos["afk-deploy"], "afk.commit", `${running}\n`);
  const product = (await db.getProduct(p.id))!;
  for (const name of ["afk", "afk-deploy"]) await prepareBare(bareRepoPath(product.slug, name), repos[name]);
  const spec: HelmTargetSpec = { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "hub", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" } };
  await db.putDeliveryTarget(product.id, "hub", spec);
  process.env.AFK_RELEASE_TARGET = `${product.slug}/hub`;
  process.env.NEXT_PUBLIC_AFK_VERSION = running;
  const build = await db.startReleaseBuild({ productId: product.id, sha: built, cellId: "local" });
  await db.finishReleaseBuild(build.id, { state: "built" });
  const cellId = `cell-${Math.random().toString(36).slice(2)}`;
  await db.addCell(cellId, "acme");
  return { product, running, built };
}

/** One look at Releases by place, counted as served: its statements, its forks, and the cell asks it made. */
async function look(productId: string) {
  const asked = hub.asked;
  const { value: counted, spawned } = await countOutside(() => countStatements(async () => (await keptReleases(productId))!, { warm: true }));
  return { payload: counted.value, statements: counted.statements, forks: spawned, asked: hub.asked - asked };
}

/** Looks until both readings stand, every flight landed. */
async function settle(productId: string) {
  await keptReleases(productId);
  while (await keptSettled()) await keptReleases(productId);
}

beforeAll(() => {
  process.env.AFK_CELL_CHART_VERSION = "0.1.55";
  process.env.AFK_CELL_CHART_DIGEST = "sha256:cc";
});
beforeEach(() => {
  forgetKept();
  resetAgentGaps();
  process.env.AFK_HUB = "1";
});
afterAll(() => {
  for (const k of ["AFK_HUB", "AFK_RELEASE_TARGET", "NEXT_PUBLIC_AFK_VERSION", "AFK_CELL_CHART_VERSION", "AFK_CELL_CHART_DIGEST"]) delete process.env[k];
});

describe("Releases by place on a hub, while its readings stand (AFK-3922)", () => {
  it("asks no cell, forks nothing and reads no more statements than off a hub, though afk's release row leads it", async () => {
    const { product, built } = await anAfk();
    await settle(product.id);
    const on = await look(product.id);
    const group = on.payload.groups[0];
    expect(group.key).toBe(AFK_RELEASE_GROUP);
    expect(group.rows[0].moves[0]).toMatchObject({ version: built });
    expect(on.asked).toBe(0);
    expect(on.forks).toEqual([]);

    delete process.env.AFK_HUB;
    forgetKept();
    await settle(product.id);
    const off = await look(product.id);
    expect(off.payload.groups.some((g) => g.key === AFK_RELEASE_GROUP)).toBe(false);
    expect(on.statements.length).toBeLessThanOrEqual(off.statements.length);
  });

  it("says a cell connected while this server hears its agent, though its row was read long before", async () => {
    const { product } = await anAfk();
    await settle(product.id);
    const cells = async () => (await look(product.id)).payload.groups[0].places.find((p) => p.key === "cells")!.health;
    // Never seen, by its row or this server: new.
    expect(await cells()).toBe("starting");
    // Every cell this suite's hubs joined, none of whose rows has been stamped since.
    for (const c of await db.listCells()) agentHeard(c.id);
    expect(await cells()).toBe("healthy");
    expect(keptReads(`release-row:${product.id}`)).toBe(1);
  });
});
