import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ComposeInput } from "./clip-core";
import { recordingResultOf } from "./journey-blob";
import { composeInJob, jobComposeEnvOf, type JobComposeEnv } from "./job-compose";
import { COMPOSE_FILES, composeSource } from "./journey-kit";

/**
 * A simulator journey's recording composed in its own Mac job (AFK-3651):
 * what the run left read where it ran, the clip composed with the job's
 * ffmpeg and sharp, and only the clip and result.json written for the agent
 * to send back. The last tests run the kit's files flat in a directory of
 * their own on this machine's node, as a Mac job does.
 */

const root = mkdtempSync(path.join(tmpdir(), "afk-job-compose-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const test = { file: "e2e/till.spec.ts", name: "a price reaches the till" };
const zero = 1_800_000_000_000;

/** A blob report's events for one attempt of the test, its steps at the times given. */
function events(status: string, steps: { title: string; at: number; error?: string }[]) {
  const out: Record<string, unknown>[] = [
    { method: "onProject", params: { project: { suites: [{ title: "till.spec.ts", location: { file: "till.spec.ts" }, entries: [{ testId: "t1", title: test.name, location: { file: "till.spec.ts" } }] }] } } },
    { method: "onTestBegin", params: { testId: "t1", result: { id: "r0", workerIndex: 0, startTime: zero } } },
  ];
  steps.forEach((s, i) => {
    out.push({ method: "onStepBegin", params: { testId: "t1", resultId: "r0", step: { id: `s${i}`, title: s.title, category: "test.step", startTime: s.at } } });
    out.push({ method: "onStepEnd", params: { testId: "t1", resultId: "r0", step: { id: `s${i}`, duration: 5, ...(s.error ? { error: { message: s.error } } : {}) } } });
  });
  out.push({ method: "onTestEnd", params: { test: { testId: "t1" }, result: { id: "r0", duration: 4000, status, errors: [] } } });
  return out;
}

/** What a run on a Mac left: the blob report, a page the kit recorded, and the simulator's video, start and taps, unless `sim` is false. */
function ran(status: string, opts: { sim?: boolean; page?: boolean; videos?: { page: string; sim: string } } = {}): { record: string; composed: string } {
  const dir = mkdtempSync(path.join(root, "run-"));
  const record = path.join(dir, "record");
  mkdirSync(path.join(record, "blob"), { recursive: true });
  writeFileSync(path.join(dir, "report.jsonl"), events(status, [{ title: "Open the till", at: zero + 500 }, { title: "Change the price", at: zero + 1500, ...(status === "failed" ? { error: "expected 3.20" } : {}) }]).map((e) => JSON.stringify(e)).join("\n") + "\n");
  execFileSync("zip", ["-q", "-j", path.join(record, "blob", "report.zip"), path.join(dir, "report.jsonl")]);
  if (opts.page !== false) {
    writeFileSync(path.join(record, "sources-w0.jsonl"), JSON.stringify({ path: "/x/w0-a.webm", zero: zero + 100, scale: 1, viewport: { width: 1280, height: 800 }, worker: 0 }) + "\n");
    if (opts.videos) copyFileSync(opts.videos.page, path.join(record, "w0-a.webm"));
    else writeFileSync(path.join(record, "w0-a.webm"), "video");
  }
  if (opts.sim !== false) {
    if (opts.videos) copyFileSync(opts.videos.sim, path.join(record, "sim.mp4"));
    else writeFileSync(path.join(record, "sim.mp4"), "video");
    writeFileSync(path.join(record, "sim.json"), JSON.stringify({ zero: zero + 200, scale: 2 }));
    writeFileSync(path.join(record, "taps.jsonl"), [{ at: zero + 1600, kind: "down", x: 100, y: 200 }, { at: zero + 1700, kind: "up", x: 100, y: 200 }].map((t) => JSON.stringify(t)).join("\n") + "\n");
  }
  return { record, composed: path.join(dir, "composed") };
}

const labels = { browser: "Back office", simulator: "Till · iPhone 17" };
const envOf = (r: { record: string; composed: string }, passed = true): JobComposeEnv => ({ ...r, test, labels, passed, ffmpeg: "/none", sharp: "/none" });

describe("a recording composed in its Mac job (AFK-3651)", () => {
  it("composes the page beside the simulator, its taps marked and a chapter a step, each step timed as the run took it for a replay (AFK-4638), and writes only the clip and what it came to", async () => {
    const r = ran("passed");
    const asked: ComposeInput[] = [];
    const got = await composeInJob(envOf(r), async (input) => {
      asked.push(input);
      writeFileSync(input.out, "mp4");
      return { durationMs: 4000, marks: [{ step: 1, offsetMs: 400 }, { step: 2, offsetMs: 1400 }] } as never;
    });
    expect(asked[0].video).toEqual([
      { path: path.join(r.record, "w0-a.webm"), label: "Back office · 1280×800", zero: zero + 100, scale: 1 },
      { path: path.join(r.record, "sim.mp4"), label: "Till · iPhone 17", zero: zero + 200, scale: 2, taps: [{ at: zero + 1600, x: 100, y: 200 }] },
    ]);
    expect(asked[0].out).toBe(path.join(r.composed, "clip.mp4"));
    const want = { kind: "recorded", durationMs: 4000, steps: [{ title: "Open the till", offsetMs: 400 }, { title: "Change the price", offsetMs: 1400 }], taps: 1, timed: [{ title: "Open the till", ms: 1000 }, { title: "Change the price", ms: 2500 }] };
    expect(got).toEqual(want);
    expect(readdirSync(r.composed).sort()).toEqual(["clip.mp4", "result.json"]);
    expect(recordingResultOf(JSON.parse(readFileSync(path.join(r.composed, "result.json"), "utf8")))).toEqual(want);
  });

  it("composes a simulator-only journey with no page", async () => {
    const r = ran("passed", { page: false });
    const got = await composeInJob({ ...envOf(r), labels: { browser: null, simulator: "Till · iPhone 17" } }, async (input) => {
      expect(input.video.map((v) => v.label)).toEqual(["Till · iPhone 17"]);
      return { durationMs: 1, marks: [] } as never;
    });
    expect(got).toMatchObject({ kind: "recorded", taps: 1 });
  });

  it("says the run left no simulator recording, and composes nothing", async () => {
    const r = ran("passed", { sim: false });
    expect(await composeInJob(envOf(r), async () => expect.fail("composed"))).toEqual({ kind: "no-simulator" });
  });

  it("says the step a failed run failed in, whether the test or the run failed", async () => {
    const failed = await composeInJob(envOf(ran("failed")), async () => expect.fail("composed"));
    expect(failed).toMatchObject({ kind: "failed", failedStep: "2. Change the price", error: "expected 3.20" });
    expect(await composeInJob(envOf(ran("passed"), false), async () => expect.fail("composed"))).toMatchObject({ kind: "failed", failedStep: null });
  });

  it("writes why where composing failed, as result.json, so the agent still has one to send", async () => {
    const r = ran("passed");
    const got = await composeInJob(envOf(r), async () => {
      throw new Error("ffmpeg failed: no such filter");
    });
    expect(got).toEqual({ error: "the clip couldn't be composed on the Mac: ffmpeg failed: no such filter" });
    expect(JSON.parse(readFileSync(path.join(r.composed, "result.json"), "utf8"))).toEqual(got);
  });

  it("reads its env, and refuses one naming no test", () => {
    const env = {
      AFK_COMPOSE_RECORD: "/r",
      AFK_COMPOSE_OUT: "/c",
      AFK_COMPOSE_TEST: JSON.stringify(test),
      AFK_COMPOSE_LABELS: JSON.stringify({ browser: null, simulator: "Till" }),
      AFK_COMPOSE_PASSED: "1",
      AFK_COMPOSE_FFMPEG: "/opt/afk/ffmpeg-9.0.2",
      AFK_COMPOSE_SHARP: "/opt/afk/sharp-0.35.5",
    };
    expect(jobComposeEnvOf(env)).toEqual({ record: "/r", composed: "/c", test, labels: { browser: null, simulator: "Till" }, passed: true, ffmpeg: "/opt/afk/ffmpeg-9.0.2", sharp: "/opt/afk/sharp-0.35.5" });
    expect(() => jobComposeEnvOf({ ...env, AFK_COMPOSE_TEST: "{}" })).toThrow("AFK_COMPOSE_TEST names no test");
    expect(() => jobComposeEnvOf({ ...env, AFK_COMPOSE_SHARP: undefined })).toThrow("AFK_COMPOSE_SHARP is not set");
  });
});

/** The kit's compose files, flat in a directory of their own, as the agent puts them in a job. */
function kitDir(): string {
  const dir = mkdtempSync(path.join(root, "kit-"));
  for (const f of COMPOSE_FILES) copyFileSync(path.join(composeSource(), f), path.join(dir, f));
  return dir;
}

/** `node job-compose.ts` in the kit, as the agent runs it, with nothing of vitest's in its env. */
function runInKit(kit: string, env: Record<string, string>): string {
  const { VITEST: _v, VITEST_WORKER_ID: _w, VITEST_POOL_ID: _p, NODE_OPTIONS: _n, ...rest } = process.env;
  return execFileSync(process.execPath, [path.join(kit, "job-compose.ts")], { cwd: kit, env: { ...rest, ...env }, encoding: "utf8" });
}

function which(cmd: string): string | null {
  try {
    return execFileSync("/usr/bin/which", [cmd], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

describe("the kit's compose files, run flat on node (AFK-3651)", () => {
  it("runs from a directory of its own, its types stripped and each import beside it", () => {
    const r = ran("failed");
    const said = runInKit(kitDir(), {
      AFK_COMPOSE_RECORD: r.record,
      AFK_COMPOSE_OUT: r.composed,
      AFK_COMPOSE_TEST: JSON.stringify(test),
      AFK_COMPOSE_LABELS: JSON.stringify(labels),
      AFK_COMPOSE_PASSED: "0",
      AFK_COMPOSE_FFMPEG: "/none",
      AFK_COMPOSE_SHARP: "/none",
    });
    expect(said).toContain("the recording came to failed");
    expect(JSON.parse(readFileSync(path.join(r.composed, "result.json"), "utf8"))).toMatchObject({ kind: "failed", failedStep: "2. Change the price" });
  });

  const ffmpeg = which("ffmpeg");
  it.skipIf(!ffmpeg)(
    "composes a real clip with the ffmpeg it is given and labels drawn by the sharp under the folder it names",
    () => {
      const src = mkdtempSync(path.join(root, "videos-"));
      const page = path.join(src, "page.webm");
      execFileSync(ffmpeg!, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x200:r=25:d=3", page]);
      const sim = path.join(src, "sim.mp4");
      execFileSync(ffmpeg!, ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=200x400:r=25:d=3", "-c:v", "libx264", sim]);
      const r = ran("passed", { videos: { page, sim } });
      const said = runInKit(kitDir(), {
        AFK_COMPOSE_RECORD: r.record,
        AFK_COMPOSE_OUT: r.composed,
        AFK_COMPOSE_TEST: JSON.stringify(test),
        AFK_COMPOSE_LABELS: JSON.stringify(labels),
        AFK_COMPOSE_PASSED: "1",
        AFK_COMPOSE_FFMPEG: path.dirname(ffmpeg!),
        // afk's own sharp, under its checkout's root, as /opt/afk/sharp-<version> holds one.
        AFK_COMPOSE_SHARP: process.cwd(),
        PATH: "/usr/bin:/bin",
      });
      expect(said).toContain("the recording came to recorded");
      const result = recordingResultOf(JSON.parse(readFileSync(path.join(r.composed, "result.json"), "utf8")));
      expect(result).toMatchObject({ kind: "recorded", taps: 1, steps: [{ title: "Open the till" }, { title: "Change the price" }] });
      expect(readdirSync(r.composed).sort()).toEqual(["clip.mp4", "result.json"]);
      const head = execFileSync(path.join(path.dirname(ffmpeg!), "ffprobe"), ["-v", "error", "-show_entries", "stream=codec_name,width,height", "-of", "csv=p=0", path.join(r.composed, "clip.mp4")]).toString();
      expect(head).toContain("1920,1080");
    },
    120_000,
  );
});
