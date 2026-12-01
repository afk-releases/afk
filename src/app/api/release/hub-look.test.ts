import { BY_PLATFORM } from "@/lib/domain/todos";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReleaseSummary } from "@/lib/domain/chrome-status";
import type { HelmTargetSpec } from "@/lib/domain/releases";

/**
 * A hub's look at its release (AFK-3924): with a release built past what the
 * hub runs and todos waiting on the hub's delivery at a short and a full
 * commit, GET `/api/release` lists products once a look, and a look that
 * follows one forks nothing and asks no cell, both where nothing is prepared
 * (`releaseWaiters`) and where the prepared delivery is evaluated
 * (`waitersMetBy`, and Install now's waits). What `/api/status` carries of
 * the release reads the store alone. On real git, with `AFK_GIT` a stand-in
 * that logs each call, `prepareBare` counted, and the cell's report counted.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-hub-look-"));
  process.env.AFK_HOME = home;
  return { home, bares: 0, reports: 0, listed: 0 };
});

vi.mock("@/lib/shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));
// A look waits for its reading here: what is measured is whether it reads, never how fast.
vi.mock("@/lib/releases-kept", async (original) => ({ ...(await original<typeof import("@/lib/releases-kept")>()), KEPT_WAIT_MS: 60_000 }));
vi.mock("@/lib/git-remote", async (original) => {
  const real = await original<typeof import("@/lib/git-remote")>();
  return {
    ...real,
    prepareBare: (...args: Parameters<typeof real.prepareBare>) => {
      sandbox.bares++;
      return real.prepareBare(...args);
    },
  };
});
// The cell's answer about afk-integration: each ask counted, a proof at no commit answered.
vi.mock("@/lib/environments/deploy", async (original) => ({
  ...(await original<typeof import("@/lib/environments/deploy")>()),
  environmentReport: async () => {
    sandbox.reports++;
    return {};
  },
}));
vi.mock("@/lib/store/bound/products", async (original) => {
  const real = await original<typeof import("@/lib/store/bound/products")>();
  return ({
  ...real,
  listProducts: (...args: Parameters<typeof real.listProducts>) => {
      sandbox.listed++;
      return real.listProducts(...args);
    },
});
});

const db = { ...(await import("@/lib/store/bound/deliveries")), ...(await import("@/lib/store/bound/products")), ...(await import("@/lib/store/bound/release-builds")), ...(await import("@/lib/store/bound/todo-writes")) };
const { bareRepoPath, prepareBare } = await import("@/lib/git-remote");
const { forgetKept } = await import("@/lib/releases-kept");
const { hubReleaseChrome } = await import("@/lib/release-train");
const { GET } = await import("./route");
const { GET: status } = await import("../status/route");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

// The stand-in: every git call `run` makes is a line of the log.
const LOG = path.join(sandbox.home, "git.log");
const STAND_IN = path.join(sandbox.home, "git-stand-in");
writeFileSync(STAND_IN, `#!/bin/sh\necho "$*" >> "${LOG}"\nexec git "$@"\n`);
chmodSync(STAND_IN, 0o755);
const gitCalls = () => {
  try {
    return readFileSync(LOG, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

function commit(cwd: string, file: string, text: string, message: string): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, ...AUTHOR, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

/**
 * A hub releasing a product like afk: it runs afk's first commit, two
 * commits a todo waits on landed since, by a short sha and a full one, and a
 * release built at main's tip. `deploy` pins afk in `afk.commit` for the hub
 * target. afk-integration has been deployed at the release.
 */
