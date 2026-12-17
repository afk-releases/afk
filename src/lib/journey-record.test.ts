import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Check } from "./checks";
import { recordEnv } from "./check-place/shared";
import { blobEvents, changedJourneys, exchangesIn, failedStepOf, firstSampleOf, holdsOf, placeOnTimeline, readBlobRun, readPlainFile, recordingCheckOf, redactedTerminal, simulatorSurface, sourcesOf, tapsOf, type LandingFacts } from "./journey-record";
import { slowCheck, terminalCheck } from "./journey-kit";
import { POD_COPY_WAIT_S } from "./journey-replay";
import { makeRules } from "./redaction";
import { readTerminal } from "./terminal-cast";
import type { JourneyDeclaration } from "./journeys-spec";
import { STEPS_MAX, stepsCutWords, TAPS_MAX, tapsCounted, tapsCutWords } from "./journey-blob";
import type { OffMain } from "./close-on-main";
import { recordingHolders, type HoldReads } from "./journey-holds";

/*
 * Recording a changed journey (AFK-1861): which journeys a landing changed,
 * how a slow run is made of the journey's fast check, and what its blob
 * report says. The lander's journeys cases drive the trigger end to end.
 */

const decl = (ref: string, file = "e2e/pay.spec.ts", name = "a guest pays"): JourneyDeclaration => ({
  ref,
  test: { file, name },
  fast: "e2e",
  slow: `npx playwright test ${file}`,
  surfaces: [{ kind: "browser", name: "Desk" }],
  waiting: [],
  onCopy: false,
});

const facts = (over: Partial<LandingFacts>): LandingFacts => ({
  before: [decl("FIX-1"), decl("FIX-2", "e2e/tip.spec.ts", "a guest tips")],
  after: [decl("FIX-1"), decl("FIX-2", "e2e/tip.spec.ts", "a guest tips")],
  paths: [],
  todo: null,
  completed: [],
  journeys: [
    { ref: "FIX-1", state: "complete" },
    { ref: "FIX-2", state: "complete" },
  ],
  ...over,
});

describe("which journeys a landing changed", () => {
  it("is a complete journey whose test file the landing touched", () => {
    expect(changedJourneys(facts({ paths: ["e2e/pay.spec.ts", "src/a.ts"] }))).toEqual([{ ref: "FIX-1", reason: "its test changed (e2e/pay.spec.ts)" }]);
  });

  it("is one whose entry in .afk/journeys.yaml changed, or was added", () => {
    const after = [{ ...decl("FIX-1"), slow: "npx playwright test --headed e2e/pay.spec.ts" }, decl("FIX-2", "e2e/tip.spec.ts", "a guest tips")];
    const paths = [".afk/journeys.yaml"];
    expect(changedJourneys(facts({ after, paths }))).toEqual([{ ref: "FIX-1", reason: "its entry in .afk/journeys.yaml changed" }]);
    expect(changedJourneys(facts({ before: null, paths }))).toEqual([
      { ref: "FIX-1", reason: "its entry in .afk/journeys.yaml changed" },
      { ref: "FIX-2", reason: "its entry in .afk/journeys.yaml changed" },
    ]);
  });

  it("is one the landed todo's Journey: line names", () => {
    expect(changedJourneys(facts({ todo: { ref: "FIX-9", names: ["FIX-2"] } }))).toEqual([{ ref: "FIX-2", reason: "FIX-9 landed" }]);
  });

  it("is one the landing made complete", () => {
    expect(changedJourneys(facts({ completed: ["FIX-2"], paths: ["e2e/tip.spec.ts"] }))).toEqual([{ ref: "FIX-2", reason: "it became complete" }]);
  });

  it("is never one still being built or retired, nor one main doesn't declare once landed, nor one nothing touched", () => {
    const journeys = [
      { ref: "FIX-1", state: "being_built" as const },
      { ref: "FIX-2", state: "retired" as const },
      { ref: "FIX-3", state: "complete" as const },
    ];
    expect(changedJourneys(facts({ journeys, paths: ["e2e/pay.spec.ts", "e2e/tip.spec.ts"], todo: { ref: "FIX-9", names: ["FIX-3"] } }))).toEqual([]);
    expect(changedJourneys(facts({ paths: ["src/a.ts"] }))).toEqual([]);
  });
});

