import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createVitest, type TestSpecification } from "vitest/node";
import { WHOLE_FILES } from "./lib/test-report";
import { BalancedSequencer, orderFiles, parseShardTimes, SHARD_TIMES_FILE, shardFiles, timesFrom, WHOLE_FILE_TIMES, type ShardTimes } from "./test-shards.mts";

/** Each file once across the bins, and nothing else. */
function expectPartition(bins: string[][], files: string[]) {
  const all = bins.flat();
  expect(all.length).toBe(new Set(all).size);
  expect([...all].sort()).toEqual([...new Set(files)].sort());
}

const synthetic = Array.from({ length: 200 }, (_, i) => `src/lib/f${String(i).padStart(3, "0")}.test.ts`);
const syntheticTimes: ShardTimes = Object.fromEntries(synthetic.slice(0, 150).map((f, i) => [f, ((i * 37) % 97) + 0.5]));

describe("the suite's shards (AFK-3622, Verification standard 1.2.11)", () => {
  it("puts every file in exactly one shard, for any count, whatever order the files come in", () => {
    for (const n of [1, 2, 3, 4, 5, 6, 8, 13]) {
      const bins = shardFiles(synthetic, syntheticTimes, n);
      expect(bins).toHaveLength(n);
      expectPartition(bins, synthetic);
      expect(shardFiles([...synthetic].reverse(), syntheticTimes, n)).toEqual(bins);
    }
  });

  it("balances by time, longest first, ties broken by path, and counts an unknown file at the median", () => {
    const times = { "a.test.ts": 10, "b.test.ts": 6, "c.test.ts": 5, "d.test.ts": 5 };
    // a and b open the bins, c goes beside b, and d beside a, whose bin then holds less than b and c's.
    expect(shardFiles(["d.test.ts", "c.test.ts", "b.test.ts", "a.test.ts"], times, 2)).toEqual([["a.test.ts", "d.test.ts"], ["b.test.ts", "c.test.ts"]]);
    // The known times' median is 6, so the new file goes beside b, after it by path.
    expect(shardFiles(["a.test.ts", "b.test.ts", "new.test.ts"], times, 2)).toEqual([["a.test.ts"], ["b.test.ts", "new.test.ts"]]);
    expect(() => shardFiles(["a.test.ts"], times, 0)).toThrow(/whole number/);
  });

  it("refuses a timing file it can't read, rather than splitting some other way", () => {
    expect(() => parseShardTimes("{")).toThrow(/not JSON/);
    expect(() => parseShardTimes("{}")).toThrow(/no "files"/);
    expect(() => parseShardTimes('{"files":{}}')).toThrow(/names no file/);
    expect(() => parseShardTimes('{"files":{"a.test.ts":"9"}}')).toThrow(/a.test.ts/);
    expect(() => parseShardTimes('{"files":{"a.test.ts":-1}}')).toThrow(/a.test.ts/);
    expect(parseShardTimes('{"files":{"a.test.ts":1.5}}')).toEqual({ "a.test.ts": 1.5 });
  });

  it("splits the app project's own files into shards that together run each once, by the committed times", async () => {
    const root = process.cwd();
    const vitest = await createVitest("test", { config: path.join(root, "vitest.config.mts"), project: ["app"], watch: false });
    let specs: TestSpecification[];
    try {
      specs = await vitest.globTestSpecifications();
    } finally {
      await vitest.close();
    }
    expect(specs.length).toBeGreaterThan(500);
    for (const count of [2, 3, 4, 5, 6]) {
      const picked: TestSpecification[] = [];
      for (let index = 1; index <= count; index++) {
        const sequencer = new BalancedSequencer({ config: { root, shard: { index, count } } } as never);
        picked.push(...(await sequencer.shard(specs)));
      }
      expect(picked).toHaveLength(specs.length);
      expect(new Set(picked)).toEqual(new Set(specs));
    }
    // The committed times were read from the project's own run, not a stand-in.
    expect(Object.keys(parseShardTimes(readFileSync(path.join(root, SHARD_TIMES_FILE), "utf8"))).length).toBeGreaterThan(500);
  }, 60_000);

  it("fails a shard whose timing file is missing", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "shards-"));
    const sequencer = new BalancedSequencer({ config: { root, shard: { index: 1, count: 2 } } } as never);
    await expect(sequencer.shard([])).rejects.toThrow(/ENOENT/);
  });
});

/** A stand-in spec of one project, all `sort` reads of it. */
function specOf(root: string, file: string, project = { name: "app", groupOrder: 0 }): TestSpecification {
  return { moduleId: path.join(root, file), project: { name: project.name, config: { sequence: { groupOrder: project.groupOrder } } } } as never;
}

/** The app project's own specs, as `vitest run --project app` finds them, with the vitest that found them. */
async function appSpecs() {
  const root = process.cwd();
  const vitest = await createVitest("test", { config: path.join(root, "vitest.config.mts"), project: ["app"], watch: false });
  try {
    return { root, vitest, specs: await vitest.globTestSpecifications() };
  } catch (e) {
    await vitest.close();
    throw e;
  }
}

