import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ComposeInput } from "./clip-core";
import { OUT_FILE_MAX, OUT_FILE_PAST, recordingResultOf, STEPS_MAX, stepsCutWords, stillResultOf, timedOf, zipEntries } from "./journey-blob";
import { imageKind } from "./still-blob";
import { composeEnvOf, composeInPod, composePath } from "./record-compose";
import { cutTerminal, EVENTS_MAX, readRunOf, TERMINAL_MAX_BYTES, terminalCutWords } from "./record-read";

/**
 * A record pod's `compose` container (AFK-3519): it waits for the check to
 * end, reads what the run left, composes the clip and writes result.json
 * last; and the hub reads that result back as untrusted.
 */

const test = { file: "e2e/pay.spec.ts", name: "a guest pays" };

/** A blob report's events for one attempt of the test, its steps at the times given. */
function events(status: string, steps: { title: string; at: number; error?: string }[]) {
  const out: Record<string, unknown>[] = [
    { method: "onProject", params: { project: { suites: [{ title: "pay.spec.ts", location: { file: "pay.spec.ts" }, entries: [{ testId: "t1", title: test.name, location: { file: "pay.spec.ts" } }] }] } } },
    { method: "onTestBegin", params: { testId: "t1", result: { id: "r0", workerIndex: 0, startTime: 1000 } } },
  ];
  steps.forEach((s, i) => {
    out.push({ method: "onStepBegin", params: { testId: "t1", resultId: "r0", step: { id: `s${i}`, title: s.title, category: "test.step", startTime: s.at } } });
    out.push({ method: "onStepEnd", params: { testId: "t1", resultId: "r0", step: { id: `s${i}`, duration: 5, ...(s.error ? { error: { message: s.error } } : {}) } } });
  });
  out.push({ method: "onTestEnd", params: { test: { testId: "t1" }, result: { id: "r0", duration: 4000, status, errors: [] } } });
  return out;
}

/** A pod's directories: the record one as the run left it, and the composed one. */
function pod(status: string, steps: { title: string; at: number; error?: string }[], code: string | null) {
  const root = mkdtempSync(path.join(tmpdir(), "afk-compose-"));
  const record = path.join(root, "record");
  const composed = path.join(root, "composed");
  for (const d of [record, composed, path.join(record, "blob")]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(root, "report.jsonl"), events(status, steps).map((e) => JSON.stringify(e)).join("\n") + "\n");
  execFileSync("zip", ["-q", "-j", path.join(record, "blob", "report.zip"), path.join(root, "report.jsonl")], { cwd: tmpdir() });
  rmSync(path.join(root, "report.jsonl"));
  writeFileSync(path.join(record, "sources-w0.jsonl"), JSON.stringify({ path: "/afk-record/w0-a.webm", zero: 1100, scale: 1, viewport: { width: 1280, height: 800 }, worker: 0 }) + "\n");
  writeFileSync(path.join(record, "w0-a.webm"), "video");
  const codeFile = path.join(root, "code");
  if (code !== null) writeFileSync(codeFile, `${code}\n`);
  return { root, record, composed, codeFile, env: { code: codeFile, record, composed, test, attachment: null as string | null, tools: { root: "/opt/afk" } } };
}

