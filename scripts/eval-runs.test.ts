import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evalRuns } from "./eval-runs";

const TRACE = JSON.stringify({ type: "result", subtype: "success", stop_reason: "end_turn", num_turns: 3 });
const ENDED = "[afk] ended a-case with 1/1: no model named · 3 turns · success/end_turn · last calls none · last message: none";

describe("the eval CLI's run directory (AFK-15357)", () => {
  let home: string;
  let started: { args: string[]; env: Record<string, string | undefined> }[];
  let said: string[];
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "eval-runs-"));
    started = [];
    said = [];
  });
  afterEach(() => {
    for (const dir of readdirSync(home)) if (existsSync(path.join(home, dir, "run"))) chmodSync(path.join(home, dir, "run"), 0o700);
    rmSync(home, { recursive: true, force: true });
  });

  const reportPath = () => path.join(home, "aggregate-result.json");
  const kept = () => readdirSync(home).filter((name) => name.startsWith(".afk-eval-")).map((name) => path.join(home, name));

  /** The CLI as 2.1.358 leaves things: a trace in a read-only directory under TMPDIR, and a report that points to it. */
  async function cli(args: string[], env: Record<string, string | undefined>): Promise<number> {
    started.push({ args, env });
    const run = path.join(env.TMPDIR!, "run");
    mkdirSync(run);
    const tracePath = path.join(run, "trace.jsonl");
    writeFileSync(tracePath, TRACE);
    chmodSync(run, 0o500);
    writeFileSync(reportPath(), JSON.stringify({ cases: [{ name: "a-case", arms: { with: [{ passed: false, tracePath }] } }] }));
    return 2;
  }
  const go = (args: string[], start = cli) =>
    evalRuns({ home, args, env: { PATH: "/bin", TMPDIR: "/tmp" }, reportPath: reportPath(), start, settle: async () => void said.push("cost posted"), say: (line) => said.push(line) });

  it("starts the CLI with a TMPDIR under the home and --keep-temp, and the caller's own flags and env", async () => {
    await go(["plugin", "eval"]);
    expect(started).toEqual([{ args: ["plugin", "eval", "--keep-temp"], env: { PATH: "/bin", TMPDIR: expect.stringMatching(`^${home}/\\.afk-eval-`) } }]);
  });

  it("says how each run ended once the cost is posted, removes the sandboxes, and gives the CLI's own exit code", async () => {
    expect(await go(["plugin", "eval"])).toBe(2);
    expect(said).toEqual(["cost posted", ENDED]);
    expect(kept()).toEqual([]);
  });

  it("leaves the sandboxes, and says where, for a caller that passed --keep-temp, as a pilot does", async () => {
    expect(await go(["plugin", "eval", "--keep-temp"])).toBe(2);
    expect(started[0].args).toEqual(["plugin", "eval", "--keep-temp"]);
    const [dir] = kept();
    expect(existsSync(path.join(dir, "run", "trace.jsonl"))).toBe(true);
    expect(said).toEqual(["cost posted", ENDED, `[afk] the runs' sandboxes are in ${dir}: kept for you`]);
  });

  it("says where the sandboxes are when it can't remove them", async () => {
    const gone = async (_args: string[], env: Record<string, string | undefined>) => {
      rmSync(env.TMPDIR!, { recursive: true });
      return 0;
    };
    expect(await go([], gone)).toBe(0);
    expect(said).toEqual(["cost posted", expect.stringMatching(/the runs' sandboxes are in .*\.afk-eval-\w+: ENOENT/)]);
  });

  it("says no endings where the CLI wrote no report, and still removes the directory", async () => {
    expect(await go([], async () => 1)).toBe(1);
    expect(said).toEqual(["cost posted"]);
    expect(kept()).toEqual([]);
  });
});
