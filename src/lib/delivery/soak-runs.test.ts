import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * What afk makes happen on a staging place between rounds (AFK-5515), on
 * real git and a scratch store: once a round ends, the product's load runs
 * once and its report is kept; then the restart its `soak:` line names runs,
 * counted once the place answers again. While either runs the tick is busy,
 * so no round's attempt is asked. The cell, the tool's call and the place's
 * answer stand in.
 */
const asked = vi.hoisted(() => ({ replay: [] as (boolean | undefined)[], timeouts: [] as number[], lose: 0, lostAs: "its cell's agent restarted while it ran, and lost it", oom: false }));
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-soak-runs-"));
});

// A pod stands in as a shell here: it runs the check's real script in the clone, its output cut as a pod's comes back.
vi.mock("../check-place", async (orig) => ({
  ...(await orig<typeof import("../check-place")>()),
  checkShell: async () => ({}),
  placeFor: () => ({
    record: async (ctx: { clone: string; sha: string }, _checks: unknown, check: { run: string; timeoutMs: number }, opts: { replay?: boolean }) => {
      asked.replay.push(opts.replay);
      asked.timeouts.push(check.timeoutMs);
      // The line losing the pod, as a cell's agent restarting under it hands it back (AFK-4200); a kill at its memory limit keeps the run's own state (AFK-13468).
      if (asked.lose > 0) {
        asked.lose--;
        return { state: asked.oom ? "failed" : "interrupted", output: `warming\n[afk] lost to the line: ${asked.lostAs}`, lineLost: { why: asked.lostAs, oom: asked.oom } };
      }
      const { execFile, execFileSync: x } = await import("node:child_process");
      const { tail } = await import("../check-place/shared");
      x("git", ["-C", ctx.clone, "checkout", "-q", ctx.sha], { cwd: ctx.clone });
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k)));
      const r = await new Promise<{ code: number; out: string }>((done) =>
        execFile("sh", ["-c", check.run], { cwd: ctx.clone, env: env as NodeJS.ProcessEnv, encoding: "utf8", maxBuffer: 1 << 24 }, (e, stdout, stderr) =>
          done({ code: e ? Number(e.code ?? 1) : 0, out: stdout + stderr }),
        ),
      );
      return { state: r.code === 0 ? "passed" : "failed", output: tail(`${r.out}\n[afk] the pod ended`) };
    },
  }),
}));

const db = {
  ...(await import("../store/bound/deliveries")),
  ...(await import("../store/bound/docs")),
  ...(await import("../store/bound/products")),
  ...(await import("../store/bound/soak-events")),
  ...(await import("../store/bound/tools")),
};
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { OPS_POLICY_TITLE } = await import("../domain/sessions");
const { LOAD_TRIES, setSoakRunWorldForTests, soakRunsSettled, soakTick } = await import("./soak-runs");
const { loadFileOf, restartRefusal } = await import("./soak-reads");
const { RESTART_ANSWER_MS, loadRunLine, soakEvidence } = await import("./soak");
const { ROUND_GAP_MS } = await import("./rounds");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const LOAD = "base_url: LOAD_BASE_URL\nrun: sh load.sh\ncheck: e2e\n";
const URL_ = "https://stg.example.test";
const helm = { kind: "helm", repo: "app", script: "deploy/install.sh", context: "c", credential: null, health: null };
type Rounds = Parameters<typeof soakTick>[3];
const ended = (n: number, state: "passed" | "held" | "refused" | "running" = "passed") => Array.from({ length: n }, (_, i) => ({ round: i + 1, state: i + 1 === n ? state : "passed", endedAt: state === "running" && i + 1 === n ? null : new Date().toISOString(), journeys: [] })) as Rounds;

