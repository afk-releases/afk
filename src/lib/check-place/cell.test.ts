import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Check, ChecksFile } from "../checks";
import type { CheckArgs, CheckResult } from "../cells/types";

/**
 * A journey's slow run in a cell (AFK-3519), as cell.ts's place runs it:
 * the kit offered and the recording expected for that run in that cell
 * alone, and only what the pod's `compose` sent back read, as untrusted.
 * The cell is stood in for at `checkInCell`.
 */

const clients: Record<string, { id: string; name: string; cellId: string | null }> = { c1: { id: "c1", name: "Fixture", cellId: "cell-1" } };
vi.mock("../store/bound/clients", async (orig) => ({
  ...(await orig<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => clients[id] ?? null,
}));
vi.mock("../gateway/token", () => ({ runGateway: () => ({ token: "g".repeat(32), id: "run" }) }));
let answer: (cellId: string, args: CheckArgs) => Promise<Partial<CheckResult>>;
const asked: CheckArgs[] = [];
vi.mock("../cells/coordinator", () => ({
  checkInCell: async (cellId: string, args: CheckArgs) => {
    asked.push(args);
    return { setup: null, check: { code: 0, reason: "Completed", output: "2 passed" }, error: null, ...(await answer(cellId, args)) };
  },
  askCell: async () => ({}),
}));
vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "afk/runner:abc123");
vi.stubEnv("AFK_CELL_TOOLCHAIN", JSON.stringify({ image: "afk/toolchain:1" }));

const { cellPlace } = await import("./cell");
const { offeredTree } = await import("../cells/checks");
const { receiveRecording } = await import("../cells/recording");

const file: ChecksFile = { image: null, setup: [], checks: [], memoryBytes: 512 * 1024 ** 2, cpuMillis: null } as unknown as ChecksFile;
const check = {
  name: "e2e",
  where: "image",
  image: "mcr.microsoft.com/playwright:v1.64.1",
  run: "npx playwright test e2e/pay.spec.ts --reporter=list,blob",
  env: {},
  services: [],
  repos: [],
  build: null,
  timeoutMs: 60_000,
  memoryBytes: 2 * 1024 ** 3,
  cpuMillis: null,
  needs: [],
  keep: [],
} as unknown as Check;
const test = { file: "e2e/pay.spec.ts", name: "a guest pays" };

const bundleOf = (files: { path: string; data: string | Buffer }[]) =>
  new Blob(files.flatMap((f) => [JSON.stringify({ path: f.path, size: Buffer.byteLength(f.data) }) + "\n", typeof f.data === "string" ? f.data : new Uint8Array(f.data)])).stream() as ReadableStream<Uint8Array>;

function world() {
  const root = mkdtempSync(path.join(tmpdir(), "afk-cellrec-"));
  const kit = path.join(root, "kit");
  const out = path.join(root, "out");
  mkdirSync(kit);
  mkdirSync(out);
  writeFileSync(path.join(kit, "preload.cjs"), "// the kit");
  const ctx = {
    product: { id: "p1", slug: "fixture", name: "Fixture", clientId: "c1" },
    repo: { name: "app" },
    clone: root,
    bare: root,
    sha: "a".repeat(40),
    mainSha: "a".repeat(40),
    landingId: null,
    sessionId: null,
    trigger: "schedule",
    shell: {},
  } as never;
  return { kit, out, ctx };
}

