import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { removeTree } from "./remove-tree";
import { getSetting } from "./store/bound/settings";
import { SOAK_BUILD_SETTING, SOAK_BUILD_TRIES, type SoakBuild } from "./domain/chrome-status";
import type { CellAgentPod } from "./cells/types";
import { keepNoCommit, step, type SoakBuildWorld } from "./soak-build";
import { buildCommit, sourceArchive, sourceTree } from "./soak-build-source";
import { afterTry, freshBuild, judgeTry, notYetUnder, peakAcross, RETRY_GAP_MS, retryGapLeft, SETTLE_MS, START_BY_MS, startedTooLate, type BuildEnd } from "./soak-build-verdict";

/**
 * A staging hub's build of its own release in its cell (AFK-12618): each try
 * judged against the agent's pod, staging's own faults built again and then
 * held, never read as the candidate's, and the source the hub image carries
 * offered as the release's tree.
 */

const POD = { pod: "afk-cell-agent-7d9f-abc", restarts: 0, startedAt: "2026-12-01T03:05:00.000Z" };
const agent = (o: Partial<CellAgentPod> = {}): CellAgentPod => ({ ...POD, lastEnd: null, limitBytes: 2 ** 30, ...o });
const AT = new Date("2026-12-01T08:00:00.000Z");

describe("a try judged against the agent's pod (AFK-12618)", () => {
  it("fails where the agent's restarts rose on the same pod, whatever the build answered, naming its last end", () => {
    const oom = agent({ restarts: 2, lastEnd: { reason: "OOMKilled", exitCode: 137, startedAt: null, finishedAt: null } });
    expect(judgeTry({ ok: false, lost: true, message: "its cell's agent restarted while it ran" }, POD, oom)).toEqual({ state: "failed", why: "the cell's agent restarted 2 times across the build, its last end OOMKilled, exit 137" });
    expect(judgeTry({ ok: true }, POD, agent({ restarts: 1 }))).toEqual({ state: "failed", why: "the cell's agent restarted 1 time across the build" });
  });

  it("passes where it built with the agent's restarts unchanged", () => {
    expect(judgeTry({ ok: true }, POD, agent())).toEqual({ state: "passed", why: null });
  });

  it("builds again where it built but the pod it started under said nothing after it, so its limit and peak are unsaid (AFK-14008)", () => {
    const unsaid = { again: "the cell's agent said nothing of its pod afk-cell-agent-7d9f-abc within 12 minutes of the build's end, so its limit and peak across it are unsaid" };
    expect([judgeTry({ ok: true }, POD, null), judgeTry({ ok: true }, POD, agent({ pod: "afk-cell-agent-7d9f-new", restarts: null }))]).toEqual([unsaid, unsaid]);
  });

  it("builds again where the pod was replaced, the hub lost the task with the agent running on, or staging's disk or reach failed it", () => {
    const tries: [BuildEnd, CellAgentPod][] = [
      [{ ok: false, lost: true, message: "lost" }, agent({ pod: "afk-cell-agent-7d9f-new" })],
      [{ ok: true }, agent({ pod: "afk-cell-agent-7d9f-new", restarts: 3 })],
      [{ ok: false, lost: true, message: "the hub restarted" }, agent()],
      [{ ok: false, lost: false, message: "failed to push: write /var/lib/zot/blob: no space left on device" }, agent()],
    ];
    expect(tries.map(([end, after]) => judgeTry(end, POD, after))).toEqual([
      { again: expect.stringContaining("pod was replaced under it (afk-cell-agent-7d9f-abc to afk-cell-agent-7d9f-new)") },
      { again: expect.stringContaining("pod was replaced") },
      { again: expect.stringContaining("lost with the agent's pod unchanged") },
      { again: expect.stringContaining("staging's own disk, reach or room") },
    ]);
  });

  it("builds again where BuildKit was lost under it, as the agent words it", () => {
    const lost = "buildctl build: exit 1\nafk-buildkit-0 died under this build: afk-buildkit-0 was killed by the kernel for memory at 08:10 UTC (its limit is 6Gi). The build was lost with its BuildKit, not failed by a step.";
    expect(judgeTry({ ok: false, lost: false, message: lost }, POD, agent())).toEqual({ again: expect.stringContaining("staging's own disk, reach or room") });
  });

  it("builds again where BuildKit was never placed for want of room, as the agent words it (AFK-12647)", () => {
    const unplaced = "BuildKit did not come up in 15 minutes: buildkit-7c55ffff59-x2x9q isn't scheduled (Unschedulable: 0/2 nodes are available: 2 Insufficient memory.)";
    expect(judgeTry({ ok: false, lost: false, message: unplaced }, POD, agent())).toEqual({ again: expect.stringContaining("staging's own disk, reach or room: BuildKit did not come up") });
  });

  it("fails on any other failure, its first lines kept", () => {
    expect(judgeTry({ ok: false, lost: false, message: "the cell built no hub\nstep 14 failed" }, POD, agent())).toEqual({ state: "failed", why: "the cell built no hub\nstep 14 failed" });
  });

  it("keeps a long failure's first line and its last three, where buildctl says why", () => {
    const message = ["buildctl tcp://buildkit:1234: 6:abc", "#4 extracting sha256:abc 6.8s done", "#4 DONE 18.6s", "#5 [2/2] RUN head -c 1 /dev/urandom > /x", "#5 0.1 sh: can't create /x: Permission denied", "#5 ERROR: process did not complete successfully: exit code: 2"].join("\n");
    expect(judgeTry({ ok: false, lost: false, message }, POD, agent())).toEqual({ state: "failed", why: ["buildctl tcp://buildkit:1234: 6:abc", "…", "#5 [2/2] RUN head -c 1 /dev/urandom > /x", "#5 0.1 sh: can't create /x: Permission denied", "#5 ERROR: process did not complete successfully: exit code: 2"].join("\n") });
  });
});

