import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseChecks, type Check } from "../checks";
import { fakeDate } from "../fake-date.fixture";
import { memberTimes, podCheck, podDir, podLive, podPreamble, podResults, podScript } from "./pod-checks";

/** Checks that share a pod in a cell (AFK-5293): the one command a pod runs, and how its end splits into a run per member. */

const fileOf = (checks: string) =>
  parseChecks(`image: node:24\nsetup: [pnpm install]\ncpu: 1000m\nchecks:\n${checks}`);

const members = (yaml: string) => fileOf(yaml).checks.filter((c) => c.pod === "quick");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Run a pod's command in `sh` in a directory of its own, as its pod would at /work: what it printed, its exit and its bundle. */
function runPod(checks: Check[], o: { stopsAtFailure: boolean }, files: Record<string, string> = {}, env: NodeJS.ProcessEnv = process.env) {
  const root = mkdtempSync(path.join(tmpdir(), "afk-pod-"));
  dirs.push(root);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), text);
  }
  let printed = "";
  let code = 0;
  try {
    printed = execFileSync("sh", ["-c", podScript("quick", checks, { ...o, root })], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env });
  } catch (e) {
    const err = e as { status: number; stdout: string };
    code = err.status;
    printed = err.stdout;
  }
  return { printed, code, bundle: readFileSync(path.join(root, podDir("quick"), "bundle"), "utf8") };
}

describe("a pod's checks in the file", () => {
  it("parse with their pod, and run in turn as a lane's do where no cell runs them", async () => {
    const f = fileOf(`  a: { run: "true", pod: quick }\n  b: { run: "true", pod: quick, needs: [a] }\n  c: { run: "true" }\n`);
    expect(f.checks.map((c) => c.pod ?? null)).toEqual(["quick", "quick", null]);
    const { lanesOf } = await import("../checks");
    expect(lanesOf(f.checks).map((l) => l.map((c) => c.name))).toEqual([["a", "b"], ["c"]]);
  });

  it("refuse what a pod can't hold", () => {
    expect(() => fileOf(`  a: { run: "true", pod: quick, shards: 2 }\n`)).toThrow(/sharded.*takes no pod/);
    expect(() => fileOf(`  a: { run: "true", pod: quick, hands_back: [x] }\n`)).toThrow(/hands files back.*takes no pod/);
    expect(() => fileOf(`  a: { run: "true", pod: quick, lane: l }\n`)).toThrow(/lane.*takes no pod/);
    expect(() => fileOf(`  a: { run: "true", pod: Quick }\n`)).toThrow(/pod is the name/);
    expect(() => fileOf(`  a: { run: "true", pod: quick }\n  b: { run: "true", pod: quick, image: "alpine:3" }\n`)).toThrow(/runs one image/);
    expect(() => fileOf(`  a: { run: "true", pod: quick }\n  b: { run: "true", pod: quick, setup: false }\n`)).toThrow(/setup once or not at all/);
    expect(() => fileOf(`  a: { run: "true", pod: quick, keep: [/cache/x] }\n  b: { run: "true", needs: [a] }\n`)).toThrow(/only that pod's checks may need it/);
    expect(() => fileOf(`  a: { run: "true" }\n  b: { run: "true", pod: quick, needs: [a] }\n`)).toThrow(/needs only checks of that pod/);
    expect(() => fileOf(`  b: { run: "true", pod: quick, needs: [a] }\n  a: { run: "true", pod: quick }\n`)).toThrow(/in a loop, through needs and lanes: b → a → b/);
  });

  it("ask the largest memory and cpu of their checks, and their timeouts' sum, as one check reporting a bundle", () => {
    const m = members(`  a: { run: "true", pod: quick, memory: 1g, cpu: 500m, timeout: 2m }\n  b: { run: "true", pod: quick, memory: 3g, timeout: 3m }\n`);
    const c = podCheck("quick", m, { stopsAtFailure: true });
    expect(c).toMatchObject({ name: "pod quick", memoryBytes: 3 * 1024 ** 3, cpuMillis: 1000, timeoutMs: 5 * 60_000, report: ".afk-pod/quick/bundle", needs: [], keep: [], env: {} });
  });

  it("start from warm what each of their checks declares, each path once, and from nothing where none does (AFK-13247)", () => {
    const m = members(`  a: { run: "true", pod: quick }\n  b: { run: "true", pod: quick, warm: [x, /cache/y] }\n  c: { run: "true", pod: quick, warm: [x] }\n`);
    expect(podCheck("quick", m, { stopsAtFailure: true }).warm).toEqual(["x", "/cache/y"]);
    expect(podCheck("quick", m.slice(0, 1), { stopsAtFailure: true })).not.toHaveProperty("warm");
  });
});

describe("a pod's command", () => {
  it("runs each check in turn with its own environment, and bundles each one's state, times, output and report", () => {
    const m = members(
      `  a: { run: "echo from-a $AFK_CHECK $WHO; mkdir -p r; echo '{\\"a\\":1}' > r/a.json", pod: quick, env: { WHO: alpha }, report: r/a.json }\n` +
        `  b: { run: "echo from-b $AFK_CHECK $WHO", pod: quick, needs: [a] }\n`,
    );
    const { printed, code, bundle } = runPod(m, { stopsAtFailure: true });
    expect(code).toBe(0);
    expect(printed).toMatch(/^\[afk-pod\] 0 started \S+Z$/m);
    const r = podResults(2, bundle, printed);
    expect(r.get(0)).toMatchObject({ state: "passed", output: "from-a a alpha\n", report: '{"a":1}\n' });
    expect(r.get(1)).toMatchObject({ state: "passed", output: "from-b b\n", report: null });
    expect(Date.parse(r.get(1)!.startedAt!)).toBeGreaterThanOrEqual(Date.parse(r.get(0)!.endedAt!));
  });

  it("on a landing, stops the checks after the first that fails, and exits non-zero", () => {
    const m = members(`  a: { run: "echo bad; exit 3", pod: quick }\n  b: { run: "echo never", pod: quick }\n`);
    const { printed, code, bundle } = runPod(m, { stopsAtFailure: true });
    expect(code).not.toBe(0);
    expect(printed).not.toContain("never");
    const r = podResults(2, bundle, printed);
    expect(r.get(0)).toMatchObject({ state: "failed", output: "bad\n" });
    expect(r.get(1)).toMatchObject({ state: "stopped", output: "" });
  });

  it("elsewhere, runs every check after a failure but one needing it, which it skips", () => {
    const m = members(`  a: { run: "exit 1", pod: quick }\n  b: { run: "echo b-ran", pod: quick, needs: [a] }\n  c: { run: "echo c-ran", pod: quick }\n`);
    const { bundle, printed } = runPod(m, { stopsAtFailure: false });
    const r = podResults(3, bundle, printed);
    expect(r.get(0)!.state).toBe("failed");
    expect(r.get(1)).toMatchObject({ state: "skipped", skippedFor: 0 });
    expect(r.get(2)).toMatchObject({ state: "passed", output: "c-ran\n" });
  });

  it("holds each check to its own timeout", () => {
    const m = members(`  a: { run: "sleep 30", pod: quick, timeout: 1s }\n  b: { run: "echo after", pod: quick }\n`);
    const { bundle, printed } = runPod(m, { stopsAtFailure: false });
    const r = podResults(2, bundle, printed);
    expect(r.get(0)!.state).toBe("timed_out");
    expect(r.get(1)).toMatchObject({ state: "passed", output: "after\n" });
  }, 20_000);

  it("leave a check that exits 124 by itself failed where its run crosses a second boundary, and time one out where date reads whole seconds alone (AFK-13437)", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "afk-pod-date-"));
    dirs.push(bin);
    const run = (mode: "cross" | "nonano", yaml: string) => {
      rmSync(path.join(bin, "date-reads"), { force: true });
      fakeDate(bin, mode);
      const { bundle, printed } = runPod(members(yaml), { stopsAtFailure: false }, {}, { ...process.env, PATH: `${bin}:${process.env.PATH}` });
      return podResults(1, bundle, printed).get(0)!.state;
    };
    expect(run("cross", `  a: { run: "exit 124", pod: quick, timeout: 1s }\n`)).toBe("failed");
    expect(run("nonano", `  a: { run: "sleep 30", pod: quick, timeout: 1s }\n`)).toBe("timed_out");
  }, 20_000);
});

