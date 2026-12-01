import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerraformTargetSpec, VersionsPayload } from "./domain/releases";

/**
 * Releases by version, kept (AFK-6186): a look that finds a reading waits
 * `KEPT_WAIT_MS` at most for a fresh one and is answered the held one,
 * marked refreshing, while only a look that finds none waits longer; and a
 * reading stands through every write that changes nothing it shows, read
 * again only where what it took from the store moved.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-versions-kept-"));
  process.env.AFK_HOME = home;
  return { home, slowMs: 0, fails: false };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

// The read's deliveries, slowed when a test says, so a re-read takes as long as it says.
vi.mock("./store/bound/deliveries", async (actual) => {
  const real = await actual<typeof import("./store/bound/deliveries")>();
  return {
    ...real,
    versionDeliveriesOf: async (...args: Parameters<typeof real.versionDeliveriesOf>) => {
      if (sandbox.slowMs) await new Promise((r) => setTimeout(r, sandbox.slowMs));
      if (sandbox.fails) throw new Error("canceling statement due to statement timeout");
      return real.versionDeliveriesOf(...args);
    },
  };
});

const db = {
  ...(await import("./store/bound/deliveries")),
  ...(await import("./store/bound/landings")),
  ...(await import("./store/bound/products")),
  ...(await import("./store/bound/journeys")),
  ...(await import("./store/bound/release-builds")),
  ...(await import("./store/bound/todo-writes")),
};
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { forgetKept, keptReads, KEPT_FAILED_MS, KEPT_WAIT_MS } = await import("./releases-kept");
const { log } = await import("./log");
const { recordReads } = await import("./store/reads");
const { connection } = await import("./store/bound/connection");
const { keptVersions, readVersions, versionsNow, versionsStamps } = await import("./versions-read");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const token = path.join(sandbox.home, "tfc-token");
writeFileSync(token, "a-tfc-token-for-the-stub");
const BY_HUMAN = { creator: "human" as const };
const LONG = { waitMs: 20_000, coldWaitMs: 20_000 };

beforeEach(() => {
  forgetKept();
  sandbox.slowMs = 0;
});
afterEach(() => {
  delete process.env.AFK_HUB;
  delete process.env.AFK_RELEASE_TARGET;
});

async function aProduct() {
  const p = await db.createProduct(`versions ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "infra");
  const commit = async (file: string, message: string) => {
    mkdirSync(path.dirname(path.join(repo.localPath, file)), { recursive: true });
    writeFileSync(path.join(repo.localPath, file), `${message}\n`);
    git(repo.localPath, "add", file);
    git(repo.localPath, ...AUTHOR, "commit", "-qm", message);
    await prepareBare(bare, repo.localPath);
    return git(repo.localPath, "rev-parse", "HEAD");
  };
  /** A landing on the repo, landed at `sha`, or left queued where `sha` is null. */
  const landing = async (ref: string, sha: string | null) => {
    const l = await db.createLanding({ productId: p.id, repoName: "infra", sessionId: null, ref, branch: "b", headSha: sha ?? "0".repeat(40) });
    if (sha) await db.updateLanding(l.id, { state: "landed", landedSha: sha });
    return l;
  };
  for (const [name, rung] of [["stg", "staging"], ["prd", "production"]] as const) {
    const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${name}-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
    await db.putDeliveryTarget(product.id, name, { ...spec, place: { installation: "Acme's", rung, group: "infra" } });
  }
  const evaluate = (target: string, version: string) =>
    db.recordEvaluation({ productId: p.id, target, version, changes: [{ kind: "terraform", action: "update", address: "aws_s3_bucket.logs" }] as never, changeText: "", pins: {}, sessionId: null, job: "ops_manager", evidence: [] });
  const deliver = async (target: string, version: string) => {
    const d = await evaluate(target, version);
    const at = new Date().toISOString();
    await db.updateDelivery(d.id, { state: "delivered", what: `${version.slice(0, 7)} to ${target}`, judgement: "allowed", confirmedAt: at, finishedAt: at });
  };
  return { product, commit, landing, evaluate, deliver };
}

/** A product with two versions, the second carrying a todo whose criteria name a journey. */
async function aWorld() {
  const w = await aProduct();
  const first = await w.commit("aws/main.tf", "The first bucket");
  await w.deliver("stg", first);
  const journey = await db.addJourney({ productId: w.product.id, title: "A person ships a bucket", roles: ["user"], why: "Buckets hold logs." });
  const carried = await db.createTodo(w.product.id, "A second bucket", BY_HUMAN);
  await db.setTodoAcceptance(null, carried.id, `1. There are two buckets.\nJourney: ${journey.ref}`);
  const second = await w.commit("aws/main.tf", "A second bucket");
  await w.landing(carried.ref, second);
  await w.deliver("stg", second);
  return { ...w, first, second, journey, carried };
}