describe("a journey's slow run in a cell (AFK-3519)", () => {
  beforeEach(() => {
    asked.length = 0;
  });

  it("offers the kit to that cell, composes with the cell's runner, and reads back only the clip and what the run came to", async () => {
    const w = world();
    answer = async (cellId, args) => {
      expect(offeredTree(cellId, args.kit!)).toEqual({ kitDir: w.kit });
      expect(offeredTree("cell-2", args.kit!)).toBeNull();
      // No landing is behind a record run, so its pod is handed an empty list (AFK-3257).
      expect(offeredTree(cellId, args.changed!)).toEqual({ paths: [] });
      const kept = await receiveRecording(cellId, args.record!, bundleOf([
        { path: "clip.mp4", data: "composed" },
        { path: "result.json", data: JSON.stringify({ kind: "recorded", durationMs: 8000, steps: [{ title: "Order", offsetMs: 500 }] }) },
      ]));
      expect(kept.status).toBe(200);
      return { recording: { sent: true } };
    };
    const r = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test });
    expect(r).toMatchObject({ state: "passed", result: { kind: "recorded", durationMs: 8000, steps: [{ title: "Order", offsetMs: 500 }] } });
    expect(r.output).toContain("[afk] its recording came back from the cell: 2 file(s)");
    expect(asked[0].compose).toEqual({ image: "afk/runner:abc123", test });
    expect(asked[0].env).toMatchObject({ NODE_OPTIONS: "--require /afk-kit/preload.cjs", AFK_KIT_OUT: "/afk-record", PLAYWRIGHT_BLOB_OUTPUT_DIR: "/afk-record/blob" });
    expect(readFileSync(path.join(w.out, "clip.mp4"), "utf8")).toBe("composed");
    // Every offer closes with the run.
    expect(offeredTree("cell-1", asked[0].kit!)).toBeNull();
    expect(offeredTree("cell-1", asked[0].changed!)).toBeNull();
    expect(await receiveRecording("cell-1", asked[0].record!, bundleOf([]))).toMatchObject({ status: 404 });
  });

  it("hands back a line loss where no node took its pod before its deadline, and only then (AFK-12806)", async () => {
    const w = world();
    // The cell's answer as recording 07e6bfda's pod met it on 4 Dec 2026, after 2.5 h unscheduled.
    answer = async () => ({ check: null, error: "no node took the check's pod: 0/9 nodes are available: 1 Insufficient memory, 3 Insufficient cpu, 6 node(s) had untolerated taint(s).", recording: { error: "the check never ran, so it recorded nothing" } });
    const r = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test });
    expect(r).toMatchObject({ result: null, lineLost: { why: "no node took its pod before its deadline", oom: false } });
    expect(r.lineLost?.last).toBeUndefined();
    expect(r.room).toBeUndefined();
    expect(r.output).toContain("no node took the check's pod: 0/9 nodes are available");
    // A pod that ran and sent nothing back is no loss of the line's.
    answer = async () => ({ check: null, error: "the check's pod never finished", recording: { error: "the check never ran, so it recorded nothing" } });
    expect((await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test })).lineLost).toBeUndefined();
  });

  it("hands back a line loss where a journey's recording pod couldn't pull its image or fetch its tree, and only for a journey's recording (AFK-14722)", async () => {
    const w = world();
    const never = { error: "the check never ran, so it recorded nothing" };
    // The cell's answer as recording 9db4e1c5's pod met it on 22 Dec 2026, its runner image's pull timed out.
    const pull = "compose: ErrImagePull: rpc error: code = DeadlineExceeded desc = failed to pull and unpack image \"zot.example/afk/runner@sha256:d3c9\": net/http: timeout awaiting response headers";
    answer = async () => ({ check: null, error: pull, recording: never });
    const r = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test, lostAgain: true });
    expect(r).toMatchObject({ state: "interrupted", result: null, lineLost: { why: `its compose image didn't pull from its cell's registry: ${pull}`, oom: false } });
    expect(r.lineLost?.last).toBeUndefined();
    expect(r.output).toContain("[afk] lost to the line: its compose image didn't pull");
    // A tree the network kept from its pod is lost as well.
    answer = async () => ({ check: null, error: "the candidate's tree did not reach the pod: wget: error getting response: Connection reset by peer", recording: never });
    const tree = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test, lostAgain: true });
    expect(tree).toMatchObject({ state: "interrupted", lineLost: { why: "its pod couldn't fetch the candidate's tree, on the network: wget: error getting response: Connection reset by peer", oom: false } });
    // A replay, a still or a soak's load, which never wait again, keeps the pull as its error.
    answer = async () => ({ check: null, error: pull, recording: never });
    const replay = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test });
    expect(replay.lineLost).toBeUndefined();
    expect(replay.state).toBe("error");
    expect(replay.output).toContain(pull);
  });

  it("hands back a line loss where the line removed its pod before its recording came back, and the run's own failure where its limit killed it (AFK-13468)", async () => {
    const w = world();
    // The cell's answer as soak load run cbd2be18's pod met it on 5 Dec 2026.
    const removed = { check: null, error: "the check's pod was removed before it finished", recording: { error: "the check never ran, so it recorded nothing" } };
    for (const [reason, why] of [
      ["deleted", "its pod was removed before it finished (a node drained, or deleted under it)"],
      ["evicted", "its pod was evicted from its node"],
      ["preempted", "its pod was preempted for another"],
      ["node_lost", "its pod was lost with its node"],
    ] as const) {
      answer = async () => ({ ...removed, podEnd: { reason } });
      const r = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test });
      expect(r).toMatchObject({ state: "interrupted", result: null, lineLost: { why, oom: false } });
      expect(r.output).toContain("[afk] its recording never reached the hub; its cell said: the check never ran, so it recorded nothing");
      expect(r.output).toContain(`[afk] lost to the line: ${why}`);
    }
    // Killed at its memory limit: the run's own end, as it was, saying so.
    answer = async () => ({ setup: null, check: { code: 137, reason: "OOMKilled", output: "<--- Last few GCs --->" }, error: null, recording: { error: "its recording never reached the cell's agent: compose said OOMKilled" }, podEnd: { reason: "oom_killed", container: "check", limitBytes: 2 * 1024 ** 3 } });
    const killed = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test });
    expect(killed).toMatchObject({ state: "failed", result: null, lineLost: { why: "its check was killed at its memory limit of 2g", oom: true } });
    expect(killed.output).not.toContain("lost to the line");
    // A run that passed keeps its pass, whatever its pod's end, as a landing's check does.
    answer = async () => ({ recording: { error: "its recording never reached the cell's agent" }, podEnd: { reason: "deleted" } });
    const passedGone = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test });
    expect(passedGone).toMatchObject({ state: "passed", result: null });
    expect(passedGone.lineLost).toBeUndefined();
    // A recording that came back is read as ever, whatever ended the pod after.
    answer = async (cellId, args) => {
      await receiveRecording(cellId, args.record!, bundleOf([{ path: "clip.mp4", data: "c" }, { path: "result.json", data: JSON.stringify({ kind: "failed", failedStep: "1. Pay", error: "boom", steps: [] }) }]));
      return { check: { code: 1, reason: "Error", output: "1 failed" }, recording: { sent: true }, podEnd: { reason: "deleted" } };
    };
    const back = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: world().out, test });
    expect(back).toMatchObject({ state: "failed", result: { kind: "failed" } });
    expect(back.lineLost).toBeUndefined();
  });

  it("brings back no result where nothing came, where the cell's agent is older, or where compose said why", async () => {
    const w = world();
    answer = async () => ({ recording: { error: "its recording never reached the cell's agent: compose said OOMKilled" } });
    let r = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test });
    expect(r).toMatchObject({ state: "passed", result: null });
    expect(r.output).toContain("[afk] its recording never reached the hub; its cell said: its recording never reached the cell's agent: compose said OOMKilled");

    answer = async () => ({});
    r = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test });
    expect(r.output).toContain("its cell's agent is older than the afk-cell that hands a recording back (AFK-3519)");
    expect(r.result).toBeNull();

    answer = async (cellId, args) => {
      await receiveRecording(cellId, args.record!, bundleOf([{ path: "result.json", data: JSON.stringify({ error: "the clip couldn't be composed in the cell: ffmpeg failed" }) }]));
      return { recording: { sent: true } };
    };
    r = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: path.join(world().out), test });
    expect(r.result).toBeNull();
    expect(r.output).toContain("[afk] the clip couldn't be composed in the cell: ffmpeg failed");
  });

  it("runs a terminal journey under busybox's pty and reads back only what its pod read (AFK-3699)", async () => {
    const w = world();
    const read = {
      blob: null,
      terminal: { events: [{ kind: "command", at: 1000, text: "fixture-cli list", step: true }, { kind: "output", at: 1010, data: "1. oat milk\r\n" }, { kind: "output", at: 1020, data: "" }], clockOffsetMs: 0, exchanges: [[1, 2]] },
      exchanges: [],
    };
    answer = async (cellId, args) => {
      await receiveRecording(cellId, args.record!, bundleOf([
        { path: "run.json", data: JSON.stringify(read) },
        { path: "result.json", data: JSON.stringify({ kind: "read" }) },
      ]));
      return { recording: { sent: true } };
    };
    const r = await cellPlace.record(w.ctx, file, { ...check, run: "sh e2e/cli-journey.sh" }, { kit: w.kit, out: w.out, test }, { terminal: true });
    expect(r).toMatchObject({ state: "passed", result: { kind: "read" } });
    expect(r.read?.terminal?.events).toHaveLength(3);
    expect(r.read?.terminal?.exchanges.get(1)).toBe(2);
    // The pod runs `script` from the runner's busybox, the record script in its env, and preloads no kit.
    expect(asked[0].run).toContain("/afk-pty/busybox script -q -t/afk-record/terminal.timing");
    // Each `$` doubled, for Kubernetes to give the pod back as written (AFK-3683).
    expect(asked[0].env.AFK_RECORD).toContain('bash -c "$$AFK_RUN_BASH"');
    expect(asked[0].env.AFK_RUN_BASH).toContain(";$$$$;$$BASHPID");
    expect(asked[0].env.AFK_RUN_BASH).toMatch(/set -x\nsh e2e\/cli-journey\.sh$/);
    expect(asked[0].env.NODE_OPTIONS).toBeUndefined();
    expect(asked[0].compose).toEqual({ image: "afk/runner:abc123", test, surfaces: { terminal: true, http: false, browser: false } });
  });

  it("starts an http journey's proxy in its run, and refuses what doesn't read as a run (AFK-3699)", async () => {
    const w = world();
    let bundle: { path: string; data: string }[] = [];
    answer = async (cellId, args) => {
      await receiveRecording(cellId, args.record!, bundleOf(bundle));
      return { recording: { sent: true } };
    };
    bundle = [
      { path: "run.json", data: JSON.stringify({ blob: null, terminal: null, exchanges: ['{"kind":"webhook"}'] }) },
      { path: "result.json", data: JSON.stringify({ kind: "read" }) },
    ];
    let r = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test }, { http: true });
    expect(r.read?.exchanges).toEqual(['{"kind":"webhook"}']);
    expect(asked[0].run).toContain("node /afk-kit/http-rec.cjs /afk-record/http.jsonl &");
    expect(asked[0].env).toMatchObject({ AFK_WEBHOOKS: "http://127.0.0.1:47101", NODE_OPTIONS: "--require /afk-kit/preload.cjs" });
    expect(asked[0].env.HTTP_PROXY).toBeUndefined();

    // A mark that names a command, not an empty output, isn't a run.
    bundle = [
      { path: "run.json", data: JSON.stringify({ blob: null, terminal: { events: [{ kind: "command", at: 1, text: "x", step: true }], clockOffsetMs: null, exchanges: [[1, 0]] }, exchanges: [] }) },
      { path: "result.json", data: JSON.stringify({ kind: "read" }) },
    ];
    r = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: world().out, test }, { http: true });
    expect(r.read).toBeNull();
    expect(r.output).toContain("[afk] its recording came back with a run that isn't one");

    bundle = [{ path: "result.json", data: JSON.stringify({ kind: "read" }) }];
    r = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: world().out, test }, { http: true });
    expect(r.output).toContain("[afk] its recording came back without what its run read");
    // A browser journey's pod that says it read rather than composed is believed in nothing.
    r = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: world().out, test });
    expect(r.result).toBeNull();
    expect(r.output).toContain("its recording came back read, though it records no terminal or http");
  });

  it("keeps a failed run's kind, its failed step and its steps, its error the test's own", async () => {
    const w = world();
    const failed = { kind: "failed", failedStep: "2. Pay", error: "expect(locator).toBeVisible() failed", steps: [{ title: "Order", offsetMs: 500 }, { title: "Pay", offsetMs: 1500 }] };
    answer = async (cellId, args) => {
      await receiveRecording(cellId, args.record!, bundleOf([{ path: "result.json", data: JSON.stringify(failed) }]));
      return { recording: { sent: true } };
    };
    expect(await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test })).toMatchObject({ result: failed });
    const v = world();
    answer = async (cellId, args) => {
      await receiveRecording(cellId, args.record!, bundleOf([{ path: "result.json", data: JSON.stringify({ kind: "failed", status: "timedOut", error: "Test timeout of 30000ms exceeded." }) }]));
      return { recording: { sent: true } };
    };
    expect(await cellPlace.record(v.ctx, file, check, { kit: null, out: v.out, test, attachment: "form" })).toMatchObject({ still: { kind: "failed", status: "timedOut", error: "Test timeout of 30000ms exceeded." } });
  });

  it("reads a result that isn't one, or a recording with no clip, as nothing back", async () => {
    for (const [files, why] of [
      [[{ path: "result.json", data: '{"kind":"recorded"}' }], "its recording came back with a result that isn't one"],
      [[{ path: "result.json", data: "not json" }], "its recording came back with a result that isn't JSON"],
      [[{ path: "result.json", data: JSON.stringify({ kind: "recorded", durationMs: 1, steps: [] }) }], "its recording came back without its clip"],
      [[{ path: "clip.mp4", data: "x" }], "its recording came back without what the run came to"],
    ] as const) {
      const w = world();
      answer = async (cellId, args) => {
        await receiveRecording(cellId, args.record!, bundleOf([...files]));
        return { recording: { sent: true } };
      };
      const r = await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test });
      expect(r.result, why).toBeNull();
      expect(r.output).toContain(why);
    }
  });

  it("takes a still with no kit, and keeps the image only as the kind its own bytes say", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const w = world();
    answer = async (cellId, args) => {
      await receiveRecording(cellId, args.record!, bundleOf([
        { path: "still", data: png },
        { path: "result.json", data: JSON.stringify({ kind: "taken", ext: "png", mediaType: "image/png" }) },
      ]));
      return { recording: { sent: true } };
    };
    const r = await cellPlace.record(w.ctx, file, check, { kit: null, out: w.out, test, attachment: "form" });
    expect(r).toMatchObject({ state: "passed", still: { kind: "taken", ext: "png", mediaType: "image/png" } });
    expect(r.result).toBeUndefined();
    expect(asked[0].kit).toBeUndefined();
    expect(asked[0].compose).toEqual({ image: "afk/runner:abc123", test, attachment: "form" });
    expect(asked[0].env).toMatchObject({ PLAYWRIGHT_BLOB_OUTPUT_DIR: "/afk-record/blob" });
    expect(asked[0].env.NODE_OPTIONS).toBeUndefined();

    const v = world();
    answer = async (cellId, args) => {
      await receiveRecording(cellId, args.record!, bundleOf([
        { path: "still", data: "<svg/>" },
        { path: "result.json", data: JSON.stringify({ kind: "taken", ext: "png", mediaType: "image/png" }) },
      ]));
      return { recording: { sent: true } };
    };
    const bad = await cellPlace.record(v.ctx, file, check, { kit: null, out: v.out, test, attachment: "form" });
    expect(bad.still).toBeNull();
    expect(bad.output).toContain("its still came back without the image it names");
  });

  it("records nothing for a client no cell serves", async () => {
    const w = world();
    clients.c1.cellId = null;
    try {
      expect(await cellPlace.record(w.ctx, file, check, { kit: w.kit, out: w.out, test })).toMatchObject({ state: "error", output: "Fixture is served by no cell, so this hub has nowhere to record it" });
    } finally {
      clients.c1.cellId = "cell-1";
    }
    expect(asked).toEqual([]);
    expect(readdirSync(w.out)).toEqual([]);
  });
});