describe("a build's tries (AFK-12618)", () => {
  const building = (tries: number): SoakBuild => ({ ...freshBuild("fixture", "a".repeat(40), AT), state: "building", tries, startedAt: AT.toISOString(), pod: POD, limitBytes: 2 ** 30 });

  it("waits again after a try staging kept from running, and stands unrun once its tries are spent", () => {
    expect(afterTry(building(1), { again: "the hub restarted" }, AT)).toMatchObject({ state: "waiting", why: "built again: the hub restarted", cause: "staging", tries: 1, endedAt: AT.toISOString() });
    expect(afterTry(building(SOAK_BUILD_TRIES), { again: "no space left on device" }, AT)).toMatchObject({ state: "unrun", why: `${SOAK_BUILD_TRIES} tries kept from running by staging itself, the last: no space left on device`, cause: "staging" });
    expect(afterTry(building(1), { state: "failed", why: "it broke" }, AT)).toMatchObject({ state: "failed", why: "it broke" });
  });

  it("waits a gap after a try staging lost, growing with each, before the next", () => {
    const lost = (tries: number): SoakBuild => ({ ...afterTry(building(tries), { again: "the hub restarted" }, AT) });
    const after = (b: SoakBuild, ms: number) => retryGapLeft(b, new Date(AT.getTime() + ms));
    // A wait for the agent inside the gap replaces the kept cause, and the gap holds all the same.
    const agentWait = { ...lost(1), cause: "agent" as const };
    expect([after(lost(1), RETRY_GAP_MS - 1), after(lost(1), RETRY_GAP_MS), after(lost(2), 2 * RETRY_GAP_MS - 1), after(lost(2), 2 * RETRY_GAP_MS), after(agentWait, RETRY_GAP_MS - 1), after(building(1), 0)]).toEqual([
      { why: "waiting 5 minutes after try 1, which staging lost, before the next", cause: "staging" },
      null,
      { why: "waiting 10 minutes after try 2, which staging lost, before the next", cause: "staging" },
      null,
      { why: "waiting 5 minutes after try 1, which staging lost, before the next", cause: "staging" },
      null,
    ]);
  });

  it("stands unrun where no try could start within its bound, saying what it waited on and whose that is", () => {
    const waiting = { ...freshBuild("fixture", "a".repeat(40), AT), why: "waiting for the cell's agent to run afk-cell 0.3.431", cause: "agent" as const };
    expect(startedTooLate(waiting, new Date(AT.getTime() + START_BY_MS - 1))).toBeNull();
    expect(startedTooLate(waiting, new Date(AT.getTime() + START_BY_MS + 1))).toMatchObject({ state: "unrun", why: "no try could start within 3 hours: waiting for the cell's agent to run afk-cell 0.3.431", cause: "agent" });
    expect(startedTooLate(building(1), new Date(AT.getTime() + 2 * START_BY_MS))).toBeNull();
  });
});