describe("a journey's slow run", () => {
  const fast: Check = {
    name: "e2e",
    run: "npx playwright test",
    image: "mcr.microsoft.com/playwright:v1.64.1-noble",
    build: null,
    repos: [],
    where: "image",
    on: "land",
    lane: "types",
    needs: [],
    keep: [],
    key: null,
    shards: null,
    paths: ["e2e/**"],
    handsBack: null,
    report: "test-results/e2e.json",
    everyMs: null,
    timeoutMs: 600_000,
    memoryBytes: 2 ** 31,
    cpuMillis: null,
    env: { NODE_OPTIONS: "--max-old-space-size=2048" },
    services: [],
    mac: null,
  };

  it("is its fast check with the slow command, a blob reporter and the trace off appended, reading no report and touching every path", () => {
    expect(slowCheck(fast, decl("FIX-1"))).toEqual({ ...fast, run: "npx playwright test e2e/pay.spec.ts --reporter=list,blob --trace off", report: null, paths: null });
  });

  it("is, for a terminal journey, its fast check with the slow command as written: nothing appended (AFK-1865)", () => {
    const d = { ...decl("FIX-3"), slow: ". e2e/cli.sh", surfaces: [{ kind: "terminal" as const, name: "Shell" }] };
    expect(terminalCheck(fast, d)).toEqual({ ...fast, run: ". e2e/cli.sh", report: null, paths: null });
  });

  it("preloads afk's kit beside the check's own NODE_OPTIONS, and writes into the recording's directory", () => {
    expect(recordEnv({ CI: "1", NODE_OPTIONS: "--max-old-space-size=2048" })).toEqual({
      CI: "1",
      NODE_OPTIONS: "--max-old-space-size=2048 --require /afk-kit/preload.cjs",
      AFK_KIT_OUT: "/afk-record",
      PLAYWRIGHT_BLOB_OUTPUT_DIR: "/afk-record/blob",
    });
    expect(recordEnv({}).NODE_OPTIONS).toBe("--require /afk-kit/preload.cjs");
  });

  it("is, for a journey marked replay: copy, the copy and the test in one pod, its base URL at the copy and the kit kept from the copy's server (AFK-10901)", () => {
    const file = { copy: { run: "sh e2e/serve.sh \"$PORT\"", health: "/api/version", memoryBytes: 8 * 1024 ** 3, cpuMillis: 2500 }, baseUrl: "E2E_BASE_URL" };
    const marked = recordingCheckOf(fast, { ...decl("FIX-1"), onCopy: true }, { browser: true, simulator: false, terminal: false, http: false }, file);
    expect(marked.run).toContain(`( unset AFK_KIT_OUT; sh e2e/serve.sh "$PORT" ) > "$log" 2>&1 &`);
    expect(marked.run).toContain(`export E2E_BASE_URL="$url"\nnpx playwright test e2e/pay.spec.ts --reporter=list,blob --trace off\n`);
    expect([marked.memoryBytes, marked.cpuMillis, marked.timeoutMs]).toEqual([8 * 1024 ** 3, 2500, 3 * 600_000 + POD_COPY_WAIT_S * 1000]);
    const unmarked = recordingCheckOf(fast, decl("FIX-1"), { browser: true, simulator: false, terminal: false, http: false }, file);
    expect(unmarked).toEqual({ ...slowCheck(fast, decl("FIX-1")), timeoutMs: 3 * 600_000 });
  });
});

