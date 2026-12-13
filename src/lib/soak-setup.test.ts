import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getSetting, setSetting } from "./store/bound/settings";
import { SOAK_BUILD_TRIES, SOAK_SETUP_SETTING, type SoakBuild, type SoakSetup } from "./domain/chrome-status";
import type { CellAgentPod } from "./cells/types";
import { KEEP_COPIED, KEEP_LINKED, KEEP_UNMOUNTED } from "../../cell-agent/templates.mts";
import { setupTook } from "./cells/checks";
import { parseChecks } from "./checks";
import { BUILDKIT_IDLE_MS, buildKitUp, freshRun, PODS, setupHoldsBuild, step, TRY_MS, type SoakSetupWorld } from "./soak-setup";
import { POD_DEADLINE_MS, probeFile, PROBE_CHECK } from "./soak-setup-pod";
import { COPIED, failureLine, LINKED, readPod, RESTORED, setupHow, setupTail, STAGED, TAIL_LINES, UNMOUNTED } from "./soak-setup-verdict";
import { freshBuild } from "./soak-build-verdict";

/**
 * A staging hub's run of afk's own setup in its cell (AFK-14021): pods until
 * one links the kept copy from its image, judged on that pod's setup and the
 * agent's own pod, staging's faults run again and then held.
 */

const POD = { pod: "afk-cell-agent-7d9f-abc", restarts: 0, startedAt: "2026-12-13T03:05:00.000Z" };
const agent = (o: Partial<CellAgentPod> = {}): CellAgentPod => ({ ...POD, lastEnd: null, limitBytes: 2 ** 30, ...o });

/** Setup's output as a pod hands it back, its kept copy's word first where it had one, and the hub's line on what setup did with it. */
const out = (lines: string[], keep: { restored?: boolean; staged?: boolean } = {}) =>
  ["[afk] /repos/afk: afk", "[afk] setup:", ...lines, setupTook({ setupMs: 1000, keep: { restored: !!keep.restored, staged: !!keep.staged, note: null } })!, "[afk] check:", ""].join("\n");

/** pnpm refusing the chmod of a bin whose target is a link into the read-only image (incident AFK-13976). */
const EROFS = [
  KEEP_LINKED,
  "",
  "Lockfile is up to date, resolution step is skipped",
  "Already up to date",
  " EROFS  EROFS: read-only file system, chmod '/work/node_modules/.pnpm/@anthropic-ai+sdk@0.120.0/node_modules/@anthropic-ai/sdk/bin/cli'",
  "",
  "pnpm: EROFS: read-only file system, chmod '/work/node_modules/.pnpm/@anthropic-ai+sdk@0.120.0/node_modules/@anthropic-ai/sdk/bin/cli'",
  "    at async chmod (node:internal/fs/promises:1804:10)",
  "    at async linkBin (/cache/corepack/v1/pnpm/10.34.9/dist/pnpm.cjs:103498:9)",
  "[afk] cpu: 1.0 s over 1.0 s, 1.01 CPUs; throttled 8 of 10 periods, 0.7 s; cpu.max 100000 100000; x86_64",
  "[afk] memory: anon peak 0.00 GiB, sampled each second; memory.peak 0.17 GiB; memory.max 3.00 GiB; held peak 0.02 GiB",
];
const pod = {
  staged: { state: "passed" as const, output: out(["Packages: +710", "Done in 58s"], { staged: true }) },
  fetched: { state: "passed" as const, output: out(["Lockfile is up to date", "Already up to date"], { restored: true }) },
  linked: { state: "passed" as const, output: out([KEEP_LINKED, "Lockfile is up to date", "Already up to date"], { restored: true }) },
  erofs: { state: "failed" as const, output: out(EROFS, { restored: true }) },
  unmounted: { state: "passed" as const, output: out([KEEP_UNMOUNTED, "Already up to date"], { restored: true }) },
};

