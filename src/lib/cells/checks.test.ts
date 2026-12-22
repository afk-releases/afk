import { gzipSync } from "node:zlib";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseChecks } from "../checks";
import { REPORT_MAX_BYTES } from "../test-report";
import { REPORT_PACKED_MAX_BYTES as AGENT_PACKED_MAX, REPORT_MAX_BYTES as AGENT_REPORT_MAX } from "../../../cell-agent/templates.mts";
import { SCALE_WORD_MESSAGE_MAX as AGENT_SCALE_WORD_MAX } from "../../../cell-agent/agent.mts";
import { MACHINE_BODY_MAX } from "../capped-body";
import { HAND_BACK_MAX_UNPACKED_BYTES as AGENT_UNPACKED_MAX } from "../../../cell-agent/templates.mts";
import { fakeDate } from "../fake-date.fixture";
import { cellOutcome, cellRunOf, checkArgs, ownBoundRun, checkResultOf, literalEnv, NO_TIMEOUT_LINE, podDeadlineS, CHECK_PAYLOAD_BYTES, CHECK_RESULT_RESERVE_BYTES, HAND_BACK_MAX_FILE_BYTES, HAND_BACK_MAX_POSTED_BYTES, HAND_BACK_MAX_UNPACKED_BYTES, HAND_BACK_TOO_LARGE, holdArgs, notInCells, offeredTree, offerTree, REPORT_PACKED_MAX_BYTES, reportFromCell, SCALE_WORD_MESSAGE_MAX, withdrawTree } from "./checks";

/** The lander's checks in cells (AFK-812): what a hub sends a cell, and how it reads the answer. */

const args = { memoryBytes: 512 * 1024 ** 2, setupMemoryBytes: 1024 ** 3, timeoutMs: 120_000, setup: null };

describe("a check pod's answer", () => {
  it("passes, fails or errors on the check's own exit, with setup's output first", () => {
    const ok = cellOutcome({ setup: { code: 0, reason: "Completed", output: "installed" }, check: { code: 0, reason: "Completed", output: "fine" }, error: null }, args);
    expect(ok).toMatchObject({ state: "passed", setupFailed: false });
    expect(ok.output).toBe("[afk] setup:\ninstalled\n[afk] check:\nfine");
    expect(cellOutcome({ setup: null, check: { code: 1, reason: "Error", output: "no" }, error: null }, args)).toMatchObject({ state: "failed", output: "no", code: 1 });
    expect(cellOutcome({ setup: null, check: null, error: "check: ImagePullBackOff: not found" }, args)).toMatchObject({ state: "error", output: expect.stringContaining("ImagePullBackOff") });
  });

  it("is setup's failure where setup failed, so the lander can run it again on a network error", () => {
    const r = cellOutcome({ setup: { code: 1, reason: "Error", output: "getaddrinfo EAI_AGAIN x" }, check: null, error: null }, args);
    expect(r).toMatchObject({ state: "failed", setupFailed: true, code: 1 });
    expect(r.output).toContain("EAI_AGAIN");
  });

  it("names the limit a killed step outgrew, and a deadline as timed out", () => {
    expect(cellOutcome({ setup: null, check: { code: 137, reason: "OOMKilled", output: "" }, error: null }, args).output).toMatch(/OOMKilled.*limit of 512m/);
    expect(cellOutcome({ setup: { code: 137, reason: "OOMKilled", output: "" }, check: null, error: null }, args).output).toMatch(/limit of 1g/);
    expect(cellOutcome({ setup: null, check: { code: null, reason: "DeadlineExceeded", output: "slow" }, error: null }, args)).toMatchObject({ state: "timed_out", output: expect.stringContaining("timed out at its pod's deadline, 720s after it started") });
     // A 137 the deadline dealt is no memory limit's (AFK-4890).
    const late = cellOutcome({ setup: null, check: { code: 137, reason: "Error", output: "" }, error: "the check's pod passed its deadline" }, args).output;
    expect(late).toContain("killed (exit 137) at its pod's deadline");
    expect(late).not.toContain("memory limit");
    expect(cellOutcome({ setup: null, check: null, error: "the check's pod passed its deadline" }, args).state).toBe("timed_out");
  });

  it("says a kill at the memory limit in `killed`, naming the limit, and never a deadline's (AFK-2586)", () => {
    expect(cellOutcome({ setup: null, check: { code: 137, reason: "OOMKilled", output: "" }, error: null }, args)).toMatchObject({ code: 137, killed: "it was killed at its memory limit of 512m" });
    expect(cellOutcome({ setup: null, check: { code: 137, reason: "Error", output: "" }, error: null }, args).killed).toBe("it was killed (exit 137), most likely at its memory limit of 512m");
    expect(cellOutcome({ setup: null, check: { code: 137, reason: "Error", output: "" }, error: "the check's pod passed its deadline" }, args).killed).toBeUndefined();
    expect(cellOutcome({ setup: null, check: { code: 1, reason: "Error", output: "" }, error: null }, args).killed).toBeUndefined();
  });

  it("reads a pull its registry gave up on as an error, not a timeout (AFK-6315)", () => {
    const pulled = cellOutcome({ setup: null, check: null, error: 'check: ErrImagePull: rpc error: code = DeadlineExceeded desc = failed to pull and unpack image "zot.cell.example/mirror/playwright@sha256:47b510dd"' }, args);
    expect(pulled.state).toBe("error");
  });
});