describe("a record pod's compose container (AFK-3519)", () => {
  it("composes the passed run's pages into the clip, a chapter a step, and writes what it came to last", async () => {
    const p = pod("passed", [{ title: "Order", at: 1500 }, { title: "Pay", at: 2500 }], "0");
    const asked: ComposeInput[] = [];
    const r = await composeInPod(p.env, async (input) => {
      asked.push(input);
      writeFileSync(input.out, "mp4");
      return { durationMs: 7000, marks: [{ step: 1, offsetMs: 1000 }, { step: 2, offsetMs: 2000 }] } as never;
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ video: [{ path: path.join(p.record, "w0-a.webm"), label: "1280×800", zero: 1100, scale: 1 }], marks: [{ step: 1, at: 1500 }, { step: 2, at: 2500 }], out: path.join(p.composed, "clip.mp4") });
    const want = { kind: "recorded", durationMs: 7000, steps: [{ title: "Order", offsetMs: 1000 }, { title: "Pay", offsetMs: 2000 }], timed: [{ title: "Order", ms: 1000 }, { title: "Pay", ms: 2500 }] };
    expect(r).toEqual(want);
    expect(readdirSync(p.composed).sort()).toEqual(["clip.mp4", "result.json"]);
    const back = JSON.parse(readFileSync(path.join(p.composed, "result.json"), "utf8"));
    expect(recordingResultOf(back)).toEqual(want);
  });

  it("says the step a failed run failed in, and composes nothing", async () => {
    const p = pod("failed", [{ title: "Order", at: 1500 }, { title: "Pay", at: 2500, error: "expect(locator).toBeVisible() failed" }], "1");
    const r = await composeInPod(p.env, async () => {
      throw new Error("never composed");
    });
    expect(r).toEqual({ kind: "failed", failedStep: "2. Pay", error: "expect(locator).toBeVisible() failed", steps: [{ title: "Order", offsetMs: 500 }, { title: "Pay", offsetMs: 1500 }] });
    expect(readdirSync(p.composed)).toEqual(["result.json"]);
  });

  it("times each step of a run that passed with no kit, as a replay's comes back, from its start to the next's and the last to the run's end (AFK-4637)", async () => {
    const p = pod("passed", [{ title: "Order", at: 1500 }, { title: "Pay", at: 2500 }], "0");
    for (const f of ["sources-w0.jsonl", "w0-a.webm"]) rmSync(path.join(p.record, f));
    const r = await composeInPod(p.env, async () => {
      throw new Error("never composed");
    });
    // The attempt began at 1000 and took 4000 ms.
    const want = { kind: "no-pages", timed: [{ title: "Order", ms: 1000 }, { title: "Pay", ms: 2500 }] };
    expect(r).toEqual(want);
    expect(recordingResultOf(JSON.parse(readFileSync(path.join(p.composed, "result.json"), "utf8")))).toEqual(want);
  });

  it("composes a run of more steps than a recording keeps with STEPS_MAX chapters and a last that says how many more (AFK-8998)", async () => {
    const steps = Array.from({ length: STEPS_MAX + 2 }, (_, i) => ({ title: `Step ${i + 1}`, at: 1100 + i }));
    const p = pod("passed", steps, "0");
    const asked: ComposeInput[] = [];
    const r = (await composeInPod(p.env, async (input) => {
      asked.push(input);
      writeFileSync(input.out, "mp4");
      return { durationMs: 7000, marks: input.marks.map((m) => ({ step: m.step, offsetMs: m.step })) } as never;
    })) as { kind: string; steps: { title: string; offsetMs: number }[] };
    expect(asked[0].marks).toHaveLength(STEPS_MAX);
    expect(r.steps).toHaveLength(STEPS_MAX + 1);
    expect(r.steps.at(-1)).toEqual({ title: stepsCutWords(2), offsetMs: 7000 });
    expect(recordingResultOf(JSON.parse(readFileSync(path.join(p.composed, "result.json"), "utf8")))).toEqual(r);
  });

  it("says a blob report past what afk reads was too large, never that the test didn't run (AFK-8998)", async () => {
    const p = pod("passed", [{ title: "Order", at: 1500 }], "0");
    rmSync(path.join(p.record, "blob", "report.zip"));
    // A sparse file past the cap: its size is all the reading looks at.
    execFileSync("truncate", ["-s", String(OUT_FILE_MAX + 1), path.join(p.record, "blob", "report.zip")], { cwd: tmpdir() });
    const r = await composeInPod(p.env, async () => {
      throw new Error("never composed");
    });
    expect(r).toEqual({ kind: "no-run", why: OUT_FILE_PAST });
  });

  it("waits for the check to end before it reads anything", async () => {
    const p = pod("passed", [{ title: "Order", at: 1500 }], null);
    let done = false;
    const running = composeInPod(p.env, async (input) => {
      writeFileSync(input.out, "mp4");
      return { durationMs: 1, marks: [{ step: 1, offsetMs: 0 }] } as never;
    }).then((r) => ((done = true), r));
    await new Promise((r) => setTimeout(r, 1500));
    expect(done).toBe(false);
    expect(readdirSync(p.composed)).toEqual([]);
    writeFileSync(p.codeFile, "0\n");
    expect((await running).valueOf()).toMatchObject({ kind: "recorded" });
  });

  it("says why where composing failed, rather than leaving the hand-back waiting", async () => {
    const p = pod("passed", [{ title: "Order", at: 1500 }], "0");
    const r = await composeInPod(p.env, async () => {
      throw new Error("ffmpeg failed: no such filter");
    });
    expect(r).toEqual({ error: "the clip couldn't be composed in the cell: ffmpeg failed: no such filter" });
    expect(JSON.parse(readFileSync(path.join(p.composed, "result.json"), "utf8"))).toEqual(r);
  });

  it("reads its env, and refuses one naming no test", () => {
    const env = { RECORD_CODE: "/c", RECORD_DIR: "/r", COMPOSED_DIR: "/o", RECORD_TEST: JSON.stringify(test) };
    expect(composeEnvOf(env)).toEqual({ code: "/c", record: "/r", composed: "/o", test, attachment: null, surfaces: null, tools: { root: "/opt/afk" } });
    expect(composeEnvOf({ ...env, RECORD_SURFACES: JSON.stringify({ terminal: true, http: true }) }).surfaces).toEqual({ terminal: true, http: true, browser: false });
    expect(composeEnvOf({ ...env, RECORD_ATTACHMENT: "form" }).attachment).toBe("form");
    expect(() => composeEnvOf({ ...env, RECORD_TEST: "{}" })).toThrow("RECORD_TEST names no test");
    expect(() => composeEnvOf({ ...env, COMPOSED_DIR: "" })).toThrow("COMPOSED_DIR is not set");
  });

  // Its node is started by full path, and the image's busybox PATH has no /opt/afk/bin, so ffprobe went unfound (AFK-5273).
  it("composes with the image's own bin first on PATH", () => {
    expect(composePath({ root: "/opt/afk" }, "/usr/sbin:/usr/bin:/bin")).toBe("/opt/afk/bin:/usr/sbin:/usr/bin:/bin");
    expect(composePath({ root: "/opt/afk" }, undefined)).toBe("/opt/afk/bin");
  });
});