describe("Releases by version, kept", () => {
  it("answers that the versions couldn't be read where the first reading failed, reading nothing more until afk reads it again (AFK-8806)", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    const w = await aWorld();
    sandbox.fails = true;
    try {
      let t = Date.now();
      const failed = await versionsNow(w.product.id);
      expect(failed).toMatchObject({ unread: true, productId: w.product.id, productName: w.product.name, retryAt: expect.any(String) });
      expect(failed).not.toHaveProperty("reading");
      const retryAt = Date.parse((failed as { retryAt: string }).retryAt);
      expect(retryAt).toBeGreaterThanOrEqual(t + KEPT_FAILED_MS - 1_000);
      expect(retryAt).toBeLessThanOrEqual(Date.now() + KEPT_FAILED_MS);
      // A look inside that minute answers the same at once, and starts no read.
      t = Date.now();
      expect(await versionsNow(w.product.id)).toEqual(failed);
      expect(Date.now() - t).toBeLessThan(KEPT_WAIT_MS);
      expect(keptReads(`versions:${w.product.id}`)).toBe(0);
    } finally {
      sandbox.fails = false;
    }
  }, 30_000);

  it("answers a held reading within KEPT_WAIT_MS, marked refreshing, and waits for a cold one", async () => {
    const w = await aWorld();
    sandbox.slowMs = 2_000;
    let t = Date.now();
    const cold = (await versionsNow(w.product.id)) as VersionsPayload;
    expect(Date.now() - t).toBeGreaterThanOrEqual(1_900);
    expect(cold.refreshing).toBeUndefined();
    expect(cold.groups[0].versions).toHaveLength(2);

    // A delivery to a placed target moves what the read takes, so the next look finds it held while it reads again.
    await w.deliver("prd", w.first);
    t = Date.now();
    const held = (await versionsNow(w.product.id)) as VersionsPayload;
    expect(Date.now() - t).toBeLessThan(KEPT_WAIT_MS + 700);
    expect(held.refreshing).toBeTruthy();
  }, 30_000);

  it("has a cheap read for every table the list reads", async () => {
    const w = await aWorld();
    // A recorder notes every name a statement holds, a superset of its tables; a write bumps only a table's.
    const tables = new Set(
      ((await connection.db.prepare("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()").all()) as { table_name: string }[]).map((r) => r.table_name),
    );
    const tablesOf = async (fn: () => Promise<unknown>) => {
      const recorder = { reads: new Map(), live: false, until: Number.POSITIVE_INFINITY };
      await recordReads(recorder, fn as () => Promise<void>);
      return [...recorder.reads.values()].flatMap((names: Map<string, number>) => [...names.keys()]).filter((t) => tables.has(t));
    };
    const list = await tablesOf(() => readVersions(w.product.id));
    expect(list).toEqual(expect.arrayContaining(["deliveries", "landings", "delivery_targets"]));
    expect(list.filter((t) => !(t in versionsStamps(w.product.id)))).toEqual([]);
  });

  it("stands through writes that change nothing it shows, and reads again where they do", async () => {
    const w = await aWorld();
    const other = await aProduct();
    const otherSha = await other.commit("aws/main.tf", "Another product's bucket");
    const listKey = `versions:${w.product.id}`;
    const look = async () => {
      await keptVersions(w.product.id, LONG);
      return [keptReads(listKey)];
    };
    expect(await look()).toEqual([1]);

    const standing: [string, () => Promise<unknown>][] = [
      ["a landing on another product", () => other.landing("OTHER-1", otherSha)],
      ["a delivery on another product", () => other.deliver("stg", otherSha)],
      ["a build on another product", () => db.startReleaseBuild({ productId: other.product.id, sha: otherSha, cellId: "cell-1" })],
      ["a landing that lands nothing", () => w.landing("QUEUED-1", null)],
      ["a todo no version carries", () => db.createTodo(w.product.id, "Not carried", BY_HUMAN)],
      ["a journey no version carries", () => db.addJourney({ productId: w.product.id, title: "Unnamed", roles: ["user"], why: "None names it." })],
      [
        "an evidence write on the product's evaluated delivery",
        async () => {
          const d = await w.evaluate("prd", w.second);
          await look();
          await db.setEvaluatedEvidence(d.id, [{ key: "soak", label: "soaked 1h", met: false, overridable: true }]);
        },
      ],
    ];
    let reads = await look();
    for (const [what, write] of standing) {
      await write();
      // The evaluated delivery is a delivery to a placed target: it reads again once, before its evidence is written.
      if (what.startsWith("an evidence")) reads = [keptReads(listKey)];
      expect([what, await look()]).toEqual([what, reads]);
    }

    const moving: [string, () => Promise<unknown>][] = [
      ["a landing on its repo", () => w.landing("LANDED-1", w.first)],
      ["a delivery to its placed target", () => w.deliver("prd", w.second)],
    ];
    for (const [what, write] of moving) {
      const before = await look();
      await write();
      const after = await look();
      expect([what, after[0] > before[0]]).toEqual([what, true]);
    }
  }, 30_000);

  it("reads again for a build of its train, on a hub", async () => {
    const w = await aWorld();
    process.env.AFK_HUB = "1";
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/prd`;
    const key = `versions:${w.product.id}`;
    await keptVersions(w.product.id, LONG);
    const before = keptReads(key);
    await db.startReleaseBuild({ productId: w.product.id, sha: w.second, cellId: "cell-1" });
    await keptVersions(w.product.id, LONG);
    expect(keptReads(key)).toBe(before + 1);
  });
});