describe("a lone check in a cell, held to its own timeout (AFK-12211)", () => {
  const lone = { pod: null, timeoutMs: 1000 };
  const at1s = { ...args, timeoutMs: 1000 };
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  /** The command as runPodCheck builds it for a lone check, run under this machine's `sh`, as its pod's container runs it. */
  function runLone(run: string, env: Record<string, string> = {}, killGraceS?: number): { code: number | null; output: string; ms: number } {
    const t0 = Date.now();
    const cmd = killGraceS === undefined ? cellRunOf(run, lone, { carried: false, record: false }) : ownBoundRun(run, lone.timeoutMs, killGraceS);
    const r = spawnSync("sh", ["-c", cmd], { cwd: tmpdir(), encoding: "utf8", env: { ...process.env, ...env } });
    return { code: r.status, output: `${r.stdout}${r.stderr}`.replace(/\n$/, ""), ms: Date.now() - t0 };
  }

  it("ends a command past its own timeout timed out, naming that bound once", () => {
    const r = runLone("echo started; sleep 30");
    expect({ code: r.code, inGrace: r.ms < 10_000 }).toEqual({ code: 124, inGrace: true });
    const o = cellOutcome({ setup: null, check: { code: r.code, reason: "Error", output: r.output }, error: null }, at1s);
    expect(o).toMatchObject({ state: "timed_out", output: "started\n[afk] timed out after 1s, its own timeout:" });
  }, 20_000);

  it("leaves a command that exits 124 by itself under its bound failed", () => {
    const r = runLone("echo own; exit 124");
    expect(r.code).toBe(124);
    expect(cellOutcome({ setup: null, check: { code: r.code, reason: "Error", output: r.output }, error: null }, at1s)).toMatchObject({ state: "failed", output: "own", code: 124 });
  });

  it("leaves a command that exits 124 by itself failed where its run crosses a second boundary (AFK-13437)", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "afk-cross-date-"));
    dirs.push(bin);
    fakeDate(bin, "cross");
    const r = runLone("echo own; exit 124", { PATH: `${bin}:${process.env.PATH}` });
    expect(cellOutcome({ setup: null, check: { code: r.code, reason: "Error", output: r.output }, error: null }, at1s)).toMatchObject({ state: "failed", output: "own", code: 124 });
  });

  it.each(["nonano", "bare"] as const)("ends a command past its own timeout timed out where the image's date reads whole seconds alone (%s, AFK-13437)", (mode) => {
    const bin = mkdtempSync(path.join(tmpdir(), "afk-whole-date-"));
    dirs.push(bin);
    fakeDate(bin, mode);
    const r = runLone("echo started; sleep 30", { PATH: `${bin}:${process.env.PATH}` });
    expect(cellOutcome({ setup: null, check: { code: r.code, reason: "Error", output: r.output }, error: null }, at1s)).toMatchObject({ state: "timed_out", output: "started\n[afk] timed out after 1s, its own timeout:" });
  }, 20_000);

  it("reads a command that ignores the TERM, KILLed after its grace, as timed out and never a memory kill", () => {
    // A 1 s grace rather than the cell's 10 s, so the KILL comes after 2 s.
    const r = runLone("trap '' TERM; sleep 30", {}, 1);
    expect(r.code).toBe(124);
    const o = cellOutcome({ setup: null, check: { code: r.code, reason: "Error", output: r.output }, error: null }, at1s);
    expect(o).toMatchObject({ state: "timed_out", output: expect.stringContaining("[afk] timed out after 1s, its own timeout:") });
    expect({ killed: o.killed, memory: o.output.includes("memory") }).toEqual({ killed: undefined, memory: false });
  }, 10_000);

  it("ends a command past its bound timed out under busybox's timeout, which TERMs the program in its own process", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "afk-busybox-timeout-"));
    dirs.push(bin);
    // As alpine's busybox does it: the program keeps this process, and a watcher TERMs it, then KILLs it.
    writeFileSync(path.join(bin, "timeout"), '#!/bin/sh\nif [ "$1" = -k ]; then k=$2; shift 2; fi\ns=$1; shift\nme=$$\n( sleep "$s"; kill -TERM "$me"; sleep "$k"; kill -KILL "$me" ) </dev/null >/dev/null 2>&1 &\nexec "$@"\n', { mode: 0o755 });
    // `exec`, so no orphaned sleep holds the test's pipe: busybox TERMs the program alone, and the pod's end takes its children.
    const r = runLone("echo started; exec sleep 30", { PATH: `${bin}:${process.env.PATH}` });
    expect({ code: r.code, inGrace: r.ms < 10_000 }).toEqual({ code: 124, inGrace: true });
    const o = cellOutcome({ setup: null, check: { code: r.code, reason: "Error", output: r.output }, error: null }, at1s);
    expect(o).toMatchObject({ state: "timed_out", output: expect.stringMatching(/^started\n/) });
    expect(o.output.split("\n")).toContain("[afk] timed out after 1s, its own timeout:");
  }, 20_000);

  it("passes a command under its bound as it ends", () => {
    const r = runLone("echo fine");
    expect(r).toMatchObject({ code: 0, output: "fine" });
  });

  it("says where its image has no timeout, so only its pod's deadline bounds it", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "afk-no-timeout-"));
    dirs.push(bin);
    for (const tool of ["sh", "date"]) symlinkSync(execFileSync("sh", ["-c", `command -v ${tool}`], { cwd: bin, encoding: "utf8" }).trim(), path.join(bin, tool));
    const r = runLone("echo ran", { PATH: bin });
    expect(r).toMatchObject({ code: 0, output: `${NO_TIMEOUT_LINE}\nran` });
  });

  it("keeps the command of a pod's checks, a carried check and a record run as it is", () => {
    const kept = [
      cellRunOf("pnpm test", { pod: "quick", timeoutMs: 1000 }, { carried: false, record: false }),
      cellRunOf("pnpm test", lone, { carried: true, record: false }),
      cellRunOf("pnpm test", lone, { carried: false, record: true }),
    ];
    expect(kept).toEqual(["pnpm test", "pnpm test", "pnpm test"]);
    expect(cellRunOf("pnpm test", lone, { carried: false, record: false })).not.toBe("pnpm test");
  });

  it("names its pod's deadline where that ended it, in setup or in the check", () => {
    const withSetup = { ...args, setup: "pnpm install" };
    expect([podDeadlineS(args), podDeadlineS(withSetup)]).toEqual([720, 840]);
    const inCheck = cellOutcome({ setup: null, check: { code: null, reason: "DeadlineExceeded", output: "slow" }, error: null }, args).output;
    expect(inCheck).toBe(
      "slow\n[afk] timed out at its pod's deadline, 720s after it started: the check's 120s timeout and 600s for its pulls",
    );
    expect(cellOutcome({ setup: { code: null, reason: "DeadlineExceeded", output: "installing" }, check: null, error: null }, withSetup)).toMatchObject({
      state: "timed_out",
      output: "[afk] setup:\ninstalling\n[afk] timed out in setup at its pod's deadline, 840s after it started: the check's 120s timeout, once for setup and once for the check, and 600s for its pulls",
    });
    expect(cellOutcome({ setup: null, check: null, error: "the check's pod passed its deadline" }, args).output).toContain("timed out at its pod's deadline, 720s");
  });
});

