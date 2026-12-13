import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { containedScript, findScript, fromResults, runShell } from "../../runner/scripted-cli.mts";
import { building, buildWaitMs, doScript, ENDS_SHOWN, landed, reportLines, SETUP_LINE_CHARS, SOAK_BRANCH, SOAK_UNCHECKED, TIMEOUT_MS, todoBody, VERIFY_KEY, waitForBuild } from "../../scripts/soak-load-script.mjs";
import { isCode } from "./close-live-check";
import { soakVerify } from "../../e2e/stories";
import { LOAD_PATH, parseLoad, readLoadReport } from "./load-spec";
import { OUTPUT_TAIL, tail } from "./output-tail";
import { verifyTask } from "./wakes";

/**
 * afk's own soak load (AFK-5517, `scripts/soak-load.mjs`): the script a soak
 * todo carries runs as the scripted CLI runs it, its push on real git; the
 * fixture board's scripted Verify passes it on the words its proof carries;
 * and the lines it prints are the ones `load-spec.ts` reads.
 */

const scratch = mkdtempSync(path.join(tmpdir(), "afk-soak-load-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("afk's soak load (AFK-5517)", () => {
  it("files a todo whose Do pushes a note of its own, asks for its Verify, lands, then closes its todo", async () => {
    const turns = findScript(todoBody("fixture"))!;
    expect(turns).toEqual(doScript("fixture").turns);
    const [push, verify] = turns[0] as [{ shell: string }, { tool: string; input: { verify: { proof: string } } }];
    expect(verify).toMatchObject({ tool: "wait_for", input: { verify: { repo: "fixture", branch: SOAK_BRANCH } } });
    expect(verify.input.verify.proof).toContain(VERIFY_KEY);
    // The push, against a bare Fixture repo where afk's remote would serve it.
    const remote = path.join(scratch, "git", "fixture", "fixture.git");
    const seed = path.join(scratch, "seed");
    git(scratch, "init", "-q", "--bare", "-b", "main", remote);
    git(scratch, "init", "-q", "-b", "main", seed);
    writeFileSync(path.join(seed, "README.md"), "Fixture\n");
    git(seed, "add", ".");
    git(seed, "-c", "user.email=s@afk.invalid", "-c", "user.name=s", "commit", "-qm", "Fixture");
    git(seed, "push", "-q", remote, "main");
    const work = mkdtempSync(path.join(scratch, "do-"));
    const ran = await runShell(push.shell, { PATH: process.env.PATH, HOME: scratch, AFK_URL: `file://${scratch}`, AFK_SCRIPTED_REF: "FIX-7" }, work);
    expect(ran).toMatchObject({ code: 0 });
    expect(git(scratch, "--git-dir", remote, "log", "--format=%s", `s/FIX-7/${SOAK_BRANCH}`, "-1")).toBe("Add a soak note [FIX-7]");
    expect(git(scratch, "--git-dir", remote, "diff", "--name-only", "main", `s/FIX-7/${SOAK_BRANCH}`)).toBe("soak/FIX-7.md");
    // Its land's confirming call carries what the first one handed back, whole.
    const confirm = { state: "confirm", confirm: { paths: ["soak/FIX-7.md"], diff: " soak/FIX-7.md | 1 +" } };
    expect(fromResults(turns[1][1], [confirm])).toMatchObject({ input: { paths: ["soak/FIX-7.md"], diff: " soak/FIX-7.md | 1 +" } });
    expect(fromResults(turns[2][1], [{ code: 0, stdout: "FIX-7", stderr: "" }])).toMatchObject({ tool: "close_todo", input: { todo_id: "FIX-7", outcome: "done", no_live_check: SOAK_UNCHECKED } });
    // A note under soak/ is no document, so the close says why nothing reads it after a delivery (AFK-7642).
    expect(isCode("soak/FIX-7.md")).toBe(true);
  });

  it("has the fixture board's scripted Verify pass a soak Do's change, and no other", () => {
    const file = path.join(scratch, "scripts.json");
    writeFileSync(file, JSON.stringify(soakVerify.scripts));
    const v = { round: 1, repoName: "fixture", branch: SOAK_BRANCH, headSha: "abc1234", disputes: [], rulings: [] };
    const proof = (doScript("fixture").turns[0][1] as { input: { verify: { proof: string } } }).input.verify.proof;
    expect(containedScript(verifyTask("FIX-7", { ...v, proof }, []), file)).toEqual([[{ tool: "record_verify", input: { verdict: "pass", note: expect.any(String) } }]]);
    expect(containedScript(verifyTask("FIX-8", { ...v, proof: "The README says a Do changed it." }, []), file)).toBeNull();
    expect(readFileSync(file, "utf8")).toContain(VERIFY_KEY);
  });

  it("prints the board's newest ends, each error at its longest, inside the tail a pod hands back beside every other line (AFK-13579)", () => {
    const ends = Array.from({ length: 50 }, (_, i) => ({
      holder: `${i}/afk-hub-${"x".repeat(200)}`,
      role: "leader",
      foundAt: "2026-12-09T16:39:12.443Z",
      lastAt: "2026-12-09T16:38:40.100Z",
      cgBytes: 2 ** 31,
      cgMax: 2 ** 31,
      rssBytes: 2 ** 31,
      heapBytes: 2 ** 30,
      heapLimit: 2 ** 31,
      liveHeapBytes: 2 ** 30,
      leaseFailedAt: "2026-12-09T16:38:30.000Z",
      // Quotes JSON escapes two-fold, and control characters it would six-fold.
      leaseError: `"\\\u0001${'"'.repeat(2000)}`,
      // Why it exited (AFK-13589), at its longest.
      exitCause: "x".repeat(200),
      exitReason: `"\\\u0001${'"'.repeat(2000)}`,
    }));
    const figures = { memoryMib: 545, heapMib: 210, externalMib: 8, nativeMib: 139, crashes: 50, ends, stalls: 0, proof: { state: "passed", todo: "PRF-150" }, build: { state: "passed", limitBytes: 2 ** 30, peakMib: 172 } };
    const lines = reportLines(2, figures);
    const endLines = lines.filter((l) => l.startsWith("afk-soak: end "));
    expect(endLines).toHaveLength(ENDS_SHOWN);
    for (const l of endLines) expect(l.length).toBeLessThanOrEqual(2_200);
    // No control character reaches a line, so JSON escapes none six-fold.
    for (const l of endLines) expect(l).not.toMatch(/\\u000/);
    // As `reportLast` hands it back: the run's own output first, the report last, then the pod's tail of it.
    const output = tail([..."noise ".repeat(5_000).match(/.{1,100}/g)!, ...lines].join("\n"), OUTPUT_TAIL);
    const report = readLoadReport(output);
    expect(report).toMatchObject({ load: 2, memoryMib: 545, crashes: 50, stalls: 0, proof: { state: "passed", todo: "PRF-150", cause: null } });
    expect(report.ends).toHaveLength(ENDS_SHOWN);
    expect(report.ends!.map((e) => e.holder.split("/")[0])).toEqual(["45", "46", "47", "48", "49"]);
    expect(report.ends![0].leaseError).toHaveLength(500);
    expect(report.ends![0].holder).toHaveLength(120);
    expect(report.ends![0].exitReason).toHaveLength(300);
    expect(report.ends![0].exitCause).toHaveLength(120);
    // An end the board gave with no holder, role or last write prints no line, while `ends` still says how many it counted.
    const bare = reportLines(1, { crashes: 2, ends: [{ ...ends[0], holder: null }, { ...ends[1], lastAt: "late" }] });
    expect(bare.filter((l) => l.startsWith("afk-soak: end"))).toEqual(["afk-soak: ends 2"]);
    expect(report.ends![0].leaseError).not.toMatch(/[\u0000-\u001f]/);
  });

  it("prints load as the todos closed done whose landing landed, and only the figures the board gave", () => {
    expect(landed({ work: [{ kind: "session" }, { kind: "landing", landingState: "landed" }] })).toBe(true);
    expect(landed({ work: [{ kind: "landing", landingState: "failed" }] })).toBe(false);
    expect(landed(null)).toBe(false);
    const all = reportLines(2, { memoryMib: 812, heapMib: 153, externalMib: 12, nativeMib: 386, crashes: 0, stalls: 1 }).join("\n");
    expect(readLoadReport(all)).toEqual({ load: 2, memoryMib: 812, heapMib: 153, nativeMib: 386, externalMib: 12, crashes: 0, stalls: 1, proof: null, proofSpend: null, build: null, setup: null, ends: null });
    // A figure the board couldn't give prints no line, so the soak holds on it as missing, or, for heap, external and native (AFK-13490), judges the working set.
    expect(readLoadReport(reportLines(1, { memoryMib: null, heapMib: null, crashes: 0, stalls: 0 }).join("\n"))).toEqual({ load: 1, memoryMib: null, heapMib: null, nativeMib: null, externalMib: null, crashes: 0, stalls: 0, proof: null, proofSpend: null, build: null, setup: null, ends: null });
  });

  it("prints the board's release proof of its version where it gave one, which the soak reads back (AFK-5519)", () => {
    expect(readLoadReport(reportLines(2, { memoryMib: 812, crashes: 0, stalls: 0, proof: { state: "passed", todo: "PRF-3" } }).join("\n")).proof).toEqual({ state: "passed", todo: "PRF-3", cause: null });
    expect(readLoadReport(reportLines(2, { memoryMib: 812, crashes: 0, stalls: 0, proof: { state: "unrun", todo: null } }).join("\n")).proof).toEqual({ state: "unrun", todo: null, cause: null });
    expect(reportLines(2, { memoryMib: 812, crashes: 0, stalls: 0, proof: null, proofSpend: null }).some((l) => l.includes("proof"))).toBe(false);
  });

  it("prints the proof's account's month against the key's limit, which the soak reads back (AFK-11646)", () => {
    const proofSpend = { month: "2026-11", usd: 32.1, last72hUsd: 17.5, proofsUsd: 22, proofs: 19, limitUsd: 50 };
    const lines = reportLines(2, { memoryMib: 812, crashes: 0, stalls: 0, proof: { state: "passed", todo: "PRF-3" }, proofSpend });
    expect(lines.at(-1)).toBe("afk-soak: proof-spend 2026-11 usd=32.10 last72h=17.50 proofs-usd=22.00 proofs=19 limit=50.00");
    expect(readLoadReport(lines.join("\n")).proofSpend).toEqual(proofSpend);
    // A board with no limit, or a figure that isn't one, prints no line.
    expect(reportLines(1, { proofSpend: null }).some((l) => l.includes("proof-spend"))).toBe(false);
    expect(reportLines(1, { proofSpend: { ...proofSpend, usd: -1 } }).some((l) => l.includes("proof-spend"))).toBe(false);
    expect(reportLines(1, { proofSpend: { ...proofSpend, month: "November" } }).some((l) => l.includes("proof-spend"))).toBe(false);
  });

  it("prints the board's build of its own release with its agent's limit, which the soak reads back (AFK-12618)", () => {
    expect(reportLines(1, { build: { state: "passed", limitBytes: 1073741824, peakMib: 412 } })).toContain("afk-soak: build passed limit=1073741824 peak=412");
    expect(readLoadReport(reportLines(1, { build: { state: "failed", limitBytes: 1073741824, peakMib: 1020, cause: "agent" } }).join("\n")).build).toEqual({ state: "failed", limitBytes: 1073741824, peakMib: 1020, cause: null });
    expect(readLoadReport(reportLines(1, { build: { state: "unrun", limitBytes: null, peakMib: null } }).join("\n")).build).toEqual({ state: "unrun", limitBytes: null, peakMib: null, cause: null });
    expect(reportLines(1, { build: null }).some((l) => l.includes("build"))).toBe(false);
    expect(reportLines(1, { build: { state: "whatever", limitBytes: 1073741824, peakMib: 1 } }).some((l) => l.includes("build"))).toBe(false);
    expect(reportLines(1, { build: { state: "passed", limitBytes: -1, peakMib: 0.5 } })).toContain("afk-soak: build passed");
  });

  it("prints the board's run of afk's setup, its pods, and a failed or unrun one's why and tail, which the soak reads back (AFK-14021)", () => {
    const tail = " EROFS  EROFS: read-only file system, chmod '/work/node_modules/.pnpm/x/bin/cli'\n    at async linkBin (pnpm.cjs:103498:9)";
    const failed = reportLines(1, { setup: { state: "failed", cause: null, pods: ["linked"], why: "setup failed through the kept copy linked from its image", tail } });
    expect(failed.filter((l) => l.includes("setup"))).toEqual(["afk-soak: setup failed pods=linked", `afk-soak: setup-why ${JSON.stringify("setup failed through the kept copy linked from its image")}`, `afk-soak: setup-tail ${JSON.stringify(tail)}`]);
    expect(readLoadReport(failed.join("\n")).setup).toEqual({ state: "failed", pods: ["linked"], cause: null, why: "setup failed through the kept copy linked from its image", tail });
    const unrun = reportLines(1, { setup: { state: "unrun", cause: "staging", pods: ["staged", "fetched"], why: "3 tries kept from running by staging itself", tail: null } });
    expect(readLoadReport(unrun.join("\n")).setup).toEqual({ state: "unrun", pods: ["staged", "fetched"], cause: "staging", why: "3 tries kept from running by staging itself", tail: null });
    // A passed run prints no why or tail, and one the board gave no state it knows, nothing.
    expect(reportLines(1, { setup: { state: "passed", cause: null, pods: ["linked"], why: "x", tail: "y" } }).filter((l) => l.includes("setup"))).toEqual(["afk-soak: setup passed pods=linked"]);
    expect(reportLines(1, { setup: { state: "whatever" } }).some((l) => l.includes("setup"))).toBe(false);
    expect(reportLines(1, { setup: null }).some((l) => l.includes("setup"))).toBe(false);
  });

  it("keeps a setup tail cut at its line's limit as far as it reads, its lines still lines (AFK-14021)", () => {
    const long = Array.from({ length: 60 }, (_, i) => `line ${i} of pnpm's output, "quoted" and \\ escaped`).join("\n");
    const lines = reportLines(1, { setup: { state: "failed", cause: null, pods: ["linked"], why: null, tail: long } });
    const line = lines.find((l) => l.startsWith("afk-soak: setup-tail "))!;
    expect(line.length).toBeLessThanOrEqual("afk-soak: setup-tail ".length + SETUP_LINE_CHARS);
    const tail = readLoadReport(lines.join("\n")).setup?.tail ?? "";
    expect(tail.length).toBeGreaterThan(1000);
    expect(long.startsWith(tail)).toBe(true);
    expect(tail.split("\n").length).toBeGreaterThan(10);
  });

  it("keeps the largest report it prints inside the pod's 16,000-character tail, its ends and setup lines included (AFK-14021)", () => {
    const end = { holder: `${"p".repeat(63)}/12345/abcdef12`, role: "leader", foundAt: new Date().toISOString(), lastAt: new Date().toISOString(), cgBytes: 1, cgMax: 1, rssBytes: 1, heapBytes: 1, heapLimit: 1, liveHeapBytes: 1, leaseFailedAt: new Date().toISOString(), leaseError: '"'.repeat(500), exitCause: "x".repeat(120), exitReason: '"'.repeat(500) };
    const big = "\"".repeat(5000);
    const lines = reportLines(1, { memoryMib: 1, crashes: 9, ends: Array.from({ length: 9 }, () => end), stalls: 0, build: { state: "unrun", limitBytes: 1, peakMib: 1, cause: "agent" }, setup: { state: "unrun", cause: "staging", pods: Array(10).fill("fetched"), why: big, tail: big } });
    expect(lines.join("\n").length).toBeLessThan(16_000);
  });

  it("prints what kept an unrun build from a verdict on a line of its own, which the soak reads back (AFK-12618)", () => {
    const lines = reportLines(1, { build: { state: "unrun", limitBytes: null, peakMib: null, cause: "agent" } });
    expect({ tail: lines.slice(-2), build: readLoadReport(lines.join("\n")).build }).toEqual({ tail: ["afk-soak: build unrun", "afk-soak: build-cause agent"], build: { state: "unrun", limitBytes: null, peakMib: null, cause: "agent" } });
    // A cause on a build that ran, or one it doesn't know, prints nothing.
    expect([{ state: "failed", cause: "agent" }, { state: "unrun", cause: "whatever" }].map((build) => reportLines(1, { build }).some((l) => l.includes("build-cause")))).toEqual([false, false]);
  });

  it("reads the board's build as under way while it builds its release, or waits to, and only then (AFK-12618)", () => {
    const states = [{ state: "running" }, { state: "passed" }, { state: "failed" }, { state: "unrun" }, null];
    expect([...states.map((build) => building({ build })), building({})]).toEqual([true, false, false, false, false, false]);
  });

  describe("waits for the board's build before it files its work, within what the load's own timeout leaves (AFK-12618)", () => {
    const BASE = "https://stg.example.test";
    /** The figures a board gives, building until `endsAt`, on a clock the sleeps move. */
    const board = (endsAt: number) => {
      let at = 0;
      return {
        now: () => at,
        sleep: async (ms: number) => void (at += ms),
        read: async () => ({ version: "0123456789ab", build: { state: at >= endsAt ? "passed" : "running", limitBytes: null, peakMib: null } }),
      };
    };

    it("leaves 32 minutes at the defaults: the load's 45 minutes, less the 12 the todos have and one around them", () => {
      expect([buildWaitMs(720_000), buildWaitMs(2_700_000)]).toEqual([1_920_000, 0]);
    });

    it("bounds the run by the timeout .afk/load.yaml declares", () => {
      expect(parseLoad(readFileSync(path.join(__dirname, "../..", LOAD_PATH), "utf8")).timeoutMs).toBe(TIMEOUT_MS);
    });

    it("goes on once a build that ends inside the bound has ended", async () => {
      const b = board(100_000);
      expect((await waitForBuild(b.read, BASE, { boundMs: 120_000, sleep: b.sleep, now: b.now })).build.state).toBe("passed");
    });

    it("files nothing and counts nothing where the build outlasts the bound", async () => {
      const b = board(200_000);
      await expect(waitForBuild(b.read, BASE, { boundMs: 120_000, sleep: b.sleep, now: b.now })).rejects.toThrow(`${BASE} was still building its release in its cell under the agent 0123456789ab brought, or waiting to, after 120s, all the load's own timeout: (TIMEOUT_MS) leaves this run to wait, so it loads nothing and counts nothing`);
    });
  });

  it("prints why a proof couldn't run on a line of its own, which the soak reads back (AFK-10322)", () => {
    const lines = reportLines(2, { memoryMib: 812, crashes: 0, stalls: 0, proof: { state: "unrun", todo: "PRF-4", cause: "cap" } });
    expect(lines.slice(-2)).toEqual(["afk-soak: proof unrun PRF-4", "afk-soak: proof-cause cap"]);
    expect(readLoadReport(lines.join("\n")).proof).toEqual({ state: "unrun", todo: "PRF-4", cause: "cap" });
    expect(readLoadReport(reportLines(1, { proof: { state: "unrun", todo: null, cause: "spent" } }).join("\n")).proof).toEqual({ state: "unrun", todo: null, cause: "spent" });
    // A cause on a proof that ran, or one it doesn't know, prints nothing.
    expect(reportLines(1, { proof: { state: "passed", todo: "PRF-4", cause: "cap" } }).some((l) => l.includes("proof-cause"))).toBe(false);
    expect(reportLines(1, { proof: { state: "unrun", todo: null, cause: "whatever" } }).some((l) => l.includes("proof-cause"))).toBe(false);
    // The line before this change's: the proof's own line still reads, the cause line beside it is passed over.
    const old = /^\s*afk-soak:\s*proof\s+(passed|failed|running|unrun)(?:\s+([A-Z][A-Z0-9]{0,9}-\d{1,9}))?\s*$/;
    expect(lines.filter((l) => old.test(l))).toEqual(["afk-soak: proof unrun PRF-4"]);
  });
});
