import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * Rounds on a chain's staging place (AFK-5510) on real git and a scratch
 * store: the clock asks each attempt of the candidate's rounds, the cell's
 * pod runs the journey against the place's URL with no copy, and
 * `journeys-replayed` on the step after staging reads the rounds. The cell
 * stands in, handing back what each attempt came to.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-staging-rounds-"));
  process.env.AFK_HOME = home;
  return {
    home,
    hub: true,
    pods: [] as { run: string | null; memoryBytes: number; sha: string }[],
    // What each attempt's pod comes back with, first to last; null is a result that never came back.
    results: [] as unknown[],
    copies: 0,
    // What each pod prints, where a test sets it (AFK-6080).
    output: "pod output",
    // The Q2 target the product's register signs, in ms; null signs none (AFK-4637).
    q2: null as number | null,
    // A terminal's run as a cell reads it where it ran, where a test sets it: null is one that never came back (AFK-6081).
    read: undefined as unknown,
  };
});

// The subject's git (a clone and its removal for each attempt, prepareBare's mirror) and the worlds' own start
// from small processes of the file's own (AFK-6046, AFK-7735), since a fork of a worker holding PGlite costs
// several times one from a bare node: about 670 of them a run (AFK-14730). The worlds' commits are written in
// process (git-objects-testing.ts).
vi.mock("node:child_process", async (actual) => (await import("../exec-relay-testing")).execFileStandIn(await actual()));
vi.mock("../hub", () => ({ onHub: () => sandbox.hub }));
vi.mock("../quality-targets", async (orig) => ({
  ...(await orig<typeof import("../quality-targets")>()),
  readQualityTargets: async () => (sandbox.q2 === null ? { ok: false, why: "no register" } : { ok: true, targets: { Q2: sandbox.q2 } }),
}));
vi.mock("../environments/copies", () => ({
  copyDir: () => sandbox.home,
  startCopy: async () => {
    sandbox.copies++;
    throw new Error("a round starts no copy");
  },
  endCopy: async () => true,
}));
vi.mock("../check-place", async (orig) => ({
  ...(await orig<typeof import("../check-place")>()),
  checkShell: async () => ({}),
  placeFor: () => ({
    record: async (ctx: { sha: string }, _file: unknown, check: { run: string | null; memoryBytes: number }) => {
      sandbox.pods.push({ run: check.run, memoryBytes: check.memoryBytes, sha: ctx.sha });
      const result = sandbox.results.length ? sandbox.results.shift() : { kind: "no-pages" };
      return { state: result ? "passed" : "error", output: sandbox.output, result, ...(sandbox.read !== undefined ? { read: sandbox.read } : {}) };
    },
  }),
}));

const db = {
  ...(await import("../store/bound/deliveries")),
  ...(await import("../store/bound/chains")),
  ...(await import("../store/bound/journey-replays")),
  ...(await import("../store/bound/journeys")),
  ...(await import("../store/bound/journey-runs")),
  ...(await import("../store/bound/products")),
};
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { commitFiles, initRepo } = await import("../git-objects-testing");
const { replaysSettled, podStagingRun, roomWaitsIn, UNREACHED_EXIT } = await import("../journey-replay");
const { stagingFixLine } = await import("../journey-fixes");
const { createTodo } = await import("../store/bound/todo-writes");
const { BY_HUMAN, BY_PLATFORM } = await import("../domain/todos");
const { tickStagingStep, candidateOf } = await import("./staging-rounds");
const { stagingSteps } = await import("./staging");
const { journeyGatesEvidence } = await import("./journeys-gates");
const { ROUND_GAP_MS, LOST_RETRY_MS } = await import("./rounds");
const { evidenceGates } = await import("../releases-gates");
/** The gate's line as Releases shows it. */
const shown = async (gate: () => Promise<Parameters<typeof evidenceGates>[0][number]>) => evidenceGates([await gate()])[0];

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const CHECKS = "image: node:24\nchecks:\n  e2e:\n    run: pnpm e2e\n    report: test-results/e2e.json\n    timeout: 15m\n    memory: 5g\n";
const FILE = (ref: string) =>
  `base_url: E2E_BASE_URL\njourneys:\n  ${ref}:\n    test:\n      file: e2e/pay.spec.ts\n      name: a guest pays\n    fast: e2e\n    slow: sh e2e/pay.sh\n    surfaces:\n      - kind: browser\n        name: Desk\n`;
const URL_ = "https://stg.example.test";
const helm = { kind: "helm", repo: "app", script: "deploy/install.sh", context: "c", credential: null, health: null };