describe("a check pod's times, off the wire (AFK-4739)", () => {
  const steps = [{ name: "check", startedAt: "2026-11-04T23:05:10Z", endedAt: "2026-11-04T23:06:00Z" }];

  it("keeps the pool its pod ran on and when it fell back, from the agent's own answer through JSON", () => {
    const sent = { setup: null, check: null, error: null, times: { podAt: "2026-11-04T23:00:00Z", steps, pool: "cell", fellBackAt: "2026-11-04T23:05:00.123Z" } };
    expect(checkResultOf(JSON.parse(JSON.stringify(sent))).times).toEqual(sent.times);
  });

  it("keeps a clamp its agent says, through JSON, and drops one that doesn't read, as from an agent from before (AFK-10860)", () => {
    const clamped = { declaredBytes: 8 * 1024 ** 3, askedBytes: 5.5 * 1024 ** 3 };
    const read = (sent: unknown) => checkResultOf({ setup: null, check: null, error: null, ...(sent === undefined ? {} : { clamped: sent }) }).clamped;
    expect(checkResultOf(JSON.parse(JSON.stringify({ setup: null, check: null, error: null, clamped }))).clamped).toEqual(clamped);
    // Asked past what it declared, not a clamp, or none at all: nothing.
    expect([read({ declaredBytes: 4, askedBytes: 8 }), read("yes"), read(undefined)]).toEqual([undefined, undefined, undefined]);
  });

  it("keeps a CPU clamp alone or beside a memory clamp, and drops a pair that doesn't read (AFK-13231)", () => {
    const read = (sent: unknown) => checkResultOf(JSON.parse(JSON.stringify({ setup: null, check: null, error: null, clamped: sent }))).clamped;
    const cpu = { declaredMillis: 4550, askedMillis: 3608 };
    const memory = { declaredBytes: 8 * 1024 ** 3, askedBytes: 5.5 * 1024 ** 3 };
    expect(read(cpu)).toEqual(cpu);
    expect(read({ ...memory, ...cpu })).toEqual({ ...memory, ...cpu });
    // A pair asked past what it declared is dropped, and the other kept.
    expect(read({ ...memory, declaredMillis: 1000, askedMillis: 2000 })).toEqual(memory);
    expect(read({ declaredBytes: 4, askedBytes: 8, ...cpu })).toEqual(cpu);
    expect(read({ declaredMillis: "4", askedMillis: 3 })).toBeUndefined();
  });

  it("keeps the tree fetches its agent stamped, drops each that doesn't read, and leaves them unknown from an agent from before (AFK-14220)", () => {
    const fetch = { of: "tree", startedAt: "2026-11-04T23:05:01.120Z", fetchedAt: "2026-11-04T23:05:03.400Z", endedAt: "2026-11-04T23:05:03.900Z", bytes: 29_000_000 };
    const repo = { ...fetch, of: "repos/afk-deploy", bytes: 1_200 };
    const read = (fetches: unknown) => checkResultOf(JSON.parse(JSON.stringify({ setup: null, check: null, error: null, times: { podAt: "2026-11-04T23:00:00Z", steps, fetches } }))).times;
    expect(read([fetch, repo])).toEqual({ podAt: "2026-11-04T23:00:00Z", steps, fetches: [fetch, repo] });
    // A name the pod never gives, a stamp or a count that doesn't read: that fetch alone is dropped.
    expect(read([{ ...fetch, of: "../etc" }, { ...fetch, endedAt: "later" }, { ...fetch, bytes: -1 }, repo])?.fetches).toEqual([repo]);
    // None that reads, or none sent: unknown, never zero.
    expect(read([{ ...fetch, bytes: "29" }])).toEqual({ podAt: "2026-11-04T23:00:00Z", steps });
    expect(read(undefined)).toEqual({ podAt: "2026-11-04T23:00:00Z", steps });
    // No more than the most a pod fetches.
    expect(read(Array(40).fill(fetch))?.fetches).toHaveLength(16);
  });

  it("drops a pool it doesn't know, and reads an agent's times from before as they were", () => {
    expect(checkResultOf({ setup: null, check: null, error: null, times: { podAt: "2026-11-04T23:00:00Z", steps, pool: "gpu", fellBackAt: "soon" } }).times).toEqual({ podAt: "2026-11-04T23:00:00Z", steps });
    expect(checkResultOf({ setup: null, check: null, error: null, times: { podAt: "2026-11-04T23:00:00Z", steps } }).times).toEqual({ podAt: "2026-11-04T23:00:00Z", steps });
  });

  it("keeps when the hub asked and the agent took the ask where each reads, and unknown from a hub or agent from before (AFK-5295)", () => {
    const at = { podAt: "2026-11-04T23:00:09Z", steps, askedAt: "2026-11-04T23:00:00.120Z", takenAt: "2026-11-04T23:00:01.500Z" };
    expect(checkResultOf(JSON.parse(JSON.stringify({ setup: null, check: null, error: null, times: at }))).times).toEqual(at);
    // One that doesn't read is dropped alone, never read as the pod's own time.
    expect(checkResultOf({ setup: null, check: null, error: null, times: { ...at, takenAt: "soon", askedAt: 7 } }).times).toEqual({ podAt: at.podAt, steps });
    expect(checkResultOf({ setup: null, check: null, error: null, times: { podAt: at.podAt, steps } }).times).not.toHaveProperty("takenAt");
  });

  it("keeps why a pod fell back only where its words read, cut to the agent's own bound (AFK-5383)", () => {
    expect(SCALE_WORD_MESSAGE_MAX).toBe(AGENT_SCALE_WORD_MAX);
    const fell = { podAt: "2026-11-04T23:00:00Z", steps, pool: "cell", fellBackAt: "2026-11-04T23:05:00Z" };
    const read = (extra: Record<string, unknown>) => checkResultOf({ setup: null, check: null, error: null, times: { ...fell, ...extra } }).times;
    const word = { reason: "NotTriggerScaleUp", message: "pod didn't trigger scale-up: 1 max node group size reached", at: "2026-11-04T23:01:00Z" };
    expect(read({ autoscaler: word, unschedulable: "0/3 nodes are available" })).toEqual({ ...fell, autoscaler: word, unschedulable: "0/3 nodes are available" });
    // Cut again on the hub, whatever the agent sent.
    expect(read({ autoscaler: { ...word, message: "m".repeat(2_000) }, unschedulable: "u".repeat(2_000) })).toMatchObject({ autoscaler: { message: "m".repeat(500) }, unschedulable: "u".repeat(500) });
    // A reason it doesn't know, or a time that doesn't read, drops the word whole.
    expect(read({ autoscaler: { ...word, reason: "ScaledUpGroup" } })).toEqual(fell);
    expect(read({ autoscaler: { ...word, at: "soon" } })).toEqual(fell);
    expect(read({ autoscaler: "refused", unschedulable: 7 })).toEqual(fell);
    // A pod that didn't fall back says nothing of why.
    const { fellBackAt: _, ...ran } = fell;
    expect(checkResultOf({ setup: null, check: null, error: null, times: { ...ran, pool: "checks", autoscaler: word, unschedulable: "x" } }).times).toEqual({ ...ran, pool: "checks" });
  });
});

