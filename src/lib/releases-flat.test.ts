import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type DocMeta } from "./domain/documents";
import { type TerraformTargetSpec } from "./domain/releases";

/**
 * Releases' read in a few statements however many targets and steps a
 * product has (AFK-10890): every target's deliveries read once, and every
 * judgement the read runs answered from what the read holds, each answer as
 * the store's own call would give it.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-releases-flat-"));
  process.env.AFK_HOME = home;
  return { home };
});

// Off, `keep` reads straight through inside a count; on, a count reads what a cold kept look reads on the board (AFK-11946).
const kept = vi.hoisted(() => ({ on: false }));
vi.mock("./store/connection", async (actual) => {
  const real = await actual<typeof import("./store/connection")>();
  return { ...real, inCountedCall: () => !kept.on && real.inCountedCall() };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = {
  ...(await import("./store/bound/chains")),
  ...(await import("./store/bound/deliveries")),
  ...(await import("./store/bound/foreign-commits")),
  ...(await import("./store/bound/landings")),
  ...(await import("./store/bound/products")),
  ...(await import("./store/bound/range-cover")),
  ...(await import("./store/bound/range-reviews")),
};
const { connection } = await import("./store/bound/connection");
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { readReleases, releasesNow } = await import("./releases-read");
const { forgetKept } = await import("./releases-kept");
const { judgeChain, judgementReads } = await import("./delivery/chain");
const { readChainReads } = await import("./delivery/chain-reads");
const { countStatements } = await import("./store/connection");
const { recordReads } = await import("./store/reads");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const token = path.join(sandbox.home, "tfc-token");
writeFileSync(token, "a-tfc-token-for-the-stub");
const AT = new Date("2026-11-27T12:00:00.000Z");
const GATES = [{ gate: "verified" as const }, { gate: "range" as const }];

const ops = {
  opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as unknown as DocMeta,
  getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: s0 by do\n```\n" }),
};

function world() {
  return {
    health: async () => null,
    onSale: async () => null,
    head: async (cwd: string) => {
      try {
        return git(cwd, "rev-parse", "HEAD");
      } catch {
        return null;
      }
    },
  };
}

/**
 * A product whose repo `infra` has a baseline and three commits on main,
 * the first two landed through afk, the second given a verdict, and the
 * third a commit afk didn't land; and `chains` chains of three Terraform
 * steps each, every step gated by `verified` and `range`. Each chain's
 * first step delivered the first commit, its second the baseline, and its
 * third nothing, so each of its three steps has a move to judge.
 */