describe("a record pod's compose container, taking a still (AFK-3519, AFK-1866)", () => {
  /** A still's run as a real Playwright 1.64.1 blob report left it, the attachment inline as `still` and a file as `still-path`. */
  const stillPod = (code = "0") => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-still-"));
    const record = path.join(root, "record");
    const composed = path.join(root, "composed");
    mkdirSync(path.join(record, "blob"), { recursive: true });
    mkdirSync(composed);
    copyFileSync(new URL("./fixtures/playwright-still-blob.zip", import.meta.url).pathname, path.join(record, "blob", "report-1.zip"));
    writeFileSync(path.join(root, "code"), `${code}\n`);
    return { composed, env: (attachment: string) => ({ code: path.join(root, "code"), record, composed, test: { file: "e2e/s.spec.js", name: "the order form, empty" }, attachment, tools: { root: "/opt/afk" } }) };
  };
  const never = async () => {
    throw new Error("a still composes no clip");
  };

  it("takes the named attachment out of the report, inline or a file in the zip, and writes only it and what it came to", async () => {
    for (const attachment of ["still", "still-path"]) {
      const p = stillPod();
      expect(await composeInPod(p.env(attachment), never)).toEqual({ kind: "taken", ext: "png", mediaType: "image/png" });
      expect(readdirSync(p.composed).sort()).toEqual(["result.json", "still"]);
      expect(imageKind(readFileSync(path.join(p.composed, "still")))).toEqual({ ext: "png", mediaType: "image/png" });
      expect(stillResultOf(JSON.parse(readFileSync(path.join(p.composed, "result.json"), "utf8")))).toEqual({ kind: "taken", ext: "png", mediaType: "image/png" });
    }
  });

  it("says a missing attachment or test by its kind, with no image", async () => {
    const p = stillPod();
    expect(await composeInPod(p.env("missing"), never)).toEqual({ kind: "no-attachment" });
    expect(readdirSync(p.composed)).toEqual(["result.json"]);
    const q = stillPod();
    expect(await composeInPod({ ...q.env("still"), test: { file: "e2e/s.spec.js", name: "another" } }, never)).toEqual({ kind: "no-run" });
  });

  it("reads back only a still's shapes, an image only of a kind a still may be", () => {
    expect(stillResultOf({ kind: "failed", status: "timedOut", error: null })).toEqual({ kind: "failed", status: "timedOut", error: null });
    for (const bad of [{ kind: "taken", ext: "svg", mediaType: "image/svg+xml" }, { kind: "taken", ext: "png", mediaType: "image/jpeg" }, { kind: "failed" }, { kind: "recorded" }]) expect(stillResultOf(bad)).toBeNull();
  });
});