describe("when a try may start under the candidate's agent, and its peak across the try (AFK-12618)", () => {
  const chart = { running: "0.3.431", named: "0.3.431" };
  const settled = new Date(Date.parse(POD.startedAt) + SETTLE_MS);

  it("starts only under the chart this hub names, once the agent has run long enough that no upgrade ends it", () => {
    const at: [{ running: string | null; named: string | null }, Date][] = [
      [chart, settled],
      [chart, new Date(settled.getTime() - 1)],
      [{ running: "0.3.430", named: "0.3.431" }, settled],
      [{ running: null, named: "0.3.431" }, settled],
      [{ running: "0.3.431", named: null }, settled],
    ];
    expect(at.map(([c, when]) => notYetUnder(agent(), c, when))).toEqual([
      null,
      { why: expect.stringMatching(/to have run 2 minutes since its start at 2026-12-01T03:05:00.000Z/), cause: "agent" },
      { why: "waiting for the cell's agent to run afk-cell 0.3.431, the chart this release names (it runs 0.3.430)", cause: "agent" },
      { why: expect.stringMatching(/it runs a chart it hasn't said/), cause: "agent" },
      { why: expect.stringMatching(/for this hub to name an afk-cell chart/), cause: "staging" },
    ]);
  });

  it("reads the highest minute from the try's start's minute to its end, and none where the agent said none then", () => {
    const peaks = [
      { at: "2026-12-01T07:58:00.000Z", bytes: 900 },
      { at: "2026-12-01T08:00:00.000Z", bytes: 300 },
      { at: "2026-12-01T08:07:00.000Z", bytes: 700 },
      { at: "2026-12-01T08:20:00.000Z", bytes: 950 },
    ];
    expect(peakAcross(peaks, "2026-12-01T08:00:41.000Z", "2026-12-01T08:15:00.000Z")).toBe(700);
    expect(peakAcross(peaks, "2026-12-01T08:10:00.000Z", "2026-12-01T08:15:00.000Z")).toBeNull();
    expect(peakAcross(undefined, "2026-12-01T08:00:00.000Z", "2026-12-01T08:15:00.000Z")).toBeNull();
  });
});

describe("the source the hub image carries, as a release's tree (AFK-12618)", () => {
  it("is the hub image's own archive, or an absolute path a copy's proof names", () => {
    expect(sourceArchive({})).toBe("/app/source.tgz");
    expect(sourceArchive({ AFK_SOAK_BUILD_SOURCE: "/data/stand-in.tgz" })).toBe("/data/stand-in.tgz");
    expect(sourceArchive({ AFK_SOAK_BUILD_SOURCE: "stand-in.tgz" })).toBe("/app/source.tgz");
  });

  it("is the tree git writes of the same files, ignored ones included, with the chart's own text", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "soak-source-"));
    try {
      const src = path.join(dir, "src");
      mkdirSync(path.join(src, "deploy/cell/chart"), { recursive: true });
      writeFileSync(path.join(src, "deploy/cell/chart/Chart.yaml"), "name: afk-cell\nversion: 0.3.431\n");
      writeFileSync(path.join(src, ".gitignore"), "kept.log\n");
      writeFileSync(path.join(src, "kept.log"), "a stamped file an ignore names\n");
      execFileSync("tar", ["-C", src, "-czf", path.join(dir, "source.tgz"), "."], { cwd: dir });
      const got = await sourceTree(path.join(dir, "source.tgz"), path.join(dir, "out"));
      expect(got.chartYaml).toBe("name: afk-cell\nversion: 0.3.431\n");
      const git = (...args: string[]) => execFileSync("git", args, { cwd: src, encoding: "utf8" }).trim();
      git("init", "-q");
      git("add", "-A", "--force", ".");
      expect(got.tree).toBe(git("write-tree"));
      expect(execFileSync("git", ["--git-dir", got.gitDir, "ls-tree", "-r", "--name-only", got.tree], { cwd: dir, encoding: "utf8" }).trim().split("\n")).toEqual([".gitignore", "deploy/cell/chart/Chart.yaml", "kept.log"]);
    } finally {
      await removeTree(dir);
    }
  });
});

