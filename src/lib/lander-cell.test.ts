/**
 * Checks on a hub, run as pods in the cell that serves the client (AFK-812),
 * the files and test reports those pods hand back included.
 *
 * One of the lander's test files, split from one by subject (AFK-4132). The
 * stand-ins every one of them opens with, and their shared world, are in
 * lander-stand-ins.ts and lander-testing.ts.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as storeCells from "./store/bound/cells";
import * as storeClients from "./store/bound/clients";
import * as storeDeliveries from "./store/bound/deliveries";
import * as storeLandings from "./store/bound/landings";
import * as storeProducts from "./store/bound/products";
import * as storeVulnerabilities from "./store/bound/vulnerabilities";
import { EMPTY_TREE, recorded } from "./check-place";
import { LANDER_ROOT } from "./repo-path";
import { theirRuns, landingReport, AUTHOR, CELL_SCAN_FINDINGS, git, commit, push, watchTails, land, cellWorld, fakeCell } from "./lander-testing";
import { pathsOf, readChange } from "./landing-change";
import { queueScheduledCheck } from "./lander";
import { landingEnd } from "./landing-wait";
import { ask, requeueing, triesOf, until } from "./lander-pulls-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
await vi.hoisted(async () => await import("./lander-stand-ins"));


// Each case runs real git, dozens of processes, so a starved host takes it
// past the suite's 15 s (AFK-2468). In a cell pod at 2 CPUs beside eight busy
// loops, one run at 15 s timed out five cases at 15.07 to 15.16 s; two runs at
// 60 s passed whole, with 5 and 14 cases past 15 s, the slowest at 34 and 51 s.
vi.setConfig({ testTimeout: 60_000 });

// The stand-ins, lander-stand-ins.ts says what each is for. Every
// lander-*.test.ts file opens with the same seven, so each of its cases runs
// over the stand-ins it always had. vitest takes a vi.mock in any module, so a
// shared module imported first could hold them, as cells/sessions.fixture.ts
// holds its file's (AFK-9566).
vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

describe("on a hub, checks run as pods in the cell that serves the client (AFK-812)", () => {
  const CHECKS = [
    "image: alpine:3",
    "memory: 1g",
    "setup: [echo setup]",
    "checks:",
    "  ok: { run: test -s README.md, cpu: 1500m, memory: 512m, repos: { app: main } }",
    "  web:",
    "    run: wget -qO- http://site:8080/",
    "    services: { site: { image: busybox:1.36, ports: [8080], health: 'true', memory: 64m } }",
    "  built: { build: { context: . }, run: 'true' }",
    "",
  ].join("\n");

  const hubWorld = (checks: string, files: Record<string, string> = {}) => cellWorld({ ...files, ".afk/checks.yaml": checks });

  it("sends each check to the cell with the candidate's tree, its resources and its services, and builds its own image there", async () => {
    const w = await hubWorld(CHECKS);
    const asked = await fakeCell(w.cellId);
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-812", "cells");

    const done = await land(w.product.id, "AFK-812", "cells");
    expect(done.state).toBe("landed");
    const runs = Object.fromEntries((await theirRuns(done.id)).map((r) => [r.name, r]));
    // No setup run of its own: setup ran in each check's pod.
    expect(Object.keys(runs).sort()).toEqual(["built", "ok", "web"]);
    expect(runs.ok.state).toBe("passed");
    expect(runs.ok.output).toContain("[afk] setup:\nsetup");
    expect(runs.ok.output).toMatch(/\/repos\/app: app at [0-9a-f]{12} \(main\)/);
    // A check's own image is built in the cell from main's tree, and the pod runs it by digest (AFK-638).
    // For the platform of the pool its pod lands on, which the pod is pinned to and its line names (AFK-12328).
    expect(runs.built).toMatchObject({ state: "passed", output: expect.stringMatching(/check-built: Dockerfile at app [0-9a-f]{12}, built in the cell for linux\/amd64, sha256:/) });
    expect(asked.built).toEqual([expect.objectContaining({ purpose: "check", clientId: w.client.id, images: [expect.objectContaining({ name: "built", context: "." })], pod: {} })]);
    expect(asked.find((a) => a.args.run === "true")!.args).toMatchObject({ image: `zot.cell/products/${w.product.slug}/check-built@sha256:${"c".repeat(64)}`, arch: "amd64" });
    // A check whose image names no `build:` is placed as before.
    expect(asked.find((a) => a.args.run === "test -s README.md")!.args).not.toHaveProperty("arch");

    const ok = asked.find((a) => a.args.run === "test -s README.md")!;
    expect(ok.files).toEqual(expect.arrayContaining(["README.md", "x.txt", ".afk/checks.yaml"]));
    expect(ok.args).toMatchObject({ clientId: w.client.id, image: "alpine:3", setupImage: "alpine:3", setup: "set -e\necho setup", memoryBytes: 512 * 1024 ** 2, cpuMillis: 1500, setupMemoryBytes: 1024 ** 3 });
    expect(ok.args.env).toMatchObject({ CI: "1", AFK_CHECK: "ok" });
    expect(ok.args.repos).toEqual([{ name: "app", tree: expect.any(String) }]);
    const web = asked.find((a) => a.args.run.startsWith("wget"))!;
    expect(web.args.services).toEqual([expect.objectContaining({ name: "site", image: "busybox:1.36", ports: [8080], health: "true", memoryBytes: 64 * 1024 ** 2 })]);
    expect(web.args.env).toMatchObject({ SITE_HOST: "site", SITE_PORT: "8080" });
    // Only the lander's own secrets scan asks for the cell's own pool, so it never waits on the check pods' pool for a node (AFK-5380).
    expect(asked.scans.length).toBeGreaterThan(0);
    expect(asked.scans.every((a) => a.cellPool === true)).toBe(true);
    expect(asked.every((a) => !("cellPool" in a.args))).toBe(true);
    // The trees are withdrawn once the checks end.
    const { offeredTree } = await import("./cells/checks");
    expect(offeredTree(w.cellId, ok.args.tree)).toBeNull();
  });

  describe("a check that hands files back (AFK-2585)", () => {
    const HAND_BACK = (run: string) => `image: alpine:3\nchecks:\n  gen: { run: ${run}, hands_back: [gen, "!gen/keep/**"] }\n`;
    const MAIN = { "gen/out.txt": "stale\n", "gen/old.txt": "old\n", "gen/keep/a.txt": "kept\n" };
    const handBackDirs = (w: { product: { slug: string } }) => {
      const trees = path.join(LANDER_ROOT, w.product.slug, ".trees");
      return existsSync(trees) ? readdirSync(trees).filter((d) => d.startsWith("handback-")) : [];
    };
    async function handWorld(run: string) {
      return await hubWorld(HAND_BACK(run), MAIN);
    }

    it("asks the pod for its files and lands them as the lander's own commit on top of the change", async () => {
      const w = await handWorld("handback-ok");
      const asked = await fakeCell(w.cellId);
      commit(w.work, "x.txt", "x\n", "X");
      push(w.bare, w.work, "AFK-2585", "cell-regen");
      const done = await land(w.product.id, "AFK-2585", "cell-regen");
      expect(done.state).toBe("landed");
      expect(asked.find((a) => a.args.run === "handback-ok")!.args.handsBack).toBe(true);
      const head = git(w.repo.localPath, "rev-parse", "HEAD");
      expect(done.result?.regenerated).toEqual({ sha: head, checks: ["gen"], paths: ["gen/old.txt", "gen/out.txt"] });
      expect(git(w.repo.localPath, "log", "-1", "--format=%s", "HEAD~1")).toBe("X");
      expect(git(w.repo.localPath, "show", "--name-status", "--format=", "HEAD").split("\n")).toEqual(["D\tgen/old.txt", "M\tgen/out.txt"]);
      expect(readFileSync(path.join(w.repo.localPath, "gen/out.txt"), "utf8")).toBe("regenerated\n");
      expect(handBackDirs(w)).toEqual([]);
    });

    it("lands a packed hand-back as its files' own bytes, and asks the pod to pack (AFK-12596)", async () => {
      const w = await handWorld("handback-packed");
      const asked = await fakeCell(w.cellId);
      commit(w.work, "x.txt", "x\n", "X");
      push(w.bare, w.work, "AFK-12596", "cell-packed");
      const done = await land(w.product.id, "AFK-12596", "cell-packed");
      expect(done.state).toBe("landed");
      expect(asked.find((a) => a.args.run === "handback-packed")!.args).toMatchObject({ handsBack: true, packHandBack: true });
      const landed = { out: readFileSync(path.join(w.repo.localPath, "gen/out.txt"), "utf8"), old: existsSync(path.join(w.repo.localPath, "gen/old.txt")), dirs: handBackDirs(w) };
      expect(landed).toEqual({ out: "regenerated\n", old: false, dirs: [] });
    });

    it("fails, as the change's, a packed hand-back that unpacks past what a cell returns, and lands nothing (AFK-12596)", async () => {
      const w = await handWorld("handback-bomb");
      await fakeCell(w.cellId);
      commit(w.work, "x.txt", "x\n", "X");
      push(w.bare, w.work, "AFK-12596", "cell-bomb");
      const before = git(w.repo.localPath, "rev-parse", "HEAD");
      const done = await land(w.product.id, "AFK-12596", "cell-bomb");
      expect(done.state).toBe("failed");
      const [gen] = (await theirRuns(done.id)).filter((r) => r.name === "gen");
      expect(gen).toMatchObject({ state: "failed", output: expect.stringContaining("[afk] the check passed, but the check handed back files that unpack to more than 64 MiB, which no cell returns: commit what the check regenerates on the branch, so its landing hands nothing back") });
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
      expect(handBackDirs(w)).toEqual([]);
    });

    it("refuses a hand-back outside what the check owns, as on Colima, and lands nothing", async () => {
      const w = await handWorld("handback-stray");
      await fakeCell(w.cellId);
      commit(w.work, "x.txt", "x\n", "X");
      push(w.bare, w.work, "AFK-2585", "cell-stray");
      const before = git(w.repo.localPath, "rev-parse", "HEAD");
      const done = await land(w.product.id, "AFK-2585", "cell-stray");
      expect(done.state).toBe("failed");
      expect(done.result?.error).toMatch(/the check gen handed back elsewhere\.txt, outside what its hands_back: owns .*Fix the check's hand-back/);
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
      expect(handBackDirs(w)).toEqual([]);
    });

    it("refuses a path out of the repo or a link before writing anything", async () => {
      for (const run of ["handback-escape", "handback-link"]) {
        const w = await handWorld(run);
        await fakeCell(w.cellId);
        commit(w.work, "x.txt", "x\n", "X");
        push(w.bare, w.work, "AFK-2585", `cell-${run}`);
        const done = await land(w.product.id, "AFK-2585", `cell-${run}`);
        expect(done.state).toBe("failed");
        const [gen] = (await theirRuns(done.id)).filter((r) => r.name === "gen");
        expect(gen).toMatchObject({ state: "failed", output: expect.stringMatching(run === "handback-link" ? /handed back gen\/link, which is not a plain file/ : /handed back \.\.\/escaped\.txt, outside what its hands_back: owns/) });
        expect(existsSync(path.join(LANDER_ROOT, w.product.slug, "escaped.txt"))).toBe(false);
        expect(handBackDirs(w)).toEqual([]);
      }
    });

    it("refuses a hand-back through a link the change committed, writing nothing outside the clone", async () => {
      const w = await handWorld("handback-ok");
      await fakeCell(w.cellId);
      const outside = mkdtempSync(path.join(tmpdir(), "afk-outside-"));
      writeFileSync(path.join(outside, "out.txt"), "untouched\n");
      // The branch swaps gen/ for a link out of the checkout.
      git(w.work, "rm", "-rq", "gen");
      symlinkSync(outside, path.join(w.work, "gen"));
      git(w.work, "add", "gen");
      git(w.work, ...AUTHOR, "commit", "-qm", "Link gen out");
      push(w.bare, w.work, "AFK-2585", "cell-link");
      const before = git(w.repo.localPath, "rev-parse", "HEAD");
      const done = await land(w.product.id, "AFK-2585", "cell-link");
      expect(done.state).toBe("failed");
      expect(done.result?.error).toMatch(/handed back gen\/out\.txt \(through gen\), gen\/old\.txt \(through gen\), which run through a link in the change/);
      expect(readFileSync(path.join(outside, "out.txt"), "utf8")).toBe("untouched\n");
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
    });

    it("reads an agent from before, which sends no hand-back, as one that only verifies: the stale copy is refused", async () => {
      const w = await handWorld("handback-ok");
      await fakeCell(w.cellId, { olderAgent: true });
      commit(w.work, "x.txt", "x\n", "X");
      push(w.bare, w.work, "AFK-2585", "cell-older");
      const before = git(w.repo.localPath, "rev-parse", "HEAD");
      const done = await land(w.product.id, "AFK-2585", "cell-older");
      expect(done.state).toBe("failed");
      expect(done.result?.error).toMatch(/^gen failed/);
      expect(done.result?.regenerated).toBeUndefined();
      const [gen] = (await theirRuns(done.id)).filter((r) => r.name === "gen");
      expect(gen.output).toContain("gen/out.txt is stale");
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
    });
  });

  describe("a check's test report, handed back by its pod (AFK-3178)", () => {
    const REPORTING = (run: string) => `image: alpine:3\nchecks:\n  suite: { run: ${run}, report: test-results/vitest.json }\n`;

    it("asks the pod for the report, files the flaky test's fix todo, and adds the next landing's sighting to it", async () => {
      const w = await hubWorld(REPORTING("report-ok"));
      const asked = await fakeCell(w.cellId);
      commit(w.work, "a.txt", "a\n", "a");
      push(w.bare, w.work, "AFK-1", "one");
      const first = await land(w.product.id, "AFK-1", "one");
      expect(first.state).toBe("landed");
      expect(asked.find((a) => a.args.run === "report-ok")!.args.report).toBe("test-results/vitest.json");
      const flaky = first.result!.flaky as { check: string; todo: string; filed: boolean }[];
      expect(flaky).toEqual([{ check: "suite", file: "src/memo.test.ts", name: "a memo › reads once", todo: expect.any(String), filed: true }]);
      expect(first.result!.reportsUnread).toBeUndefined();
      const [suite] = (await theirRuns(first.id)).filter((r) => r.name === "suite");
      expect(suite.output).not.toContain("isn't read in a cell");
      commit(w.work, "b.txt", "b\n", "b");
      push(w.bare, w.work, "AFK-2", "two");
      const second = await land(w.product.id, "AFK-2", "two");
      expect(second.result!.flaky).toEqual([{ ...flaky[0], filed: false }]);
      expect((await storeProducts.getTodo(flaky[0].todo))!.body).toContain(`landing ${second.id.slice(0, 8)} of \`s/AFK-2/two\``);
    });

    it("reads the report of a check that failed, which still fails the landing", async () => {
      const w = await hubWorld(REPORTING("report-red"));
      await fakeCell(w.cellId);
      commit(w.work, "a.txt", "a\n", "a");
      push(w.bare, w.work, "AFK-3", "red");
      const l = await land(w.product.id, "AFK-3", "red");
      expect(l.state).toBe("failed");
      expect(l.result!.flaky).toEqual([expect.objectContaining({ name: "a memo › reads once", filed: true })]);
    });

    it("says an agent from before sent no report, and lands as the check passed", async () => {
      const w = await hubWorld(REPORTING("report-ok"));
      await fakeCell(w.cellId, { olderAgent: true });
      commit(w.work, "a.txt", "a\n", "a");
      push(w.bare, w.work, "AFK-4", "older");
      const l = await land(w.product.id, "AFK-4", "older");
      expect(l.state).toBe("landed");
      expect(l.result!.reportsUnread).toEqual(["suite: the cell's agent is older than the afk-cell that hands a report back (AFK-3178), so its report at test-results/vitest.json wasn't read"]);
    });
  });

  it("refuses what cells don't run, which fails the landing", async () => {
    // A Mac check's services are held in the cell (AFK-3650), but two on one port can't share its pod's loopback.
    const w = await hubWorld("image: alpine:3\nchecks:\n  ios: { where: mac, mac: { kind: test, scheme: App }, services: { pg: { image: postgres:17, ports: [5432] }, pg2: { image: postgres:17, ports: [5432] } } }\n");
    await fakeCell(w.cellId);
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-812", "cells-refuse");
    const done = await land(w.product.id, "AFK-812", "cells-refuse");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/^ios error/);
    const [ios] = await theirRuns(done.id);
    expect(ios).toMatchObject({ state: "error", output: expect.stringContaining("both listen on 5432") });
  });

  it("ends a landing at its first failed pod: stops waiting on the rest, asks the cell to remove them, and never sends a lane's next (AFK-2483)", async () => {
    const w = await hubWorld("image: alpine:3\nchecks:\n  bad: { run: exit-1 after-slow, lane: quick }\n  after: { run: echo fine, lane: quick }\n  suite: slow-suite\n");
    const asked = await fakeCell(w.cellId);
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-2483", "cell-stop");
    const done = await land(w.product.id, "AFK-2483", "cell-stop");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/^bad failed, after stopped, suite stopped: nothing landed/);
    expect(done.result?.infrastructure).toBeUndefined();
    const runs = Object.fromEntries((await theirRuns(done.id)).map((r) => [r.name, r]));
    expect(runs.bad.state).toBe("failed");
    expect(runs.suite).toMatchObject({ state: "stopped", output: expect.stringContaining("[afk] stopped: bad failed first") });
    // The lane's next was never sent: recorded stopped at once, why its output.
    expect(runs.after).toMatchObject({ state: "stopped", output: expect.stringMatching(/^\[afk\] stopped: bad failed first/) });
    expect(asked.map((a) => a.args.run).sort()).toEqual(["exit-1 after-slow", "slow-suite"]);
    const suitePod = asked.find((a) => a.args.run === "slow-suite")!.args;
    await vi.waitFor(() => expect(asked.stopped).toEqual([{ clientId: w.client.id, name: suitePod.name }]));
  });

  describe("a check that declares shards: N (AFK-4129)", () => {
    const SHARDED = (run: string) => `image: alpine:3\nchecks:\n  types: { run: echo fine }\n  test: { run: ${run}, shards: 3, report: test-results/vitest.json }\n`;

    it("runs N pods side by side, each told AFK_SHARD and AFK_SHARDS, each a run of its own whose report the lander reads, and lands once every shard passed", async () => {
      const w = await hubWorld(SHARDED("shard-ok"));
      const asked = await fakeCell(w.cellId);
      commit(w.work, "a.txt", "a\n", "a");
      push(w.bare, w.work, "AFK-4129", "shards");
      const done = await land(w.product.id, "AFK-4129", "shards");
      expect(done.state).toBe("landed");
      const pods = asked.filter((a) => a.args.run === "shard-ok").map((a) => a.args);
      expect(pods.map((p) => [p.env.AFK_CHECK, p.env.AFK_SHARD, p.env.AFK_SHARDS]).sort()).toEqual([["test", "1", "3"], ["test", "2", "3"], ["test", "3", "3"]]);
      expect(new Set(pods.map((p) => p.name)).size).toBe(3);
      expect(asked.find((a) => a.args.run === "echo fine")!.args.env.AFK_SHARD).toBeUndefined();
      // Each shard is a run of its own, under the check's name, with its own place, output and shard.
      const runs = (await theirRuns(done.id)).filter((r) => r.name === "test").sort((a, b) => a.shard!.index - b.shard!.index);
      expect(runs.map((r) => [r.state, r.shard, r.output])).toEqual([1, 2, 3].map((n) => ["passed", { index: n, count: 3 }, `shard ${n} of 3: fine`]));
      expect((await storeLandings.lastCheckRun(w.product.id, w.repo.name, "types"))!.shard).toBeNull();
      // Each shard's report was read: each names a flaky test of its own.
      const flaky = (done.result!.flaky as { check: string; file: string }[]).map((f) => [f.check, f.file]).sort();
      expect(flaky).toEqual([["test", "src/s1.test.ts"], ["test", "src/s2.test.ts"], ["test", "src/s3.test.ts"]]);
      // land's answer names each shard.
      expect(((await landingReport((await storeLandings.getLanding(done.id))!)).checks as { name: string }[]).map((c) => c.name).sort()).toEqual(["test 1 of 3", "test 2 of 3", "test 3 of 3", "types"]);
    });

    it("fails where one shard fails, naming it, and stops the shards still running", async () => {
      const w = await hubWorld(SHARDED("shard-red"));
      const asked = await fakeCell(w.cellId);
      commit(w.work, "a.txt", "a\n", "a");
      push(w.bare, w.work, "AFK-4129", "shard-red");
      const done = await land(w.product.id, "AFK-4129", "shard-red");
      expect(done.state).toBe("failed");
      expect(done.result?.error).toMatch(/^test 2 of 3 failed, test 1 of 3 stopped, test 3 of 3 stopped: nothing landed/);
      const runs = (await theirRuns(done.id)).filter((r) => r.name === "test").sort((a, b) => a.shard!.index - b.shard!.index);
      expect(runs.map((r) => r.state)).toEqual(["stopped", "failed", "stopped"]);
      expect(runs[0].output).toContain("[afk] stopped: test 2 of 3 failed first");
      const others = asked.filter((a) => a.args.run === "shard-red" && a.args.env.AFK_SHARD !== "2").map((a) => a.args.name).sort();
      await vi.waitFor(() => expect(asked.stopped.map((s) => s.name).sort()).toEqual(others), { timeout: 10_000 });
    });
  });

  it("keeps a pod's output as the cell's agent says it, taken only from that cell (AFK-2288)", async () => {
    vi.stubEnv("AFK_CHECK_PROGRESS_MS", "50");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const w = await hubWorld("image: alpine:3\nsetup: [echo setup]\nchecks:\n  slow: tick-print\n");
    const watch = watchTails(w.product.id);
    // Each step of its output once the watch has read the last (AFK-14729).
    await fakeCell(w.cellId, { tickSeen: (tail) => watch.saw("slow", tail) });
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-2288", "pod-ticks");
    const done = await land(w.product.id, "AFK-2288", "pod-ticks");
    await watch.stop();
    expect(done.state).toBe("landed");
    const tails = watch.seen.get("slow") ?? [];
    expect(tails.some((t) => t.endsWith("first"))).toBe(true);
    expect(tails.some((t) => t.endsWith("first\nsecond"))).toBe(true);
    const [run] = (await theirRuns(done.id)).filter((r) => r.name === "slow");
    expect(run).toMatchObject({ state: "passed", output: "[afk] setup:\nsetup\n[afk] check:\nfirst\nsecond\nthird" });
    expect((await storeLandings.checkRunTails([run.id])).size).toBe(0);
  });

  it("sends a lane's checks to the cell in turn, beside those of no lane (AFK-954)", async () => {
    const w = await hubWorld("image: alpine:3\nchecks:\n  one: { run: lane-one, lane: heavy }\n  two: { run: lane-two, lane: heavy }\n  side: lane-side\n");
    const asked = await fakeCell(w.cellId);
    commit(w.work, "z.txt", "z\n", "Z");
    push(w.bare, w.work, "AFK-954", "cell-lanes");
    const done = await land(w.product.id, "AFK-954", "cell-lanes");
    expect(done.state).toBe("landed");
    expect(asked.map((a) => a.args.run).sort()).toEqual(["lane-one", "lane-side", "lane-two"]);
    const runs = Object.fromEntries((await theirRuns(done.id)).map((r) => [r.name, r]));
    const at = (t: string | null) => Date.parse(t!);
    expect(at(runs.two.startedAt)).toBeGreaterThanOrEqual(at(runs.one.endedAt));
    expect(at(runs.side.startedAt)).toBeLessThan(at(runs.one.endedAt));
  });

  it("lands once the cell's pods pass, and runs a pod again whose setup hit the network", async () => {
    const w = await hubWorld("image: alpine:3\nsetup: [net-once]\nchecks:\n  ok: echo fine\n");
    const asked = await fakeCell(w.cellId);
    commit(w.work, "y.txt", "y\n", "Y");
    push(w.bare, w.work, "AFK-812", "green");
    const done = await land(w.product.id, "AFK-812", "green");
    expect(done.state).toBe("landed");
    expect(asked.map((a) => a.args.name)).toEqual([expect.stringMatching(/^afk-check-[0-9a-f]{8}$/), expect.stringMatching(/-retry$/)]);
    const [run] = await theirRuns(done.id);
    expect(run.output).toContain("setup failed on the network; ran the pod again");
  });

  it("scans an image a target was delivered in the client's cell, from the cell's Zot by digest, and the monitor records its findings (AFK-1028)", async () => {
    const w = await hubWorld("image: alpine:3\nchecks:\n  ok: echo fine\n");
    const asked = await fakeCell(w.cellId);
    await storeDeliveries.putDeliveryTarget(w.product.id, "stg", {
      kind: "kubernetes",
      pointer: { repo: "app", branch: "stg" },
      sync: { by: "afk", context: "colima", namespace: "app-stg", credential: null },
      registry: null,
      config: null,
      migrations: null,
      health: null,
    });
    const digest = `sha256:${"a".repeat(64)}`;
    const delivered = await storeDeliveries.recordEvaluation({
      productId: w.product.id, target: "stg", version: "v1", changes: [], changeText: "",
      pins: { "image.web": `zot.afk.example.com/products/${w.product.slug}/env-web@${digest}` }, sessionId: null, job: null,
    });
    await storeDeliveries.updateDelivery(delivered.id, { state: "delivered", finishedAt: new Date().toISOString() });
    const product = await storeProducts.setProductRole(w.product.id, "security_lead", true);
    const { productSources, scanProduct } = await import("./vuln-monitor-sweep");
    const images = (await productSources(product)).filter((s) => s.source.startsWith("image:"));
    expect(images.map((s) => s.source)).toEqual(["image:stg/web"]);

    const opened = await scanProduct(product, { sources: async () => images, wakeRole: async () => ({ ok: true, sessionId: "s" }) });
    // Hundreds of findings, compressed on the way back from the pod, read whole (AFK-1220).
    expect(opened).toHaveLength(CELL_SCAN_FINDINGS);
    expect(opened.map((f) => [f.source, f.advisory, f.package])).toContainEqual(["image:stg/web", "CVE-2026-1028", "openssl"]);
    const [scan] = await storeVulnerabilities.listVulnerabilityScans(product.id);
    expect(scan).toMatchObject({ source: "image:stg/web", ok: true });

    // One pod in the client's cell: Trivy, from the cell's Zot by digest, over the empty tree, with no credential.
    const [pod] = asked;
    expect(pod.files).toEqual([]);
    expect(pod.args).toMatchObject({ clientId: w.client.id, image: "aquasec/trivy:0.76.0", env: {}, setup: null, services: [], repos: [] });
    expect(pod.args.run).toContain(`image --image-src remote`);
    expect(pod.args.run).toContain(`"\${AFK_CELL_ZOT:?this cell's agent names no Zot to scan from: it needs afk-cell 0.1.24}/products/${w.product.slug}/env-web@${digest}"`);
    // No landing is behind a scan, so its pod is handed an empty list (AFK-3257).
    expect(asked.changed.get(pod.args.name)).toBe("");
    // Its run is a scheduled check of the product's repo, at the empty tree.
    expect(await storeLandings.lastCheckRun(w.product.id, "app", "image-scan", "schedule")).toMatchObject({ state: "passed", sha: EMPTY_TREE });
  });

  it("errors every check where the client is served by no cell", async () => {
    const w = await hubWorld("image: alpine:3\nchecks:\n  ok: echo fine\n");
    await storeClients.updateClient(w.client.id, { cellId: null });
    commit(w.work, "z.txt", "z\n", "Z");
    push(w.bare, w.work, "AFK-812", "nocell");
    const done = await land(w.product.id, "AFK-812", "nocell");
    expect(done.state).toBe("failed");
    // The lander's own secrets scan is the first to need a cell, and the landing stops there.
    const runs = await storeLandings.checkRunsOfLanding(done.id);
    expect(runs.find((r) => r.name === "secrets")).toMatchObject({ state: "error", output: expect.stringContaining("is served by no cell") });
    // A scan that stopped before it finished is the lander's own failure, never the change's (AFK-4822), and never said to have found nothing (AFK-2586).
    expect(done.result).toMatchObject({ infrastructure: "scan", error: expect.stringMatching(/^the lander's own secrets scan error before it finished, on the lander's side rather than your change's: nothing landed\. .*Call land again with the same branch/) });
  });
});

describe("each check is handed the paths its landing changes (AFK-3257)", () => {
  const CHECKS = [
    "image: alpine:3",
    "checks:",
    "  plain: echo fine",
    "  test: { run: shard-ok, shards: 2, report: test-results/vitest.json }",
    "  nightly: { run: echo nightly, on: schedule, every: 24h }",
    "",
  ].join("\n");

  it("hands every check of the landing pathsOf(change), a line each with both sides of a rename", async () => {
    const w = await cellWorld({ ".afk/checks.yaml": CHECKS, "old.txt": "moved\n" });
    const asked = await fakeCell(w.cellId);
    const start = git(w.repo.localPath, "rev-parse", "HEAD");
    git(w.work, "mv", "old.txt", "new.txt");
    commit(w.work, "src/a.ts", "export {};\n", "Rename and add");
    push(w.bare, w.work, "AFK-3257", "paths");
    const done = await land(w.product.id, "AFK-3257", "paths");
    expect(done.result?.error).toBeUndefined();
    expect(done.state).toBe("landed");
    const expected = pathsOf(await readChange(w.repo.localPath, start, done.landedSha!));
    expect(expected).toEqual(expect.arrayContaining(["new.txt", "old.txt", "src/a.ts"]));
    const file = expected.map((p) => `${p}\n`).join("");
    const handed = (run: (r: string) => boolean) => asked.filter((a) => run(a.args.run)).map((a) => asked.changed.get(a.args.name));
    expect(handed((r) => r === "echo fine")).toEqual([file]);
    // Each shard.
    expect(handed((r) => r === "shard-ok")).toEqual([file, file]);
    // The lander's own secrets scan over the additions too (AFK-1146).
    expect(asked.scans.map((a) => asked.changed.get(a.name))).toEqual(asked.scans.map(() => file));
    // Each offer closes with its run.
    const { offeredTree } = await import("./cells/checks");
    expect(asked.every((a) => !a.args.changed || offeredTree(w.cellId, a.args.changed) === null)).toBe(true);
  });

  it("hands no list, saying why, where the landing changes a path holding a carriage return", async () => {
    const w = await cellWorld({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  plain: echo fine\n" });
    const asked = await fakeCell(w.cellId);
    commit(w.work, "two\rlines.txt", "x\n", "Odd name");
    push(w.bare, w.work, "AFK-3257", "odd");
    const done = await land(w.product.id, "AFK-3257", "odd");
    expect(done.state).toBe("landed");
    const plain = asked.find((a) => a.args.run === "echo fine")!;
    expect(plain.args.changed).toBeUndefined();
    expect(asked.scans.every((a) => a.changed === undefined)).toBe(true);
    const runs = Object.fromEntries((await theirRuns(done.id)).map((r) => [r.name, r]));
    expect(runs.plain.output).toContain("[afk] this landing changes a path holding a line break, which no line of AFK_CHANGED_PATHS can hold, so its checks are handed no list");
  });

  it("hands a scheduled check, with no landing behind it, an empty list", async () => {
    const w = await cellWorld({ ".afk/checks.yaml": CHECKS });
    const asked = await fakeCell(w.cellId);
    expect(queueScheduledCheck(w.product, w.repo, "nightly")).toBe(true);
    await vi.waitFor(() => expect(asked.find((a) => a.args.run === "echo nightly")).toBeDefined(), { timeout: 30_000 });
    const nightly = asked.find((a) => a.args.run === "echo nightly")!;
    expect(asked.changed.get(nightly.args.name)).toBe("");
  });
});

describe("a landing's check no node took before its deadline (AFK-14834)", () => {
  const unplacedWorld = async (run: string, branch: string) => {
    const w = await cellWorld({ ".afk/checks.yaml": `image: alpine:3\nchecks:\n  suite: ${run}\n` });
    const asked = await fakeCell(w.cellId);
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-14834", branch);
    return { ...w, asked };
  };

  it("goes back in the queue in its place as afk's want of room, ending nothing, and lands once a node takes it", async () => {
    // A gap of 2 s, long past the 50 ms between reads of its row, so the read meets it queued.
    requeueing(10 * 60_000, 2_000);
    const w = await unplacedWorld("unplaced-once", "unplaced-once");
    const id = await ask(w.product.id, "AFK-14834", "unplaced-once");
    const held = await until(id, (l) => expect(triesOf(l)).toHaveLength(1));
    expect(triesOf(held)[0]).toMatchObject({ kind: "room" });
    // No end, so no Do is woken: it waits in its place for its next try.
    expect(landingEnd(held)).toEqual({ kind: "in_flight" });
    expect(held).toMatchObject({ state: "queued", endedAt: null });
    const landed = await until(id, (l) => expect(l.state).toBe("landed"));
    expect(triesOf(landed).map((t) => t.kind)).toEqual(["room"]);
    expect(w.asked.filter((a) => a.args.run === "unplaced-once")).toHaveLength(2);
  });

  it("goes back to its Do past the lander's bound as afk's want of room, saying there is nothing to fix", async () => {
    const w = await unplacedWorld("unplaced", "unplaced");
    const done = await land(w.product.id, "AFK-14834", "unplaced");
    expect({ state: done.state, infrastructure: done.result?.infrastructure }).toEqual({ state: "failed", infrastructure: "room" });
    const error = String(done.result?.error);
    expect(error).toMatch(/no node took the check's pod: 0\/1 nodes are available: 1 Insufficient memory[^]*\n\[afk\] no node in its cell had room for its pod before its deadline, so it never ran: no failure of the change Call land again with the same branch; there is nothing to fix\.$/);
    expect(error).not.toContain("Fix it, push again");
  });

  it("still fails on its code where its pod ran and failed", async () => {
    const w = await unplacedWorld("exit-1", "ran-red");
    const done = await land(w.product.id, "AFK-14834", "ran-red");
    expect(done.state).toBe("failed");
    expect(done.result?.infrastructure).toBeUndefined();
    expect(done.result?.error).toMatch(/^suite failed: nothing landed\. Fix it, push again and call land\.$/);
  });
});