describe("what the hub reads back of a recording (AFK-3519)", () => {
  it("takes only the shapes a recording comes to, its strings cut short", () => {
    expect(recordingResultOf({ kind: "no-run" })).toEqual({ kind: "no-run" });
    // A replay's pass, with its steps' times or, from a compose before AFK-4637, without them; a list that isn't one is left out.
    expect(recordingResultOf({ kind: "no-pages", timed: [{ title: "Pay", ms: 812.4 }, { title: "Print", ms: -2 }] })).toEqual({ kind: "no-pages", timed: [{ title: "Pay", ms: 812 }, { title: "Print", ms: 0 }] });
    expect(recordingResultOf({ kind: "no-pages" })).toEqual({ kind: "no-pages" });
    expect(recordingResultOf({ kind: "no-pages", timed: [{ title: "Pay", ms: "slow" }] })).toEqual({ kind: "no-pages" });
    expect(recordingResultOf({ kind: "failed", failedStep: null, error: "x".repeat(5000), steps: [] })).toEqual({ kind: "failed", failedStep: null, error: "x".repeat(4000), steps: [] });
    expect(recordingResultOf({ kind: "recorded", durationMs: 12.6, steps: [{ title: "Pay", offsetMs: -3 }] })).toEqual({ kind: "recorded", durationMs: 13, steps: [{ title: "Pay", offsetMs: 0 }] });
    for (const bad of [null, "recorded", { kind: "recorded", steps: [] }, { kind: "recorded", durationMs: 1, steps: [{ title: 1, offsetMs: 0 }] }, { kind: "failed", steps: "no" }, { kind: "else" }]) {
      expect(recordingResultOf(bad)).toBeNull();
    }
  });
});