describe("the whole commit a build names (AFK-12618)", () => {
  const SHA = "3e6749018f69590f2a629dee8ccd0a701bb63dea";

  it("is the image's AFK_BUILD_COMMIT where it is 40 hex and starts the version the server reports, since the cell refuses anything shorter", () => {
    const read: [string | null, Record<string, string>][] = [
      ["3e6749018f69", { AFK_BUILD_COMMIT: SHA }],
      ["3e6749018f69", {}],
      ["3e6749018f69", { AFK_BUILD_COMMIT: "3e6749018f69" }],
      ["43c699bb139b", { AFK_BUILD_COMMIT: SHA }],
      [null, { AFK_BUILD_COMMIT: SHA }],
    ];
    expect(read.map(([version, env]) => buildCommit(version, env))).toEqual([SHA, null, null, null, null]);
  });

  it("where the image names none, keeps the version's build unrun once, saying why, and asks the cell nothing", async () => {
    const version = SHA.slice(0, 12).replace("3e67", "9a1b");
    await keepNoCommit("fixture", version);
    const first = JSON.parse((await getSetting(SOAK_BUILD_SETTING)) ?? "null") as SoakBuild;
    expect(first).toMatchObject({ commit: version, state: "unrun", why: expect.stringContaining("AFK_BUILD_COMMIT"), cause: "commit" });
    await keepNoCommit("fixture", version, new Date(Date.now() + 60_000));
    expect(JSON.parse((await getSetting(SOAK_BUILD_SETTING)) ?? "null")).toEqual(first);
  });
});