describe("what a pod's setup did with the kept copy (AFK-14021)", () => {
  it("reads the agent's own words for the kept copy, so a reworded line there fails here", () => {
    expect([KEEP_LINKED.startsWith(LINKED), KEEP_UNMOUNTED.startsWith(UNMOUNTED), KEEP_COPIED.startsWith(COPIED)]).toEqual([true, true, true]);
    expect([setupTook({ setupMs: 1, keep: { restored: true, staged: false, note: null } })!.includes(RESTORED), setupTook({ setupMs: 1, keep: { restored: false, staged: true, note: null } })!.includes(STAGED)]).toEqual([true, true]);
  });

  it("tells linked, copied, fetched, staged and bare apart", () => {
    const bare = out(["Done"], {});
    expect([pod.linked, pod.unmounted, { output: out([KEEP_COPIED], { restored: true }) }, pod.fetched, pod.staged, { output: bare }].map((o) => setupHow(o.output))).toEqual(["linked", "unmounted", "copied", "fetched", "staged", "bare"]);
  });

  it("decides on a linked pod alone where setup passed, and fails on any pod whose setup failed, with setup's own tail", () => {
    expect(readPod(pod.linked)).toEqual({ decided: "passed" });
    expect(readPod(pod.fetched)).toEqual({ next: "fetched" });
    expect(readPod(pod.staged)).toEqual({ next: "staged" });
    const failed = readPod(pod.erofs);
    expect(failed).toMatchObject({ decided: "failed" });
    const tail = (failed as { tail: string }).tail.split("\n");
    expect(tail.at(-1)).toBe("    at async linkBin (/cache/corepack/v1/pnpm/10.34.9/dist/pnpm.cjs:103498:9)");
    expect(tail.some((l) => l.includes("EROFS: read-only file system, chmod"))).toBe(true);
    expect(tail.some((l) => l.startsWith("[afk] cpu") || l.startsWith("[afk] memory") || l.startsWith("[afk] setup took") || l === "[afk] setup:")).toBe(false);
    // A passed pod's tail keeps the kept copy's word, its headings gone.
    expect(setupTail(pod.linked.output).split("\n")).toEqual([KEEP_LINKED, "Lockfile is up to date", "Already up to date"]);
    expect(tail.length).toBeLessThanOrEqual(TAIL_LINES);
  });

  it("reads a pod that never ran setup to its end, a lost one, or a failure staging's reach words, as staging's", () => {
    const reads = [
      readPod({ state: "error", output: "[afk] the cell refused the pod: no room" }),
      readPod({ state: "timed_out", output: out(["Progress: resolved 10"]) }),
      readPod({ ...pod.linked, lineLost: { why: "preempted for higher-priority work", oom: false } }),
      readPod({ state: "failed", output: out([" ERR_PNPM_META_FETCH_FAIL  GET https://registry.npmjs.org/zod: request to https://registry.npmjs.org/zod failed, reason: socket hang up"]) }),
    ];
    expect(reads.map((r) => "lost" in r)).toEqual([true, true, true, true]);
    expect(reads[2]).toEqual({ lost: "the line lost its pod: preempted for higher-priority work" });
  });

  it("names the line of a tail that says what failed, else its last", () => {
    expect([failureLine("Lockfile is up to date\n ERR_PNPM_FROZEN_LOCKFILE  Cannot install\nmore"), failureLine("Already up to date\nsh: corepack: not found"), failureLine("one\ntwo"), failureLine("")]).toEqual(["ERR_PNPM_FROZEN_LOCKFILE  Cannot install", "sh: corepack: not found", "two", ""]);
  });

  it("keeps a tail's secrets out", () => {
    expect(setupTail(out(["npm ERR! 403 token ghp_" + "a".repeat(36) + " refused"]))).not.toContain("a".repeat(36));
  });
});

describe("the checks file a pod runs (AFK-14021)", () => {
  it("is the tree's own, its setup, image, env and keep as declared, with one check of true", () => {
    const text = readFileSync(path.join(__dirname, "../../.afk/checks.yaml"), "utf8");
    const file = probeFile(text);
    const own = parseChecks(text);
    expect({ setup: file.setup, image: file.image, env: file.env, keep: file.keep, memoryBytes: file.memoryBytes }).toEqual({ setup: own.setup, image: own.image, env: own.env, keep: own.keep, memoryBytes: own.memoryBytes });
    expect(file.setup.some((l) => l.includes("install --frozen-lockfile"))).toBe(true);
    expect(file.checks.map((c) => [c.name, c.run, c.needs])).toEqual([[PROBE_CHECK, "true", []]]);
  });

  it("refuses a file that keeps nothing of setup, or declares none", () => {
    expect(() => probeFile("image: node:24\nsetup: [npm ci]\nchecks: {}\n")).toThrow(/keeps nothing of setup/);
    expect(() => probeFile("image: node:24\nkeep: [node_modules]\nchecks: {}\n")).toThrow(/declares no setup/);
  });
});