describe("a pod's end, split into its checks", () => {
  it("falls back to the markers in the pod's output where no bundle came back", () => {
    const out = "[afk] setup took 1.0s\n[afk-pod] 0 started 2026-11-06T09:00:00Z\nhello\n[afk-pod] 0 ended 0 2026-11-06T09:00:05Z\n[afk-pod] 1 started 2026-11-06T09:00:05Z\nboom\n[afk-pod] 1 ended 2 2026-11-06T09:00:09Z\n[afk-pod] 2 started 2026-11-06T09:00:09Z\nhalf";
    const r = podResults(3, null, out);
    expect(r.get(0)).toMatchObject({ state: "passed", startedAt: "2026-11-06T09:00:00Z", endedAt: "2026-11-06T09:00:05Z", output: "hello\n" });
    expect(r.get(1)).toMatchObject({ state: "failed", output: "boom\n" });
    expect(r.has(2)).toBe(false);
    expect(podPreamble(out, "quick", "a")).toBe("[afk] setup took 1.0s");
    // Cut past member 0's marker, a later member's marker never bounds it (AFK-5655).
    const cut = out.slice(out.indexOf("hello"));
    expect(podPreamble(cut, "quick", "a")).toBe("[afk] what pod quick printed before a started was cut from its output");
    expect(podLive(out)).toEqual({ index: 2, startedAt: "2026-11-06T09:00:09Z", output: "half" });
    expect(podResults(1, "not a bundle", "")).toEqual(new Map());
    // A member that prints a marker of its own can't hand the store a time that isn't one.
    const forged = podResults(1, null, "[afk-pod] 0 started 2026-13-99T99:99:99Z\nx\n[afk-pod] 0 ended 0 now'--\n");
    expect(forged.get(0)).toMatchObject({ state: "passed", startedAt: null, endedAt: null });
    expect(podResults(1, "afk-pod 1\n0 0 yesterday 2026-11-06T09:00:05Z - -", "").get(0)).toMatchObject({ startedAt: null, endedAt: "2026-11-06T09:00:05Z" });
  });

  it("gives each check its pod's steps with its own command's start and end", () => {
    const times = { podAt: "2026-11-06T08:59:00Z", steps: [{ name: "setup", startedAt: "2026-11-06T08:59:30Z", endedAt: "2026-11-06T08:59:31Z" }, { name: "check", startedAt: "2026-11-06T08:59:32Z", endedAt: "2026-11-06T09:00:10Z" }] };
    expect(memberTimes(times, { startedAt: "2026-11-06T09:00:05Z", endedAt: "2026-11-06T09:00:09Z" }).steps[1]).toEqual({ name: "check", startedAt: "2026-11-06T09:00:05Z", endedAt: "2026-11-06T09:00:09Z" });
    expect(memberTimes(times, { startedAt: null, endedAt: null })).toBe(times);
  });
});