describe("a slow run's blob report", () => {
  /** A blob report's events for one test, its attempts each with top-level steps and any nested ones. */
  const blob = (attempts: { status: string; steps: { title: string; at: number; error?: string; inner?: boolean }[] }[], title = "a guest pays") => {
    const events: { method: string; params?: Record<string, unknown> }[] = [
      {
        method: "onProject",
        params: {
          project: {
            suites: [
              {
                title: "pay.spec.ts",
                location: { file: "pay.spec.ts" },
                entries: [
                  { testId: "t1", title, location: { file: "pay.spec.ts" } },
                  { testId: "t2", title: "another test", location: { file: "pay.spec.ts" } },
                ],
              },
            ],
          },
        },
      },
    ];
    attempts.forEach((a, n) => {
      const id = `r${n}`;
      events.push({ method: "onTestBegin", params: { testId: "t1", result: { id, retry: n, workerIndex: n, startTime: 1000 + n * 10_000 } } });
      a.steps.forEach((s, i) => {
        const step = { id: `${id}-s${i}`, title: s.title, category: "test.step", startTime: s.at, ...(s.inner ? { parentStepId: `${id}-s0` } : {}) };
        events.push({ method: "onStepBegin", params: { testId: "t1", resultId: id, step } });
        events.push({ method: "onStepBegin", params: { testId: "t1", resultId: id, step: { id: `${id}-api${i}`, parentStepId: step.id, title: "Click", category: "pw:api", startTime: s.at + 1 } } });
        events.push({ method: "onStepEnd", params: { testId: "t1", resultId: id, step: { id: step.id, duration: 5, ...(s.error ? { error: { message: s.error } } : {}) } } });
      });
      events.push({ method: "onTestEnd", params: { test: { testId: "t1" }, result: { id, duration: 4000, status: a.status, errors: a.status === "passed" ? [] : [{ message: "it failed" }] } } });
    });
    return events;
  };

  it("reads the test's last attempt and its top-level named steps, by name and file", () => {
    const run = readBlobRun(
      blob([
        { status: "failed", steps: [{ title: "Order", at: 1100, error: "boom" }] },
        { status: "passed", steps: [{ title: "Order", at: 11_100 }, { title: "Nested", at: 11_200, inner: true }, { title: "Pay", at: 12_000 }] },
      ]),
      { file: "e2e/pay.spec.ts", name: "a guest pays" },
    );
    expect(run).toEqual({
      status: "passed",
      workerIndex: 1,
      startTime: 11_000,
      duration: 4000,
      steps: [
        { title: "Order", at: 11_100, error: null },
        { title: "Pay", at: 12_000, error: null },
      ],
      stepsCut: 0,
      errors: [],
    });
  });

  it("keeps STEPS_MAX top-level steps of a longer run, and counts the rest (AFK-8998)", () => {
    const many = Array.from({ length: STEPS_MAX + 3 }, (_, i) => ({ title: `Step ${i + 1}`, at: 11_100 + i }));
    const run = readBlobRun(blob([{ status: "passed", steps: many }]), { file: "e2e/pay.spec.ts", name: "a guest pays" })!;
    expect(run.steps).toHaveLength(STEPS_MAX);
    expect(run.steps.at(-1)!.title).toBe(`Step ${STEPS_MAX}`);
    expect(run.stepsCut).toBe(3);
    expect(stepsCutWords(3)).toBe("…and 3 more steps, past the 200 a recording keeps");
  });

  it("names the step a failed run failed in", () => {
    const run = readBlobRun(
      blob([{ status: "failed", steps: [{ title: "Order", at: 1100 }, { title: "Pay", at: 1500, error: "expect(locator).toBeVisible() failed" }] }]),
      { file: "e2e/pay.spec.ts", name: "a guest pays" },
    )!;
    expect(run.status).toBe("failed");
    expect(failedStepOf(run)).toBe("2. Pay");
    expect(run.steps[1].error).toBe("expect(locator).toBeVisible() failed");
    expect(failedStepOf({ ...run, steps: [{ title: "Order", at: 1100, error: null }] })).toBeNull();
  });

  it("is null where no test by that name ran", () => {
    expect(readBlobRun(blob([{ status: "passed", steps: [] }]), { file: "e2e/pay.spec.ts", name: "a guest tips" })).toBeNull();
    expect(readBlobRun(blob([{ status: "passed", steps: [] }]), { file: "e2e/other.spec.ts", name: "a guest pays" })).toBeNull();
  });
});