describe("a read run in a cell (AFK-4511)", () => {
  beforeEach(() => {
    asked.length = 0;
  });
  const reading = { ...check, run: "sh serve-and-read.sh", report: "test-results/a11y.json" } as Check;

  it("asks its cell for the check's report alone, recording and composing nothing, and hands its text back", async () => {
    const w = world();
    answer = async () => ({ report: { gzip: gzipSync('{"outcome":"read"}').toString("base64") } });
    const r = await cellPlace.readReport(w.ctx, file, reading, {});
    expect(r).toMatchObject({ state: "passed", report: { text: '{"outcome":"read"}' } });
    expect(asked[0]).toMatchObject({ report: "test-results/a11y.json" });
    expect(asked[0].record).toBeUndefined();
    expect(asked[0].compose).toBeUndefined();
    expect(asked[0].kit).toBeUndefined();
    expect(asked[0].env).not.toHaveProperty("AFK_KIT_OUT");
  });

  it("says why where no report came back", async () => {
    const w = world();
    answer = async () => ({ check: { code: 1, reason: "Error", output: "the copy ended" }, report: { missing: "none" } });
    expect(await cellPlace.readReport(w.ctx, file, reading, {})).toMatchObject({ state: "failed", report: { missing: "the check wrote no report at test-results/a11y.json" } });
  });

  it("runs no check that declares no report, and none for a client no cell serves", async () => {
    const w = world();
    expect(await cellPlace.readReport(w.ctx, file, check, {})).toMatchObject({ state: "error", report: null, output: "e2e declares no report:, which is all a read run hands back" });
    clients.c1.cellId = null;
    try {
      expect(await cellPlace.readReport(w.ctx, file, reading, {})).toMatchObject({ state: "error", report: null, output: "Fixture is served by no cell, so this hub has nowhere to record it" });
    } finally {
      clients.c1.cellId = "cell-1";
    }
    expect(asked).toEqual([]);
  });
});