describe("when a try may start, beside the board's build (AFK-14021)", () => {
  const AT = new Date("2026-12-13T09:00:00.000Z");
  const build = (o: Partial<SoakBuild>): SoakBuild => ({ ...freshBuild("release-proof", "a".repeat(40), AT), ...o });

  it("waits while the board builds its release, and until BuildKit has had its idle minutes after the build's end", () => {
    const ended = (ms: number) => build({ state: "passed", startedAt: AT.toISOString(), endedAt: new Date(AT.getTime() - ms).toISOString() });
    expect([buildKitUp(null, AT), buildKitUp(build({}), AT), buildKitUp(ended(BUILDKIT_IDLE_MS), AT)]).toEqual([null, null, null]);
    expect(buildKitUp(build({ state: "building", startedAt: AT.toISOString() }), AT)).toMatchObject({ cause: "staging", why: expect.stringContaining("build of its release to end") });
    expect(buildKitUp(ended(BUILDKIT_IDLE_MS - 1), AT)).toMatchObject({ cause: "staging", why: expect.stringContaining("open BuildKit to stand at zero") });
    // A build that waits again after a lost try ended its try, so BuildKit's idle minutes run from that end.
    expect(buildKitUp(build({ state: "waiting", tries: 1, startedAt: AT.toISOString(), endedAt: new Date(AT.getTime() - 60_000).toISOString() }), AT)).toMatchObject({ cause: "staging" });
  });

  it("holds the build of a commit until the run at that commit stands judged, only where the board runs one", async () => {
    const sha = "c".repeat(40);
    const before = process.env.AFK_SOAK_SETUP;
    try {
      delete process.env.AFK_SOAK_SETUP;
      expect(await setupHoldsBuild(sha)).toBeNull();
      process.env.AFK_SOAK_SETUP = "release-proof";
      await setSetting(SOAK_SETUP_SETTING, JSON.stringify(freshRun("release-proof", sha)));
      expect(await setupHoldsBuild(sha)).toMatch(/afk's setup at ccccccc to end/);
      await setSetting(SOAK_SETUP_SETTING, JSON.stringify({ ...freshRun("release-proof", sha), state: "failed" }));
      expect(await setupHoldsBuild(sha)).toBeNull();
      // A newer commit, whose run hasn't been kept yet, is held too: the run goes first.
      expect(await setupHoldsBuild("d".repeat(40))).not.toBeNull();
    } finally {
      if (before === undefined) delete process.env.AFK_SOAK_SETUP;
      else process.env.AFK_SOAK_SETUP = before;
    }
  });
});

describe("the board's run of afk's setup, step by step (AFK-14021)", () => {
  type Ran = Awaited<ReturnType<SoakSetupWorld["runPod"]>>;
  const kept = async () => JSON.parse((await getSetting(SOAK_SETUP_SETTING)) ?? "null") as SoakSetup;
  const world = (pods: Ran[], o: { pod?: () => CellAgentPod | null; build?: SoakBuild | null; heard?: number } = {}) => {
    const asked: string[] = [];
    const published: string[] = [];
    const slept: number[] = [];
    let n = 0;
    const w: SoakSetupWorld = {
      cellOf: async () => ({ cellId: "cell-stg", clientId: "c-fixture" }),
      podOf: () => {
        const record = o.pod ? o.pod() : agent();
        return record ? { record, at: o.heard ?? Date.now() + 1 } : null;
      },
      chartOf: async () => ({ running: "0.3.470", named: "0.3.470" }),
      build: async () => o.build ?? null,
      source: async () => ({ gitDir: "/nowhere", tree: "b".repeat(40) }),
      runPod: async (_product, _source, keepAs, _signal) => {
        asked.push(keepAs);
        return pods[Math.min(n++, pods.length - 1)];
      },
      publish: async (keepAs) => {
        published.push(keepAs);
      },
      sleep: async (ms) => {
        slept.push(ms);
      },
    };
    return { w, asked, published, slept };
  };
  const commit = () => Array.from({ length: 40 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

  it("stages from nothing, publishes it, fetches while the image is made, and passes once a pod links it", async () => {
    const sha = commit();
    const { w, asked, published, slept } = world([pod.staged, pod.fetched, pod.linked]);
    const s = await step("release-proof", sha, w);
    expect(await kept()).toMatchObject({ commit: sha, state: "running", tries: 1, pod: POD });
    await s.settled;
    const keepAs = `${PROBE_CHECK}-${sha.slice(0, 12)}-1`;
    expect({ asked, published, slept }).toEqual({ asked: [keepAs, keepAs, keepAs], published: [keepAs], slept: [60_000] });
    expect(await kept()).toMatchObject({ state: "passed", why: null, pods: ["staged", "fetched", "linked"], tail: expect.stringContaining("Already up to date") });
    expect((await step("release-proof", sha, w)).state).toBe("done");
  });

  it("fails where setup failed through the linked copy, naming setup's tail, the image made at once where the cell kept it", async () => {
    const sha = commit();
    const { w, asked } = world([pod.erofs]);
    await (await step("release-proof", sha, w)).settled;
    expect(asked).toHaveLength(1);
    const run = await kept();
    expect(run).toMatchObject({ state: "failed", pods: ["linked"], why: expect.stringContaining("setup failed through the kept copy linked from its image") });
    expect(run.tail).toContain("EROFS: read-only file system, chmod");
    // Its first line names the error, which soak:setup's own line shows; its last, where pnpm failed.
    expect(run.why!.split("\n")[0]).toBe("setup failed through the kept copy linked from its image: EROFS  EROFS: read-only file system, chmod '/work/node_modules/.pnpm/@anthropic-ai+sdk@0.120.0/node_modules/@anthropic-ai/sdk/bin/cli'");
    expect(run.why).toContain("linkBin");
  });

  it("fails where setup failed in a pod that never linked: the agent rendered it", async () => {
    const sha = commit();
    await (await step("release-proof", sha, world([{ state: "failed", output: out(["sh: 1: corepack: not found"]) }]).w)).settled;
    expect(await kept()).toMatchObject({ state: "failed", pods: ["bare"], why: expect.stringContaining("in a pod that kept nothing first") });
  });

  it("fails where the agent restarted across the try, whatever the pods said", async () => {
    const sha = commit();
    let calls = 0;
    const { w } = world([pod.linked], { pod: () => (calls++ === 0 ? agent() : agent({ restarts: 1, lastEnd: { reason: "OOMKilled", exitCode: 137, startedAt: null, finishedAt: null } })) });
    await (await step("release-proof", sha, w)).settled;
    expect(await kept()).toMatchObject({ state: "failed", why: "the cell's agent restarted 1 time across the run, its last end OOMKilled, exit 137" });
  });

  it("runs again where a linked pod passed but the agent said nothing of its pod after the run, as the build does (AFK-14008)", async () => {
    const sha = commit();
    let calls = 0;
    const { w } = world([pod.linked], { pod: () => (calls++ === 0 ? agent() : null) });
    await (await step("release-proof", sha, w)).settled;
    expect(await kept()).toMatchObject({ state: "waiting", tries: 1, cause: "staging", why: expect.stringMatching(/said nothing of its pod .* the agent's restarts across it are unsaid/) });
  });

  it("runs again where staging lost a pod, no node mounted the image, or no pod linked, and stands unrun once its tries are spent", async () => {
    const cases: [Ran[], RegExp][] = [
      [[{ state: "error", output: "[afk] the cell refused the pod: no room" }], /its pod ended error/],
      [[pod.unmounted], /no image of the kept copy to link \(unmounted\)/],
      [[pod.fetched], new RegExp(`no pod linked the kept copy from its image within ${PODS} pods`)],
    ];
    for (const [pods, why] of cases) {
      const sha = commit();
      const { w, asked } = world(pods, { heard: Date.now() + 3_600_000 });
      await (await step("release-proof", sha, w)).settled;
      expect(await kept()).toMatchObject({ state: "waiting", tries: 1, cause: "staging", why: expect.stringMatching(why) });
      if (pods[0] === pod.fetched) expect(asked).toHaveLength(PODS);
    }
    const sha = commit();
    const { w } = world([{ state: "error", output: "[afk] the cell refused the pod: no room" }], { heard: Date.now() + 3_600_000 });
    for (let i = 1; i <= SOAK_BUILD_TRIES; i++) await (await step("release-proof", sha, w, new Date(Date.now() + (i - 1) * 20 * 60_000))).settled;
    expect(await kept()).toMatchObject({ state: "unrun", tries: SOAK_BUILD_TRIES, cause: "staging" });
  });

  it("runs again where its pods run past the try's own bound, the pod under way stopped", async () => {
    const sha = commit();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let seen: AbortSignal | null = null;
      const { w } = world([pod.linked], { heard: Date.now() + 3_600_000 });
      w.runPod = (_p, _s, _k, signal) => {
        seen = signal;
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ state: "error", output: "[afk] stopped" })));
      };
      const s = await step("release-proof", sha, w);
      await vi.advanceTimersByTimeAsync(TRY_MS);
      await s.settled;
      expect(seen!.aborted).toBe(true);
      expect(await kept()).toMatchObject({ state: "waiting", tries: 1, cause: "staging", why: expect.stringContaining(`the try ran past its ${TRY_MS / 60_000} minutes`) });
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts no try while the open BuildKit may stand, and none under another chart than this hub names", async () => {
    const sha = commit();
    const building = { ...freshBuild("release-proof", "a".repeat(40)), state: "building" as const, startedAt: new Date().toISOString() };
    const { w, asked } = world([pod.linked], { build: building });
    expect((await step("release-proof", sha, w)).state).toBe("waiting");
    expect(asked).toEqual([]);
    expect(await kept()).toMatchObject({ state: "waiting", tries: 0, cause: "staging", why: expect.stringContaining("build of its release to end") });
  });

  it("waits out a lost try's last pod, which can be asked as late as the try's own bound, before the next try", async () => {
    const sha = commit();
    const t0 = Date.now();
    // Lost 30 minutes in, past its first pods: its last may stand until its start, the try's bound and a pod's deadline.
    await setSetting(SOAK_SETUP_SETTING, JSON.stringify({ ...freshRun("release-proof", sha), state: "running", tries: 1, startedAt: new Date(t0 - 30 * 60_000).toISOString(), pod: POD }));
    const { w, asked } = world([pod.linked], { heard: t0 + 5 * 3_600_000 });
    await step("release-proof", sha, w, new Date(t0));
    const at = (fromStart: number) => new Date(t0 - 30 * 60_000 + fromStart);
    expect((await step("release-proof", sha, w, at(POD_DEADLINE_MS + 60_000))).state).toBe("waiting");
    expect((await step("release-proof", sha, w, at(TRY_MS + POD_DEADLINE_MS - 60_000))).state).toBe("waiting");
    expect(asked).toEqual([]);
    expect(await kept()).toMatchObject({ podUntil: at(TRY_MS + POD_DEADLINE_MS).toISOString(), why: expect.stringContaining("to reach its deadline") });
    await (await step("release-proof", sha, w, at(TRY_MS + POD_DEADLINE_MS + 60_000))).settled;
    expect(asked).toHaveLength(1);
  });

  it("reads a try a previous lifetime left running as lost to staging, and starts another", async () => {
    const sha = commit();
    await setSetting(SOAK_SETUP_SETTING, JSON.stringify({ ...freshRun("release-proof", sha), state: "running", tries: 1, startedAt: new Date(Date.now() - 60_000).toISOString(), pod: POD }));
    const { w, asked } = world([pod.linked], { heard: Date.now() + 5 * 3_600_000 });
    // The gap after the lost try runs first, then the lost try's pod has to its deadline, so no two stand at once.
    expect((await step("release-proof", sha, w)).state).toBe("waiting");
    expect(await kept()).toMatchObject({ state: "waiting", tries: 1, why: expect.stringContaining("waiting 5 minutes after try 1") });
    expect((await step("release-proof", sha, w, new Date(Date.now() + 6 * 60_000))).state).toBe("waiting");
    expect(await kept()).toMatchObject({ state: "waiting", tries: 1, cause: "staging", why: expect.stringMatching(/^waiting until .* for the pod the try before this hub's restart asked for to reach its deadline/) });
    expect(asked).toEqual([]);
    await (await step("release-proof", sha, w, new Date(Date.now() + TRY_MS + POD_DEADLINE_MS))).settled;
    expect(asked).toHaveLength(1);
    expect(await kept()).toMatchObject({ state: "passed", tries: 2 });
  });
});