describe("the board's build, step by step (AFK-12618)", () => {
  type Built = Awaited<ReturnType<SoakBuildWorld["build"]>>;
  const kept = async () => JSON.parse((await getSetting(SOAK_BUILD_SETTING)) ?? "null") as SoakBuild;
  const world = (o: { busy?: number; heard?: number; pod?: () => CellAgentPod | null; chart?: { running: string | null; named: string | null }; build?: (args: Parameters<SoakBuildWorld["build"]>[1]) => Promise<Built> } = {}) => {
    const asked: Parameters<SoakBuildWorld["build"]>[1][] = [];
    // The agent says hello at every read here, so a try's end is always followed by one.
    const w: SoakBuildWorld = {
      cellOf: async () => ({ cellId: "cell-stg", clientId: "c-fixture" }),
      podOf: () => {
        const record = o.pod ? o.pod() : agent({ peaks: [{ at: new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString(), bytes: 400 * 2 ** 20 }] });
        return record ? { record, at: o.heard ?? Date.now() + 1 } : null;
      },
      chartOf: async () => o.chart ?? { running: "0.3.431", named: "0.3.431" },
      busy: async () => o.busy ?? 0,
      source: async () => ({ gitDir: "/nowhere", tree: "b".repeat(40), chartYaml: "name: afk-cell\nversion: 0.3.431\n" }),
      build: async (_cell, args) => {
        asked.push(args);
        if (o.build) return o.build(args);
        return { images: Object.fromEntries(args.images.map((i) => [i.name, { digest: `sha256:${"c".repeat(64)}` }])), chart: {}, output: "" };
      },
      sleep: async () => {},
    };
    return { w, asked };
  };
  const commit = () => Array.from({ length: 40 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

  it("waits for a quiet board, then builds the six release images for arm64 alone and the chart, and passes", async () => {
    const sha = commit();
    expect((await step("fixture", sha, world({ busy: 2 }).w)).state).toBe("waiting");
    expect(await kept()).toMatchObject({ commit: sha, state: "waiting", tries: 0, why: "waiting for no session to be mid-turn on the board", cause: "quiet" });
    // Under another chart than this hub names, nothing starts.
    expect((await step("fixture", sha, world({ chart: { running: "0.3.430", named: "0.3.431" } }).w)).state).toBe("waiting");
    expect(await kept()).toMatchObject({ state: "waiting", tries: 0, why: expect.stringContaining("to run afk-cell 0.3.431"), cause: "agent" });
    const { w, asked } = world();
    const s = await step("fixture", sha, w);
    expect(await kept()).toMatchObject({ state: "building", tries: 1, pod: POD, limitBytes: 2 ** 30 });
    await s.settled;
    const shapes = asked.map((a) => ({ ...a, names: a.images.map((i) => i.name), platforms: [...new Set(a.images.map((i) => JSON.stringify(i.platforms)))] }));
    expect(shapes).toMatchObject([{ purpose: "release", sha, offer: "b".repeat(40), clientId: "c-fixture", product: "fixture", chart: { path: "deploy/cell/chart", files: [] }, names: ["hub", "runner", "default", "builder", "shell", "agent"], platforms: [JSON.stringify(["linux/arm64"])] }]);
    expect(await kept()).toMatchObject({ state: "passed", why: null, limitBytes: 2 ** 30, endLimitBytes: 2 ** 30, peakBytes: 400 * 2 ** 20 });
    expect((await step("fixture", sha, w)).state).toBe("done");
  });

  it("waits while the board's run of afk's setup at the commit is still to end, and builds once it has (AFK-14021)", async () => {
    const sha = commit();
    let holds: string | null = "waiting for the board's run of afk's setup to end";
    const { w, asked } = world();
    w.setupHolds = async () => holds;
    expect((await step("fixture", sha, w)).state).toBe("waiting");
    expect(asked).toEqual([]);
    expect(await kept()).toMatchObject({ state: "waiting", tries: 0, why: "waiting for the board's run of afk's setup to end", cause: "staging" });
    holds = null;
    await (await step("fixture", sha, w)).settled;
    expect(asked).toHaveLength(1);
    expect(await kept()).toMatchObject({ state: "passed", tries: 1 });
  });

  it("counts its hours to start from the end of a setup run that held it past them, so a slow run never leaves it unrun (AFK-14021)", async () => {
    const sha = commit();
    let holds: string | null = "waiting for the board's run of afk's setup at abcdef0 to end";
    // Heard throughout the hours it is held.
    const { w, asked } = world({ heard: Date.now() + 5 * 3_600_000 });
    w.setupHolds = async () => holds;
    const t0 = Date.now();
    await step("fixture", sha, w, new Date(t0));
    expect((await step("fixture", sha, w, new Date(t0 + START_BY_MS + 60_000))).state).toBe("waiting");
    holds = null;
    const freed = new Date(t0 + START_BY_MS + 120_000);
    await (await step("fixture", sha, w, freed)).settled;
    expect(asked).toHaveLength(1);
    expect(await kept()).toMatchObject({ state: "passed", since: freed.toISOString() });
  });

  it("fails where the agent restarted across the build", async () => {
    const sha = commit();
    let calls = 0;
    const { w } = world({ pod: () => (calls++ === 0 ? agent() : agent({ restarts: 1, lastEnd: { reason: "OOMKilled", exitCode: 137, startedAt: null, finishedAt: null } })), build: async () => ({ images: {}, chart: null, output: "", lost: "its cell's agent restarted while it ran" }) });
    await (await step("fixture", sha, w)).settled;
    expect(await kept()).toMatchObject({ state: "failed", why: "the cell's agent restarted 1 time across the build, its last end OOMKilled, exit 137" });
  });

  it("builds again where staging kept a try from running, and stands unrun once its tries are spent", async () => {
    const sha = commit();
    // Heard throughout, so each look reads the agent fresh.
    const { w, asked } = world({ build: async () => ({ images: {}, chart: null, output: "", lost: "the hub restarted while it built" }), heard: Date.now() + 3_600_000 });
    // Each try 20 minutes after the last, past the growing gap after a lost one.
    for (let i = 1; i <= SOAK_BUILD_TRIES; i++) await (await step("fixture", sha, w, new Date(Date.now() + (i - 1) * 20 * 60_000))).settled;
    expect(asked).toHaveLength(SOAK_BUILD_TRIES);
    expect(await kept()).toMatchObject({ state: "unrun", tries: SOAK_BUILD_TRIES, why: expect.stringContaining("kept from running by staging itself") });
  });

  it("stands unrun as the agent's where the agent never came up or went silent, however busy the board was at the last look, and as the board's only where the agent was ready", async () => {
    const late = new Date(Date.now() + START_BY_MS + 60_000);
    const stood = async (o: Parameters<typeof world>[0]) => {
      const sha = commit();
      await step("fixture", sha, world(o).w);
      await step("fixture", sha, world(o).w, late);
      return (await kept()).cause;
    };
    const notUp = { running: "0.3.430", named: "0.3.431" };
    // An agent last heard 13 minutes ago, past the 12 it says hello within, as a pod that crashed before its hello leaves it.
    const silent = Date.now() - 13 * 60_000;
    const causes = [await stood({ chart: notUp }), await stood({ chart: notUp, busy: 2 }), await stood({ heard: silent, busy: 2 }), await stood({ heard: silent }), await stood({ busy: 2 })];
    expect(causes).toEqual(["agent", "agent", "agent", "agent", "quiet"]);
  });

  it("holds the gap after a lost try through a wait for the agent inside it, and tries again only once the gap has run", async () => {
    const sha = commit();
    const t0 = Date.now();
    await (await step("fixture", sha, world({ build: async () => ({ images: {}, chart: null, output: "", lost: "the hub restarted while it built" }) }).w, new Date(t0))).settled;
    // The agent's pod replaced under it: a new one started 60 s in, settling until 180 s in.
    const fresh = world({ pod: () => agent({ pod: "afk-cell-agent-7d9f-new", startedAt: new Date(t0 + 60_000).toISOString() }) });
    await step("fixture", sha, fresh.w, new Date(t0 + 90_000));
    const settling = await kept();
    await step("fixture", sha, fresh.w, new Date(t0 + 200_000));
    const ready = await kept();
    const next = await step("fixture", sha, fresh.w, new Date(t0 + RETRY_GAP_MS + 60_000));
    const tried = await kept();
    await next.settled;
    expect([settling, ready, tried].map((b) => ({ state: b.state, tries: b.tries, cause: b.cause }))).toEqual([
      { state: "waiting", tries: 1, cause: "agent" },
      { state: "waiting", tries: 1, cause: "staging" },
      { state: "building", tries: 2, cause: null },
    ]);
  });

  it("asks the cell to join a try a previous lifetime left building, rather than starting another", async () => {
    const sha = commit();
    const { w, asked } = world({ busy: 1 });
    await step("fixture", sha, world().w).then((s) => s.settled);
    // A fresh commit's build left building by a lifetime that ended.
    const { setSetting } = await import("./store/bound/settings");
    const other = commit();
    await setSetting(SOAK_BUILD_SETTING, JSON.stringify({ ...freshBuild("fixture", other), state: "building", tries: 1, startedAt: new Date().toISOString(), pod: POD, limitBytes: 2 ** 30 }));
    await (await step("fixture", other, w)).settled;
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ adopt: true, sha: other });
    expect(await kept()).toMatchObject({ state: "passed", tries: 1 });
  });

  describe("a try adopted by a new process that has heard no hello, as 82a883f's after the soak's restart (AFK-14008)", () => {
    const MIB = 2 ** 20;
    /** A try left building by the process before, adopted a minute into this one; the agent's first hello to it comes `helloAfterMin` minutes after the try's end, from `pod`, or never. */
    const adopted = async (helloAfterMin: number | null, pod = POD.pod) => {
      const sha = commit();
      const startedAt = new Date(Date.now() - 20 * 60_000).toISOString();
      const { setSetting } = await import("./store/bound/settings");
      await setSetting(SOAK_BUILD_SETTING, JSON.stringify({ ...freshBuild("fixture", sha), state: "building", tries: 1, startedAt, pod: POD, limitBytes: 2 ** 30 }));
      let waited = 0;
      const { w, asked } = world();
      w.podOf = () => {
        const record = helloAfterMin !== null && waited >= helloAfterMin * 60_000 ? agent({ pod, peaks: [{ at: startedAt, bytes: 261 * MIB }] }) : null;
        return record ? { record, at: Date.now() + 1 } : null;
      };
      w.sleep = async (ms) => {
        waited += ms;
      };
      await (await step("fixture", sha, w)).settled;
      expect(asked).toMatchObject([{ adopt: true, sha }]);
      return kept();
    };

    it("waits for the agent's first hello, 9 minutes after the try's end, and passes with its limit and peak read", async () => {
      expect(await adopted(9)).toMatchObject({ state: "passed", why: null, limitBytes: 2 ** 30, endLimitBytes: 2 ** 30, peakBytes: 261 * MIB });
    });

    it("builds again where no hello comes within the 12 minutes, never passing with its figures unsaid", async () => {
      expect(await adopted(null)).toMatchObject({ state: "waiting", cause: "staging", why: expect.stringContaining("said nothing of its pod afk-cell-agent-7d9f-abc within 12 minutes"), endLimitBytes: null, peakBytes: null });
      expect(await adopted(13)).toMatchObject({ state: "waiting", why: expect.stringContaining("said nothing of its pod") });
    });

    it("builds again where the first hello comes from another pod, as now", async () => {
      expect(await adopted(9, "afk-cell-agent-7d9f-new")).toMatchObject({ state: "waiting", why: expect.stringContaining("pod was replaced under it (afk-cell-agent-7d9f-abc to afk-cell-agent-7d9f-new)") });
    });
  });
});