async function world(opts: { load?: string | null; soak?: string; jobs?: string[]; url?: string; files?: Record<string, string> } = {}) {
  const p = await db.createProduct(`soak ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo.localPath, "README"), "app\n");
  if (opts.load !== null) writeFileSync(path.join(repo.localPath, ".afk/load.yaml"), opts.load ?? LOAD);
  for (const [f, text] of Object.entries(opts.files ?? {})) writeFileSync(path.join(repo.localPath, f), text);
  git(repo.localPath, "add", ".");
  git(repo.localPath, ...AUTHOR, "commit", "-qm", "The app");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "app");
  await prepareBare(bare, repo.localPath);
  const head = git(bare, "rev-parse", "main");
  await db.putDeliveryTarget(product.id, "stg", { ...helm, place: { installation: "Acme's staging", rung: "staging", group: "acme", url: opts.url ?? URL_ } } as never);
  await db.putDeclaredTool(product.id, "restart-stg", { afk: "rollout-restart", description: "Restart stg", config: {}, steps: [{ step: "stg", context: "c", namespace: "n", credential: null, jobs: opts.jobs ?? ["ops_manager", "afk"] }] } as never);
  const policy = await db.createDoc({ productId: product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, `# Ops policy\n\n\`\`\`ops-schedule\nsoak: ${opts.soak ?? "stg 2h, load 500, restarts 1 with restart-stg"}\ndeliver: stg by ops_manager\n\`\`\`\n`);
  await db.setDocAccepted(policy.id, true);
  const staging = (await db.listDeliveryTargets(product.id)).find((t) => t.name === "stg")!;
  const step = { staging };
  const tick = async (rounds: Rounds) => soakTick(product, step, { version: head }, rounds);
  const events = () => db.soakEventsOf(product.id, "stg", head);
  return { product, staging, head, tick, events };
}

describe("a soak's events between rounds (AFK-5515)", () => {
  it("runs the load once a round ends, then the restart, one each per round, busy while either runs", async () => {
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setSoakRunWorldForTests({
      runLoad: async (_p, at, url) => {
        calls.push(`load ${at.file.run} against ${url}`);
        await gate;
        return { ok: true, output: "warming\nafk-soak: load 120\nafk-soak: memory 300\nafk-soak: crashes 0\nafk-soak: stalls 0\n" };
      },
      callRestart: async (_p, tool, place) => {
        calls.push(`restart ${place} with ${tool}`);
        return { state: "ok", id: "call-1", reason: null, output: null };
      },
      answers: async () => true,
    });
    const w = await world();
    // Nothing while the first round runs.
    expect(await w.tick(ended(1, "running"))).toBe("idle");
    expect(await w.tick(ended(1))).toBe("busy");
    // The load runs: busy, and nothing more starts.
    expect(await w.tick(ended(1))).toBe("busy");
    expect(calls).toEqual([`load sh load.sh against ${URL_}`]);
    release();
    await soakRunsSettled();
    const [load] = await w.events();
    expect(load).toMatchObject({ kind: "load", round: 1, state: "passed", load: 120, memoryMib: 300, crashes: 0, stalls: 0 });
    // Then the restart, counted once the place answered.
    expect(await w.tick(ended(1))).toBe("busy");
    await soakRunsSettled();
    expect((await w.events())[1]).toMatchObject({ kind: "restart", round: 1, state: "passed", toolCallId: "call-1" });
    // Round 1's events are done, and one restart was all the line asked for.
    expect(await w.tick(ended(1))).toBe("idle");
    expect(await w.tick(ended(2))).toBe("busy");
    await soakRunsSettled();
    expect(await w.tick(ended(2))).toBe("idle");
    expect(calls).toEqual([`load sh load.sh against ${URL_}`, "restart stg with restart-stg", `load sh load.sh against ${URL_}`]);
    // A refused round ends the soak's events.
    expect(await w.tick(ended(3, "refused"))).toBe("idle");
    setSoakRunWorldForTests(null);
  });

  it("runs the load's own command in a pod against the place, as a replay, its report read wherever it printed it, and fails a run that exits other than 0", async () => {
    const { createServer } = await import("node:http");
    const place = createServer((_q, r) => r.end("ok"));
    await new Promise<void>((r) => place.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(place.address() as { port: number }).port}`;
    // The report first, then more output than a pod hands back.
    const chatty = 'echo "afk-soak: load 120"; echo "afk-soak: memory 300"; echo "afk-soak: crashes 0"; echo "afk-soak: stalls 0"; echo "against $LOAD_BASE_URL"; i=0; while [ $i -lt 400 ]; do echo "request $i answered in 12 ms, all well, nothing to see here"; i=$((i + 1)); done\n';
    const files = { ".afk/checks.yaml": "image: node:24\nchecks:\n  e2e:\n    run: pnpm e2e\n    timeout: 15m\n    memory: 2g\n", "load.sh": chatty };
    try {
      setSoakRunWorldForTests(null);
      const w = await world({ soak: "stg 2h, load 500", url, files });
      expect(await w.tick(ended(1))).toBe("busy");
      await soakRunsSettled();
      const [ok] = await w.events();
      expect(ok).toMatchObject({ kind: "load", state: "passed", load: 120, memoryMib: 300, crashes: 0, stalls: 0 });
      // Its pod leaves the cell as a replay, the one variant the place's driver token is put in on (AFK-5517).
      expect(asked.replay).toEqual([true]);
      // Bound by its check's timeout, where the load file names none of its own.
      expect(asked.timeouts).toEqual([15 * 60_000]);
      const failing = await world({ soak: "stg 2h, load 500", url, files: { ...files, "load.sh": `${chatty}exit 3\n` } });
      expect(await failing.tick(ended(1))).toBe("busy");
      await soakRunsSettled();
      const [bad] = await failing.events();
      expect(bad).toMatchObject({ kind: "load", state: "failed", load: null });
      expect(bad.error).toMatch(/^the load run ended other than 0:\n/);
      // A load file's own timeout: bounds its pod in place of the check's (AFK-12647).
      asked.timeouts.length = 0;
      const own = await world({ soak: "stg 2h, load 500", url, files, load: `${LOAD}timeout: 45m\n` });
      expect(await own.tick(ended(1))).toBe("busy");
      await soakRunsSettled();
      expect((await own.events())[0]).toMatchObject({ kind: "load", state: "passed", load: 120 });
      expect(asked.timeouts).toEqual([45 * 60_000]);
    } finally {
      place.close();
    }
  });

  it("counts nothing of a load that failed, keeps why, and doesn't run it again", async () => {
    let runs = 0;
    setSoakRunWorldForTests({
      runLoad: async () => {
        runs++;
        return { ok: false, output: "afk-soak: load 900\nError: boom" };
      },
    });
    const w = await world({ soak: "stg 2h, load 500" });
    expect(await w.tick(ended(1))).toBe("busy");
    await soakRunsSettled();
    const [e] = await w.events();
    expect(e).toMatchObject({ kind: "load", state: "failed", load: null });
    expect(e.error).toMatch(/^the load run ended other than 0:\n/);
    // The command's own failure is the candidate's, so the round's run ends there.
    expect(runs).toBe(1);
    expect(await w.tick(ended(1))).toBe("idle");
    expect(runs).toBe(1);
    setSoakRunWorldForTests(null);
  });

  it("counts a restart only once the place answers within its time, and otherwise fails it", async () => {
    let now = 0;
    setSoakRunWorldForTests({
      callRestart: async () => ({ state: "ok", id: "call-2", reason: null, output: null }),
      answers: async () => false,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const w = await world({ load: null, soak: "stg 2h, restarts 1 with restart-stg" });
    expect(await w.tick(ended(1))).toBe("busy");
    await soakRunsSettled();
    const [e] = await w.events();
    expect(e).toMatchObject({ kind: "restart", state: "failed", toolCallId: "call-2" });
    expect(e.error).toBe(`stg didn't answer at ${URL_} within ${RESTART_ANSWER_MS / 60_000} minutes of restart-stg ending, so the restart counts for nothing`);
    // A failed restart counts for nothing, so the next round's gap tries again.
    expect(await w.tick(ended(2))).toBe("busy");
    await soakRunsSettled();
    setSoakRunWorldForTests({ callRestart: async () => ({ state: "failed", id: "call-3", reason: null, output: "exit 1" }) });
    expect(await w.tick(ended(3))).toBe("busy");
    await soakRunsSettled();
    expect((await w.events()).at(-1)!.error).toBe("restart-stg on stg: its call ended failed\nexit 1");
    setSoakRunWorldForTests(null);
  });

  it("restarts nothing with a tool afk can't call there, and runs no load the version doesn't declare", async () => {
    const w = await world({ load: null, jobs: ["ops_manager"] });
    expect(await w.tick(ended(1))).toBe("idle");
    expect(await w.events()).toEqual([]);
    expect(await restartRefusal(w.product.id, "stg", "restart-stg")).toBe("restart-stg's jobs on stg are ops_manager, without afk, so afk itself can't call it; set_tool adds afk on the user's card");
    expect(await restartRefusal(w.product.id, "stg", "nope")).toBe("nope is no declared tool of the product, so afk can't restart stg with it");
    expect(await loadFileOf(w.product, w.staging, w.head)).toEqual({ why: `app at ${w.head.slice(0, 7)} declares no .afk/load.yaml, so nothing loads stg` });
    const bad = await world({ load: "run: sh load.sh\n" });
    expect(await loadFileOf(bad.product, bad.staging, bad.head)).toEqual({ why: `app at ${bad.head.slice(0, 7)}: .afk/load.yaml's base_url: is missing — write the variable the command reads the place's URL from, such as LOAD_BASE_URL` });
  });

  it("does nothing on a place with no soak: line of its own", async () => {
    const w = await world({ soak: "12h" });
    expect(await w.tick(ended(1))).toBe("idle");
  });
});

describe("a load run the line loses (AFK-12657)", () => {
  const REPORT = "afk-soak: load 120\nafk-soak: memory 300\nafk-soak: crashes 0\nafk-soak: stalls 0\n";
  const LOST = "its cell's agent restarted while it ran, and lost it: this agent didn't watch its pod again after its restart";
  /** The soak's lines over the store's events, the rest of its world standing in. */
  const lines = async (w: Awaited<ReturnType<typeof world>>, rounds: number) =>
    soakEvidence(
      { product: w.product, line: { target: "stg", floorMs: 2 * 3_600_000, rounds: null, load: 500, restarts: null, text: "stg 2h, load 500" }, place: w.staging, version: w.head, since: new Date(Date.now() - 3_600_000), probeUrls: [], at: new Date() },
      {
        rounds: async () => ({ journeys: 1, rounds: [...ended(rounds)] }),
        events: async () => w.events(),
        loadMissing: async () => null,
        restartRefusal: async () => null,
        placeReadings: async () => [],
        qualityTargets: async () => ({ ok: true as const, targets: { Q1: 1000, Q2: 2000, Q5: 0.001 }, line: "targets" }),
        probes: async () => [],
        resoaks: async () => [],
        trainAgentLimit: async () => 2 ** 30,
        eventsOfCommit: async () => [],
      },
    );
  const line = (items: Awaited<ReturnType<typeof lines>>, key: string) => items.find((i) => i.key === key);

  it("runs it again in its round once the agent is heard, and the soak's load and memory lines count the run that passed", async () => {
    const outcomes = [{ ok: false, output: "warming", lost: LOST }, { ok: true, output: REPORT }, { ok: true, output: REPORT }];
    let runs = 0;
    let now = 1_000_000;
    const heard: number[] = [];
    setSoakRunWorldForTests({
      runLoad: async () => outcomes[runs++],
      // The agent is away for its first two asks, then heard.
      heardSince: async (_p, since) => {
        heard.push(since);
        return heard.length > 2;
      },
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const w = await world({ soak: "stg 2h, load 500" });
    expect(await w.tick(ended(1))).toBe("busy");
    await soakRunsSettled();
    expect(runs).toBe(2);
    expect(heard).toEqual([1_000_000, 1_000_000, 1_000_000]);
    const [first] = await w.events();
    expect(first).toMatchObject({ kind: "load", round: 1, state: "passed", load: 120, memoryMib: 300 });
    expect(first.error).toBe(`run again after the line lost its first pod: ${LOST}`);
    expect(loadRunLine(first)).toBe(`after round 1: load 120, memory 300 MiB, crashes 0, stalls 0; run again after the line lost its first pod: ${LOST}`);
    // One row for the round, so the next round's run is its own.
    expect(await w.tick(ended(1))).toBe("idle");
    expect(await w.tick(ended(2))).toBe("busy");
    await soakRunsSettled();
    const said = await lines(w, 2);
    expect(line(said, "soak:load")?.label).toBe("load: 240 of 500 over 2 runs on stg: 260 to go");
    expect(line(said, "soak:memory")?.label).toMatch(/^memory: steady on stg, 300 MiB to 300 MiB over 1 run /);
    setSoakRunWorldForTests(null);
  });

  it("ends it lost, counting nothing, once its tries are spent", async () => {
    let runs = 0;
    setSoakRunWorldForTests({
      runLoad: async () => (runs++, { ok: false, output: "afk-soak: load 900\n[afk] lost to the line", lost: LOST }),
      heardSince: async () => true,
    });
    const w = await world({ soak: "stg 2h, load 500" });
    expect(await w.tick(ended(1))).toBe("busy");
    await soakRunsSettled();
    expect(runs).toBe(LOAD_TRIES);
    const [e] = await w.events();
    expect(e).toMatchObject({ kind: "load", round: 1, state: "lost", load: null, memoryMib: null });
    expect(e.error).toBe(`the line lost each of its ${LOAD_TRIES} pods, so it counts nothing of the candidate's: ${LOST}`);
    expect(loadRunLine(e)).toBe(`after round 1: lost, not the candidate's, counting nothing: the line lost each of its ${LOAD_TRIES} pods, so it counts nothing of the candidate's: ${LOST}`);
    // The round's run is done: the next round's takes over.
    expect(await w.tick(ended(1))).toBe("idle");
    const said = await lines(w, 1);
    expect(line(said, "soak:load")?.label).toBe("load: 0 of 500 over 0 runs on stg: 500 to go");
    setSoakRunWorldForTests(null);
  });

  it("runs it no more once the next round is due, waiting for the agent until then", async () => {
    let runs = 0;
    let now = Date.now();
    setSoakRunWorldForTests({
      runLoad: async () => (runs++, { ok: false, output: "", lost: LOST }),
      heardSince: async () => false,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const w = await world({ soak: "stg 2h, load 500" });
    const rounds = ended(1);
    const due = Date.parse(rounds[0].endedAt!) + ROUND_GAP_MS;
    expect(await w.tick(rounds)).toBe("busy");
    await soakRunsSettled();
    expect(runs).toBe(1);
    expect(now).toBeGreaterThanOrEqual(due);
    const [e] = await w.events();
    expect(e).toMatchObject({ state: "lost" });
    expect(e.error).toBe(`the line lost its pod, and the next round was due, whose own load run takes over, so it counts nothing of the candidate's: ${LOST}`);
    setSoakRunWorldForTests(null);
  });

  it("reads a pod the place hands back lost to the line as lost, and one killed at its memory limit as the command's failure", async () => {
    const files = { ".afk/checks.yaml": "image: node:24\nchecks:\n  e2e:\n    run: pnpm e2e\n    timeout: 15m\n    memory: 2g\n", "load.sh": `printf '${REPORT.replace(/\n/g, "\\n")}'\n` };
    const { createServer } = await import("node:http");
    const place = createServer((_q, r) => r.end("ok"));
    await new Promise<void>((r) => place.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(place.address() as { port: number }).port}`;
    try {
      setSoakRunWorldForTests(null);
      asked.lose = 1;
      asked.replay = [];
      const w = await world({ soak: "stg 2h, load 500", url, files });
      expect(await w.tick(ended(1))).toBe("busy");
      await soakRunsSettled();
      expect(asked.replay).toEqual([true, true]);
      const [e] = await w.events();
      expect(e).toMatchObject({ kind: "load", state: "passed", load: 120 });
      expect(e.error).toBe("run again after the line lost its first pod: its cell's agent restarted while it ran, and lost it");
      // A pod the line removed under it, as a Spot node's eviction deletes it, is lost too (AFK-13468).
      asked.lose = 1;
      asked.replay = [];
      asked.lostAs = "its pod was removed before it finished (a node drained, or deleted under it)";
      const removed = await world({ soak: "stg 2h, load 500", url, files });
      expect(await removed.tick(ended(1))).toBe("busy");
      await soakRunsSettled();
      expect(asked.replay).toEqual([true, true]);
      const [again] = await removed.events();
      expect(again).toMatchObject({ kind: "load", state: "passed", load: 120 });
      expect(again.error).toBe(`run again after the line lost its first pod: ${asked.lostAs}`);
      // A kill at its memory limit is the command's own, and a run again meets it too: failed, tried once.
      asked.lose = 1;
      asked.replay = [];
      asked.lostAs = "its check was killed at its memory limit of 2g";
      asked.oom = true;
      const oom = await world({ soak: "stg 2h, load 500", url, files });
      expect(await oom.tick(ended(1))).toBe("busy");
      await soakRunsSettled();
      expect(asked.replay).toEqual([true]);
      const [killed] = await oom.events();
      expect(killed).toMatchObject({ kind: "load", state: "failed", load: null });
      expect(killed.error).toMatch(/^the load run ended other than 0:\n[^]*killed at its memory limit of 2g$/);
    } finally {
      asked.lose = 0;
      asked.lostAs = "its cell's agent restarted while it ran, and lost it";
      asked.oom = false;
      place.close();
    }
  });
});

describe("a soak event a previous lifetime left running (AFK-12657)", () => {
  it("ends lost, not failed, since afk's restart cut it", async () => {
    const { soakEventsInFlight } = await import("./soak-runs");
    const w = await world({ soak: "stg 2h, load 500" });
    await db.claimSoakEvent({ productId: w.product.id, target: "stg", version: w.head, kind: "load", round: 1 });
    expect((await soakEventsInFlight.takeOver()).lost).toBeGreaterThanOrEqual(1);
    expect(await w.events()).toMatchObject([{ kind: "load", round: 1, state: "lost", error: "afk restarted while it ran" }]);
  });
});