describe("what a slow run left in its directory, which the product's own code wrote", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  /** `out`, as the container left it, and a directory outside it standing for the host's. */
  const dirs = () => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-record-"));
    made.push(root);
    const out = path.join(root, "out");
    const host = path.join(root, "host");
    mkdirSync(out);
    mkdirSync(host);
    return { out, host };
  };
  const event = { method: "onEnd" };
  const zipOf = (dir: string, name: string) => {
    writeFileSync(path.join(dir, "report.jsonl"), JSON.stringify(event) + "\n");
    execFileSync("zip", ["-q", "-j", path.join(dir, name), path.join(dir, "report.jsonl")], { cwd: tmpdir() });
    rmSync(path.join(dir, "report.jsonl"));
  };
  const run = { workerIndex: 0, startTime: 1000, duration: 5000 };
  const source = (name: string) => JSON.stringify({ path: `/afk-record/${name}`, zero: 1500, scale: 2, viewport: { width: 1280, height: 800 }, worker: 0 }) + "\n";

  it("reads a blob zip's events into memory, unpacking nothing onto disk", async () => {
    const { out } = dirs();
    mkdirSync(path.join(out, "blob"));
    zipOf(path.join(out, "blob"), "report.zip");
    expect(await blobEvents(out)).toEqual([event]);
    expect(readdirSync(path.join(out, "blob"))).toEqual(["report.zip"]);
  });

  it("reads no blob through a linked directory or a linked zip", async () => {
    const { out, host } = dirs();
    zipOf(host, "report.zip");
    symlinkSync(host, path.join(out, "blob"));
    expect(await blobEvents(out)).toEqual([]);
    rmSync(path.join(out, "blob"));
    mkdirSync(path.join(out, "blob"));
    symlinkSync(path.join(host, "report.zip"), path.join(out, "blob", "report.zip"));
    expect(await blobEvents(out)).toEqual([]);
    expect(readdirSync(host)).toEqual(["report.zip"]);
  });

  it("reads no list of recordings through a link or from a fifo, and takes only recordings that are plain files", async () => {
    const { out, host } = dirs();
    writeFileSync(path.join(host, "sources-1.jsonl"), source("w0-a.webm"));
    symlinkSync(path.join(host, "sources-1.jsonl"), path.join(out, "sources-1.jsonl"));
    execFileSync("mkfifo", [path.join(out, "sources-2.jsonl")], { cwd: tmpdir() });
    expect(await readPlainFile(path.join(out, "sources-1.jsonl"))).toBeNull();
    expect(await readPlainFile(path.join(out, "sources-2.jsonl"))).toBeNull();
    writeFileSync(path.join(out, "sources-3.jsonl"), source("w0-b.webm") + source("w0-c.webm"));
    writeFileSync(path.join(out, "w0-b.webm"), "video");
    writeFileSync(path.join(host, "secret"), "the host's");
    symlinkSync(path.join(host, "secret"), path.join(out, "w0-c.webm"));
    expect((await sourcesOf(out, run)).map((s) => s.path)).toEqual([path.join(out, "w0-b.webm")]);
  });

  it("reads the kit's holds as untrusted: never through a link, and only lines that are one (AFK-3686)", async () => {
    const { out, host } = dirs();
    const hold = (at: unknown, ms: unknown, worker: unknown = 0) => ({ at, ms, worker });
    writeFileSync(path.join(host, "holds-1.jsonl"), JSON.stringify(hold(3000, 2000)) + "\n");
    symlinkSync(path.join(host, "holds-1.jsonl"), path.join(out, "holds-1.jsonl"));
    writeFileSync(path.join(out, "holds-2.jsonl"), [hold(2000, 2000), null, hold("3000", 2000), hold(4000, -1), hold(5000, 2000)].map((h) => JSON.stringify(h)).join("\n") + "\nnot json\n");
    expect(await holdsOf(out, run)).toEqual([{ at: 2000, ms: 2000 }, { at: 5000, ms: 2000 }]);
  });

  it("takes only the recorded attempt's holds: on its worker and inside its window (AFK-3686)", async () => {
    const { out } = dirs();
    // The run is worker 0 from 1000 to 6000 ms: an earlier attempt's hold, a later test's, and another worker's are dropped.
    const lines = [{ at: 500, ms: 2000, worker: 0 }, { at: 3000, ms: 2000, worker: 0 }, { at: 3000, ms: 2000, worker: 1 }, { at: 6500, ms: 2000, worker: 0 }];
    writeFileSync(path.join(out, "holds-1.jsonl"), lines.map((h) => JSON.stringify(h)).join("\n") + "\n");
    expect(await holdsOf(out, run)).toEqual([{ at: 3000, ms: 2000 }]);
  });

  const exchange = (url: string) =>
    JSON.stringify({ kind: "request", seq: 1, started: 2000, ms: 3, request: { method: "GET", url, headers: [{ name: "Authorization", value: "Bearer t" }], body: null, bodySize: 0 }, response: { status: 200, statusText: "OK", headers: [], body: "ok", bodySize: 2 } }) + "\n";

  it("reads the proxy's exchanges as untrusted: never through a link, credentials dropped (AFK-1865)", async () => {
    const { out, host } = dirs();
    writeFileSync(path.join(host, "http.jsonl"), exchange("http://api/secret"));
    symlinkSync(path.join(host, "http.jsonl"), path.join(out, "http.jsonl"));
    expect(await exchangesIn(out, makeRules([]))).toEqual({ exchanges: [], cut: 0 });
    rmSync(path.join(out, "http.jsonl"));
    writeFileSync(path.join(out, "http.jsonl"), exchange("http://api/orders"));
    const { exchanges: [e] } = await exchangesIn(out, makeRules([]));
    expect(e.request.url).toBe("http://api/orders");
    expect(e.request.headers).toEqual([]);
  });
});