/** A product whose one complete journey's chain runs stg (on staging, at `url`) then prd, naming journeys-replayed, with the head delivered to stg. */
async function world(url: string | null = URL_, files: { journeys: (ref: string) => string; checks: string } = { journeys: FILE, checks: CHECKS }) {
  const p = await db.createProduct(`rounds ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  initRepo(repo.localPath);
  await db.setProductRole(p.id, "ops_manager", true);
  const product = (await db.getProduct(p.id))!;
  const pays = await db.addJourney({ productId: product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
  const head = commitFiles(repo.localPath, { ".afk/journeys.yaml": files.journeys(pays.ref), ".afk/checks.yaml": files.checks }, "Declare the journey");
  const bare = bareRepoPath(product.slug, "app");
  await prepareBare(bare, repo.localPath);
  await db.completeJourneys(product.id, [pays.ref]);
  await db.putDeliveryTarget(product.id, "stg", { ...helm, place: { installation: "Acme's staging", rung: "staging", group: "acme", url } } as never);
  await db.putDeliveryTarget(product.id, "prd", { ...helm, place: { installation: "Acme's live", rung: "production", group: "acme" } } as never);
  await db.putDeliveryChain(product.id, "app", { artefact: "app", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "journeys-replayed" }] }] }, "app", head);
  const deliver = async (target: string, version = head) => {
    const d = await db.recordEvaluation({ productId: product.id, target, version, changes: [], changeText: "~ a change", pins: {}, sessionId: null, job: "ops_manager", evidence: [] });
    return (await db.updateDelivery(d.id, { state: "delivered", finishedAt: new Date().toISOString() }))!;
  };
  await deliver("stg");
  const step = async () => stagingSteps(await db.listDeliveryChains(product.id), await db.listDeliveryTargets(product.id))[0];
  const told: string[] = [];
  const tell = (async (_productId: string, how: { key: string }, say: (s: string | null) => Promise<{ message: string } | null>, settled: (r: unknown) => Promise<void>) => {
    const said = await say(null);
    told.push(`${how.key}: ${said?.message ?? ""}`);
    await settled({ woke: "s1" });
    return { woke: "s1" };
  }) as never;
  /** One tick at `now`, then the attempt it asked run to its end. */
  const tick = async (now = Date.now()) => {
    const r = await tickStagingStep(product, await step(), now, tell);
    await replaysSettled();
    return r;
  };
  const rows = () => db.roundRows("stg", [pays.id], [head]);
  const gate = async () => {
    const prd = (await db.getDeliveryTarget(product.id, "prd"))!;
    return (await journeyGatesEvidence({ product, target: prd, repo: "app", git: bare, version: head }, { accepted: false, replayed: true }))[0];
  };
  return { product, pays, head, deliver, tick, rows, gate, told, repoPath: repo.localPath };
}

/** A time past the newest end the rows hold, by `ms`. */
const after = async (rows: () => Promise<{ endedAt: string | null }[]>, ms: number) => Math.max(...(await rows()).map((r) => Date.parse(r.endedAt ?? "0"))) + ms;

describe("rounds on a staging place (AFK-5510)", () => {
  it("replays the candidate against the place's URL in its cell, with no copy, and production's gate reads the round", async () => {
    const w = await world();
    const pods = sandbox.pods.length;
    expect(await w.gate()).toMatchObject({ met: false, label: `journeys replayed: no round yet on stg against ${w.head.slice(0, 7)}` });
    expect(await shown(w.gate)).toMatchObject({ label: "journeys replayed: no round yet on stg", mark: "not-yet" });
    expect(await w.tick()).toMatchObject({ did: "asked", round: 1, ref: w.pays.ref });
    const pod = sandbox.pods[pods];
    expect(pod.run).toContain(`url='${URL_}'`);
    expect(pod.run).toContain(`export E2E_BASE_URL="$url"`);
    expect(pod.run).toContain("sh e2e/pay.sh --reporter=list,blob");
    expect(pod.run).not.toContain("41730");
    expect(pod.memoryBytes).toBe(5 * 1024 ** 3);
    expect(sandbox.copies).toBe(0);
    expect(await w.rows()).toMatchObject([{ target: "stg", round: 1, attempt: 1, sha: w.head, place: "Acme's staging", state: "passed", lost: false }]);
    expect(await w.gate()).toMatchObject({ met: true, label: `journeys replayed: round 1 on stg passed against ${w.head.slice(0, 7)}: the complete journey` });
  });

  it("replays a journey marked replay: copy on a copy at the candidate's commit, never the place, and the round judges it (AFK-10901)", async () => {
    const onCopy = (ref: string) => FILE(ref).replace("base_url: E2E_BASE_URL\n", 'base_url: E2E_BASE_URL\ncopy:\n  run: sh e2e/serve.sh "$PORT"\n  health: /api/version\n  memory: 8g\n') + "    replay: copy\n";
    const w = await world(URL_, { journeys: onCopy, checks: CHECKS });
    const pods = sandbox.pods.length;
    expect(await w.tick()).toMatchObject({ did: "asked", round: 1, ref: w.pays.ref });
    const pod = sandbox.pods[pods];
    expect(pod.sha).toBe(w.head);
    expect(pod.run).toContain('( sh e2e/serve.sh "$PORT" ) > "$log" 2>&1 &');
    expect(pod.run).toContain("41730");
    expect(pod.run).not.toContain(URL_);
    expect(pod.memoryBytes).toBe(8 * 1024 ** 3);
    expect(await w.rows()).toMatchObject([{ target: "stg", round: 1, attempt: 1, sha: w.head, place: `a copy pinned to ${w.head.slice(0, 7)}`, state: "passed", lost: false }]);
    expect(await w.gate()).toMatchObject({ met: true, label: `journeys replayed: round 1 on stg passed against ${w.head.slice(0, 7)}: the complete journey` });
  });

  it("refuses the candidate on a second failure of a journey marked replay: copy, as any other journey's (AFK-10901)", async () => {
    const onCopy = (ref: string) => FILE(ref).replace("base_url: E2E_BASE_URL\n", 'base_url: E2E_BASE_URL\ncopy:\n  run: sh e2e/serve.sh "$PORT"\n') + "    replay: copy\n";
    const w = await world(URL_, { journeys: onCopy, checks: CHECKS });
    const failed = { kind: "failed", failedStep: "2. Pays", error: "expect(locator).toBeVisible() failed", steps: [] };
    sandbox.results.push(failed, failed);
    await w.tick();
    expect(await w.tick()).toMatchObject({ did: "asked", round: 1 });
    expect((await w.rows()).map((r) => [r.attempt, r.state, r.lost, r.place])).toEqual([
      [1, "failed", false, `a copy pinned to ${w.head.slice(0, 7)}`],
      [2, "failed", false, `a copy pinned to ${w.head.slice(0, 7)}`],
    ]);
    expect(await w.gate()).toMatchObject({ met: false, untilReevaluated: true });
    expect(await w.tick(Date.now() + 10 * ROUND_GAP_MS)).toMatchObject({ did: "stopped" });
  });

  it("tells the ops manager a held round of a journey marked replay: copy as lost on its copy, never at the place (AFK-10901)", async () => {
    const onCopy = (ref: string) => FILE(ref).replace("base_url: E2E_BASE_URL\n", 'base_url: E2E_BASE_URL\ncopy:\n  run: sh e2e/serve.sh "$PORT"\n') + "    replay: copy\n";
    const w = await world(URL_, { journeys: onCopy, checks: CHECKS });
    sandbox.results.push(null, null, null);
    await w.tick();
    await w.tick(await after(w.rows, LOST_RETRY_MS));
    await w.tick(await after(w.rows, LOST_RETRY_MS));
    await w.tick();
    expect(w.told).toEqual([expect.stringContaining(`journey ${w.pays.ref} couldn't run on a copy pinned to ${w.head.slice(0, 7)}: it is marked replay: copy, so round 1 on its staging step stg`)]);
    expect(w.told[0]).toContain("whether the copy's pod found room");
    expect(w.told[0]).not.toMatch(new RegExp(`${URL_.replace(/[.]/g, "\\.")}|door|gateway`));
  });

  it("holds a round whose journeys passed with a step over Q2's target, and the next round reads afresh (AFK-4637)", async () => {
    const w = await world();
    sandbox.q2 = 2000;
    try {
      sandbox.results.push({ kind: "no-pages", timed: [{ title: "Opens the bill", ms: 800 }, { title: "Pays", ms: 3400 }] });
      await w.tick();
      expect(await w.rows()).toMatchObject([{ round: 1, state: "passed", targetMs: 2000, steps: [{ title: "Opens the bill", ms: 800 }, { title: "Pays", ms: 3400 }] }]);
      const gate = await w.gate();
      expect(gate.met).toBe(false);
      expect(gate.label).toBe(`journeys replayed: round 1 on stg held against ${w.head.slice(0, 7)}: ${w.pays.ref}'s step 2. Pays took 3.4 s on stg against ${w.head.slice(0, 7)}, over the 2 s Q2 target`);
      expect(gate.untilReevaluated).toBeUndefined();
      expect(await shown(w.gate)).toMatchObject({ label: `journeys replayed: ${w.pays.ref} step 2 took 3.4 s, over 2 s` });
      sandbox.results.push({ kind: "no-pages", timed: [{ title: "Opens the bill", ms: 700 }, { title: "Pays", ms: 1200 }] });
      await w.tick(await after(w.rows, ROUND_GAP_MS));
      expect((await w.gate()).label).toMatch(/^journeys replayed: round 2 on stg passed/);
    } finally {
      sandbox.q2 = null;
    }
  });

  it("asks no round's attempt while a soak's load run or restart on the candidate runs, and the next round once it has ended (AFK-5515)", async () => {
    const w = await world();
    const { createDoc, setDocAccepted } = await import("../store/bound/docs");
    const { claimSoakEvent, endSoakEvent } = await import("../store/bound/soak-events");
    const { OPS_POLICY_TITLE } = await import("../domain/sessions");
    await w.tick();
    // A restart claimed after round 1, still running: it holds round 2 past the round gap.
    const restart = (await claimSoakEvent({ productId: w.product.id, target: "stg", version: w.head, kind: "restart", round: 1 }))!;
    const policy = await createDoc({ productId: w.product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, "```ops-schedule\nsoak: stg 2h, restarts 1 with restart-stg\n```\n");
    await setDocAccepted(policy.id, true);
    const later = await after(w.rows, ROUND_GAP_MS);
    expect(await w.tick(later)).toMatchObject({ did: "soaking" });
    expect((await w.rows()).length).toBe(1);
    await endSoakEvent(restart.id, { state: "passed", note: "stg answered" });
    // No load file, and the one restart is carried: round 2 runs.
    expect(await w.tick(later)).toMatchObject({ did: "asked", round: 2 });
  });

  it("starts the next round only once the gap after the last has passed, and stays met while it runs", async () => {
    const w = await world();
    await w.tick();
    expect(await w.tick()).toMatchObject({ did: "nothing" });
    expect((await w.rows()).length).toBe(1);
    expect(await w.tick(await after(w.rows, ROUND_GAP_MS))).toMatchObject({ did: "asked", round: 2 });
    expect((await w.rows()).map((r) => r.round)).toEqual([1, 2]);
    expect((await w.gate()).label).toMatch(/^journeys replayed: round 2 on stg passed/);
  });

  it("runs a failed journey once more, and a second failure refuses the candidate, keeps one fix todo and stops its rounds", async () => {
    const w = await world();
    const failed = { kind: "failed", failedStep: "2. Pays", error: "expect(locator).toBeVisible() failed", steps: [] };
    sandbox.results.push(failed, failed);
    await w.tick();
    expect(await w.tick()).toMatchObject({ did: "asked", round: 1 });
    expect((await w.rows()).map((r) => [r.attempt, r.state, r.lost])).toEqual([
      [1, "failed", false],
      [2, "failed", false],
    ]);
    const gate = await w.gate();
    expect(gate).toMatchObject({ met: false, untilReevaluated: true });
    expect(gate.label).toBe(`journeys replayed: ${w.pays.ref} failed twice in round 1 on stg at step 2. Pays: expect(locator).toBeVisible() failed\n[afk] the pod said no memory peak`.split("\n")[0]);
    const fixes = async () => (await db.searchTodos(w.product.id, w.pays.ref, 50)).filter((t) => t.body.includes(stagingFixLine("stg")));
    expect((await fixes()).length).toBe(1);
    expect(await shown(w.gate)).toMatchObject({ label: `journeys replayed: ${w.pays.ref} failed twice on stg`, mark: "not-yet" });
    const [fix] = await fixes();
    expect(fix.title).toBe("Fix “A guest pays” failing its round on stg");
    // Kept as the attempt failed, and the tick after reads the same round as kept (AFK-7101).
    expect(fix.body.match(/round 1 on stg refused/g)).toHaveLength(1);
    // Refused: no more rounds, however long it waits.
    expect(await w.tick(Date.now() + 10 * ROUND_GAP_MS)).toMatchObject({ did: "stopped" });
    expect((await fixes())[0].body).toBe(fix.body);
  });

  it("names on the refusal's line an open todo naming the journey that landed between what production runs and the candidate (AFK-7101)", async () => {
    const w = await world();
    await w.deliver("prd");
    const onIt = await createTodo(w.product.id, "Pays by card", BY_HUMAN);
    await db.setTodoAcceptance(BY_PLATFORM, onIt.id, `1. A guest pays by card.\nJourney: ${w.pays.ref}`);
    const elsewhere = await createTodo(w.product.id, "Unrelated", BY_HUMAN);
    const local = w.repoPath;
    writeFileSync(path.join(local, "card.txt"), "card\n");
    git(local, "add", ".");
    git(local, ...AUTHOR, "commit", "-qm", `Pay by card\n\nAfk-Todo: ${onIt.ref}`);
    writeFileSync(path.join(local, "other.txt"), "other\n");
    git(local, "add", ".");
    git(local, ...AUTHOR, "commit", "-qm", `Something else\n\nAfk-Todo: ${elsewhere.ref}`);
    await prepareBare(bareRepoPath(w.product.slug, "app"), local);
    const candidate = git(bareRepoPath(w.product.slug, "app"), "rev-parse", "main");
    await w.deliver("stg", candidate);
    const failed = { kind: "failed", failedStep: "2. Pays", error: "it failed", steps: [] };
    sandbox.results.push(failed, failed);
    await w.tick();
    await w.tick();
    await w.tick();
    const [fix] = (await db.searchTodos(w.product.id, w.pays.ref, 50)).filter((t) => t.body.includes(stagingFixLine("stg")));
    expect(fix.body).toContain(`refused \`${candidate.slice(0, 12)}\``);
    expect(fix.body).toMatch(new RegExp(`Already on it: ${onIt.ref}\\.$`));
  });

  it("runs a lost attempt again after its wait, refusing nothing; a third lost holds the round, tells the ops manager once, and the next round tries afresh", async () => {
    const w = await world();
    sandbox.results.push(null, null, null);
    await w.tick();
    expect(await w.rows()).toMatchObject([{ attempt: 1, state: "failed", lost: true }]);
    expect((await w.gate()).met).toBe(false);
    expect((await w.gate()).untilReevaluated).toBeUndefined();
    // Not before its wait.
    expect(await w.tick()).toMatchObject({ did: "nothing" });
    await w.tick(await after(w.rows, LOST_RETRY_MS));
    await w.tick(await after(w.rows, LOST_RETRY_MS));
    expect((await w.rows()).map((r) => r.lost)).toEqual([true, true, true]);
    const gate = await w.gate();
    expect(gate.met).toBe(false);
    expect(gate.label).toMatch(/^journeys replayed: round 1 on stg couldn't run against [0-9a-f]{7}: .* was lost 3 times/);
    expect(evidenceGates([gate])[0]).toMatchObject({ label: "journeys replayed: round 1 couldn't run on stg" });
    expect((await db.searchTodos(w.product.id, w.pays.ref, 50)).filter((t) => t.body.includes(stagingFixLine("stg")))).toEqual([]);
    // Told on the next tick, once.
    await w.tick();
    await w.tick();
    expect(w.told.length).toBe(1);
    expect(w.told[0]).toMatch(/couldn't run on its staging place stg/);
    expect((await w.rows())[2].toldAt).not.toBeNull();
    // The next round, after the gap, passes and the gate with it.
    expect(await w.tick(await after(w.rows, ROUND_GAP_MS))).toMatchObject({ did: "asked", round: 2 });
    expect((await w.gate()).label).toMatch(/^journeys replayed: round 2 on stg passed/);
  });

  describe("a step that failed while the test's sessions waited for room on the place (AFK-8193)", () => {
    const ROOM = (ref: string) => FILE(ref).replace("journeys:\n", "room_waits: /api/sessions/room-waits\njourneys:\n");
    const waited = (waits: { session: string; since: string }[]) => `pod output\n[afk] the staging place's room waits during the test: ${JSON.stringify({ waits })}`;
    const failed = { kind: "failed", failedStep: "2. Pays", error: "expect(locator).toBeVisible() failed", steps: [] };
    const fixes = async (w: Awaited<ReturnType<typeof world>>) => (await db.searchTodos(w.product.id, w.pays.ref, 50)).filter((t) => t.body.includes(stagingFixLine("stg")));

    it("ends each such attempt lost, naming the wait; a third holds the round, refuses nothing and files nothing, and the ops manager's words name the room wait", async () => {
      const w = await world(URL_, { journeys: ROOM, checks: CHECKS });
      const pods = sandbox.pods.length;
      sandbox.output = waited([{ session: "s-1", since: "2026-11-18T07:51:02.000Z" }]);
      try {
        sandbox.results.push(failed, failed, failed);
        await w.tick();
        // The pod asks the place the path the file declares, once its test failed.
        expect(sandbox.pods[pods].run).toContain(`'/api/sessions/room-waits'"?since=$began&until=$ended"`);
        await w.tick(await after(w.rows, LOST_RETRY_MS));
        await w.tick(await after(w.rows, LOST_RETRY_MS));
      } finally {
        sandbox.output = "pod output";
      }
      const rows = await w.rows();
      expect(rows.map((r) => [r.attempt, r.state, r.lost])).toEqual([
        [1, "failed", true],
        [2, "failed", true],
        [3, "failed", true],
      ]);
      expect(rows[0].error!.split("\n").slice(0, 3)).toEqual([
        `it failed at step 2. Pays while ${URL_} had no room in its cell for what the test started there`,
        "the waits: session s-1 waiting since 2026-11-18 07:51 UTC",
        "expect(locator).toBeVisible() failed",
      ]);
      const gate = await w.gate();
      expect(gate.met).toBe(false);
      expect(gate.label).toMatch(/^journeys replayed: round 1 on stg couldn't run against [0-9a-f]{7}: /);
      expect(await fixes(w)).toEqual([]);
      await w.tick();
      expect(w.told.length).toBe(1);
      expect(w.told[0]).toContain(`1. it failed at step 2. Pays while ${URL_} had no room in its cell for what the test started there`);
      expect(w.told[0]).toContain("Attempts 1, 2, 3 failed while stg's own cell had no room for the sessions the test started there, which waited for room until the test ended: that is stg's capacity, not the journey.");
      // The round after the gap tries afresh.
      expect(await w.tick(await after(w.rows, ROUND_GAP_MS))).toMatchObject({ did: "asked", round: 2 });
    });

    it("refuses the candidate at the second failure where the place names no wait: the session ran, so the step's failure is the journey's", async () => {
      const w = await world(URL_, { journeys: ROOM, checks: CHECKS });
      sandbox.output = waited([]);
      try {
        sandbox.results.push(failed, failed);
        await w.tick();
        await w.tick();
      } finally {
        sandbox.output = "pod output";
      }
      expect((await w.rows()).map((r) => [r.attempt, r.state, r.lost])).toEqual([
        [1, "failed", false],
        [2, "failed", false],
      ]);
      expect((await w.gate()).label).toMatch(new RegExp(`^journeys replayed: ${w.pays.ref} failed twice in round 1 on stg at step 2. Pays`));
      expect((await fixes(w)).length).toBe(1);
      expect(await w.tick(Date.now() + 10 * ROUND_GAP_MS)).toMatchObject({ did: "stopped" });
    });

    it("asks the place for the test's own run only once its test failed, and prints only an answer that is the waits' JSON", async () => {
      const { createServer } = await import("node:http");
      const asked: string[] = [];
      let body = '{"waits":[{"session":"s-9","since":"2026-11-18T07:51:02.000Z"}]}\n';
      const server = createServer((q, r) => {
        if (q.url!.startsWith("/stg/api/sessions/room-waits")) asked.push(q.url!);
        r.writeHead(200).end(q.url!.startsWith("/stg/api/") ? body : "x");
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const at = `http://127.0.0.1:${(server.address() as { port: number }).port}/stg/`;
      const { execFile } = await import("node:child_process");
      const sh = (slow: string) =>
        new Promise<{ code: number; out: string }>((resolve) =>
          execFile("/bin/sh", ["-c", podStagingRun("E2E_BASE_URL", at, slow, { files: [] }, "", "/api/sessions/room-waits")], { encoding: "utf8", cwd: sandbox.home, env: { ...process.env, HTTP_PROXY: "", http_proxy: "", HTTPS_PROXY: "", https_proxy: "" } }, (e: Error | null, out: string) =>
            resolve({ code: e ? Number((e as { code?: number }).code) : 0, out }),
          ),
        );
      try {
        expect(await sh("echo passed")).toEqual({ code: 0, out: "passed\n" });
        expect(asked).toEqual([]);
        const failedRun = await sh("echo failed; (exit 3)");
        expect(failedRun.code).toBe(3);
        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatch(/^\/stg\/api\/sessions\/room-waits\?since=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ&until=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
        expect(roomWaitsIn(failedRun.out)).toEqual([{ session: "s-9", since: "2026-11-18T07:51:02.000Z" }]);
        // An answer that isn't the waits' JSON, such as a sign-in page, prints nothing.
        body = "<html>sign in</html>";
        const page = await sh("(exit 1)");
        expect(page.out).not.toContain("room waits");
        expect(roomWaitsIn(page.out)).toEqual([]);
      } finally {
        server.close();
      }
    });
  });

  it("tells again where the words never reached a session", async () => {
    const w = await world();
    sandbox.results.push(null, null, null);
    await w.tick();
    await w.tick(await after(w.rows, LOST_RETRY_MS));
    await w.tick(await after(w.rows, LOST_RETRY_MS));
    const { putBackStamp } = await import("../lost-tells");
    await w.tick();
    const last = (await w.rows())[2];
    const stamp = { kind: "replay-round" as const, replay: last.id, at: last.toldAt! };
    // The count is what the lost-tells sweep bounds its put-backs by (AFK-5650): one row, then none once it is gone.
    expect(await putBackStamp(w.product.id, stamp)).toBe(1);
    expect((await w.rows())[2].toldAt).toBeNull();
    expect(await putBackStamp(w.product.id, stamp)).toBe(0);
    await w.tick();
    expect(w.told.length).toBe(2);
  });

  describe("a hold that repeats the last told one (AFK-6389)", () => {
    const unanswered = (status: string) => `[afk] the staging place didn't answer at ${URL_} (status ${status}), so its test didn't run`;
    /** Hold the next round, its three attempts lost to what each pod prints, then tick once more so a hold is told where it is news. */
    const holdRound = async (w: Awaited<ReturnType<typeof world>>, outputs: string[], rows = w.rows) => {
      const first = (await rows()).length === 0;
      for (const [i, output] of outputs.entries()) {
        sandbox.output = output;
        sandbox.results.push({ kind: "no-run" });
        await w.tick(first && i === 0 ? Date.now() : await after(rows, i === 0 ? ROUND_GAP_MS : LOST_RETRY_MS));
      }
      sandbox.output = "pod output";
      await w.tick(await after(rows, 1));
    };
    const same = [unanswered("000"), unanswered("000"), unanswered("000")];

    it("tells a second hold with the same reasons on the same place and commit to nobody, and Releases still shows it", async () => {
      const w = await world();
      await holdRound(w, same);
      await holdRound(w, same);
      expect(w.told.length).toBe(1);
      expect(w.told[0]).toMatch(/A round of this commit that holds for these same reasons within the next 5 tells you nothing/);
      expect((await w.rows()).map((r) => r.round)).toEqual([1, 1, 1, 2, 2, 2]);
      expect((await w.rows()).slice(3).map((r) => r.toldAt)).toEqual([null, null, null]);
      expect((await shown(w.gate)).label).toBe("journeys replayed: round 2 couldn't run on stg");
    });

    it("tells a hold whose reasons changed once", async () => {
      const w = await world();
      await holdRound(w, same);
      await holdRound(w, [unanswered("000"), unanswered("503"), unanswered("000")]);
      await w.tick(await after(w.rows, 1));
      expect(w.told.length).toBe(2);
      expect(w.told[1]).toContain(`2. it couldn't reach ${URL_}: ${unanswered("503").replace("[afk] ", "")}`);
    });

    it("tells a hold on a new commit once, though its reasons are the same", async () => {
      const w = await world();
      await holdRound(w, same);
      const next = commitFiles(w.repoPath, { "next.txt": "next\n" }, "Next");
      await prepareBare(bareRepoPath(w.product.slug, "app"), w.repoPath);
      await w.deliver("stg", next);
      const rows = () => db.roundRows("stg", [w.pays.id], [next]);
      await holdRound(w, same, rows);
      await w.tick(await after(rows, 1));
      expect(w.told.length).toBe(2);
      expect(w.told[1]).toContain(`round 1 against ${next.slice(0, 7)}`);
    });

    it("tells the same hold again on the sixth round after the one told", async () => {
      const w = await world();
      for (let n = 1; n <= 7; n++) await holdRound(w, same);
      expect(w.told.length).toBe(2);
      expect(w.told[1]).toContain("round 7 against");
    });

    it("tells the next hold where the last told one's words never reached a session", async () => {
      const w = await world();
      await holdRound(w, same);
      const { putBackStamp } = await import("../lost-tells");
      const last = (await w.rows())[2];
      expect(await putBackStamp(w.product.id, { kind: "replay-round", replay: last.id, at: last.toldAt! })).toBe(1);
      // Round 1's words go again on the next tick, before round 2 starts.
      await w.tick(await after(w.rows, 1));
      expect(w.told.length).toBe(2);
      await holdRound(w, same);
      expect(w.told.length).toBe(2);
      await putBackStamp(w.product.id, { kind: "replay-round", replay: last.id, at: (await w.rows())[2].toldAt! });
      await holdRound(w, same);
      // Round 1's stamp is gone, so round 2, still the newest when round 3 starts, is news and tells; round 3 repeats it, and doesn't.
      expect(w.told.length).toBe(3);
      expect(w.told[2]).toContain("round 2 against");
      expect((await w.rows()).map((r) => r.toldAt === null)).toEqual([true, true, true, true, true, false, true, true, true]);
    });
  });

  it("asks nothing where the place names no URL or this afk is no hub, and the gate says which", async () => {
    const w = await world(null);
    expect(await w.tick()).toMatchObject({ did: "unplaced" });
    expect((await w.gate()).label).toBe("journeys replayed: stg's place names no URL, so no round runs there");
    expect((await shown(w.gate)).label).toBe("journeys replayed: stg names no URL");
    sandbox.hub = false;
    try {
      expect((await w.gate()).label).toBe("journeys replayed: rounds on stg run only from a hub's cell, and this afk is a dev server");
    } finally {
      sandbox.hub = true;
    }
  });

  it("stops once the step after staging has taken the candidate, and starts afresh on a new candidate", async () => {
    const w = await world();
    await w.tick();
    await w.deliver("prd");
    expect(await w.tick(Date.now() + 2 * ROUND_GAP_MS)).toMatchObject({ did: "stopped" });
  });

  it("reads no candidate while a delivery to staging runs", () => {
    const d = (state: string, version: string) => ({ state, version }) as never;
    expect(candidateOf([d("running", "b"), d("delivered", "a")])).toBeNull();
    expect(candidateOf([d("evaluated", "b"), d("delivered", "a")])).toMatchObject({ version: "a" });
    expect(candidateOf([])).toBeNull();
  });

  it("runs the test against the URL only once the place answers below 500, exiting as the test does", async () => {
    const run = podStagingRun("E2E_BASE_URL", "https://stg.example.test/it's", "pnpm e2e x.spec.ts", { files: [] });
    expect(run).toContain(`url='https://stg.example.test/it'\\''s'`);
    expect(run.split("\n").slice(-4)).toEqual(["pnpm e2e x.spec.ts --reporter=list,blob --trace off", "code=$?", "metered", 'exit "$code"']);
    // Run for real, against a server of the test's own, by curl, and by node where the image has neither curl nor wget.
    const { createServer } = await import("node:http");
    let answer = 200;
    const server = createServer((_q, r) => r.writeHead(answer).end("x"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    const bare = path.join(sandbox.home, "node-only");
    mkdirSync(bare, { recursive: true });
    try {
      execFileSync("ln", ["-sf", process.execPath, path.join(bare, "node")], { cwd: sandbox.home });
    } catch {
      // Already there.
    }
    // Asynchronously, so this process's server answers while the script runs.
    const { execFile } = await import("node:child_process");
    const sh = (url: string, PATH = process.env.PATH ?? "") =>
      new Promise<{ code: number; out: string }>((resolve) =>
        execFile("/bin/sh", ["-c", podStagingRun("E2E_BASE_URL", url, 'echo "ran against $E2E_BASE_URL"', { files: [] })], { encoding: "utf8", cwd: sandbox.home, env: { ...process.env, PATH, HTTP_PROXY: "", http_proxy: "", HTTPS_PROXY: "", https_proxy: "" } }, (e: Error | null, out: string) =>
          resolve({ code: e ? Number((e as { code?: number }).code) : 0, out }),
        ),
      );
    try {
      for (const PATH of [process.env.PATH ?? "", bare]) {
        answer = 404;
        expect(await sh(at, PATH)).toEqual({ code: 0, out: `ran against ${at} --reporter=list,blob --trace off\n` });
        answer = 503;
        expect(await sh(at, PATH)).toMatchObject({ code: UNREACHED_EXIT, out: expect.stringContaining(`the staging place didn't answer at ${at} (status 503), so its test didn't run`) });
        expect((await sh("http://127.0.0.1:1/", PATH)).code).toBe(UNREACHED_EXIT);
      }
    } finally {
      server.close();
    }
  });

  describe("a simulator or terminal journey, replayed at the candidate's commit (AFK-6081)", () => {
    const TILL = (ref: string) =>
      `journeys:\n  ${ref}:\n    test: { file: e2e/till.spec.ts, name: a barista takes an order }\n    fast: till\n    slow: npx playwright test e2e/till.spec.ts\n    surfaces: [{ kind: simulator, name: Till }]\n`;
    const TILL_CHECKS = "checks:\n  till:\n    where: mac\n    mac: { kind: journey, scheme: Till, project: Till.xcodeproj, device: iPad (A16) }\n    run: npx playwright test\n    timeout: 20m\n";
    const CLI = (ref: string) =>
      `journeys:\n  ${ref}:\n    test: { file: e2e/cli.spec.js, name: a person keeps a list from the terminal }\n    fast: journeys\n    slow: . e2e/cli-journey.sh\n    surfaces: [{ kind: terminal, name: Terminal }]\n`;
    const CLI_CHECKS = "checks:\n  journeys:\n    image: node:24\n    run: npx playwright test -c e2e\n    timeout: 10m\n    memory: 2g\n";
    const fixes = async (w: Awaited<ReturnType<typeof world>>) => (await db.searchTodos(w.product.id, w.pays.ref, 50)).filter((t) => t.body.includes(stagingFixLine("stg")));

    it.each([
      // Nothing back from the Mac, then a test that never ran, then nothing back again.
      ["simulator", { journeys: TILL, checks: TILL_CHECKS }, [null, { kind: "no-run" }, null], undefined],
      // A terminal's run whose output never came back from its cell, each time.
      ["terminal", { journeys: CLI, checks: CLI_CHECKS }, [{ kind: "read" }, { kind: "read" }, { kind: "read" }], null],
    ])("counts a lost %s replay as lost, refusing nothing and filing nothing", async (_, files, results, read) => {
      const w = await world(URL_, files);
      sandbox.results.push(...results);
      sandbox.read = read;
      try {
        await w.tick();
        await w.tick(await after(w.rows, LOST_RETRY_MS));
        await w.tick(await after(w.rows, LOST_RETRY_MS));
      } finally {
        sandbox.read = undefined;
      }
      expect((await w.rows()).map((r) => [r.state, r.lost])).toEqual([
        ["failed", true],
        ["failed", true],
        ["failed", true],
      ]);
      const gate = await w.gate();
      expect(gate.untilReevaluated).toBeUndefined();
      expect(evidenceGates([gate])[0].label).toBe("journeys replayed: round 1 couldn't run on stg");
      expect(await fixes(w)).toEqual([]);
    });

    it("still refuses the candidate where a simulator journey really fails twice at a step, keeping its fix todo", async () => {
      const w = await world(URL_, { journeys: TILL, checks: TILL_CHECKS });
      const failed = { kind: "failed", failedStep: "2. Takes the card", error: "the card was declined", steps: [] };
      sandbox.results.push(failed, failed);
      await w.tick();
      await w.tick();
      expect((await w.rows()).map((r) => [r.state, r.lost, r.failedStep])).toEqual([
        ["failed", false, "2. Takes the card"],
        ["failed", false, "2. Takes the card"],
      ]);
      const gate = await w.gate();
      expect(gate.met).toBe(false);
      expect(gate.untilReevaluated).toBe(true);
      expect(await fixes(w)).toHaveLength(1);
    });
  });

  it("counts a test that couldn't reach the place as lost, filing nothing (AFK-5510)", async () => {
    const w = await world();
    const unreached = { kind: "failed", failedStep: "1. Run against the place", error: `page.goto: net::ERR_NAME_NOT_RESOLVED at ${URL_}`, steps: [] };
    sandbox.results.push(unreached, { kind: "no-run" }, unreached);
    await w.tick();
    await w.tick(await after(w.rows, LOST_RETRY_MS));
    await w.tick(await after(w.rows, LOST_RETRY_MS));
    expect((await w.rows()).map((r) => [r.state, r.lost])).toEqual([
      ["failed", true],
      ["failed", true],
      ["failed", true],
    ]);
    expect((await w.rows())[0].error).toMatch(/^it couldn't reach https:\/\/stg\.example\.test at step 1\. Run against the place: page\.goto: net::ERR_NAME_NOT_RESOLVED/);
    const gate = await w.gate();
    expect(gate.untilReevaluated).toBeUndefined();
    expect(evidenceGates([gate])[0].label).toBe("journeys replayed: round 1 couldn't run on stg");
    expect((await db.searchTodos(w.product.id, w.pays.ref, 50)).filter((t) => t.body.includes(stagingFixLine("stg")))).toEqual([]);
  });

  it.each([
    // As a no-run attempt on stg-hub-infra came back on 9 Nov 2026: setup's output first, the reason under `[afk] check:`.
    ["a check with a setup", ["[afk] setup:", "[afk] copied the kept copy from its image on this node", "", "Already up to date", "[afk] check:", `[afk] the staging place didn't answer at ${URL_} (status 000), so its test didn't run`, "[afk] memory peak: 15745024"]],
    // As a pinned copy's Fixture staging came back on 10 Nov 2026: no setup, so no `[afk] check:` above the reason.
    ["a check with none", ["[afk] memory peak: 4284416", `[afk] the staging place didn't answer at ${URL_} (status 000), so its test didn't run`, "[afk] memory peak: 4554752"]],
  ])("gives each lost attempt's reason, the place not answering, in the ops manager's words and on the gate, for %s (AFK-6080)", async (_, output) => {
    const w = await world();
    sandbox.output = output.join("\n");
    try {
      sandbox.results.push({ kind: "no-run" }, { kind: "no-run" }, { kind: "no-run" });
      await w.tick();
      await w.tick(await after(w.rows, LOST_RETRY_MS));
      await w.tick(await after(w.rows, LOST_RETRY_MS));
      expect((await w.rows()).map((r) => r.lost)).toEqual([true, true, true]);
      const why = `it couldn't reach ${URL_}: the staging place didn't answer at ${URL_} (status 000), so its test didn't run`;
      expect((await w.rows())[0].error?.split("\n")[0]).toBe(why);
      const gate = await w.gate();
      expect(gate.label).toBe(`journeys replayed: round 1 on stg couldn't run against ${(await w.rows())[0].sha.slice(0, 7)}: ${w.pays.ref} was lost 3 times in round 1 on stg, so the round couldn't run: 1. ${why}; 2. ${why}; 3. ${why}`);
      await w.tick();
      await w.tick();
      expect(w.told.length).toBe(1);
      expect(w.told[0]).toContain(`What each attempt came to:\n1. ${why}\n2. ${why}\n3. ${why}`);
    } finally {
      sandbox.output = "pod output";
    }
  });
});
