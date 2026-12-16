// First, so every module's own `promisify(execFile)` is of the counted one.
import { BY_PLATFORM } from "./domain/todos";
import { countOutside } from "./outside-count";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliveryChainSpec } from "./domain/delivery-chains";
import type { DocMeta } from "./domain/documents";
import type { ReleasesPayload, TerraformTargetSpec } from "./domain/releases";

/**
 * Releases read once per product and shared (AFK-2270): two landed todos'
 * journeys and Releases itself read one kept reading, which is worked out
 * again only once something it read moves (a delivery, a landing, a
 * verdict, a press), and a look whose readings stand forks no git, through
 * the platform's own journey and Releases worlds.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-releases-shared-"));
  process.env.AFK_HOME = home;
  return { home };
});

/**
 * How often a row's read asks for its deliveries: what a press reads again of
 * a row (AFK-6102). A row asks once for every target's deliveries since its
 * last delivered one (`pathRow`, AFK-8983, AFK-10890), which the store reads
 * once for every row of one read.
 */
const asked = vi.hoisted(() => new Map<string, number>());
vi.mock("./store/bound/deliveries", async (original) => {
  const real = await original<typeof import("./store/bound/deliveries")>();
  return {
    ...real,
    releasesDeliveries: (productId: string) => {
      asked.set("rows", (asked.get("rows") ?? 0) + 1);
      return real.releasesDeliveries(productId);
    },
  };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/chains")), ...(await import("./store/bound/deferred-questions")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/products")), ...(await import("./store/bound/todo-writes")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { confirmDelivery, evaluateDelivery } = await import("./delivery/deliver");
const { resetTfcStub } = await import("./delivery/tfc-stub");
const { keptReleases, readMove, readReleases, releasesNow, stepTag } = await import("./releases-read");
const { forgetGitKept } = await import("./delivery/git-kept");
const { forgetKept, keptSettled, keptKeys, keptReads, keptReadsOf, keptWatches, refreshKept } = await import("./releases-kept");
const { recordReads } = await import("./store/reads");
const { connection } = await import("./store/bound/connection");
const { platformJourneyWorld, readJourneyReleased } = await import("./todo-journey");
const { OPS_POLICY_TITLE } = await import("./domain/sessions");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const TF = (bucket: string) => `resource "aws_s3_bucket" "logs" {\n  bucket = "${bucket}"\n}\n`;
const DO = { sessionId: "sess-do", job: "do" };
const SCHEDULE = ["deliver: stg by do", "deliver: prd by do"];

const token = path.join(sandbox.home, "tfc-token");
writeFileSync(token, "a-tfc-token-for-the-stub");

const opsOf = (schedule: string[]) => ({
  opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as unknown as DocMeta,
  getDoc: async () => ({ content: `# Ops policy\n\n\`\`\`ops-schedule\n${schedule.join("\n")}\n\`\`\`\n` }),
});

/**
 * A product whose repo `infra` is released by a chain, stg then prd, prd
 * naming verified and range (or `prdGates`); main carries a second commit,
 * delivered to stg, which two todos landed.
 */
async function landedTwice(opts: { prdGates?: DeliveryChainSpec["steps"][number]["gates"]; schedule?: string[] } = {}) {
  const ops = opsOf(opts.schedule ?? SCHEDULE);
  const p = await db.createProduct(`shared ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(path.join(repo.localPath, "aws"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  let n = 0;
  const commit = (text: string) => {
    writeFileSync(path.join(repo.localPath, "aws", "main.tf"), text);
    git(repo.localPath, "add", ".");
    git(repo.localPath, ...AUTHOR, "commit", "-qm", `Change ${++n}`);
    return git(repo.localPath, "rev-parse", "HEAD");
  };
  const baseline = commit(TF("first"));
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "infra");
  await prepareBare(bare, repo.localPath);
  for (const name of ["stg", "prd"]) {
    const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${name}-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
    await db.putDeliveryTarget(product.id, name, spec);
  }
  await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: opts.prdGates ?? [{ gate: "verified" }, { gate: "range" }] }] }, "infra", baseline);
  await db.setProductRole(product.id, "tech_lead", true);
  const policy = await db.createDoc({ productId: product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, (await ops.getDoc()).content);
  await db.setDocAccepted(policy.id, true);
  /** Main gains a commit, as a landing brings it, and afk's remote fetches it. */
  const land = (bucket: string) => {
    const sha = commit(TF(bucket));
    git(bare, "fetch", "-q", repo.localPath, "+main:main");
    return sha;
  };
  const deliver = async (target: string, version: string) => {
    const d = await evaluateDelivery(product, target, version, DO, ops);
    expect((await confirmDelivery(product, d.id, { changeSet: d.changeText, what: `to ${target}` }, DO, undefined, { world: ops })).state).toBe("delivered");
  };
  const v = land("second");
  await deliver("stg", v);
  const todos = [];
  for (const title of ["The second bucket", "Its name"]) {
    const todo = await db.createTodo(product.id, title, { creator: "human" });
    const landing = await db.createLanding({ productId: product.id, repoName: "infra", sessionId: null, ref: todo.ref, branch: "b", headSha: v });
    await db.updateLanding(landing.id, { state: "landed", landedSha: v });
    todos.push((await db.getTodo(todo.id))!);
  }
  return { product, v, land, deliver, todos, key: `releases:${product.id}` };
}

/** The store's own tables, so a watch is read without the words its statements carry. */
const storeTables = async () =>
  new Set(((await connection.db.prepare("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()").all()) as { table_name: string }[]).map((r) => r.table_name));

const refreshing = (r: ReleasesPayload | null) => !r || r.groups.some((g) => g.rows.some((row) => row.moves.some((m) => m.refreshing)));

/** Looks until the reading stands whole: no move on it still being judged. */
async function settled(productId: string): Promise<ReleasesPayload> {
  let r: ReleasesPayload | null = null;
  await vi.waitFor(
    async () => {
      r = await keptReleases(productId, { waitMs: 5_000, coldWaitMs: 5_000 });
      expect(refreshing(r)).toBe(false);
    },
    { timeout: 20_000, interval: 50 },
  );
  return r!;
}

/** One look at a todo's Released step, and the processes it forked. */
async function look(todo: Awaited<ReturnType<typeof landedTwice>>["todos"][number]) {
  const { value, spawned } = await countOutside(() => readJourneyReleased(todo));
  return { released: value, spawned };
}

beforeEach(() => {
  resetTfcStub();
  forgetKept();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Releases, read once per product and shared (AFK-2270)", () => {
  it("is worked out once for two landed todos' journeys and Releases, while nothing it read moves", async () => {
    const { product, todos, key } = await landedTwice();
    const other = await db.createProduct(`other ${Math.random().toString(36).slice(2)}`);
    const elsewhere = await db.createTodo(other.id, "Elsewhere", { creator: "human" });
    await settled(product.id);
    const reads = keptReads(key);
    const [a, b] = await Promise.all(todos.map(look));
    expect(a.released?.map((t) => t.name)).toEqual(["infrastructure"]);
    expect(a.released?.[0].places.map((p) => [p.label, p.reached])).toEqual([
      ["Workshop", true],
      ["stg", true],
      ["prd", false],
    ]);
    expect(b.released).toEqual(a.released);
    await releasesNow(product.id);
    // A write that names a table it read but not what it holds: another product's question.
    await db.deferQuestion({ productId: other.id, todoId: elsewhere.id, sessionId: "s", question: "Elsewhere?", options: [{ label: "Yes" }, { label: "No" }] });
    await db.createDoc({ productId: other.id }, "Elsewhere's notes", "Nothing of this product's.");
    await Promise.all(todos.map(look));
    expect(keptReads(key)).toBe(reads);
    // A delivery card on this product is what it holds: read again, peach on the move it holds.
    await db.deferQuestion({
      productId: product.id,
      todoId: todos[0].id,
      sessionId: DO.sessionId,
      question: "Deliver to prd?",
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: product.name, target: "prd", version: todos[0].ref, changeSet: "", what: "to prd" } },
    });
    await settled(product.id);
    expect(keptReads(key)).toBe(reads + 1);
  });

  it("forks no git on a look whose readings stand, through the journey's world and Releases'", async () => {
    const { product, todos } = await landedTwice();
    await settled(product.id);
    // Each todo's first look asks git whether each place carries its commit, and keeps the answers.
    for (const t of todos) await look(t);
    for (const t of todos) {
      const again = await look(t);
      expect(again.released).not.toBeNull();
      expect(again.spawned).toEqual([]);
    }
    const { spawned } = await countOutside(() => releasesNow(product.id));
    expect(spawned).toEqual([]);
  });

  it("asks git nothing on a move sheet's second look at who waits on the move (AFK-2012, rule 2.14)", async () => {
    const { product, v, todos } = await landedTwice();
    // A commit before the move's, so whether the move carries it is an ancestry git answers.
    const before = git(product.repos[0].localPath, "rev-parse", `${v}~1`);
    await db.setTodoAwait(BY_PLATFORM, todos[0].id, { kind: "delivery", target: "prd", repo: "infra", commit: before });
    await settled(product.id);
    const first = await countOutside(() => readMove(product.id, "chain:infra", 1));
    expect(first.value?.waiting.map((w) => w.ref)).toEqual([todos[0].ref]);
    // The sheet asks for the range with no wait, so the first look only starts its git behind it; under load that
    // read was still in flight at the count below, which read 0 (AFK-14276). Every later look meets it landed.
    await keptSettled();
    const again = await countOutside(() => readMove(product.id, "chain:infra", 1));
    expect(again.value?.waiting.map((w) => w.ref)).toEqual([todos[0].ref]);
    // Who waits adds nothing: the same forks as a look with nobody waiting (what it carries, read apart).
    await db.setTodoAwait(BY_PLATFORM, todos[0].id, null);
    await countOutside(() => readMove(product.id, "chain:infra", 1));
    const alone = await countOutside(() => readMove(product.id, "chain:infra", 1));
    expect(alone.value?.waiting).toEqual([]);
    // What it carries is kept by its commits (AFK-2331): a second look forks nothing, and reads the range no more.
    expect(alone.spawned).toEqual([]);
    expect(again.spawned).toEqual([]);
    expect(keptReadsOf(`range:${product.id}:`)).toBe(1);
  });

  it("is worked out again after a delivery, and after a landing moves main", async () => {
    const { product, todos, land, deliver, key } = await landedTwice();
    await settled(product.id);
    const before = keptReads(key);
    const w = land("third");
    // Main moved: the next look reads Releases again, and the workshop runs the new commit.
    const landed = await settled(product.id);
    expect(keptReads(key)).toBe(before + 1);
    expect(landed.groups[0].rows[0].cells[0].version).toBe(w);
    await deliver("stg", w);
    const delivered = await settled(product.id);
    expect(keptReads(key)).toBeGreaterThan(before + 1);
    expect(delivered.groups[0].rows[0].cells[1].version).toBe(w);
    // Still the newest commit the todos landed, so they read as far as before.
    expect((await look(todos[0])).released?.[0].places.map((p) => p.reached)).toEqual([true, true, false]);
  });

  it("is made of the judgements it holds: a verdict drops it, and a press reads it afresh before answering", async () => {
    const { product, v, key } = await landedTwice();
    const verified = (r: ReleasesPayload) => r.groups[0].rows[0].moves[1].gates.find((g) => g.key === "verified")?.label;
    expect(verified(await settled(product.id))).toBe("verified: 1 left for the range review");
    await db.recordVerdict({ productId: product.id, repo: "infra", sha: v, role: "tech_lead", verdict: "pass", note: "fine", sessionId: null });
    // The press: Override drops its version's readings on the target and waits for them, and Releases' with them.
    await refreshKept(stepTag(product.id, "prd", v));
    const reads = keptReads(key);
    const next = (await keptReleases(product.id, { waitMs: 1 }))!;
    expect(refreshing(next)).toBe(false);
    expect(verified(next)).toBe("verified: 1 by the roles");
    expect(keptReads(key)).toBe(reads);
  });

  it("answers null until a first reading is in, and the journey paints without it", async () => {
    const { product, todos } = await landedTwice();
    expect(await keptReleases(product.id, { waitMs: 0 })).toBeNull();
    // Cold as after a boot, once that read has ended: git's answers between full commits, kept for good (AFK-10005), are gone too.
    await keptSettled();
    forgetKept();
    forgetGitKept();
    const cold = { ...platformJourneyWorld, releases: (id: string) => keptReleases(id, { waitMs: 0 }) };
    expect(await readJourneyReleased(todos[0], cold)).toBeNull();
    await settled(product.id);
    expect(await readJourneyReleased(todos[0], cold)).not.toBeNull();
  });

  it("stands past a quiet minute while nothing it read moves, and is read again for a landing, a delivery and an Override (AFK-3027)", async () => {
    const { product, todos, land, deliver, key } = await landedTwice();
    // Only the clock is faked: a look's wait still races a real timer.
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    await settled(product.id);
    await look(todos[0]);
    const reads = keptReads(key);
    const judged = keptReadsOf(`judgement:${product.id}:`);
    for (const later of [61_000, 91_000]) {
      vi.setSystemTime(t0 + later);
      const again = await look(todos[0]);
      expect(again.released?.[0].places.map((p) => p.reached)).toEqual([true, true, false]);
      expect(again.spawned).toEqual([]);
      const own = await countOutside(() => keptReleases(product.id, { waitMs: 0 }));
      expect(refreshing(own.value)).toBe(false);
      expect(own.spawned).toEqual([]);
      expect(keptReads(key)).toBe(reads);
      expect(keptReadsOf(`judgement:${product.id}:`)).toBe(judged);
    }
    // A landing moves main: Releases is read again, and the workshop runs the new commit.
    const w = land("third");
    expect((await settled(product.id)).groups[0].rows[0].cells[0].version).toBe(w);
    expect(keptReads(key)).toBe(reads + 1);
    // A delivery.
    const landed = keptReads(key);
    await deliver("stg", w);
    expect((await settled(product.id)).groups[0].rows[0].cells[1].version).toBe(w);
    expect(keptReads(key)).toBeGreaterThan(landed);
    // An Override's press reads its version's judgement on the target and Releases afresh before it answers.
    const delivered = keptReads(key);
    const before = keptReadsOf(`judgement:${product.id}:prd:`);
    await refreshKept(stepTag(product.id, "prd", w));
    expect(keptReadsOf(`judgement:${product.id}:prd:`)).toBeGreaterThan(before);
    expect(keptReads(key)).toBe(delivered + 1);
    // Fifteen minutes past that press, with nothing moved, it is read once more: a backstop for a git read that failed quietly.
    vi.setSystemTime(t0 + 92_000 + 15 * 60_000);
    await settled(product.id);
    expect(keptReads(key)).toBe(delivered + 2);
  });

  it("shows a soak met at its end, though a minute hasn't passed since the last look (AFK-3027)", async () => {
    const { product, key } = await landedTwice({ prdGates: [{ gate: "soak" }, { gate: "verified" }, { gate: "range" }], schedule: [...SCHEDULE, "soak: 1h"] });
    const passed = (await db.listDeliveries(product.id, { target: "stg", limit: 1 }))[0];
    const at = Date.parse(passed.finishedAt!);
    const soak = (r: ReleasesPayload) => r.groups[0].rows[0].moves[1].gates.find((g) => g.key === "soak");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at + 60 * 60_000 - 30_000);
    expect(soak(await settled(product.id))).toMatchObject({ mark: "under-way" });
    const reads = keptReads(key);
    // 35 s on, past the soak's end: the judgement stood only until then.
    vi.setSystemTime(at + 60 * 60_000 + 5_000);
    expect(soak(await settled(product.id))).toMatchObject({ mark: "met", label: "soak: 1h of 1h" });
    expect(keptReads(key)).toBe(reads + 1);
  });
});

describe("Releases stands through writes that change nothing it shows (AFK-3378)", () => {
  /** The store's tables, by name: a recorder notes every name a statement holds, a superset of them. */
  /** The tables Releases' own read names, recorded around it with every reading it holds standing. */
  async function ownTables(productId: string): Promise<string[]> {
    const tables = await storeTables();
    const recorder = { reads: new Map(), live: false, until: Number.POSITIVE_INFINITY };
    await recordReads(recorder, () => readReleases(productId, { release: false }));
    return [...new Set([...recorder.reads.values()].flatMap((names: Map<string, number>) => [...names.keys()]))].filter((t) => tables.has(t)).sort();
  }

  it("keeps a judgement's tables out of the watch Releases keeps, though the judgement was read inside its read", async () => {
    const { product, key } = await landedTwice();
    // Read cold, so each judgement is read inside Releases' read.
    await settled(product.id);
    const tables = await storeTables();
    const own = await ownTables(product.id);
    const watch = keptWatches(key).read.filter((t) => tables.has(t));
    expect(watch).toEqual(own);
    const judgements = keptKeys(`judgement:${product.id}:`);
    expect(judgements.length).toBeGreaterThan(0);
    for (const k of judgements) {
      // The judgement watches its own tables, by its `still`, and none that Releases' read doesn't name joins Releases' watch.
      const still = keptWatches(k).still.filter((t) => tables.has(t));
      expect(still).toEqual(expect.arrayContaining(["landings", "commit_verdicts", "range_reviews"]));
      expect(still.filter((t) => !own.includes(t) && watch.includes(t))).toEqual([]);
    }
  });

  it("stands past 61 s through a write to each table it watches that leaves what it shows alone, and reads again where it moves", async () => {
    const { product, todos, land, deliver, key } = await landedTwice();
    const other = await landedTwice();
    vi.useFakeTimers({ toFake: ["Date"] });
    let at = Date.now();
    await settled(product.id);
    await look(todos[0]);
    const own = await ownTables(product.id);
    const otherSha = other.land("other's third");
    const quiet: Record<string, () => Promise<unknown>> = {
      products: () => db.updateProduct(other.product.id, { ask: "Another product's ask" }),
      product_repos: () => db.createProductRepo(other.product.id, "extra"),
      product_roles: () => db.setProductRole(other.product.id, "ux_manager", true),
      delivery_targets: () => db.putDeliveryTarget(other.product.id, "extra", { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `extra-${other.product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null }),
      delivery_chains: () => db.putDeliveryChain(other.product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "verified" }] }] }, "infra", otherSha),
      deliveries: () => other.deliver("stg", otherSha),
      deferred_questions: () => db.deferQuestion({ productId: other.product.id, todoId: other.todos[0].id, sessionId: "s", question: "Elsewhere?", options: [{ label: "Yes" }, { label: "No" }] }),
      documents: () => db.createDoc({ productId: other.product.id }, "Elsewhere's notes", "Nothing of this product's."),
      // A verdict another product's delivery asked for (AFK-9443).
      delivery_verdicts: async () =>
        (await import("./store/bound/delivery-verdicts")).askDeliveryVerdict({ productId: other.product.id, target: "stg", version: otherSha, deliveryId: "elsewhere", judge: "security_lead", digest: "elsewhere", lines: ["x"], askerJob: "afk_promotion", askerSessionId: null }),
    };
    // A table Releases' read names joins this list with a write that leaves it standing, or it fails here.
    expect(own.filter((t) => !(t in quiet))).toEqual([]);
    // And the tables a judgement it holds watches, which its `still` answers for: a landing and a verdict elsewhere.
    const judgements: Record<string, () => Promise<unknown>> = {
      landings: async () => {
        const todo = await db.createTodo(other.product.id, "Elsewhere's landing", { creator: "human" });
        const l = await db.createLanding({ productId: other.product.id, repoName: "infra", sessionId: null, ref: todo.ref, branch: "b", headSha: otherSha });
        await db.updateLanding(l.id, { state: "running" });
      },
      commit_verdicts: () => db.recordVerdict({ productId: other.product.id, repo: "infra", sha: otherSha, role: "tech_lead", verdict: "pass", note: "fine", sessionId: null }),
    };
    const reads = keptReads(key);
    const judged = keptReadsOf(`judgement:${product.id}:`);
    for (const [table, write] of Object.entries({ ...quiet, ...judgements })) {
      await write();
      at += 61_000;
      vi.setSystemTime(at);
      const step = await look(todos[0]);
      const page = await countOutside(() => keptReleases(product.id, { waitMs: 5_000 }));
      expect([table, step.released?.[0].places.map((p) => p.reached), step.spawned, page.spawned, refreshing(page.value)]).toEqual([table, [true, true, false], [], [], false]);
      expect([table, keptReads(key), keptReadsOf(`judgement:${product.id}:`)]).toEqual([table, reads, judged]);
    }

    // What it shows moving reads it again: a change to its chain, a delivery to one of its targets, main moving.
    const moving: [string, () => Promise<unknown>][] = [
      [
        "a change to its chain",
        async () => {
          const chain = (await db.getDeliveryChain(product.id, "infra"))!;
          await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "verified" }] }] }, "infra", chain.baseline);
        },
      ],
      ["main moving in its row's repo", async () => land("fourth")],
      ["a delivery to one of its targets", async () => deliver("stg", land("fifth"))],
    ];
    for (const [what, write] of moving) {
      const before = keptReads(key);
      await write();
      await settled(product.id);
      expect([what, keptReads(key) > before]).toEqual([what, true]);
    }
  }, 60_000);
});