describe("a terminal and http recording's placing and redaction (AFK-1865)", () => {
  it("places each exchange where it falls and in the step that holds it", () => {
    const placed = placeOnTimeline(
      [{ kind: "request", seq: 1, started: 5, ms: 1, request: { method: "GET", url: "u", httpVersion: "1.1", headers: [], body: null, bodySize: 0 }, response: null, error: null }],
      () => 2500,
      [{ offsetMs: 0 }, { offsetMs: 2000 }, { offsetMs: 4000 }],
    );
    expect(placed.map((p) => [p.step, p.offsetMs])).toEqual([[1, 2500]]);
  });

  it("redacts a secret the pty split across two chunks, keeping the proxy's marks in place", () => {
    // A fake token in the shape a pattern rule matches, built so no scanner reads this file as holding one.
    const token = ["ghp", "_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const run = readTerminal([
      { at: 0, data: "\x1b]697;afk-cmd;0;;1;1\x07cli config\r\n" },
      { at: 10, data: `token ${token.slice(0, 20)}` },
      { at: 20, data: "\x1b]697;afk-http;1\x07" },
      { at: 30, data: `${token.slice(20)}\r\nok\r\n` },
    ]);
    const red = redactedTerminal(run, makeRules([]));
    const output = red.events.filter((e) => e.kind === "output").map((e) => (e.kind === "output" ? e.data : "")).join("");
    expect(output).not.toContain(token.slice(0, 20));
    expect(output).not.toContain(token.slice(20));
    expect(output).toContain("ok");
    // The exchange's mark still points at an empty event, after the redacted text.
    const at = red.exchanges.get(1)!;
    expect(red.events[at]).toEqual({ kind: "output", at: 20, data: "" });
    expect(at).toBeGreaterThan(red.events.findIndex((e) => e.kind === "output" && e.data.includes("ok")));
  });

  it("keeps a stretch's chunks and times where nothing in it is a secret", () => {
    const run = readTerminal([
      { at: 0, data: "\x1b]697;afk-cmd;0;;1;1\x07ls\r\n" },
      { at: 10, data: "a\r\n" },
      { at: 900, data: "b\r\n" },
    ]);
    expect(redactedTerminal(run, makeRules([])).events).toEqual(run.events);
  });

  it("redacts a terminal's commands and output before it is kept", () => {
    const run = readTerminal([{ at: 0, data: "\x1b]697;afk-cmd;0;;1;1\x07echo hunter2-secret\r\nhunter2-secret\r\n" }]);
    const red = redactedTerminal(run, makeRules([["hunter2-secret", "a fixture's secret"]]));
    expect(JSON.stringify(red.events)).not.toContain("hunter2-secret");
  });
});

