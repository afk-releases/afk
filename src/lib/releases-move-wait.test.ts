import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { HubReleaseView } from "./domain/chrome-status";
import type { HelmTargetSpec, ReleaseEvidence, TerraformTargetSpec } from "./domain/releases";

/**
 * A move sheet answers within a second (AFK-4290): it waits on no slow
 * reading longer than a look at Releases does, asks for each once, and
 * paints what it holds with what is still being read marked, on afk's
 * release row and on a chain row, with no reading yet and with one dropped.
 * While Releases' kept reading stands, a look takes its row from there and
 * calls nothing of Releases' world.
 */
const slow = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-releases-move-wait-"));
  // A stand-in reading slower than any wait: held until `open()`.
  let gate: Promise<void> | null = null;
  let release = () => {};
  return {
    judged: 0,
    evidence: null as ReleaseEvidence | null,
    view: null as HubReleaseView | null,
    running: "",
    hold() {
      gate = new Promise<void>((r) => (release = r));
    },
    open() {
      gate = null;
      release();
    },
    pass: () => gate ?? Promise.resolve(),
  };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));
vi.mock("./delivery/chain", async (orig) => {
  const real = await orig<typeof import("./delivery/chain")>();
  return {
    ...real,
    judgeChain: async (...args: Parameters<typeof real.judgeChain>) => {
      slow.judged++;
      await slow.pass();
      return real.judgeChain(...args);
    },
  };
});
vi.mock("./release-train", () => ({
  hubReleaseView: async () => slow.view,
  hubReleaseRow: async () => slow.view,
  installable: () => true,
  runningVersion: () => slow.running,
}));
vi.mock("./cells/coordinator", () => ({ cellsAtChart: async () => ({ cells: [], chart: null }) }));
vi.mock("./release-evidence", async (orig) => {
  const real = await orig<typeof import("./release-evidence")>();
  const { keep } = await import("./releases-kept");
  return {
    ...real,
    // Install now's evidence through the real keep, read by a stand-in as slow as the gate holds it.
    keptReleaseEvidence: (to: string | null, waitMs?: number) =>
      keep<ReleaseEvidence | null>({ key: `release:${to}`, ttlMs: 60_000, read: async () => (await slow.pass(), slow.evidence) }, waitMs),
  };
});

const db = { ...(await import("./store/bound/chains")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { confirmDelivery, evaluateDelivery } = await import("./delivery/deliver");
const { resetTfcStub } = await import("./delivery/tfc-stub");
const { keptReleases, moveNow, platformReleasesWorld, readMove } = await import("./releases-read");
const { forgetKept } = await import("./releases-kept");
const { forgetGitKept } = await import("./delivery/git-kept");
const { countStatements } = await import("./store/connection");
const { OPS_POLICY_TITLE } = await import("./domain/sessions");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const TF = (bucket: string) => `resource "aws_s3_bucket" "logs" {\n  bucket = "${bucket}"\n}\n`;
const DO = { sessionId: "sess-do", job: "do" };
const SCHEDULE = ["deliver: stg by do", "deliver: prd by do"];
const ops = {
  opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as unknown as import("./domain/documents").DocMeta,
  getDoc: async () => ({ content: `# Ops policy\n\n\`\`\`ops-schedule\n${SCHEDULE.join("\n")}\n\`\`\`\n` }),
};

function commit(cwd: string, file: string, text: string): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, ...AUTHOR, "commit", "-qm", `Change ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

/** A product whose repo `infra` goes stg then prd, prd naming verified and range; stg runs a commit prd doesn't, with no prd delivery asked. */
async function aChain() {
  const token = path.join(process.env.AFK_HOME!, "tfc-token");
  writeFileSync(token, "a-tfc-token-for-the-stub");
  const p = await db.createProduct(`wait ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  git((mkdirSync(repo.localPath, { recursive: true }), repo.localPath), "init", "-q", "-b", "main");
  const baseline = commit(repo.localPath, "aws/main.tf", TF("first"));
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "infra");
  await prepareBare(bare, repo.localPath);
  for (const name of ["stg", "prd"]) {
    const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${name}-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
    await db.putDeliveryTarget(product.id, name, spec);
  }
  await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "verified" }, { gate: "range" }] }] }, "infra", baseline);
  const policy = await db.createDoc({ productId: product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, (await ops.getDoc()).content);
  await db.setDocAccepted(policy.id, true);
  const v = commit(repo.localPath, "aws/main.tf", TF("second"));
  git(bare, "fetch", "-q", repo.localPath, "+main:main");
  const d = await evaluateDelivery(product, "stg", v, DO, ops);
  expect((await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "to stg" }, DO, undefined, { world: ops })).state).toBe("delivered");
  return { product, v };
}