async function aProduct(chains: number) {
  const p = await db.createProduct(`flat ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(path.join(repo.localPath, "aws"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const commit = (n: number) => {
    writeFileSync(path.join(repo.localPath, "aws/main.tf"), `resource "a" "b${n}" {}\n`);
    git(repo.localPath, "add", ".");
    git(repo.localPath, ...AUTHOR, "commit", "-qm", `Change ${n}`);
    return git(repo.localPath, "rev-parse", "HEAD");
  };
  const [baseline, c1, c2, c3] = [0, 1, 2, 3].map(commit);
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "infra");
  await prepareBare(bare, repo.localPath);
  for (const [i, sha] of [c1, c2].entries()) {
    const l = await db.createLanding({ productId: p.id, repoName: "infra", sessionId: null, ref: `AFK-${i + 1}`, branch: `b${i}`, headSha: sha });
    await db.updateLanding(l.id, { state: "landed", landedSha: sha });
  }
  await db.recordVerdict({ productId: p.id, repo: "infra", sha: c2, role: "tech_lead", verdict: "pass", note: "read", sessionId: null, fixedBy: null, replacedNote: null });
  await db.recordForeignCommits(p.id, "infra", [{ sha: c3, author: "someone <s@afk.invalid>", committedAt: AT.toISOString(), subject: "Change 3" }]);
  const delivered = async (target: string, version: string, hoursAgo: number) => {
    const d = await db.recordEvaluation({ productId: p.id, target, version, changes: [], changeText: "", pins: {}, sessionId: null, job: "do", evidence: [] });
    const at = new Date(AT.getTime() - hoursAgo * 3_600_000).toISOString();
    await db.updateDelivery(d.id, { state: "delivered", what: target, judgement: "seeded", confirmedAt: at, finishedAt: at });
    return d;
  };
  for (let c = 0; c < chains; c++) {
    const names = [0, 1, 2].map((s) => `c${c}s${s}`);
    for (const name of names) {
      const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${name}-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
      await db.putDeliveryTarget(p.id, name, spec);
    }
    await db.putDeliveryChain(p.id, `chain${c}`, { artefact: `artefact ${c}`, steps: names.map((target) => ({ target, gates: GATES })) }, "infra", baseline);
    await delivered(names[0], c1, 48);
    await delivered(names[1], baseline, 40);
  }
  return { product: (await db.getProduct(p.id))!, repo: repo.localPath, bare, baseline, c1, c2, c3, delivered };
}

/** Each version a step can be judged at: what the step before holds (main, for a first step), and each delivery to it since its last. */
function movesOf(chains: { spec: { steps: { target: string }[] } }[], deliveries: Map<string, { last: { version: string } | null; since: { version: string }[] }>, main: string) {
  return chains.flatMap(({ spec }) =>
    spec.steps.flatMap((step, i) => {
      const before = i > 0 ? (deliveries.get(spec.steps[i - 1].target)?.last?.version ?? null) : main;
      const versions = new Set([before, ...(deliveries.get(step.target)?.since ?? []).map((d) => d.version)].filter((v): v is string => !!v));
      return [...versions].map((version) => ({ name: step.target, version }));
    }),
  );
}

const count = async (productId: string) => {
  forgetKept();
  return (await countStatements(() => readReleases(productId, { world: world(), ops, at: AT }))).count;
};

beforeEach(() => {
  forgetKept();
  kept.on = false;
});

describe("Releases' read", () => {
  it("reads as many statements for six chains of three steps as for two (AFK-10890)", async () => {
    const two = await aProduct(2);
    const six = await aProduct(6);
    const [a, b] = [await count(two.product.id), await count(six.product.id)];
    // Six moves and eighteen, each with its range's landings, verdicts, reviews and overrides to read.
    expect(b).toBe(a);
    expect(a).toBeLessThan(20);
  });

  it("reads every target's deliveries as lastDelivered and listDeliveries since it do", async () => {
    const f = await aProduct(1);
    // A delivery under way since the last, a second delivery of one version, and a target delivered to but never delivered.
    await db.recordEvaluation({ productId: f.product.id, target: "c0s0", version: f.c3, changes: [], changeText: "", pins: {}, sessionId: null, job: "do", evidence: [] });
    await f.delivered("c0s1", f.baseline, 30);
    await db.recordEvaluation({ productId: f.product.id, target: "c0s2", version: f.c2, changes: [], changeText: "", pins: {}, sessionId: null, job: "do", evidence: [] });
    const all = await db.releasesDeliveries(f.product.id);
    for (const t of ["c0s0", "c0s1", "c0s2"]) {
      const last = await db.lastDelivered(f.product.id, t);
      const lastAt = last ? (last.finishedAt ?? last.createdAt) : null;
      const since = await db.listDeliveries(f.product.id, { target: t, ...(lastAt ? { since: lastAt } : {}), limit: null });
      expect(all.get(t)?.last ?? null).toEqual(last);
      expect(all.get(t)?.since ?? []).toEqual(since);
    }
    expect(all.get("c0s2")!.since).toHaveLength(1);
  });

  it("reads a cold kept look in one statement more for each row, however many steps its chains have (AFK-11946)", async () => {
    const two = await aProduct(2);
    const six = await aProduct(6);
    kept.on = true;
    const cold = async (productId: string) => {
      forgetKept();
      return (await countStatements(() => releasesNow(productId))).count;
    };
    const [a, b] = [await cold(two.product.id), await cold(six.product.id)];
    // Each row's own deliveries stamp (AFK-11903) is all that grows: every judgement is stamped through the read's chain reads.
    expect(b - a).toBeLessThanOrEqual(4);
    expect(a).toBeLessThan(40);
  });
});

/** The tables a judgement's stamp reads, which its keep watches. */
const TABLES = ["delivery_chains", "deliveries", "delivery_overrides", "range_reviews", "landings", "foreign_commits", "commit_verdicts", "check_runs"];

describe("A judgement through the read's chain reads", () => {
  it("judges each move as the store's reads do, past each bound the batch reads by (AFK-10890)", async () => {
    const f = await aProduct(2);
    const id = f.product.id;
    // ranOn's newest of several: c0s0 delivered c1 twice, the later one newer.
    await f.delivered("c0s0", f.c1, 20);
    // An override on one move's range line.
    await db.recordDeliveryOverride({ productId: id, target: "c0s0", version: f.c3, gate: "range", reason: "read by hand", by: null });
    // Past the reviews' window: chain0's one covering review to main is older than fifty lapsed ones.
    const covering = await db.createRangeReview({ productId: id, chain: "chain0", target: "c0s0", ranges: [{ repo: "infra", from: f.c1, to: f.c3, unverified: [], commits: 1 }], askedBy: null });
    await connection.db.prepare("UPDATE range_reviews SET created_at = ? WHERE id = ?").run(new Date(AT.getTime() - 100 * 60_000).toISOString(), covering.id);
    for (let i = 0; i < 50; i++) {
      const r = await db.createRangeReview({ productId: id, chain: "chain0", target: "c0s0", ranges: [{ repo: "infra", from: f.c2, to: f.c3, unverified: [], commits: 1 }], askedBy: null });
      await db.endRangeReview(r.id, "lapsed", [], null);
      await connection.db.prepare("UPDATE range_reviews SET created_at = ? WHERE id = ?").run(new Date(AT.getTime() - (99 - i) * 60_000).toISOString(), r.id);
    }
    // chain1's covering review stands within the window.
    await db.createRangeReview({ productId: id, chain: "chain1", target: "c1s0", ranges: [{ repo: "infra", from: f.c1, to: f.c3, unverified: [], commits: 1 }], askedBy: null });
    // A version off main, under way on c1s0: its range reaches past the widest the batch reads, so the store answers it.
    git(f.repo, "checkout", "-q", "-b", "side", f.c2);
    writeFileSync(path.join(f.repo, "aws/side.tf"), "side\n");
    git(f.repo, "add", ".");
    git(f.repo, ...AUTHOR, "commit", "-qm", "Side");
    const side = git(f.repo, "rev-parse", "HEAD");
    git(f.repo, "checkout", "-q", "main");
    git(f.bare, "fetch", "-q", f.repo, "+side:side");
    await db.recordEvaluation({ productId: id, target: "c1s0", version: side, changes: [], changeText: "", pins: {}, sessionId: null, job: "do", evidence: [] });
    // c1s1's newest delivered by when it was asked for is not its newest by when it finished, which its last is.
    await f.delivered("c1s1", f.c1, 1);
    await f.delivered("c1s1", f.baseline, 5);

    const chains = await db.listDeliveryChains(id);
    const targets = await db.listDeliveryTargets(id);
    const deliveries = await db.releasesDeliveries(id);
    expect((await db.listDeliveries(id, { target: "c1s1", state: "delivered", limit: 1 }))[0].version).toBe(f.baseline);
    expect(deliveries.get("c1s1")!.last!.version).toBe(f.c1);
    let open = true;
    const held = { product: f.product, chains, deliveries: async () => deliveries, heads: async () => ({ infra: f.c3 }), open: () => open };
    const reads = readChainReads(held);
    const stamps: { label: string; input: Parameters<typeof judgementReads>[0]; j: NonNullable<Awaited<ReturnType<typeof judgeChain>>>; stamp: string }[] = [];
    let judged = 0;
    for (const { name, version } of movesOf(chains, deliveries, f.c3)) {
      const target = targets.find((t) => t.name === name)!;
      const input = { product: f.product, target, version, prior: deliveries.get(name)?.last ?? null, schedule: null, git: f.bare, at: AT };
      const label = `${name} at ${version.slice(0, 7)}`;
      const store = await judgeChain(input);
      const batched = await judgeChain({ ...input, reads });
      expect(batched, label).toEqual(store);
      // Its stamp through the read's chain reads, as a cold kept judgement's first `still` reads it (AFK-11946), watching the tables the store's would.
      const watched = async (read: () => Promise<string>) => {
        const recorder = { reads: new Map(), live: false, until: Number.POSITIVE_INFINITY };
        const stamp = await recordReads(recorder, read);
        const names = new Set([...recorder.reads.values()].flatMap((n) => [...n.keys()]));
        return { stamp, tables: TABLES.filter((t) => names.has(t)) };
      };
      const [through, own] = [await watched(() => judgementReads(input, batched!, reads)), await watched(() => judgementReads(input, store!))];
      expect(through.stamp, label).toBe(own.stamp);
      // Every table the store's own stamp reads, so a write there asks it again; the shared reads may add a few, which only ask it more often.
      expect(through.tables, label).toEqual(expect.arrayContaining(own.tables));
      const stamp = through.stamp;
      stamps.push({ label, input, j: batched!, stamp });
      judged++;
    }
    expect(judged).toBeGreaterThanOrEqual(7);
    // Once the read has answered, a recheck reads the store, and reads each stamp as it was first read.
    open = false;
    for (const { label, input, j, stamp } of stamps) expect(await judgementReads(input, j, reads), label).toBe(stamp);
    // The fixture is past each bound: chain0's covering review sits outside the window either read takes, and the override lands.
    const window = await db.rangeReviewsTo(id, "infra", f.c3, "chain0");
    expect(window).toHaveLength(50);
    expect(window.some((r) => r.id === covering.id)).toBe(false);
    expect(await reads.rangeReviewsTo(id, "infra", f.c3, "chain0")).toEqual(window);
    expect(await reads.ranOn(id, "c0s0", f.c1)).toEqual(await db.listDeliveries(id, { target: "c0s0", state: "delivered", version: f.c1, limit: 1 }));
    const j0 = await judgeChain({ product: f.product, target: targets.find((t) => t.name === "c0s0")!, version: f.c3, prior: deliveries.get("c0s0")!.last, schedule: null, git: f.bare, at: AT, reads });
    expect(j0!.evidence.find((e) => e.key === "range")?.override?.reason).toBe("read by hand");
  });
});