describe("what cells don't run yet", () => {
  const file = parseChecks(
    [
      "image: alpine:3",
      "checks:",
      "  plain: { run: 'true', services: { a: { image: x, ports: [80] } } }",
      "  built: { build: ., run: 'true' }",
      "  svc: { run: 'true', services: { a: { build: web } } }",
      "  ports: { run: 'true', services: { a: { image: x, ports: [80] }, b: { image: y, ports: [80] } } }",
      "  mac: { where: mac, mac: { scheme: App } }",
      "  macsvc: { where: mac, mac: { scheme: App }, services: { pg: { image: postgres, ports: [5432] } } }",
      "  macports: { where: mac, mac: { scheme: App }, services: { a: { image: x, ports: [80] }, b: { image: y, ports: [80] } } }",
    ].join("\n"),
  );
  const why = Object.fromEntries(file.checks.map((c) => [c.name, notInCells(c)]));

  it("is two services on one port, a Mac check's too: built images are built in the cell (AFK-638), and a Mac check's services held there (AFK-3650)", () => {
    expect(why.plain).toBeNull();
    expect(why.mac).toBeNull();
    expect(why.built).toBeNull();
    expect(why.svc).toBeNull();
    expect(why.ports).toMatch(/both listen on 80/);
    expect(why.macsvc).toBeNull();
    expect(why.macports).toMatch(/both listen on 80/);
  });
});

