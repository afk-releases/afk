import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";

const askCell = vi.fn(async () => ({ published: 1, discarded: 0 }));
vi.mock("./coordinator", () => ({ askCell: (...a: unknown[]) => askCell(...(a as [])) }));
const { checkKeep, checkWarm, noteStaged, settleKeeps, stagedLandings } = await import("./keeps");
const { cellOutcome, checkResultOf, setupTook } = await import("./checks");

/**
 * What the hub asks a cell to keep of a check's setup (AFK-4099): the file's
 * `keep:`, the inputs read from the candidate's tree, the line a check's
 * output says it in, and the landing's staged copies, settled as it ends.
 */

const FILE = "image: node:24\nsetup: [pnpm install --frozen-lockfile]\nkeep: [node_modules]\nchecks:\n  types: tsc\n";

describe("keep: in checks.yaml", () => {
  it("takes paths in the checkout and under /cache, and nothing else", () => {
    expect(parseChecks(FILE).keep).toEqual(["node_modules"]);
    expect(parseChecks("keep: [node_modules/, /cache/pnpm-store]\nchecks: {}\n").keep).toEqual(["node_modules", "/cache/pnpm-store"]);
    expect(parseChecks("checks: {}\n").keep).toEqual([]);
    for (const p of ["../x", "/etc", "/cache/../x", "a//b", "*.js", "./a"]) expect(() => parseChecks(`keep: ["${p}"]\nchecks: {}\n`)).toThrow("is not a path in the checkout or under /cache");
  });
});

describe("a check's keep, read from the candidate (AFK-4099)", () => {
  let repo: string;
  const commit = (files: Record<string, string>) => {
    for (const [f, t] of Object.entries(files)) writeFileSync(path.join(repo, f), t);
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"], { cwd: repo });
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  };
  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), "afk-keep-repo-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));
  const opts = (sha: string, over: Partial<Parameters<typeof checkKeep>[0]> = {}) => ({ gitDir: repo, sha, file: parseChecks(FILE), setupImage: "node:24", product: "shop", repo: "app", landing: "l1", ...over });

  it("changes with the lockfile, setup or its image, and not with anything else", async () => {
    const a = commit({ "pnpm-lock.yaml": "lock: 1\n", "index.ts": "1\n" });
    const first = (await checkKeep(opts(a)))!;
    expect(first).toMatchObject({ product: "shop", repo: "app", paths: ["node_modules"], landing: "l1" });
    const code = commit({ "index.ts": "2\n" });
    expect((await checkKeep(opts(code)))!.inputs).toBe(first.inputs);
    const lock = commit({ "pnpm-lock.yaml": "lock: 2\n" });
    expect((await checkKeep(opts(lock)))!.inputs).not.toBe(first.inputs);
    expect((await checkKeep(opts(a, { setupImage: "node:25" })))!.inputs).not.toBe(first.inputs);
    expect((await checkKeep(opts(a, { file: parseChecks(FILE.replace("--frozen-lockfile", "--prefer-offline")) })))!.inputs).not.toBe(first.inputs);
  });

  it("names a landing only for a landing's own check, and asks nothing without keep: or setup", async () => {
    const sha = commit({ "x.txt": "x\n" });
    expect((await checkKeep(opts(sha, { landing: null })))!.landing).toBeUndefined();
    expect(await checkKeep(opts(sha, { file: parseChecks("setup: [x]\nchecks: {}\n") }))).toBeUndefined();
    expect(await checkKeep(opts(sha, { file: parseChecks("keep: [node_modules]\nchecks: {}\n") }))).toBeUndefined();
  });
});

