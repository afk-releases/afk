import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { parseChecks, type ChecksFile } from "../checks";
import type { CheckArgs } from "../cells/types";
import type { CheckContext } from "./shared";

/**
 * A keyed check in a cell, as the hub runs it (AFK-4128): its key read from
 * the candidate's tree, so a change to any file it names, a lockfile, its
 * command, env or setup, or a need's own inputs misses; a cell's `reused`
 * answer recorded as a pass that names the commit and ran nothing; and what
 * it staged for its landing published only once that landing lands. The
 * cell and the store are stubbed; the tree is a real repo.
 */

const cell = vi.hoisted(() => ({ asked: [] as CheckArgs[], published: new Map<string, string>(), staged: new Map<string, { inputs: string; from: string }[]>(), settled: [] as unknown[] }));
const rows = vi.hoisted(() => ({ n: 0, names: new Map<string, string>(), finished: new Map<string, { state: string; output: string; reusedFrom: string | null }>() }));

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
  waitCheckRun: async () => {},
  restartCheckRunClock: async () => {},
  recordCheckRunSteps: async () => {},
  finishCheckRun: async (id: string, state: string, output: string, reusedFrom: string | null) => void rows.finished.set(rows.names.get(id)!, { state, output, reusedFrom }),
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
// A cell that keeps what a landed landing published, by the hub's inputs, as the agent keys it by them.
vi.mock("../cells/coordinator", () => ({
  checkInCell: async (_cell: string, args: CheckArgs) => {
    cell.asked.push(args);
    const reuse = args.outputs?.reuse;
    const from = reuse ? cell.published.get(reuse.inputs) : undefined;
    if (from) return { setup: null, check: null, error: null, reused: { from }, outputs: { sent: true, note: null } };
    if (reuse?.landing) cell.staged.set(reuse.landing, [...(cell.staged.get(reuse.landing) ?? []), { inputs: reuse.inputs, from: reuse.from }]);
    return {
      setup: null,
      check: { code: 0, reason: "Completed", output: `${args.outputs?.check} ran` },
      error: null,
      ...(args.outputs ? { outputs: { sent: (args.outputs.keep.length ?? 0) > 0, note: null, ...(reuse?.landing ? { staged: true } : {}) } } : {}),
    };
  },
  askCell: async (_cell: string, ask: { action: string; args: { landing: string; publish: boolean } }) => {
    cell.settled.push(ask);
    if (ask.action === "check-keep" && ask.args.publish) for (const s of cell.staged.get(ask.args.landing) ?? []) cell.published.set(s.inputs, s.from);
    cell.staged.delete(ask.args.landing);
    return { published: 0, discarded: 0 };
  },
}));
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");

const { cellPlace } = await import("./cell");
const { checkReuse, settleKeeps } = await import("../cells/keeps");

const repo = mkdtempSync(path.join(tmpdir(), "afk-reuse-repo-"));
afterAll(() => rmSync(repo, { recursive: true, force: true }));
const g = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { cwd: repo, encoding: "utf8" }).trim();
g("init", "-q", "-b", "main");
g("config", "user.email", "t@example.test");
g("config", "user.name", "t");
/** Commit these files over the last commit's, and hand back the new commit. */
function commit(files: Record<string, string>): string {
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    writeFileSync(path.join(repo, p), body);
  }
  g("add", "-A");
  g("commit", "-q", "-m", "c");
  return g("rev-parse", "HEAD");
}
const base = commit({ "src/app.ts": "1", "migrations/001.sql": "create", "docs/readme.md": "doc", "pnpm-lock.yaml": "lock 1" });

const FILE = `image: node:24
setup: [pnpm install]
checks:
  pool:
    run: make pool
    keep: [/cache/pool]
    key: [migrations]
  build:
    run: pnpm build
    keep: [.next/standalone]
    key: [src/**]
    needs: [pool]
  test:
    run: pnpm test
    needs: [build]
`;
const file = parseChecks(FILE);
const inputs = async (sha: string, f: ChecksFile = file, name = "build") => (await checkReuse({ gitDir: repo, sha, file: f, checks: f.checks, check: f.checks.find((c) => c.name === name)!, landing: null, from: sha }))!.inputs;