describe("a Mac check's held pod (AFK-3650)", () => {
  const [check] = parseChecks(
    [
      "image: alpine:3",
      "setup: [npm ci]",
      "checks:",
      "  sim: { where: mac, mac: { scheme: App }, env: { A: b }, services: { web: { image: nginx, ports: [8080], files: { /usr/share/nginx/html: site } } } }",
    ].join("\n"),
  ).checks;

  it("carries the services and the candidate's tree, and nothing of the check's own to run", () => {
    const a = holdArgs({ clientId: "c1", runId: "ABCDEF1234", check, tree: "t".repeat(20) });
    expect(a).toMatchObject({ clientId: "c1", name: "afk-check-abcdef12", hold: true, image: "", run: "", setup: null, env: {}, repos: [], tree: "t".repeat(20) });
    expect(a.services).toEqual([expect.objectContaining({ name: "web", image: "nginx", ports: [8080], files: [{ source: "site", target: "/usr/share/nginx/html" }] })]);
  });
});

describe("an offered tree", () => {
  it("is the offered cell's alone, until it is withdrawn", () => {
    const t = offerTree("cell-a", "/git/x", "abc");
    expect(offeredTree("cell-a", t)).toEqual({ gitDir: "/git/x", sha: "abc" });
    expect(offeredTree("cell-b", t)).toBeNull();
    withdrawTree(t);
    expect(offeredTree("cell-a", t)).toBeNull();
    expect(offeredTree("cell-a", offerTree("cell-a", "/git/x", "abc", -1))).toBeNull();
  });
});

