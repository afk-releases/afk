import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckContext } from "./shared";

/**
 * A landing's check in a cell keeps its pod's times on its run (AFK-4131):
 * what the cell's agent sent, and the run's time before its command, the
 * check container's start less the pod's creation. A result with no times,
 * from an agent from before, writes none, so the run's time is unknown,
 * never zero. The cell and the store are stubbed.
 */

const cell = vi.hoisted(() => ({ times: undefined as unknown, fetches: false, keeps: false, asked: null as unknown, other: null as { gitDir: string; sha: string } | null }));
const rows = vi.hoisted(() => ({ steps: [] as { id: string; steps: unknown; beforeMs: number | null }[] }));

vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "cell-1" }),
}));
vi.mock("../store/bound/landings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/landings")>()),
  startCheckRun: async () => ({ id: "RUN1" }),
  checkRunOutput: async () => {},
  restartCheckRunClock: async () => {},
  finishCheckRun: async () => {},
  recordCheckRunSteps: async (id: string, steps: unknown, beforeMs: number | null) => void rows.steps.push({ id, steps, beforeMs }),
}));
// A mounted repo is read from a directory a case names (AFK-14359).
vi.mock("./shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared")>()),
  otherRepo: async (_ctx: unknown, name: string) => ({ repo: { name }, ...cell.other! }),
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
vi.mock("../cells/coordinator", () => ({
  checkInCell: async (cellId: string, args: { tree: string; repos: { name: string; tree: string }[] }) => {
    // What the hub had archived of the pod's trees when it asked the cell, before any fetch (AFK-14359).
    const { withArchives } = await import("../cells/checks");
    cell.asked = withArchives({ podAt: "", steps: [] }, cellId, args.tree, args.repos).archives ?? [];
    // A hub keeps its archives only where a case says so: the rest offer /tmp/clone, no repo, whose
    // archive git fails at its own pace, so each is as a hub that restarted since, holding none.
    if (!cell.keeps) (globalThis as unknown as { __afkCellArchives: Map<string, unknown> }).__afkCellArchives.clear();
    // Its pod's tree fetched gzipped from the hub, as its `tree` container asks for it (AFK-14220).
    if (cell.fetches) {
      const { offeredTree, treeArchive } = await import("../cells/checks");
      const o = offeredTree(cellId, args.tree) as { gitDir: string; sha: string };
      await new Response(treeArchive(o.gitDir, o.sha, "gzip")).arrayBuffer();
    }
    return { setup: null, check: { code: 0, reason: "Completed", output: "12 passed" }, error: null, ...(cell.times ? { times: cell.times } : {}) };
  },
  askCell: async () => ({}),
}));
vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "afk/runner:abc123");

const { cellPlace } = await import("./cell");

const file = parseChecks(`checks:
  suite:
    image: node:22
    run: pnpm test
    timeout: 60
`);

const ctx = {
  product: { id: "p-1", slug: "trip", name: "Trip", clientId: "c-1", repos: [] },
  repo: { name: "trip" },
  clone: "/tmp/clone",
  bare: "/tmp/bare",
  sha: "a".repeat(40),
  mainSha: "b".repeat(40),
  landingId: "land-1",
  sessionId: null,
  trigger: "land",
  shell: {},
} as unknown as CheckContext;