describe("a keyed check's inputs (AFK-4128)", () => {
  it("hold while nothing it reads changes, and miss on each thing it does", async () => {
    const at = await inputs(base);
    // A file outside its key and its needs' keys changes nothing.
    expect(await inputs(commit({ "docs/readme.md": "doc 2" }))).toBe(at);
    // A file its key names.
    const src = commit({ "src/app.ts": "2" });
    expect(await inputs(src)).not.toBe(at);
    // A file its need's key names: the need's inputs are folded in.
    const migrated = commit({ "migrations/002.sql": "alter" });
    expect(await inputs(migrated)).not.toBe(await inputs(src));
    // A lockfile: setup's install feeds it.
    const locked = commit({ "pnpm-lock.yaml": "lock 2" });
    expect(await inputs(locked)).not.toBe(await inputs(migrated));
    // Its command, its env, setup's commands, and its need's command, at the same tree.
    const now = await inputs(locked);
    for (const changed of [FILE.replace("pnpm build", "pnpm build:prod"), FILE.replace("    key: [src/**]", "    key: [src/**]\n    env: { NODE_ENV: production }"), FILE.replace("setup: [pnpm install]", "setup: [pnpm install --prod]"), FILE.replace("make pool", "make pool2")]) {
      expect(await inputs(locked, parseChecks(changed))).not.toBe(now);
    }
  });

  it("miss on the CPU a check or its need names, and are as before where none names one (AFK-6471)", async () => {
    const at = await inputs(base);
    // The key main computed before arch was read: a check naming none reruns nothing cold.
    expect(at).toBe("18543cee2cda2d6260ca1f8f87a24e66c697ed0ed7b3df7ea9a92a6cf2794d04");
    const arm = await inputs(base, parseChecks(FILE.replace("    key: [src/**]", "    key: [src/**]\n    arch: arm64")));
    const amd = await inputs(base, parseChecks(FILE.replace("    key: [src/**]", "    key: [src/**]\n    arch: amd64")));
    expect(new Set([at, arm, amd]).size).toBe(3);
    expect(await inputs(base, parseChecks(FILE.replace("    key: [migrations]", "    key: [migrations]\n    arch: arm64")))).not.toBe(at);
  });

  it("is none for a check that declares no key", async () => {
    expect(await checkReuse({ gitDir: repo, sha: base, file, checks: file.checks, check: file.checks.find((c) => c.name === "test")!, landing: null, from: base })).toBeUndefined();
  });
});

const ctx = (sha: string, landingId: string) =>
  ({
    product: { id: "p-1", slug: "trip", name: "Trip", clientId: "c-1", repos: [] },
    repo: { name: "trip" },
    clone: repo,
    bare: repo,
    sha,
    mainSha: sha,
    landingId,
    sessionId: null,
    trigger: "land",
    shell: {},
  }) as unknown as CheckContext;

describe("a keyed check in a landing (AFK-4128)", () => {
  let head = "";

  it("runs where its key matches nothing, and publishes only once its landing lands", async () => {
    head = g("rev-parse", "HEAD");
    const outcomes = await cellPlace.run(ctx(head, "land-1"), file, file.checks);
    expect(outcomes.map((o) => [o.name, o.state, o.reusedFrom ?? null])).toEqual([
      ["pool", "passed", null],
      ["build", "passed", null],
      ["test", "passed", null],
    ]);
    // The landing's own reuse is named on the task, for its landing.
    expect(cell.asked.find((a) => a.outputs?.check === "build")?.outputs?.reuse).toMatchObject({ landing: "land-1", from: head });
    expect(cell.asked.find((a) => a.outputs?.check === "test")?.outputs?.reuse).toBeUndefined();
    // A landing that failed publishes nothing: a later one still runs.
    const failed = await cellPlace.run(ctx(head, "land-2"), file, file.checks);
    await settleKeeps("land-2", false);
    expect(failed.every((o) => !o.reusedFrom)).toBe(true);
    expect(cell.published.size).toBe(0);
    await settleKeeps("land-1", true);
    expect(cell.settled).toContainEqual({ action: "check-keep", args: { clientId: "c-1", landing: "land-1", publish: true } });
    expect(cell.published.size).toBe(2);
  });

  it("is not run where a landed run published its key: a pass naming that commit, untimed, while test still runs", async () => {
    cell.asked = [];
    const outcomes = await cellPlace.run(ctx(head, "land-3"), file, file.checks);
    expect(outcomes.map((o) => [o.name, o.state, o.reusedFrom ?? null])).toEqual([
      ["pool", "passed", head],
      ["build", "passed", head],
      ["test", "passed", null],
    ]);
    expect(rows.finished.get("build")).toEqual({ state: "passed", output: expect.stringContaining(`[afk] reused from ${head}`), reusedFrom: head });
    expect(rows.finished.get("test")?.reusedFrom).toBeNull();
    // A change to a file build's key names misses for build, and pool's is still reused.
    const changed = commit({ "src/app.ts": "4" });
    const after = await cellPlace.run(ctx(changed, "land-4"), file, file.checks);
    expect(after.map((o) => [o.name, o.reusedFrom ?? null])).toEqual([
      ["pool", head],
      ["build", null],
      ["test", null],
    ]);
  });
});

describe("a keyed check and the paths its landing changes (AFK-3257)", () => {
  it("offers the list to a check that declares no key, and none to one that does, so its pod has neither the mount nor the variable", async () => {
    cell.asked = [];
    const head = g("rev-parse", "HEAD");
    const outcomes = await cellPlace.run({ ...ctx(head, "land-3257"), changed: ["src/app.ts"] }, file, file.checks);
    await settleKeeps("land-3257", false);
    expect(outcomes.every((o) => o.state === "passed")).toBe(true);
    const of = (name: string) => cell.asked.find((a) => a.env.AFK_CHECK === name)!;
    expect(of("pool").changed).toBeUndefined();
    expect(of("build").changed).toBeUndefined();
    expect(of("test").changed).toEqual(expect.any(String));
  });
});
