import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckArgs } from "../cells/types";
import type { CheckContext } from "./shared";

/**
 * Checks that share a pod in a cell (AFK-5293): their cell is asked for one
 * pod, and each check is still a run of its own, reported, timed and flagged
 * as its own: its own row, made at once and waiting for the check before it,
 * its clock started at its own start and its end at its own end, its own
 * state, output, steps and report, with the pod's time before its command on
 * the first check's row alone. The cell is stubbed by running the pod's
 * command in `sh` in a directory of its own, as its pod would at /work, and
 * handing back its bundle as the pod's report; the store is stubbed.
 */

const cell = vi.hoisted(() => ({ asked: [] as CheckArgs[], root: "", hold: false, stops: [] as string[], fetches: false }));
const rows = vi.hoisted(() => ({
  n: 0,
  names: new Map<string, string>(),
  waiting: [] as [string, string][],
  clock: new Map<string, string>(),
  finished: new Map<string, { state: string; output: string; endedAt: string | null }>(),
  steps: new Map<string, { steps: { steps: { name: string; startedAt: string; endedAt: string | null }[] }; beforeMs: number | null }>(),
}));

vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "cell-1" }),
}));
vi.mock("../store/bound/landings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/landings")>()),
  startCheckRun: async (o: { name: string }) => {
    const id = `run-${++rows.n}-abcdef12345`;
    rows.names.set(id, o.name);
    return { id };
  },
  checkRunOutput: async () => {},
  waitCheckRun: async (id: string, note: string) => void rows.waiting.push([rows.names.get(id)!, note]),
  restartCheckRunClock: async (id: string, at: string) => void rows.clock.set(rows.names.get(id)!, at),
  recordCheckRunSteps: async (id: string, steps: never, beforeMs: number | null) => void rows.steps.set(rows.names.get(id)!, { steps, beforeMs }),
  finishCheckRun: async (id: string, state: string, output: string, _reused: string | null, endedAt: string | null) => void rows.finished.set(rows.names.get(id)!, { state, output, endedAt }),
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
vi.mock("../cells/coordinator", () => {
  // Its tree fetched gzipped from the hub, as its `tree` container asks for it (AFK-14220).
  const fetchTree = async (cellId: string, token: string) => {
    if (!cell.fetches) return;
    const { offeredTree, treeArchive } = await import("../cells/checks");
    const o = offeredTree(cellId, token) as { gitDir: string; sha: string };
    await new Response(treeArchive(o.gitDir, o.sha, "gzip")).arrayBuffer();
  };
  const ran = async (_cell: string, args: CheckArgs) => {
    // The pod's command, run as its check container would, its checkout here rather than at /work.
    let output = "";
    let code = 0;
    // The paths its landing changes (AFK-3257), unpacked as its `tree` container would, and named to its check alone.
    const { changedPathsTar, offeredTree } = await import("../cells/checks");
    await fetchTree(_cell, args.tree);
    const listed = args.changed ? offeredTree(_cell, args.changed) : null;
    const changed = path.join(cell.root, "..", `${path.basename(cell.root)}-changed`);
    if (listed && "paths" in listed) {
      execFileSync("mkdir", ["-p", changed], { cwd: cell.root });
      execFileSync("tar", ["-x", "-C", changed], { cwd: cell.root, input: changedPathsTar(listed.paths) });
    }
    try {
      output = execFileSync("sh", ["-c", args.run.replaceAll("/work", cell.root)], { cwd: cell.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...(listed ? { AFK_CHANGED_PATHS: `${changed}/paths` } : {}) } });
    } catch (e) {
      ({ status: code, stdout: output } = e as { status: number; stdout: string });
    }
    const report = args.report ? { gzip: gzipSync(readFileSync(path.join(cell.root, args.report))).toString("base64") } : undefined;
    const times = {
      podAt: "2026-11-06T09:00:00Z",
      steps: [
        { name: "setup", startedAt: "2026-11-06T09:00:30Z", endedAt: "2026-11-06T09:00:31Z" },
        { name: "check", startedAt: "2026-11-06T09:00:40Z", endedAt: "2026-11-06T09:02:00Z" },
      ],
    };
    return { setup: { code: 0, reason: "Completed", output: "installed" }, check: { code, reason: code === 0 ? "Completed" : "Error", output }, error: null, report, times };
  };
  return {
    checkInCell: async (_cell: string, args: CheckArgs) => {
      cell.asked.push(args);
      // A pod no node takes: it answers only once the hub has asked its cell to stop it.
      return cell.hold ? await new Promise(() => {}) : await ran(_cell, args);
    },
    askCell: async (_cell: string, task: { action: string; args: { name: string } }) => (task.action === "check-stop" && cell.stops.push(task.args.name), {}),
  };
});
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");