async function aHub() {
  const p = await db.createProduct(`hublook ${Math.random().toString(36).slice(2, 10)}`);
  const dirs: Record<string, string> = {};
  for (const name of ["afk", "deploy"]) {
    const repo = await db.createProductRepo(p.id, name);
    mkdirSync(repo.localPath, { recursive: true });
    git(repo.localPath, "init", "-q", "-b", "main");
    dirs[name] = repo.localPath;
  }
  const product = (await db.getProduct(p.id))!;
  const running = commit(dirs.afk, "src/app.ts", "// 0", "AFK-1 What the hub runs");
  const short = commit(dirs.afk, "src/app.ts", "// 1", "AFK-2 Waited on by a short commit");
  const full = commit(dirs.afk, "src/app.ts", "// 2", "AFK-3 Waited on by a full commit");
  const built = commit(dirs.afk, "src/app.ts", "// 3", "AFK-4 main's tip");
  const deploy = commit(dirs.deploy, "afk.commit", `${built}\n`, "Name afk's release");
  for (const name of ["afk", "deploy"]) await prepareBare(bareRepoPath(product.slug, name), dirs[name]);
  const spec: HelmTargetSpec = { kind: "helm", repo: "deploy", script: "deploy/hub/install.sh hub", context: "colima", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" } };
  await db.putDeliveryTarget(product.id, "hub", spec);
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_RELEASE_TARGET", `${product.slug}/hub`);
  vi.stubEnv("NEXT_PUBLIC_AFK_VERSION", running.slice(0, 12));
  const build = await db.startReleaseBuild({ productId: product.id, sha: built, cellId: "cell-1" });
  await db.finishReleaseBuild(build.id, { state: "built" });
  const waiters: string[] = [];
  for (const [title, at] of [["Waits by a short commit", short.slice(0, 7)], ["Waits by a full commit", full]] as const) {
    const t = await db.createTodo(product.id, title, { creator: "agent" });
    await db.setTodoAwait(BY_PLATFORM, t.id, { kind: "delivery", target: "hub", repo: "afk", commit: at });
    waiters.push(t.ref);
  }
  // An open todo that waits on nothing: the look never reads it.
  await db.createTodo(product.id, "Waits on nothing", { creator: "agent" });
  /** The prepared delivery, as Prepare leaves it: evaluated at `deploy`. */
  const prepare = async () => {
    const d = await db.recordEvaluation({ productId: product.id, target: "hub", version: deploy, changes: [], changeText: "~ hub", pins: {}, sessionId: null, job: null });
    await db.prepareReleaseBuild(build.id, { deployCommit: deploy, deliveryId: d.id });
  };
  sandbox.bares = 0;
  return { product, waiters, built, prepare };
}

interface Look {
  release: ReleaseSummary | null;
  waits: string[] | null;
  forks: number;
  asks: number;
  listed: number;
}

/** One look at `/api/release`: its answer, the git it ran, the cell asks it made and how often it listed products. */
async function look(): Promise<Look> {
  const before = { forks: gitCalls().length + sandbox.bares, asks: sandbox.reports, listed: sandbox.listed };
  const body = (await (await GET()).json()) as { release: ReleaseSummary | null; waits: string[] | null };
  return { ...body, forks: gitCalls().length + sandbox.bares - before.forks, asks: sandbox.reports - before.asks, listed: sandbox.listed - before.listed };
}

beforeEach(() => {
  forgetKept();
  sandbox.bares = 0;
  sandbox.reports = 0;
  sandbox.listed = 0;
  writeFileSync(LOG, "");
  vi.stubEnv("AFK_GIT", STAND_IN);
});

afterEach(() => vi.unstubAllEnvs());

describe("a hub's look at its release (AFK-3924)", () => {
  it("with nothing prepared: lists products once, and a warm look forks nothing and asks no cell", async () => {
    const w = await aHub();
    const first = await look();
    expect(first.release?.phase).toBe("available");
    expect(first.release?.commits.map((c) => c.subject)).toEqual(["AFK-4 main's tip", "AFK-3 Waited on by a full commit", "AFK-2 Waited on by a short commit"]);
    expect(first.release?.hub?.waiting?.map((x) => x.ref).sort()).toEqual([...w.waiters].sort());
    expect(first.listed).toBe(1);
    // Nothing on the panel asks the cell since afk-integration's proof line went (AFK-5519).
    expect(first.asks).toBe(0);

    const again = await look();
    expect(again.release).toEqual(first.release);
    expect({ forks: again.forks, asks: again.asks, listed: again.listed }).toEqual({ forks: 0, asks: 0, listed: 1 });
    // The one bare copy brought up is Install now's evidence, read once for its range behind its keep (AFK-2109).
    expect(sandbox.bares).toBe(1);
  });

  it("with the prepared delivery evaluated: answers Install now's waits, lists products once, and a warm look forks nothing and asks no cell", async () => {
    const w = await aHub();
    await w.prepare();
    const first = await look();
    expect(first.release?.hub?.prepared?.state).toBe("evaluated");
    expect(first.release?.hub?.waiting?.map((x) => x.ref).sort()).toEqual([...w.waiters].sort());
    // The hub target is in no chain, so nothing holds Install now.
    expect(first.waits).toEqual([]);
    expect(first.listed).toBe(1);

    const again = await look();
    expect(again.release).toEqual(first.release);
    expect({ forks: again.forks, asks: again.asks, listed: again.listed }).toEqual({ forks: 0, asks: 0, listed: 1 });
    expect(sandbox.bares).toBe(1);
  });

  it("carries only what the chrome draws on /api/status, from the store alone", async () => {
    await aHub();
    const before = { forks: gitCalls().length, asks: sandbox.reports };
    const chrome = await hubReleaseChrome();
    expect(chrome).toMatchObject({ phase: "available" });
    expect(Object.keys(chrome!)).not.toContain("commits");
    expect(Object.keys(chrome!)).not.toContain("hub");
    expect({ forks: gitCalls().length - before.forks, asks: sandbox.reports - before.asks, bares: sandbox.bares }).toEqual({ forks: 0, asks: 0, bares: 0 });
  });

  it("sends the chrome's release to a tab that asks for it, and the whole summary to a tab of a release before (rule 2.5)", async () => {
    await aHub();
    const read = async (url: string) => {
      const before = { forks: gitCalls().length, asks: sandbox.reports };
      const body = (await (await status(new Request(url))).json()) as { release: Record<string, unknown> | null };
      return { release: body.release, forks: gitCalls().length - before.forks, asks: sandbox.reports - before.asks };
    };
    const lean = await read("http://hub.test/api/status?release=chrome");
    expect(lean.release).toMatchObject({ phase: "available" });
    expect(Object.keys(lean.release!)).not.toContain("commits");
    expect(Object.keys(lean.release!)).not.toContain("hub");
    expect({ forks: lean.forks, asks: lean.asks }).toEqual({ forks: 0, asks: 0 });
    // A tab of the release before reads the panel off status: its keys stay as main sends them.
    const whole = await read("http://hub.test/api/status");
    expect(whole.release).toMatchObject({ phase: "available", hub: { target: expect.any(String) } });
    expect((whole.release!.commits as unknown[]).length).toBe(3);
  });
});