/** afk on a hub: its hub target, and a built release the hub doesn't run yet. */
async function anAfk() {
  const p = await db.createProduct(`afk wait ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "afk");
  git((mkdirSync(repo.localPath, { recursive: true }), repo.localPath), "init", "-q", "-b", "main");
  const running = commit(repo.localPath, "a.txt", "running");
  const built = commit(repo.localPath, "a.txt", "built");
  const product = (await db.getProduct(p.id))!;
  await prepareBare(bareRepoPath(product.slug, "afk"), repo.localPath);
  const spec: HelmTargetSpec = { kind: "helm", repo: "afk", script: "deploy/hub/install.sh hub", context: "hub", credential: null, health: null };
  await db.putDeliveryTarget(product.id, "hub", spec);
  process.env.AFK_RELEASE_TARGET = `${product.slug}/hub`;
  slow.running = running;
  slow.view = { target: `${product.slug}/hub`, latest: null, built: { id: "b1", sha: built, createdAt: "2026-11-03T08:00:00.000Z", chart: null }, building: null, prepared: null, step: null, error: null };
  slow.evidence = { line: "1 commit since running: 1 verified at its Do", range: { label: "range review: none yet", met: false }, ok: false, commits: [{ sha: built, subject: "built", how: "do" as ReleaseEvidence["commits"][number]["how"] }], reviewing: false, askable: true };
  return { product, built };
}

/** One sheet look, timed. */
async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const t0 = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - t0 };
}

/** Looks until Releases' kept reading stands whole, with the gate open. */
async function settled(productId: string) {
  await vi.waitFor(
    async () => {
      const r = await keptReleases(productId, { waitMs: 5_000, coldWaitMs: 5_000 });
      expect(r && !r.groups.some((g) => g.rows.some((row) => row.moves.some((m) => m.refreshing)))).toBe(true);
    },
    { timeout: 20_000, interval: 50 },
  );
}

beforeAll(() => {
  process.env.AFK_HUB = "1";
  resetTfcStub();
});
afterEach(() => {
  slow.open();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
afterAll(() => {
  delete process.env.AFK_HUB;
  delete process.env.AFK_RELEASE_TARGET;
});

describe("A chain row's move sheet", () => {
  it("answers within a second, with Releases still being read where no reading stands, and the next look fills it in", async () => {
    const { product } = await aChain();
    forgetKept();
    slow.hold();
    // With no reading of Releases yet, as after a boot, the sheet says so rather than reading Releases whole a second time (AFK-5438).
    const cold = await timed(() => moveNow(product.id, "chain:infra", 1));
    expect(cold.ms).toBeLessThan(1_000);
    expect(cold.value).toEqual({ reading: true, productId: product.id, productName: product.name });

    slow.open();
    await settled(product.id);
    // The sheet's own gates are read from the first look that finds Releases, and a later look has them.
    let filled = (await readMove(product.id, "chain:infra", 1))!;
    await vi.waitFor(async () => {
      filled = (await readMove(product.id, "chain:infra", 1))!;
      expect(filled.refreshing).toBeUndefined();
    }, { timeout: 20_000, interval: 50 });
    expect(filled.gates.find((g) => g.key === "verified")).toBeDefined();
    expect(filled.gates.find((g) => g.key === "range")).toMatchObject({ mark: "not-yet" });
  });

  it("answers within a second once its judgement is dropped, showing the one it had as refreshing", async () => {
    const { product, v } = await aChain();
    await settled(product.id);
    slow.hold();
    // A verdict drops the judgement it read, and Releases with it.
    await db.recordVerdict({ productId: product.id, repo: "infra", sha: v, role: "tech_lead", verdict: "pass", note: "fine", sessionId: null });
    const dropped = await timed(() => readMove(product.id, "chain:infra", 1));
    expect(dropped.ms).toBeLessThan(1_000);
    expect(dropped.value!.refreshing?.readAt).toEqual(expect.any(String));
    expect(dropped.value!.gates.find((g) => g.key === "verified")).toBeDefined();
  });

  it("takes its row from Releases' kept reading while it stands: nothing of Releases' world called, no row judged", async () => {
    const { product, v } = await aChain();
    await settled(product.id);
    // Cold as after a boot: git's answers between full commits, which the judgement just kept for good (AFK-10005), are gone too.
    forgetGitKept();
    // What the move carries is a kept reading of its own (AFK-2331), asked waiting 0 ms: cold, the sheet marks it as being read.
    expect(await readMove(product.id, "chain:infra", 1)).toMatchObject({ refreshing: { readAt: null }, carries: null, carriesWhy: "the commits are still being read" });
    // In, it stands too.
    await vi.waitFor(async () => expect((await readMove(product.id, "chain:infra", 1))!.carries).not.toBeNull(), { timeout: 5_000, interval: 50 });
    const head = vi.spyOn(platformReleasesWorld, "head");
    const health = vi.spyOn(platformReleasesWorld, "health");
    const onSale = vi.spyOn(platformReleasesWorld, "onSale");
    const judged = slow.judged;
    const { value: m, statements } = await countStatements(async () => (await readMove(product.id, "chain:infra", 1))!, { warm: true });
    // Nine as it stands, against 85 to 94 for a look that worked Releases out again; the targets and chains once each at most.
    // They are every product's, kept for db.cached's window (AFK-2129), so a warm look sends none while settled()'s read stands.
    expect(statements.length).toBeLessThanOrEqual(12);
    expect(statements.filter((q) => /from\s+"?delivery_targets/i.test(q)).length).toBeLessThanOrEqual(1);
    expect(statements.filter((q) => /from\s+"?delivery_chains/i.test(q)).length).toBeLessThanOrEqual(1);
    expect(m).toMatchObject({ version: v, to: "prd" });
    expect(m.refreshing).toBeUndefined();
    for (const spy of [head, health, onSale]) expect(spy).not.toHaveBeenCalled();
    expect(slow.judged).toBe(judged);
  });
});

describe("afk's release row's move sheet", () => {
  it("answers within a second with Install now's evidence not read yet, its gates and commits marked as being read", async () => {
    const { product, built } = await anAfk();
    forgetKept();
    slow.hold();
    const cold = await timed(() => readMove(product.id, "afk", 0));
    expect(cold.ms).toBeLessThan(1_000);
    expect(cold.value).toMatchObject({ version: built, refreshing: { readAt: null }, carries: null, carriesWhy: "the commits are still being read" });

    slow.open();
    await settled(product.id);
    await vi.waitFor(async () => expect((await readMove(product.id, "afk", 0))!.carries).not.toBeNull(), { timeout: 5_000, interval: 50 });
    const filled = (await readMove(product.id, "afk", 0))!;
    expect(filled.refreshing).toBeUndefined();
    expect(filled.carries!.commits.map((c) => c.sha)).toEqual([built]);
    expect(filled.gates.find((g) => g.key === "range")).toMatchObject({ mark: "not-yet" });
  });

  it("answers within a second once the evidence is dropped, showing the one it had as refreshing, and calls nothing of the world", async () => {
    const { product, built } = await anAfk();
    await settled(product.id);
    await vi.waitFor(async () => expect((await readMove(product.id, "afk", 0))!.carries).not.toBeNull(), { timeout: 5_000, interval: 50 });
    // A minute on, Install now's evidence has expired; Releases' own reading still stands.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    slow.hold();
    const head = vi.spyOn(platformReleasesWorld, "head");
    const dropped = await timed(() => readMove(product.id, "afk", 0));
    expect(dropped.ms).toBeLessThan(1_000);
    expect(dropped.value!.refreshing?.readAt).toEqual(expect.any(String));
    expect(dropped.value!.carries!.commits.map((c) => c.sha)).toEqual([built]);
    // Its workshop cell is read from the mains Releases was read with.
    expect(head).not.toHaveBeenCalled();
  });
});
