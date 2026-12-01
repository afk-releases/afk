import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec } from "./domain/releases";

/**
 * Releases judges its moves one at a time (AFK-10005): a cold reading of
 * several afk-deploy-like helm moves, each pinning an app and running its
 * image, never has more git running at once than `JUDGED_AT_ONCE` moves'
 * worth, each judgement running its gates' git one after another (rule
 * 2.14). On real git, through an `AFK_GIT` stand-in that logs when each call
 * starts and ends, and holds each a moment so calls at once overlap.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-releases-judged-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/chains")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { readReleases, JUDGED_AT_ONCE, JUDGE_SLOT_MS, judgeSlotMs, judging } = await import("./releases-read");
const { keptSettled } = await import("./releases-kept");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function commit(cwd: string, file: string, text: string, message: string): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, ...AUTHOR, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

const TARGETS = ["fence-a", "fence-b", "fence-c", "hub"];

describe("Releases' judgements of its moves", () => {
  it("run one at a time on a cold reading, never every move's git at once", async () => {
    const p = await db.createProduct(`judged ${Math.random().toString(36).slice(2)}`);
    const app = await db.createProductRepo(p.id, "app");
    const deploy = await db.createProductRepo(p.id, "deploy");
    for (const r of [app, deploy]) {
      mkdirSync(r.localPath, { recursive: true });
      git(r.localPath, "init", "-q", "-b", "main");
    }
    const product = (await db.getProduct(p.id))!;
    const bares = { app: bareRepoPath(product.slug, "app"), deploy: bareRepoPath(product.slug, "deploy") };
    const a0 = commit(app.localPath, "install.sh", "#!/bin/sh\n", "The install script");
    await prepareBare(bares.app, app.localPath);
    commit(deploy.localPath, "afk.commit", `${a0}\n`, "Pin the app");
    const d0 = commit(deploy.localPath, "release.json", `{"commit": "${a0}"}\n`, "Build at a0");
    await prepareBare(bares.deploy, deploy.localPath);
    for (const name of TARGETS) {
      const spec: HelmTargetSpec = { kind: "helm", repo: "deploy", script: `install.sh ${name}`, context: "nowhere", credential: null, health: null, source: { repo: "app", pin: "afk.commit" }, images: { repo: "app", from: { hub: "release.json#commit" } } };
      await db.putDeliveryTarget(product.id, name, spec);
      await db.putDeliveryChain(product.id, name, { artefact: name, steps: [{ target: name, gates: [{ gate: "verified" }, { gate: "range" }, { gate: "journeys-accepted" }] }] }, "deploy", d0);
      const ran = await db.recordEvaluation({ productId: product.id, target: name, version: d0, changes: [], changeText: "", pins: {}, sessionId: null, job: "do" });
      await db.updateDelivery(ran.id, { state: "delivered", finishedAt: new Date().toISOString() });
    }
    // A landing on each repo: every move's version is new, so each is judged cold.
    const a1 = commit(app.localPath, "install.sh", "#!/bin/sh\nopen the door\n", "Open the door");
    git(bares.app, "fetch", "-q", app.localPath, "+main:main");
    commit(deploy.localPath, "afk.commit", `${a1}\n`, "Move the app to a1");
    commit(deploy.localPath, "release.json", `{"commit": "${a1}"}\n`, "Build at a1");
    git(bares.deploy, "fetch", "-q", deploy.localPath, "+main:main");

    const log = path.join(sandbox.home, "git.log");
    const standIn = path.join(sandbox.home, "git.sh");
    writeFileSync(standIn, `#!/bin/sh\necho "start $*" >> '${log}'\nsleep 0.05\ngit "$@"\ncode=$?\necho "end $*" >> '${log}'\nexit $code\n`, { mode: 0o755 });
    writeFileSync(log, "");
    process.env.AFK_GIT = standIn;
    try {
      await readReleases(product.id);
      while (await keptSettled());
    } finally {
      delete process.env.AFK_GIT;
    }
    const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
    let now = 0;
    let most = 0;
    for (const l of lines) {
      now += l.startsWith("start ") ? 1 : -1;
      most = Math.max(most, now);
    }
    // Every move was judged, its gates' git each its own call.
    expect(lines.filter((l) => l.startsWith("start ")).length).toBeGreaterThan(TARGETS.length * 3);
    expect(most).toBeLessThanOrEqual(JUDGED_AT_ONCE);
  }, 60_000);
});

describe("how long a judgement holds the board's slot (AFK-10005, AFK-10149)", () => {
  it("holds it JUDGE_SLOT_MS at most, which AFK_JUDGE_SLOT_MS only shortens", () => {
    vi.stubEnv("AFK_JUDGE_SLOT_MS", undefined);
    expect(judgeSlotMs()).toBe(JUDGE_SLOT_MS);
    expect(JUDGE_SLOT_MS).toBe(5_000);
    vi.stubEnv("AFK_JUDGE_SLOT_MS", "60000");
    expect(judgeSlotMs()).toBe(JUDGE_SLOT_MS);
    vi.stubEnv("AFK_JUDGE_SLOT_MS", "soon");
    expect(judgeSlotMs()).toBe(JUDGE_SLOT_MS);
    vi.stubEnv("AFK_JUDGE_SLOT_MS", "0");
    expect(judgeSlotMs()).toBe(JUDGE_SLOT_MS);
    vi.stubEnv("AFK_JUDGE_SLOT_MS", "120");
    expect(judgeSlotMs()).toBe(120);
    vi.unstubAllEnvs();
  });

  it("gives the slot up to the next judgement once a judgement that never settles has held it that long", async () => {
    vi.stubEnv("AFK_JUDGE_SLOT_MS", "100");
    try {
      void judging(() => new Promise<never>(() => {}));
      const from = Date.now();
      expect(await judging(async () => "next")).toBe("next");
      const waited = Date.now() - from;
      expect(waited).toBeGreaterThanOrEqual(90);
      expect(waited).toBeLessThan(2_000);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