describe("An Override's press reads again only what it can change (AFK-6102)", () => {
  /**
   * Two chains from one repo, each with its version waiting at its last
   * step: infra's stg then prd, and edge's qa then live. prd has judged an
   * earlier version too, before main moved on and stg took the next.
   */
  async function twoWaiting() {
    const board = await landedTwice({ schedule: [...SCHEDULE, "deliver: qa by do", "deliver: live by do"] });
    const { product, v, land, deliver } = board;
    for (const name of ["qa", "live"]) {
      const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${name}-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
      await db.putDeliveryTarget(product.id, name, spec);
    }
    await db.putDeliveryChain(product.id, "edge", { artefact: "edge", steps: [{ target: "qa", gates: [] }, { target: "live", gates: [{ gate: "verified" }, { gate: "range" }] }] }, "infra", v);
    await deliver("qa", v);
    await settled(product.id);
    const next = land("third");
    await deliver("stg", next);
    await settled(product.id);
    return { ...board, earlier: v, next };
  }

  const rowOf = (r: ReleasesPayload, chain: string) => r.groups.flatMap((g) => g.rows).find((row) => row.chain === chain)!;
  const range = (r: ReleasesPayload, chain: string) => rowOf(r, chain).moves.at(-1)!.gates.find((g) => g.key === "range");

  it("reads the pressed version's judgement, the row that holds it and Releases, and neither the other target's judgement nor its row, nor an earlier version's judgement", async () => {
    const { product, key, earlier, next } = await twoWaiting();
    const before = await settled(product.id);
    expect(rowOf(before, "infra").moves[1].version).toBe(next);
    expect(rowOf(before, "edge").moves[1].version).toBe(earlier);
    expect(range(before, "infra")?.mark).toBe("not-yet");
    const judgement = (target: string, version: string) => keptKeys(`judgement:${product.id}:${target}:${version}:`);
    const [pressed, older, other] = [judgement("prd", next), judgement("prd", earlier), judgement("live", earlier)];
    expect([pressed.length, older.length, other.length]).toEqual([1, 1, 1]);
    const rows = (chain: string) => keptReadsOf(`release-path:${product.id}:chain:${chain}:`);
    const reads = () => ({ pressed: keptReads(pressed[0]), older: keptReads(older[0]), other: keptReads(other[0]), infra: rows("infra"), edge: rows("edge"), releases: keptReads(key) });
    const was = reads();
    asked.clear();

    // The press, as the override route makes it: the override written, then its version's readings on its target read again.
    await db.recordDeliveryOverride({ productId: product.id, target: "prd", version: next, gate: "range", reason: "a hotfix", by: { id: "p1", name: "Pat" } });
    await refreshKept(stepTag(product.id, "prd", next));

    // Main reads every row of Releases again, edge's with it; here only the row that takes prd asks for its deliveries.
    expect(Object.fromEntries(asked)).toEqual({ rows: 1 });
    expect(reads()).toEqual({ ...was, pressed: was.pressed + 1, infra: was.infra + 1, releases: was.releases + 1 });
    // The page that pressed sees its own override at once, read no further.
    const after = (await keptReleases(product.id, { waitMs: 1 }))!;
    expect(refreshing(after)).toBe(false);
    expect(range(after, "infra")?.mark).toBe("met");
    expect(range(after, "edge")).toEqual(range(before, "edge"));
    expect(keptReads(key)).toBe(was.releases + 1);
  });

  it("reads again only a row's current reading, however often main moved or a card came since the version was judged", async () => {
    const { product, todos, land, next } = await twoWaiting();
    for (const commit of ["fourth", "fifth"]) {
      land(commit);
      await settled(product.id);
    }
    await db.deferQuestion({
      productId: product.id,
      todoId: todos[0].id,
      sessionId: DO.sessionId,
      question: "Deliver to prd?",
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: product.name, target: "prd", version: next, changeSet: "", what: "to prd" } },
    });
    await settled(product.id);
    // Each move of main and the card gave each row a new key, and each replaced the one before it.
    const rows = (chain: string) => keptReadsOf(`release-path:${product.id}:chain:${chain}:`);
    expect([keptKeys(`release-path:${product.id}:chain:infra:`).length, keptKeys(`release-path:${product.id}:chain:edge:`).length]).toEqual([1, 1]);
    const was = { infra: rows("infra"), edge: rows("edge") };
    asked.clear();

    await db.recordDeliveryOverride({ productId: product.id, target: "prd", version: next, gate: "range", reason: "a hotfix", by: { id: "p1", name: "Pat" } });
    await refreshKept(stepTag(product.id, "prd", next));

    expect(Object.fromEntries(asked)).toEqual({ rows: 1 });
    expect({ infra: rows("infra"), edge: rows("edge") }).toEqual({ infra: was.infra + 1, edge: was.edge });
  });

  it("reads again a row whose target takes a delivery card, and no other", async () => {
    const { product, key, todos, next } = await twoWaiting();
    const rows = (chain: string) => keptReadsOf(`release-path:${product.id}:chain:${chain}:`);
    const was = { infra: rows("infra"), edge: rows("edge"), releases: keptReads(key) };
    await db.deferQuestion({
      productId: product.id,
      todoId: todos[0].id,
      sessionId: DO.sessionId,
      question: "Deliver to prd?",
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: product.name, target: "prd", version: next, changeSet: "", what: "to prd" } },
    });
    const r = await settled(product.id);
    expect(rowOf(r, "infra").moves[1].gates.find((g) => g.key === "card")?.mark).toBe("you");
    expect({ infra: rows("infra"), edge: rows("edge"), releases: keptReads(key) }).toEqual({ infra: was.infra + 1, edge: was.edge, releases: was.releases + 1 });
  });

  it("keeps a row's watch to the tables a cheap read answers for", async () => {
    const { product } = await twoWaiting();
    const keys = keptKeys(`release-path:${product.id}:`);
    expect(keys.length).toBeGreaterThanOrEqual(2);
    const tables = await storeTables();
    for (const k of keys) expect([k, keptWatches(k).read.filter((t) => tables.has(t))]).toEqual([k, ["deliveries"]]);
  });
});