describe("a recording past its counts is cut and said, never lost whole (AFK-8998)", () => {
  const chapters = (n: number) => Array.from({ length: n }, (_, i) => ({ title: `Step ${i + 1}`, offsetMs: i * 10 }));

  it("reads back a result of more steps than it keeps, cut to STEPS_MAX with a chapter saying how many more", () => {
    const read = recordingResultOf({ kind: "recorded", durationMs: 5000, steps: chapters(STEPS_MAX + 9) });
    expect(read?.kind).toBe("recorded");
    const steps = (read as { steps: { title: string; offsetMs: number }[] }).steps;
    expect(steps).toHaveLength(STEPS_MAX + 1);
    expect(steps.at(-1)).toEqual({ title: stepsCutWords(9), offsetMs: STEPS_MAX * 10 });
    // A compose's own cut chapters ride past STEPS_MAX as they are.
    expect((recordingResultOf({ kind: "recorded", durationMs: 5000, steps: chapters(STEPS_MAX + 2) }) as { steps: unknown[] }).steps).toHaveLength(STEPS_MAX + 2);
    expect(timedOf(Array.from({ length: STEPS_MAX + 5 }, (_, i) => ({ title: `Step ${i}`, ms: 1 })))).toHaveLength(STEPS_MAX);
    expect(recordingResultOf({ kind: "no-run", why: OUT_FILE_PAST })).toEqual({ kind: "no-run", why: OUT_FILE_PAST });
    expect(OUT_FILE_PAST).toBe(`its blob report was past the ${OUT_FILE_MAX / 1024 ** 2} MiB afk reads of one, so its run couldn't be read`);
  });

  it("reads back a run of more steps than it keeps, and a terminal past its events, cut and said", () => {
    const blob = { status: "passed", startTime: 0, duration: 10, workerIndex: 0, steps: Array.from({ length: STEPS_MAX + 4 }, (_, i) => ({ title: `S${i}`, at: i, error: null })), errors: [] };
    const events = Array.from({ length: EVENTS_MAX + 7 }, (_, i) => ({ kind: "output", at: i, data: "" }));
    const read = readRunOf({ blob, terminal: { events, clockOffsetMs: null, exchanges: [[1, 3], [2, EVENTS_MAX + 2]] }, exchanges: [] });
    expect(read?.blob?.steps).toHaveLength(STEPS_MAX);
    expect(read?.blob?.stepsCut).toBe(4);
    expect(read?.terminal?.events).toHaveLength(EVENTS_MAX + 1);
    expect(read?.terminal?.events.at(-1)).toEqual({ kind: "output", at: EVENTS_MAX - 1, data: terminalCutWords("it ran past the 500,000 moments a recording keeps") });
    // The exchange marked past the cut goes with it; the one before stays.
    expect([...read!.terminal!.exchanges]).toEqual([[1, 3]]);
  });

  it("cuts a terminal's output at TERMINAL_MAX_BYTES, ending on afk's line, and leaves one within it as it is", () => {
    const small = { events: [{ kind: "output" as const, at: 1, data: "hi" }], clockOffsetMs: null, exchanges: new Map<number, number>() };
    expect(cutTerminal(small)).toBe(small);
    const big = cutTerminal({ events: [{ kind: "output", at: 1, data: "x".repeat(TERMINAL_MAX_BYTES - 1) }, { kind: "output", at: 2, data: "yy" }], clockOffsetMs: null, exchanges: new Map() });
    expect(big.events.slice(0, 2).map((e) => (e.kind === "output" ? e.data.length : 0))).toEqual([TERMINAL_MAX_BYTES - 1, 1]);
    expect(big.events.at(-1)).toMatchObject({ data: expect.stringContaining("its output ran past the 16 MiB a recording keeps") });
    // A head the cell already cut says so, though what it kept fits.
    expect(cutTerminal(small, true).events.at(-1)).toMatchObject({ data: expect.stringContaining("its output ran past the 16 MiB") });
  });
});

describe("a zip read in memory (AFK-3519)", () => {
  it("reads deflated and stored entries a filter takes, within its cap", () => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-zip-"));
    writeFileSync(path.join(root, "a.jsonl"), "x".repeat(10_000));
    writeFileSync(path.join(root, "b.txt"), "b");
    execFileSync("zip", ["-q", "-j", path.join(root, "d.zip"), path.join(root, "a.jsonl"), path.join(root, "b.txt")], { cwd: tmpdir() });
    execFileSync("zip", ["-q", "-0", "-j", path.join(root, "s.zip"), path.join(root, "a.jsonl")], { cwd: tmpdir() });
    const deflated = zipEntries(readFileSync(path.join(root, "d.zip")), (n) => n.endsWith(".jsonl"));
    expect(deflated.map((e) => [e.name, e.data.length])).toEqual([["a.jsonl", 10_000]]);
    expect(zipEntries(readFileSync(path.join(root, "s.zip")), () => true).map((e) => e.data.toString())).toEqual(["x".repeat(10_000)]);
    expect(zipEntries(readFileSync(path.join(root, "d.zip")), () => true, 5_000).map((e) => e.name)).toEqual(["b.txt"]);
    expect(zipEntries(Buffer.from("not a zip"), () => true)).toEqual([]);
  });
});