describe("what a simulator's recording left in its directory (AFK-1864)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const outDir = () => {
    const d = mkdtempSync(path.join(tmpdir(), "afk-sim-out-"));
    dirs.push(d);
    return d;
  };

  it("reads each touch's press and each swipe's start as a tap, skipping a lift and what isn't a tap", () => {
    const log = [
      { at: 10, kind: "down", x: 1, y: 2 },
      { at: 11, kind: "up", x: 1, y: 2 },
      { at: 20, kind: "swipe", x: 5, y: 600, x2: 5, y2: 100, duration: 0.3 },
      { at: "soon", kind: "down", x: 1, y: 2 },
    ]
      .map((e) => JSON.stringify(e))
      .concat(["not json"])
      .join("\n");
    expect(tapsOf(log)).toEqual([
      { at: 10, x: 1, y: 2 },
      { at: 20, x: 5, y: 600 },
    ]);
  });

  it("reads the sound's first sample, and nothing where the tap had no grant", () => {
    expect(firstSampleOf("building …\nfirst_sample_epoch_ms=1800000000123\n")).toBe(1800000000123);
    expect(firstSampleOf("aptap: System Audio Recording is not granted\n")).toBeNull();
  });

  it("gives the simulator's surface with its taps and its sound, at its own scale", async () => {
    const out = outDir();
    writeFileSync(path.join(out, "sim.mp4"), "video");
    writeFileSync(path.join(out, "sim.json"), JSON.stringify({ zero: 1_800_000_000_000, scale: 3 }));
    writeFileSync(path.join(out, "taps.jsonl"), `${JSON.stringify({ at: 1_800_000_001_000, kind: "down", x: 100, y: 200 })}\n`);
    writeFileSync(path.join(out, "sound.wav"), "wav");
    writeFileSync(path.join(out, "aptap.log"), "first_sample_epoch_ms=1800000000500\n");
    expect(await simulatorSurface(out, "Till · iPhone 17")).toEqual({
      video: { path: path.join(out, "sim.mp4"), label: "Till · iPhone 17", zero: 1_800_000_000_000, scale: 3, taps: [{ at: 1_800_000_001_000, x: 100, y: 200 }] },
      audio: [{ path: path.join(out, "sound.wav"), zero: 1_800_000_000_500 }],
      taps: 1,
      tapsCut: 0,
    });
  });

  it("marks TAPS_MAX taps and counts the rest, which the clip's last chapter says (AFK-8998)", () => {
    const log = Array.from({ length: TAPS_MAX + 2 }, (_, i) => JSON.stringify({ at: i, kind: "down", x: 1, y: 2 })).join("\n");
    const { taps, cut } = tapsCounted(log);
    expect(taps).toHaveLength(TAPS_MAX);
    expect(cut).toBe(2);
    expect(tapsCutWords(2)).toBe("…and 2 more taps afk didn't mark, past the 5,000 a recording marks");
  });

  it("carries when the recording was stopped, where simtaps wrote it, so the file places itself (AFK-3885)", async () => {
    const out = outDir();
    writeFileSync(path.join(out, "sim.mp4"), "video");
    writeFileSync(path.join(out, "sim.json"), JSON.stringify({ zero: 1_800_000_000_000, scale: 3, stopped: 1_800_000_014_000 }));
    expect((await simulatorSurface(out, "Till"))?.video).toEqual({ path: path.join(out, "sim.mp4"), label: "Till", zero: 1_800_000_000_000, stopped: 1_800_000_014_000, scale: 3, taps: [] });
    writeFileSync(path.join(out, "sim.json"), JSON.stringify({ zero: 1_800_000_000_000, scale: 3, stopped: 1_700_000_000_000 }));
    expect((await simulatorSurface(out, "Till"))?.video).not.toHaveProperty("stopped");
  });

  it("gives none where the Mac made no video, or its video is a link", async () => {
    const out = outDir();
    expect(await simulatorSurface(out, "Till")).toBeNull();
    writeFileSync(path.join(out, "sim.json"), JSON.stringify({ zero: 1, scale: 3 }));
    symlinkSync("/etc/hosts", path.join(out, "sim.mp4"));
    expect(await simulatorSurface(out, "Till")).toBeNull();
  });
});