describe("a hand-back check's answer, off the wire (AFK-2585)", () => {
  const step = { code: 0, reason: "Completed", output: "fine" };
  const back = { files: [{ path: "gen/out.txt", content: Buffer.from("x\n").toString("base64") }], removed: ["gen/old.txt"], odd: [] };

  it("takes the hand-back its agent sent, and only the keys the answer declares", () => {
    expect(checkResultOf({ setup: null, check: step, error: null, handBack: back, extra: "dropped" })).toEqual({ setup: null, check: step, error: null, handBack: back });
  });

  it("reads an agent from before, which sends none, as handing nothing back", () => {
    const r = checkResultOf({ setup: null, check: step, error: null });
    expect(r).toEqual({ setup: null, check: step, error: null });
    expect("handBack" in r).toBe(false);
  });

  it("says why a hand-back it can't read, or one past its size, can't land", () => {
    expect(checkResultOf({ check: step, handBack: { files: "x" } }).handBack).toEqual({ error: "the cell's agent sent a hand-back that isn't one" });
    expect(checkResultOf({ check: step, handBack: { files: [{ path: "a", content: "not base64!" }], removed: [], odd: [] } }).handBack).toEqual({ error: "the cell's agent sent a hand-back file it couldn't read" });
    const big = "A".repeat(Math.ceil((HAND_BACK_MAX_FILE_BYTES * 4) / 3) + 8);
    expect(checkResultOf({ check: step, handBack: { files: [{ path: "a", content: big }], removed: [], odd: [] } }).handBack).toEqual({ error: "the check handed back more than 5.25 MiB, which no cell returns", tooLarge: true });
  });

  it("unpacks a packed hand-back to the files' own bytes, beside a plain one (AFK-12596)", () => {
    const packed = { files: [{ path: "gen/out.txt", gzip: gzipSync(Buffer.from("x\n")).toString("base64") }], removed: ["gen/old.txt"], odd: [] };
    expect(checkResultOf({ check: step, handBack: packed }).handBack).toEqual(back);
    // An agent behind the hub sends the files' own bytes, read as ever.
    expect(checkResultOf({ check: step, handBack: back }).handBack).toEqual(back);
    expect(checkResultOf({ check: step, handBack: { files: [{ path: "a", gzip: "bm90IGd6aXA=" }], removed: [], odd: [] } }).handBack).toEqual({ error: "the cell's agent sent a hand-back file it couldn't unpack" });
  });

  it("refuses, for its size, packed files that unpack past the room left across them all (AFK-12596)", () => {
    // Each gzip is small; together they unpack a byte past the bound.
    const half = gzipSync(Buffer.alloc(HAND_BACK_MAX_UNPACKED_BYTES / 2)).toString("base64");
    const over = gzipSync(Buffer.alloc(1)).toString("base64");
    const files = [{ path: "a", gzip: half }, { path: "b", gzip: half }];
    expect(checkResultOf({ check: step, handBack: { files, removed: [], odd: [] } }).handBack).toMatchObject({ files: [{ path: "a" }, { path: "b" }] });
    const bomb = { files: [...files, { path: "c", gzip: over }], removed: [], odd: [] };
    expect(checkResultOf({ check: step, handBack: bomb }).handBack).toEqual({ error: "the check handed back files that unpack to more than 64 MiB, which no cell returns", tooLarge: true });
    const one = { files: [{ path: "a", gzip: gzipSync(Buffer.alloc(HAND_BACK_MAX_UNPACKED_BYTES + 1)).toString("base64") }], removed: [], odd: [] };
    expect(checkResultOf({ check: step, handBack: one }).handBack).toEqual({ error: "the check handed back files that unpack to more than 64 MiB, which no cell returns", tooLarge: true });
  });

  it("bounds what a packed hand-back unpacks to by what the lander unpacks of a report, the agent's figure too (AFK-12596)", () => {
    expect(HAND_BACK_MAX_UNPACKED_BYTES).toBe(REPORT_MAX_BYTES);
    expect(AGENT_UNPACKED_MAX).toBe(HAND_BACK_MAX_UNPACKED_BYTES);
  });

  it("ends a check whose hand-back was refused for its size failed, the change's, not lost (AFK-12596)", () => {
    const args = { memoryBytes: 1024 ** 3, setupMemoryBytes: 1024 ** 3, timeoutMs: 60_000, setup: null };
    const words = "the check passed, but the check handed back 6717653 bytes of files, more than 5.25 MiB gzipped, past what a cell returns: commit what the check regenerates on the branch, so its landing hands nothing back";
    const r = cellOutcome({ setup: null, check: { code: null, reason: HAND_BACK_TOO_LARGE, output: "[afk] if a cell refuses this hand-back for its size, run `pnpm eval:gen`" }, error: words }, args);
    expect(r).toMatchObject({ state: "failed", code: null, setupFailed: false });
    expect(r.output).toBe(`[afk] if a cell refuses this hand-back for its size, run \`pnpm eval:gen\`\n[afk] ${words}`);
    // A hand-back that never arrived is still lost to the line.
    expect(cellOutcome({ setup: null, check: { code: null, reason: "HandBackLost", output: "" }, error: "the check passed, but what it handed back never reached the cell's agent" }, args).state).toBe("error");
  });

  it("works its hand-back's and its report's sizes out from the one report body that carries them (AFK-8992)", () => {
    expect(CHECK_PAYLOAD_BYTES * 2 + CHECK_RESULT_RESERVE_BYTES).toBe(MACHINE_BODY_MAX);
    expect(HAND_BACK_MAX_FILE_BYTES).toBe((CHECK_PAYLOAD_BYTES / 4) * 3);
    expect(REPORT_PACKED_MAX_BYTES).toBe((CHECK_PAYLOAD_BYTES / 4) * 3);
    expect(HAND_BACK_MAX_POSTED_BYTES).toBe(CHECK_PAYLOAD_BYTES + CHECK_RESULT_RESERVE_BYTES);
    // A result at both bounds, with the reserve's worth of output beside them, fits the body.
    const result = JSON.stringify({
      taskId: "t",
      ok: true,
      result: {
        check: { code: 0, reason: "Completed", output: "o".repeat(CHECK_RESULT_RESERVE_BYTES - 4_096) },
        handBack: { files: [{ path: "a", content: "A".repeat(CHECK_PAYLOAD_BYTES) }], removed: [], odd: [] },
        report: { gzip: "A".repeat(CHECK_PAYLOAD_BYTES) },
      },
    });
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(MACHINE_BODY_MAX);
  });

  it("asks a pod for its hand-back only where told to", () => {
    const file = parseChecks("image: alpine:3\nchecks:\n  gen: { run: regen, hands_back: [gen] }\n");
    const base = { clientId: "c1", runId: "0a1b2c3d-x", file, check: file.checks[0], env: {}, tree: "t".repeat(32), repos: [] };
    expect(checkArgs({ ...base, handsBack: true }).handsBack).toBe(true);
    expect("handsBack" in checkArgs(base)).toBe(false);
    // And to pack it, beside every ask (AFK-12596).
    expect(checkArgs({ ...base, handsBack: true }).packHandBack).toBe(true);
    expect("packHandBack" in checkArgs(base)).toBe(false);
  });
});