describe("a check's pod times on its run (AFK-4131)", () => {
  it("records the steps the agent sent and the time before the command", async () => {
    rows.steps.length = 0;
    cell.times = {
      podAt: "2026-11-01T10:00:00Z",
      steps: [
        { name: "tree", startedAt: "2026-11-01T10:00:20Z", endedAt: "2026-11-01T10:00:24Z" },
        { name: "setup", startedAt: "2026-11-01T10:00:25Z", endedAt: "2026-11-01T10:01:05Z" },
        { name: "check", startedAt: "2026-11-01T10:01:07Z", endedAt: "2026-11-01T10:12:00Z" },
      ],
    };
    const before = new Date().toISOString();
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ name: "suite", state: "passed" });
    // With when it asked its cell for the pod beside them (AFK-5295).
    const { askedAt, ...sent } = rows.steps[0].steps as { askedAt: string };
    expect(rows.steps).toEqual([{ id: "RUN1", steps: expect.anything(), beforeMs: 67_000 }]);
    expect(sent).toEqual(cell.times);
    expect(askedAt >= before && askedAt <= new Date().toISOString()).toBe(true);
  });

  it("keeps when the agent took the ask as it sent it (AFK-5295)", async () => {
    rows.steps.length = 0;
    cell.times = { podAt: "2026-11-01T10:00:09Z", takenAt: "2026-11-01T10:00:01Z", steps: [{ name: "check", startedAt: "2026-11-01T10:00:30Z", endedAt: null }] };
    await cellPlace.run(ctx, file, file.checks);
    expect(rows.steps[0].steps).toMatchObject({ podAt: "2026-11-01T10:00:09Z", takenAt: "2026-11-01T10:00:01Z", askedAt: expect.any(String) });
  });

  it("records the hub's archive of the tree its pod fetched beside the pod's own fetches, while the offer keeps it (AFK-14220)", async () => {
    rows.steps.length = 0;
    const repo = mkdtempSync(path.join(tmpdir(), "afk-cell-steps-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(repo, "a.txt"), "a tree\n");
    git("add", ".");
    git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "one");
    const sha = git("rev-parse", "main");
    const fetches = [{ of: "tree", startedAt: "2026-11-01T10:00:20.100Z", fetchedAt: "2026-11-01T10:00:22.400Z", endedAt: "2026-11-01T10:00:22.900Z", bytes: 120 }];
    cell.times = { podAt: "2026-11-01T10:00:09Z", steps: [{ name: "check", startedAt: "2026-11-01T10:00:30Z", endedAt: null }], fetches };
    cell.fetches = true;
    cell.keeps = true;
    const before = new Date().toISOString();
    try {
      await cellPlace.run({ ...ctx, clone: repo, sha }, file, file.checks);
    } finally {
      cell.fetches = false;
      cell.keeps = false;
      rmSync(repo, { recursive: true, force: true });
    }
    const steps = rows.steps[0].steps as { fetches: unknown; archives: { of: string; packing: string; startedAt: string; endedAt: string; bytes: number }[] };
    expect(steps.fetches).toEqual(fetches);
    expect(steps.archives).toEqual([{ of: "tree", packing: "gzip", startedAt: expect.any(String), endedAt: expect.any(String), bytes: expect.any(Number) }]);
    expect(steps.archives[0].startedAt >= before && steps.archives[0].startedAt <= steps.archives[0].endedAt).toBe(true);
    expect(steps.archives[0].bytes).toBeGreaterThan(0);
  });

  it("has the gzip of its tree and of each repo it mounts under way when it asks its cell for the pod, before any fetch (AFK-14359)", async () => {
    rows.steps.length = 0;
    const repo = mkdtempSync(path.join(tmpdir(), "afk-cell-steps-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(repo, "a.txt"), "a tree\n");
    git("add", ".");
    git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "one");
    const sha = git("rev-parse", "main");
    writeFileSync(path.join(repo, "a.txt"), "another tree\n");
    git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-am", "two");
    cell.other = { gitDir: repo, sha: git("rev-parse", "main") };
    const mounts = parseChecks(`checks:
  suite:
    image: node:22
    run: pnpm test
    timeout: 60
    repos:
      other: main
`);
    cell.times = { podAt: "2026-11-01T10:00:09Z", steps: [{ name: "check", startedAt: "2026-11-01T10:00:30Z", endedAt: null }] };
    cell.keeps = true;
    try {
      await cellPlace.run({ ...ctx, clone: repo, sha }, mounts, mounts.checks);
    } finally {
      cell.keeps = false;
      cell.other = null;
      rmSync(repo, { recursive: true, force: true });
    }
    const asked = cell.asked as { of: string; packing: string }[];
    expect(asked.map((a) => [a.of, a.packing])).toEqual([["tree", "gzip"], ["repos/other", "gzip"]]);
    // Kept on the run as it ran, with no pod's fetch behind it.
    const steps = rows.steps[0].steps as { archives: { of: string; packing: string }[] };
    expect(steps.archives.map((a) => [a.of, a.packing])).toEqual([["tree", "gzip"], ["repos/other", "gzip"]]);
  });

  it("records no archives where the hub holds none of its trees, as after a restart", async () => {
    rows.steps.length = 0;
    cell.times = { podAt: "2026-11-01T10:00:09Z", steps: [{ name: "check", startedAt: "2026-11-01T10:00:30Z", endedAt: null }] };
    // Its gzip is started as its tree is offered (AFK-14359), so the restart, the stand-in's default, empties the hub's archives between the ask and the end.
    await cellPlace.run(ctx, file, file.checks);
    expect(rows.steps[0].steps).not.toHaveProperty("archives");
  });

  it("records nothing from an agent that sends no times, so the run's time is unknown", async () => {
    rows.steps.length = 0;
    cell.times = undefined;
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ name: "suite", state: "passed" });
    expect(rows.steps).toEqual([]);
  });
});