const { cellPlace } = await import("./cell");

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

function reset() {
  cell.asked = [];
  cell.hold = false;
  cell.stops = [];
  cell.root = mkdtempSync(path.join(tmpdir(), "afk-cell-pod-"));
  rows.n = 0;
  rows.waiting = [];
  for (const m of [rows.names, rows.clock, rows.finished, rows.steps]) m.clear();
}
afterAll(() => rmSync(cell.root, { recursive: true, force: true }));

describe("checks that share a pod in a cell (AFK-5293)", () => {
  it("run in one pod, each reported, timed and flagged as its own", async () => {
    reset();
    const file = parseChecks(`image: node:24
setup: [pnpm install]
checks:
  pool:
    run: "mkdir -p r; echo made; echo '{\\"tests\\":1}' > r/pool.json"
    pod: quick
    report: r/pool.json
    memory: 1g
  guards:
    run: "echo guarding $AFK_CHECK"
    pod: quick
    needs: [pool]
    memory: 3g
    cpu: 1250m
  apart:
    run: "echo alone"
`);
    const outcomes = await cellPlace.run(ctx, file, file.checks);
    expect(outcomes.map((o) => [o.name, o.state])).toEqual([["pool", "passed"], ["guards", "passed"], ["apart", "passed"]]);
    // Two pods, not three: the pod's, at its largest check's memory, and the check apart's.
    expect(cell.asked).toHaveLength(2);
    const pod = cell.asked.find((a) => a.report === ".afk-pod/quick/bundle")!;
    expect(pod).toMatchObject({ memoryBytes: 3 * 1024 ** 3, cpuMillis: 1250 });
    // Each its own row, the later waiting for the one before it in the pod.
    expect(rows.waiting).toEqual([["guards", "[afk] waits for pool, before it in pod quick"]]);
    expect(outcomes[0].output).toContain("made");
    expect(outcomes[0].output).not.toContain("guarding");
    expect(outcomes[1].output).toContain("guarding guards");
    expect(outcomes[1].output).toContain("[afk] ran in pod quick, after pool");
    expect(outcomes[0].report).toEqual({ text: '{"tests":1}\n' });
    expect(outcomes[1].report).toBeUndefined();
    // Timed as its own: its clock starts at its own start, its row ends at its own end.
    const guards = rows.finished.get("guards")!;
    expect(guards.state).toBe("passed");
    expect(rows.clock.get("guards")).toMatch(/Z$/);
    expect(Date.parse(rows.clock.get("guards")!)).toBeLessThanOrEqual(Date.parse(guards.endedAt!));
    expect(rows.finished.get("pool")!.endedAt).toMatch(/Z$/);
    // Its own steps: the pod's, with its own command, and the pod's time before its command on the first row alone.
    expect(rows.steps.get("pool")!.beforeMs).toBe(40_000);
    expect(rows.steps.get("guards")!.beforeMs).toBeNull();
    expect(rows.steps.get("guards")!.steps.steps.find((s) => s.name === "check")!.startedAt).toBe(rows.clock.get("guards"));
  });

  it("keep on each check's row the hub's archive of the tree their pod fetched, read before its offer ended (AFK-14220)", async () => {
    reset();
    const repo = mkdtempSync(path.join(tmpdir(), "afk-cell-pod-tree-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "one");
    const sha = git("rev-parse", "main");
    const file = parseChecks(`image: node:24
checks:
  types:
    run: "echo tsc ok"
    pod: quick
  guards:
    run: "echo guarded"
    pod: quick
`);
    cell.fetches = true;
    try {
      await cellPlace.run({ ...ctx, clone: repo, sha }, file, file.checks);
    } finally {
      cell.fetches = false;
      rmSync(repo, { recursive: true, force: true });
    }
    for (const name of ["types", "guards"]) {
      const { archives } = rows.steps.get(name)!.steps as unknown as { archives: { of: string; packing: string; endedAt: string | null; bytes: number }[] };
      expect(archives).toMatchObject([{ of: "tree", packing: "gzip", endedAt: expect.any(String) }]);
      expect(archives[0].bytes).toBeGreaterThan(0);
    }
  });

  it("flag each check's own failure, and stop the pod's later checks and the landing's others", async () => {
    reset();
    const file = parseChecks(`image: node:24
checks:
  types:
    run: "echo tsc ok"
    pod: quick
  guards:
    run: "echo guard broke; exit 1"
    pod: quick
  reach:
    run: "echo never"
    pod: quick
`);
    const outcomes = await cellPlace.run(ctx, file, file.checks);
    expect(outcomes.map((o) => [o.name, o.state])).toEqual([["types", "passed"], ["guards", "failed"], ["reach", "stopped"]]);
    expect(outcomes[1].output).toContain("guard broke");
    expect(outcomes[2].output).not.toContain("never");
    expect(rows.finished.get("guards")!.state).toBe("failed");
    expect(rows.finished.get("reach")!.state).toBe("stopped");
  });

  // The cell hands back the check container's last lines, and the hub keeps a row's last 16,000 characters,
  // so a pod whose later members print more loses what it printed before its first member started (AFK-5655).
  const firstRowOf = async (yaml: string) => {
    reset();
    const file = parseChecks(yaml);
    const outcomes = await cellPlace.run(ctx, file, file.checks);
    expect(outcomes.every((o) => o.state === "passed")).toBe(true);
    return rows.finished.get("types")!.output;
  };
  const holdsOnlyItsOwn = (row: string) => {
    expect(row).toContain("[afk] what pod quick printed before types started was cut from its output");
    expect(row).toContain("tsc ok");
    expect(row).not.toContain("line 1");
    expect(row).not.toContain("Test Files");
    expect(row).not.toContain("[afk-pod]");
  };

  it("give the first check's row only its own output where the tail lost its start", async () => {
    holdsOnlyItsOwn(
      await firstRowOf(`image: node:24
checks:
  types:
    run: "echo tsc ok"
    pod: quick
  mac-suite:
    run: "seq -f 'stdout | mac-agent line %g' 2000; echo ' Test Files  16 passed (16)'"
    pod: quick
`),
    );
  });

  it("give the first check's row only its own output where the tail lost every start", async () => {
    holdsOnlyItsOwn(
      await firstRowOf(`image: node:24
checks:
  types:
    run: "echo tsc ok"
    pod: quick
  mac-suite:
    run: "echo ' Test Files  16 passed (16)'"
    pod: quick
  guards:
    run: "seq -f 'stdout | guards line %g' 2000"
    pod: quick
`),
    );
  });
});

describe("checks that share a pod, and the paths their landing changes (AFK-3257)", () => {
  it("hands each check of the pod the one list", async () => {
    reset();
    const file = parseChecks(`image: node:24
checks:
  first: { run: 'cat "$AFK_CHANGED_PATHS"', pod: quick }
  second: { run: 'cat "$AFK_CHANGED_PATHS"', pod: quick }
`);
    const outcomes = await cellPlace.run({ ...ctx, changed: ["old.txt", "new.txt"] }, file, file.checks);
    expect(cell.asked).toHaveLength(1);
    expect(outcomes.map((o) => [o.name, o.state])).toEqual([["first", "passed"], ["second", "passed"]]);
    for (const name of ["first", "second"]) expect(rows.finished.get(name)!.output).toContain("old.txt\nnew.txt");
  });
});

describe("a Verify ask's own run (AFK-14079)", () => {
  it("asks its cell for a pod that evicts no Do, and a landing's run for one that may", async () => {
    reset();
    const file = parseChecks(`image: node:24
checks:
  scan: { run: "echo scanned" }
`);
    await cellPlace.run({ ...ctx, landingId: null, trigger: "schedule", evictsNoDo: true }, file, file.checks);
    await cellPlace.run(ctx, file, file.checks);
    expect(cell.asked.map((a) => a.evictsNoDo ?? false)).toEqual([true, false]);
  });

  it("asks its cell to stop the pod once the ask stops waiting on it", async () => {
    reset();
    cell.hold = true;
    const file = parseChecks(`image: node:24
checks:
  scan: { run: "echo scanned" }
`);
    const stops = new AbortController();
    const ran = cellPlace.run({ ...ctx, landingId: null, trigger: "schedule", evictsNoDo: true, stops }, file, file.checks);
    await vi.waitFor(() => expect(cell.asked).toHaveLength(1));
    stops.abort("past its bound before the round");
    const [outcome] = await ran;
    expect(outcome.state).toBe("stopped");
    expect(cell.stops).toEqual([cell.asked[0].name]);
  });
});