describe("a check's env, as its pod's spec carries it (AFK-3683)", () => {
  it("doubles every $, so Kubernetes hands the pod each value as written", () => {
    const file = parseChecks("image: alpine:3\nchecks:\n  t:\n    run: x\n    services:\n      db: { image: postgres:16, env: { PGPASSWORD: 'a$(b)c' } }\n");
    const env = { AFK_RUN_BASH: "PS4=$'\\e]697;afk-cmd;${BASH_SUBSHELL};$$;$BASHPID\\a'", AFK_RUN: "echo $(pwd) $HOME", PLAIN: "1" };
    const args = checkArgs({ clientId: "c1", runId: "0a1b2c3d-x", file, check: file.checks[0], env, tree: "t".repeat(32), repos: [] });
    expect(args.env).toEqual({ AFK_RUN_BASH: "PS4=$$'\\e]697;afk-cmd;$${BASH_SUBSHELL};$$$$;$$BASHPID\\a'", AFK_RUN: "echo $$(pwd) $$HOME", PLAIN: "1" });
    expect(args.services[0].env).toEqual({ PGPASSWORD: "a$$(b)c" });
    // Kubernetes' own reading, `$$` to `$`, gives back each value as written.
    for (const [k, v] of Object.entries(env)) expect(args.env[k].replaceAll("$$", "$")).toBe(v);
    expect(literalEnv({})).toEqual({});
  });
});