describe("the suite's order (AFK-6313)", () => {
  it("runs files longest first by the timing file, an unknown file at the known median, ties broken by path", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "order-"));
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, SHARD_TIMES_FILE), JSON.stringify({ files: { "a.test.ts": 1, "b.test.ts": 30, "c.test.ts": 5, "d.test.ts": 5, "e.test.ts": 9 } }));
    const files = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts", "new.test.ts"];
    const specs = files.map((f) => specOf(root, f));
    const sorted = await new BalancedSequencer({ config: { root } } as never).sort([...specs].reverse());
    // The known median is 5, so new.test.ts ties c and d, after them by path.
    expect(sorted.map((s) => path.relative(root, s.moduleId))).toEqual(["b.test.ts", "e.test.ts", "c.test.ts", "d.test.ts", "new.test.ts", "a.test.ts"]);
    expect(orderFiles(files, { "a.test.ts": 1, "b.test.ts": 30, "c.test.ts": 5, "d.test.ts": 5, "e.test.ts": 9 })).toEqual(sorted.map((s) => path.relative(root, s.moduleId)));
  });

  it("keeps vitest's project keys ahead of the times: groupOrder, then the project's name", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "order-"));
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, SHARD_TIMES_FILE), JSON.stringify({ files: { "slow.test.ts": 60, "quick.test.ts": 1 } }));
    const later = { name: "a", groupOrder: 1 };
    const specs = [specOf(root, "slow.test.ts", later), specOf(root, "quick.test.ts", { name: "b", groupOrder: 0 }), specOf(root, "slow.test.ts", { name: "c", groupOrder: 0 })];
    const sorted = await new BalancedSequencer({ config: { root } } as never).sort(specs);
    expect(sorted.map((s) => `${s.project.name}:${path.relative(root, s.moduleId)}`)).toEqual(["b:quick.test.ts", "c:slow.test.ts", "a:slow.test.ts"]);
  });

  it("runs the app project's action budgets ahead of larger, quicker files, by the committed whole times", async () => {
    const { root, vitest, specs } = await appSpecs();
    try {
      const sorted = (await new BalancedSequencer(vitest as never).sort(specs)).map((s) => path.relative(root, s.moduleId).split(path.sep).join("/"));
      const times = parseShardTimes(readFileSync(path.join(root, SHARD_TIMES_FILE), "utf8"));
      const budgets = sorted.filter((f) => f.startsWith("src/lib/action-budgets/"));
      expect(budgets.length).toBeGreaterThan(5);
      for (const budget of budgets) {
        // The committed times count each file whole, hooks included, so the budgets' work in beforeAll shows.
        expect(times[budget]).toBeGreaterThan(1);
        const size = statSync(path.join(root, budget)).size;
        const larger = sorted.filter((f) => statSync(path.join(root, f)).size > size && (times[f] ?? 0) < times[budget]);
        expect(larger.length).toBeGreaterThan(0);
        for (const f of larger) expect(sorted.indexOf(budget)).toBeLessThan(sorted.indexOf(f));
      }
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i] in times && sorted[i - 1] in times) expect(times[sorted[i - 1]]).toBeGreaterThanOrEqual(times[sorted[i]]);
      }
    } finally {
      await vitest.close();
    }
  }, 60_000);

  it("runs each shard's bin longest first, the bins shardFiles makes", async () => {
    const { root, vitest, specs } = await appSpecs();
    try {
      const times = parseShardTimes(readFileSync(path.join(root, SHARD_TIMES_FILE), "utf8"));
      const rel = (s: TestSpecification) => path.relative(root, s.moduleId).split(path.sep).join("/");
      for (const count of [2, 3, 4, 5, 6]) {
        const bins = shardFiles(specs.map(rel), times, count);
        for (let index = 1; index <= count; index++) {
          const sequencer = new BalancedSequencer({ config: { root, shard: { index, count } } } as never);
          const run = await sequencer.sort(await sequencer.shard(specs));
          expect(run.map(rel)).toEqual(bins[index - 1]);
        }
      }
    } finally {
      await vitest.close();
    }
  }, 60_000);
});

describe("the timing file's times (AFK-6313)", () => {
  const root = "/repo";
  const report = (fileTimes: string | undefined, ...files: [string, number][]) => ({
    fileTimes,
    testResults: files.map(([name, ms]) => ({ name: path.join(root, name), startTime: 1_000, endTime: 1_000 + ms })),
  });

  it("marks a whole report as scripts/vitest-json-report.mts does", () => {
    expect(WHOLE_FILE_TIMES).toBe(WHOLE_FILES);
  });

  it("refuses a report whose files aren't timed whole", () => {
    expect(() => timesFrom([report(undefined, ["a.test.ts", 5_000])], root, () => true)).toThrow(/vitest-json-report/);
    expect(() => timesFrom([{ hello: 1 }], root, () => true)).toThrow(/neither/);
  });

  it("takes each file's median across what it's given, the lower middle one, in seconds to a tenth", () => {
    const times = timesFrom(
      [report("whole", ["a.test.ts", 1_000], ["b.test.ts", 7_260]), report("whole", ["a.test.ts", 9_000]), report("whole", ["a.test.ts", 4_000], ["b.test.ts", 2_000])],
      root,
      () => true,
    );
    // a: 1, 4, 9 → 4. b: 2 and 7.26 → the lower, 2, as percentile_disc(0.5) takes it.
    expect(times).toEqual({ "a.test.ts": 4, "b.test.ts": 2 });
  });

  it("reads the query's answer, its files column as text or as an object, and leaves out files no longer in the tree", () => {
    const answer = { columns: ["files"], rows: [[JSON.stringify({ "src/a.test.ts": 16_188, "src/gone.test.ts": 3_000 })], [{ "src/b.test.ts": 449 }]] };
    expect(timesFrom([answer], root, (f) => f !== "src/gone.test.ts")).toEqual({ "src/a.test.ts": 16.2, "src/b.test.ts": 0.4 });
  });
});