describe("a terminal or http run read in its pod (AFK-3699)", () => {
  const FAKE_AWS_KEY = ["AKIA", "BOGUSBOGUS234567"].join("");

  /** A pod whose run went under busybox's `script`: its output in chunks, each with its delay, and the proxy's log. */
  function terminalPod(chunks: { delay: number; data: string }[], exchanges: unknown[]) {
    const p = pod("passed", [], "0");
    rmSync(path.join(p.record, "blob"), { recursive: true });
    writeFileSync(path.join(p.record, "terminal.out"), chunks.map((c) => c.data).join(""));
    writeFileSync(path.join(p.record, "terminal.timing"), chunks.map((c) => `${c.delay.toFixed(6)} ${Buffer.byteLength(c.data)}`).join("\n") + "\n");
    writeFileSync(path.join(p.record, "http.jsonl"), exchanges.map((e) => JSON.stringify(e)).join("\n") + "\n");
    return p;
  }

  it("parses the stream, redacts it by afk's patterns, and hands back only afk's own JSON", async () => {
    const p = terminalPod(
      [
        { delay: 0.1, data: "\x1b]697;afk-clock;1700000000000\x07\x1b]697;afk-cmd;0;;10;10\x07fixture-cli list\r\n" },
        { delay: 0.5, data: `1. oat milk ${FAKE_AWS_KEY.slice(0, 8)}` },
        { delay: 0.01, data: `${FAKE_AWS_KEY.slice(8)}\r\n\x1b]697;afk-http;1\x07` },
      ],
      [{ kind: "request", seq: 1, started: 1700000000600, ms: 4, request: { method: "POST", url: "http://127.0.0.1:3100/orders", httpVersion: "1.1", headers: [{ name: "Authorization", value: "Bearer x" }], body: `{"key":"${FAKE_AWS_KEY}"}`, bodySize: 30 }, response: { status: 201, statusText: "Created", headers: [], body: "{}", bodySize: 2 } }],
    );
    const r = await composeInPod({ ...p.env, surfaces: { terminal: true, http: true, browser: false } }, async () => {
      throw new Error("a terminal is never composed in the pod");
    });
    expect(r).toEqual({ kind: "read" });
    expect(readdirSync(p.composed).sort()).toEqual(["result.json", "run.json"]);
    const read = readRunOf(JSON.parse(readFileSync(path.join(p.composed, "run.json"), "utf8")))!;
    expect(read.blob).toBeNull();
    const t = read.terminal!;
    expect(t.events.filter((e) => e.kind === "command")).toEqual([expect.objectContaining({ text: "fixture-cli list", step: true })]);
    // A secret cut across two chunks is still caught, the stretch redacted as one.
    const shown = t.events.flatMap((e) => (e.kind === "output" ? [e.data] : [])).join("");
    expect(shown).not.toContain(FAKE_AWS_KEY);
    expect(shown).toContain("[redacted: AWS access key");
    // The proxy's mark keeps its place, and the stream's clock matches the files' own.
    expect(t.events[t.exchanges.get(1)!]).toMatchObject({ kind: "output", data: "" });
    expect(Math.abs(t.clockOffsetMs! - (t.events[0].at - 1700000000000))).toBeLessThan(1);
    // The exchanges are scrubbed here too: no credential header, the key redacted.
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0]).not.toContain("Authorization");
    expect(read.exchanges[0]).not.toContain(FAKE_AWS_KEY);
  });

  it("composes a browser's clip beside its exchanges, and reads an http-only run", async () => {
    const p = pod("passed", [{ title: "Order", at: 1500 }], "0");
    writeFileSync(path.join(p.record, "http.jsonl"), JSON.stringify({ kind: "webhook", seq: 1, started: 1600, ms: 1, request: { method: "POST", url: "http://afk-webhooks/hook", httpVersion: "1.1", headers: [], body: "{}", bodySize: 2 }, response: { status: 204, statusText: "No Content", headers: [], body: "", bodySize: 0 } }) + "\n");
    const clip = async (input: ComposeInput) => {
      writeFileSync(input.out, "mp4");
      return { durationMs: 3000, marks: [{ step: 1, offsetMs: 500 }] } as never;
    };
    expect(await composeInPod({ ...p.env, surfaces: { terminal: false, http: true, browser: true } }, clip)).toMatchObject({ kind: "recorded" });
    expect(readdirSync(p.composed).sort()).toEqual(["clip.mp4", "result.json", "run.json"]);
    const both = readRunOf(JSON.parse(readFileSync(path.join(p.composed, "run.json"), "utf8")))!;
    expect(both.blob?.steps).toEqual([{ title: "Order", at: 1500, error: null }]);
    expect(both.exchanges).toHaveLength(1);

    const q = pod("passed", [{ title: "Order", at: 1500 }], "0");
    expect(await composeInPod({ ...q.env, surfaces: { terminal: false, http: true, browser: false } }, clip)).toEqual({ kind: "read" });
    expect(readdirSync(q.composed).sort()).toEqual(["result.json", "run.json"]);
    expect(recordingResultOf({ kind: "read" })).toEqual({ kind: "read" });
  });
});