describe("a check that runs no setup, in its cell (AFK-4130)", () => {
  it("asks its pod for no setup and no kept copy of setup's, where every other check gets both", () => {
    const file = parseChecks("image: alpine:3\nsetup: [install]\nkeep: [node_modules]\nchecks:\n  lint: { run: x, setup: false }\n  t: y\n");
    const keep = { product: "p", repo: "r", paths: ["node_modules"], inputs: "i".repeat(64) };
    const base = { clientId: "c1", runId: "0a1b2c3d-x", file, env: {}, tree: "t".repeat(32), repos: [], keep };
    const lint = checkArgs({ ...base, check: file.checks[0] });
    expect(lint.setup).toBeNull();
    expect("keep" in lint).toBe(false);
    const t = checkArgs({ ...base, check: file.checks[1] });
    expect(t.setup).toBe("set -e\ninstall");
    expect(t.keep).toEqual(keep);
  });
});

describe("a check's report, handed back by its cell (AFK-3178)", () => {
  const step = { code: 0, reason: "Completed", output: "fine" };
  const at = "test-results/vitest.json";

  it("caps the report as the agent does, and as the lander reads one on Colima", () => {
    expect(AGENT_REPORT_MAX).toBe(REPORT_MAX_BYTES);
    expect(AGENT_PACKED_MAX).toBe(REPORT_PACKED_MAX_BYTES);
  });

  it("asks a pod for its report only where told to", () => {
    const file = parseChecks(`image: alpine:3\nchecks:\n  suite: { run: test, report: ${at} }\n`);
    const base = { clientId: "c1", runId: "0a1b2c3d-x", file, check: file.checks[0], env: {}, tree: "t".repeat(32), repos: [] };
    expect(checkArgs({ ...base, report: at }).report).toBe(at);
    expect("report" in checkArgs(base)).toBe(false);
  });

  it("unpacks the gzip its agent sent into the report's text", () => {
    const text = JSON.stringify({ testResults: [] });
    const r = checkResultOf({ check: step, report: { gzip: gzipSync(text).toString("base64") } });
    expect(reportFromCell(r.report, at)).toEqual({ text });
  });

  it("says why there is none in Colima's fixed words, from the agent's code alone", () => {
    const missing = (code: string) => reportFromCell(checkResultOf({ check: step, report: { missing: code } }).report, at);
    expect(missing("none")).toEqual({ missing: `the check wrote no report at ${at}` });
    expect(missing("link")).toEqual({ missing: `the check left a link at ${at}'s copy, not a file, so it wasn't read` });
    expect(missing("other")).toEqual({ missing: `the check left something other than a file at ${at}'s copy, so it wasn't read` });
    expect(missing("large")).toEqual({ missing: `its report at ${at} is past the 64 MiB the lander reads` });
    expect(missing("packed")).toEqual({ missing: `its report at ${at} is past the 5.25 MiB, gzipped, a cell hands back` });
    expect(missing("lost")).toEqual({ missing: `its report at ${at} never reached the cell's agent` });
    // A code it doesn't know, or anything else, is never quoted.
    expect(missing("<script>")).toEqual({ missing: `the cell's agent sent a report at ${at} that isn't one, so it wasn't read` });
    expect(reportFromCell(checkResultOf({ check: step, report: { gzip: "not base64!" } }).report, at)).toEqual({ missing: `the cell's agent sent a report at ${at} that isn't one, so it wasn't read` });
  });

  it("refuses a gzip past what a cell sends, one that isn't gzip, and one that unpacks past what the lander reads", () => {
    const big = "A".repeat(Math.ceil(REPORT_PACKED_MAX_BYTES / 3) * 4 + 4);
    expect(reportFromCell(checkResultOf({ check: step, report: { gzip: big } }).report, at)).toEqual({ missing: `the cell's agent sent a report at ${at} that isn't one, so it wasn't read` });
    expect(reportFromCell({ gzip: Buffer.from("plain").toString("base64") }, at)).toEqual({ missing: `the cell's agent sent a report at ${at} that isn't gzip, so it wasn't read` });
    const bomb = gzipSync(Buffer.alloc(REPORT_MAX_BYTES + 1, 0x20));
    expect(bomb.length).toBeLessThan(REPORT_PACKED_MAX_BYTES);
    expect(reportFromCell(checkResultOf({ check: step, report: { gzip: bomb.toString("base64") } }).report, at)).toEqual({ missing: `its report at ${at} is past the 64 MiB the lander reads` });
  });

  it("reads an agent from before, which sends none, as unread, naming why", () => {
    const r = checkResultOf({ setup: null, check: step, error: null });
    expect("report" in r).toBe(false);
    expect(reportFromCell(r.report, at)).toEqual({ missing: `the cell's agent is older than the afk-cell that hands a report back (AFK-3178), so its report at ${at} wasn't read` });
  });
});