describe("what holds main's waiting recording of a journey (AFK-14355)", () => {
  const naming = (ref: string, ...journeys: string[]) => ({ ref, criteria: `1. A guest pays.\n${journeys.map((j) => `Journey: ${j}`).join("\n")}` });
  /** Reads of the todos on Activity naming the journeys, and of what each holds off main, as `recordingHolders` takes them; `asked` lists the todos read for work off main. */
  const reads = (rows: { ref: string; criteria: string }[], off: Record<string, OffMain[] | Error>) => {
    const asked: string[] = [];
    const r: HoldReads = {
      naming: async () => rows,
      offMain: async (ref) => {
        asked.push(ref);
        const o = off[ref] ?? [];
        if (o instanceof Error) throw o;
        return o;
      },
    };
    return { r, asked };
  };

  it("is never a todo on Activity, parked with nothing off main", async () => {
    const { r } = reads([naming("FIX-9", "FIX-1")], {});
    expect(await recordingHolders(["FIX-1"], r)).toEqual(new Map([["FIX-1", []]]));
  });

  it("is a todo on Activity whose Do holds a branch off main, or a refused push, under its namespace", async () => {
    const { r } = reads([naming("FIX-9", "FIX-1"), naming("FIX-8", "FIX-1"), naming("FIX-7", "FIX-1")], {
      "FIX-9": [{ repo: "app", branch: "s/FIX-9/card", head: "a".repeat(40) }],
      "FIX-8": [{ repo: "app", refused: { ref: "main", at: "2026-12-17T09:00:00.000Z" } }],
    });
    expect(await recordingHolders(["FIX-1"], r)).toEqual(new Map([["FIX-1", ["FIX-8", "FIX-9"]]]));
  });

  it("is one whose namespace couldn't be read, or whose read threw, since its work may be there", async () => {
    const { r } = reads([naming("FIX-9", "FIX-1"), naming("FIX-8", "FIX-1")], { "FIX-9": [{ repo: "app", unread: true }], "FIX-8": new Error("the bare is moving") });
    expect(await recordingHolders(["FIX-1"], r)).toEqual(new Map([["FIX-1", ["FIX-8", "FIX-9"]]]));
  });

  it("reads each todo once, and only one whose Journey: line names a journey asked about", async () => {
    const quoting = { ref: "FIX-6", criteria: "1. Like FIX-1, but faster." };
    const { r, asked } = reads([naming("FIX-9", "FIX-1", "FIX-2"), quoting], { "FIX-9": [{ repo: "app", branch: "s/FIX-9/card", head: "a".repeat(40) }], "FIX-6": [{ repo: "app", branch: "s/FIX-6/x", head: "b".repeat(40) }] });
    expect(await recordingHolders(["FIX-1", "FIX-2"], r)).toEqual(new Map([["FIX-1", ["FIX-9"]], ["FIX-2", ["FIX-9"]]]));
    expect(asked).toEqual(["FIX-9"]);
  });
});