describe("warm: in checks.yaml (AFK-13247)", () => {
  const check = (body: string) => parseChecks(`image: node:24\nchecks:\n  t: { ${body} }\n`).checks[0];
  it("takes paths as keep: does, on a check of its own or a pod's", () => {
    const read = ["run: tsc, warm: [node_modules/.cache/tsc/, /cache/x]", "run: tsc, warm: x, pod: quick", "run: tsc"].map((body) => check(body).warm);
    expect(read).toEqual([["node_modules/.cache/tsc", "/cache/x"], ["x"], undefined]);
    expect(() => check("run: tsc, warm: [../x]")).toThrow(`checks.t.warm's "../x" is not a path in the checkout or under /cache`);
  });
  it("is refused where no landing's run could start from it or send it", () => {
    const refused = (body: string) => {
      try {
        check(body);
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(["run: tsc, warm: [x], on: schedule, every: 1d", "where: mac, mac: { scheme: App }, warm: [x]", "run: tsc, warm: [x], shards: 2", "run: tsc, warm: [x], keep: [y], key: [src]"].map(refused)).toEqual([
      "checks.t runs on a schedule, on main, with no landing to start from, so it takes no warm",
      "checks.t runs on the Mac, which keeps nothing between runs, so it takes no warm",
      "checks.t is sharded, and its shards would send back the same paths, so it takes no warm",
      "checks.t declares a key, and a reused run makes nothing to start from, so it takes no warm",
    ]);
  });
});

describe("a check's warm copy, read from the candidate (AFK-13247)", () => {
  let repo: string;
  const commit = (files: Record<string, string>) => {
    for (const [f, t] of Object.entries(files)) writeFileSync(path.join(repo, f), t);
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"], { cwd: repo });
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  };
  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), "afk-warm-repo-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));
  const WARM = `${FILE}  ts:\n    run: node scripts/typecheck.mjs app\n    warm: [node_modules/.cache/tsc]\n`;
  const opts = (sha: string, text = WARM, over: Partial<Parameters<typeof checkWarm>[0]> = {}) => {
    const file = parseChecks(text);
    const check = file.checks.find((c) => c.name === "ts")!;
    return { gitDir: repo, sha, file, check, members: [check], image: "node:24", product: "shop", repo: "app", landing: "l1", ...over };
  };

  it("changes with the lockfile, the command, its env, the image or setup, and not with the code it checks", async () => {
    const a = commit({ "pnpm-lock.yaml": "lock: 1\n", "index.ts": "1\n" });
    const first = (await checkWarm(opts(a)))!;
    expect(first).toMatchObject({ product: "shop", repo: "app", check: "ts", paths: ["node_modules/.cache/tsc"], landing: "l1" });
    const code = commit({ "index.ts": "2\n" });
    expect((await checkWarm(opts(code)))!.inputs).toBe(first.inputs);
    const lock = commit({ "pnpm-lock.yaml": "lock: 2\n" });
    const others = [
      opts(lock),
      opts(a, WARM.replace("app\n", "app mac\n")),
      opts(a, WARM.replace("    warm:", "    env: { TZ: UTC }\n    warm:")),
      opts(a, WARM, { image: "node:25" }),
      opts(a, WARM.replace("--frozen-lockfile", "--prefer-offline")),
    ];
    const inputs = await Promise.all(others.map(async (o) => (await checkWarm(o))!.inputs));
    // Each of the lockfile, the command, its env, the image and setup keys a copy of its own.
    expect(new Set([first.inputs, ...inputs]).size).toBe(6);
  });

  it("is asked only for a landing's own run of a check that declares it", async () => {
    const sha = commit({ "y.txt": "y\n" });
    expect(await checkWarm(opts(sha, WARM, { landing: null }))).toBeUndefined();
    const types = parseChecks(WARM).checks.find((c) => c.name === "types")!;
    expect(await checkWarm(opts(sha, WARM, { check: types, members: [types] }))).toBeUndefined();
  });
});

describe("a check's output says what setup cost (AFK-4099)", () => {
  const step = { code: 0, reason: null, output: "Done in 0.6s" };
  it("reads the agent's answer and says it beside setup's words", () => {
    const answer = checkResultOf({ setup: step, check: { ...step, output: "ok" }, error: null, setupMs: 1234, keep: { restored: true, staged: false, note: null } });
    expect(answer.setupMs).toBe(1234);
    expect(cellOutcome(answer, { memoryBytes: 1, setupMemoryBytes: 1, timeoutMs: 1000, setup: "true" }).output).toContain("[afk] setup took 1.2s, from the kept copy");
    expect(setupTook({ setupMs: 25_500, keep: { restored: false, staged: true, note: null } })).toBe("[afk] setup took 25.5s; what it made is kept once this landing lands");
    expect(setupTook({ setupMs: 25_500, keep: { restored: false, staged: false, note: "no copy is kept for these lockfiles yet" } })).toBe("[afk] setup took 25.5s, with nothing kept: no copy is kept for these lockfiles yet");
  });
  it("says nothing new for an agent from before", () => {
    const answer = checkResultOf({ setup: step, check: step, error: null });
    expect(answer.setupMs).toBeUndefined();
    expect(answer.keep).toBeUndefined();
    expect(setupTook(answer)).toBeNull();
  });
});

describe("a landing's staged copies (AFK-4099)", () => {
  beforeEach(() => askCell.mockClear());
  it("are published once it lands, in each cell they were staged in, and once only", async () => {
    noteStaged("land-1", "cell-a", "c1");
    noteStaged("land-1", "cell-a", "c1");
    await settleKeeps("land-1", true);
    expect(askCell).toHaveBeenCalledTimes(1);
    expect(askCell).toHaveBeenCalledWith("cell-a", { action: "check-keep", args: { clientId: "c1", landing: "land-1", publish: true } }, 60_000);
    await settleKeeps("land-1", true);
    expect(askCell).toHaveBeenCalledTimes(1);
  });
  it("are discarded where it ends any other way, and a landing that staged nothing asks nothing", async () => {
    noteStaged("land-2", "cell-a", "c1");
    await settleKeeps("land-2", false);
    expect(askCell).toHaveBeenCalledWith("cell-a", { action: "check-keep", args: { clientId: "c1", landing: "land-2", publish: false } }, 60_000);
    await settleKeeps("land-3", true);
    expect(askCell).toHaveBeenCalledTimes(1);
    expect(stagedLandings()).toEqual([]);
  });
});
