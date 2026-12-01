import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckArgs } from "../cells/types";
import type { ReadingsKept } from "../domain/check-readings";
import type { CheckContext } from "./shared";

/**
 * A check's readings in a cell (AFK-10240): a check that declares
 * `readings:` runs as its carry's command, whose one file comes back as its
 * pod's report and is taken apart into the check's own report and its
 * readings, which its run keeps, passed or failed, on a landing and on a
 * schedule. A file missing, malformed or past its cap leaves the check
 * ending as it would without readings, and its run keeps why. The cell is
 * stubbed by running the pod's command in `sh` in a directory of its own,
 * as its pod would at /work, and handing back the file its report names;
 * the store is stubbed.
 */

const cell = vi.hoisted(() => ({ asked: [] as CheckArgs[], root: "" }));
const rows = vi.hoisted(() => ({
  n: 0,
  names: new Map<string, string>(),
  finished: new Map<string, { state: string; output: string }>(),
  kept: new Map<string, ReadingsKept>(),
}));

vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Fixture", cellId: "cell-1" }),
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
  adoptCheckRun: async () => true,
  finishCheckRun: async (id: string, state: string, output: string) => void rows.finished.set(rows.names.get(id)!, { state, output }),
  recordCheckReadings: async (id: string, kept: ReadingsKept) => void rows.kept.set(rows.names.get(id)!, kept),
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
vi.mock("../cells/coordinator", () => ({
  checkInCell: async (_cell: string, args: CheckArgs) => {
    cell.asked.push(args);
    let output = "";
    let code = 0;
    try {
      output = execFileSync("sh", ["-c", args.run.replaceAll("/work", cell.root)], { cwd: cell.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      ({ status: code, stdout: output } = e as { status: number; stdout: string });
    }
    // The pod copies the file its report names, passed or failed, or says none was written.
    const at = args.report ? path.join(cell.root, args.report) : null;
    const report = at ? (existsSync(at) ? { gzip: gzipSync(readFileSync(at)).toString("base64") } : { missing: "none" as const }) : undefined;
    // A pod its cell joined after afk restarted (AFK-4042) answers as the run it was.
    const adopted = args.adopt ? { adopted: { how: "joined" as const, pod: args.name } } : {};
    return { setup: null, check: { code, reason: code === 0 ? "Completed" : "Error", output }, error: null, report, ...adopted };
  },
  askCell: async () => ({}),
}));
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");

const { cellPlace } = await import("./cell");
const { forgetAdoptable, leaveToAdopt } = await import("./cell-adopt");

const ctxOf = (trigger: "land" | "schedule") =>
  ({
    product: { id: "p-1", slug: "fixture", name: "Fixture", clientId: "c-1", repos: [] },
    repo: { name: "app" },
    clone: "/tmp/clone",
    bare: "/tmp/bare",
    sha: "a".repeat(40),
    mainSha: "b".repeat(40),
    landingId: trigger === "land" ? "land-1" : null,
    sessionId: null,
    trigger,
    shell: {},
  }) as unknown as CheckContext;

const roots: string[] = [];
function reset() {
  cell.asked = [];
  cell.root = mkdtempSync(path.join(tmpdir(), "afk-cell-readings-"));
  roots.push(cell.root);
  rows.n = 0;
  rows.names.clear();
  rows.finished.clear();
  rows.kept.clear();
}
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const GATE = `{"readings": [{"name": "answers correct", "value": 0.91, "unit": "share", "target": 0.9, "better": "higher"}, {"name": "questions", "value": 120}]}`;
const READ = { readings: [{ name: "answers correct", value: 0.91, unit: "share", target: 0.9, better: "higher" }, { name: "questions", value: 120, unit: null, target: null, better: null }] };

/** A checks file as a product's `.afk/checks.yaml` would declare it, written as JSON, which YAML reads too. */
const fileOf = (checks: Record<string, Record<string, unknown>>) => parseChecks(JSON.stringify({ image: "node:24", checks }));
/** A command writing the gate's readings to a file. */
const writes = (to: string) => `echo '${GATE}' > ${to}`;

describe("a check's readings in a cell (AFK-10240)", () => {
  it("keeps each reading against a landing's run, beside its own report, passed or failed", async () => {
    for (const exit of [0, 3]) {
      reset();
      const file = fileOf({ gate: { run: `mkdir -p out; ${writes("out/readings.json")}; echo '{"tests":1}' > out/report.json; echo graded; exit ${exit}`, report: "out/report.json", readings: "out/readings.json" } });
      const [o] = await cellPlace.run(ctxOf("land"), file, file.checks);
      expect(o.state).toBe(exit === 0 ? "passed" : "failed");
      expect(o.output).toContain("graded");
      expect(o.report).toEqual({ text: '{"tests":1}\n' });
      expect(rows.kept.get("gate")).toEqual(READ);
      // The cell ran the carry's command and was asked for the carry, never the check's own report.
      expect(cell.asked[0].report).toMatch(/^\.afk-carry\/[0-9a-f]{16}\/carry$/);
      expect(cell.asked[0].timeoutMs).toBe(15 * 60_000 + 60_000);
    }
  });

  it("keeps a scheduled check's readings, which reads no report", async () => {
    reset();
    const file = fileOf({ nightly: { run: writes("readings.json"), on: "schedule", every: "24h", readings: "readings.json" } });
    const [o] = await cellPlace.run(ctxOf("schedule"), file, file.checks);
    expect(o).toMatchObject({ state: "passed" });
    expect(o.report).toBeUndefined();
    expect(rows.kept.get("nightly")).toEqual(READ);
  });

  it("leaves the check as it would be without readings, and keeps why, where the file is missing, malformed or past its cap", async () => {
    const cases: [string, string, RegExp][] = [
      ["missing", "echo nothing written", /^the check wrote nothing at readings\.json$/],
      ["malformed", "echo '{not json' > readings.json", /^the file isn't JSON$/],
      ["not a list", `echo '{"readings": 3}' > readings.json`, /^the file isn't an object whose "readings" is a list$/],
      ["a bad value", `echo '{"readings": [{"name": "a", "value": "high"}]}' > readings.json`, /^reading 1's value isn't a finite number$/],
      ["past its cap", "head -c 70000 /dev/zero | tr '\\0' x > readings.json", /^the file at readings\.json is past the 64 KiB afk reads$/],
      ["a link", "ln -s /etc/hostname readings.json", /^the check left a link at readings\.json, not a file, so it wasn't read$/],
    ];
    for (const [, run, why] of cases) {
      for (const readings of [true, false]) {
        reset();
        const file = fileOf({ gate: { run: `${run}; echo '{"tests":1}' > report.json`, report: "report.json", ...(readings ? { readings: "readings.json" } : {}) } });
        const [o] = await cellPlace.run(ctxOf("land"), file, file.checks);
        // The same end, output and report with readings as without.
        expect(o.state).toBe("passed");
        expect(o.report).toEqual({ text: '{"tests":1}\n' });
        if (readings) expect((rows.kept.get("gate") as { unread: string }).unread).toMatch(why);
        else expect(rows.kept.size).toBe(0);
      }
    }
  });

  it("ends a check past its own bound timed out, and still keeps what it wrote", async () => {
    reset();
    const file = fileOf({ gate: { run: `${writes("readings.json")}; sleep 5`, timeout: "1s", readings: "readings.json" } });
    const [o] = await cellPlace.run(ctxOf("land"), file, file.checks);
    expect(o.state).toBe("timed_out");
    expect(o.output).toContain("[afk] timed out after 1s");
    expect(rows.kept.get("gate")).toEqual(READ);
  });

  it("keeps the readings of a run its cell joined after afk restarted", async () => {
    reset();
    forgetAdoptable();
    const left = { id: "0ldrun12abcdef", name: "gate", startedAt: "2026-11-25T09:00:00.000Z", cellId: "cell-1", clientId: "c-1", landingId: "land-1" };
    rows.names.set(left.id, "gate");
    leaveToAdopt([left]);
    const file = fileOf({ gate: { run: writes("readings.json"), readings: "readings.json" } });
    const [o] = await cellPlace.run(ctxOf("land"), file, file.checks);
    expect(o).toMatchObject({ state: "passed", runId: left.id });
    expect(cell.asked[0].adopt).toEqual({ since: left.startedAt });
    expect(rows.n).toBe(0);
    expect(rows.kept.get("gate")).toEqual(READ);
  });

  it("keeps a pod member's readings, carried in its pod's bundle", async () => {
    reset();
    const file = fileOf({ first: { run: writes("first.json"), pod: "quick", readings: "first.json" }, second: { run: "echo plain", pod: "quick" } });
    const outcomes = await cellPlace.run(ctxOf("land"), file, file.checks);
    expect(outcomes.map((o) => o.state)).toEqual(["passed", "passed"]);
    expect(cell.asked).toHaveLength(1);
    expect(rows.kept.get("first")).toEqual(READ);
    expect(rows.kept.has("second")).toBe(false);
  });
});
