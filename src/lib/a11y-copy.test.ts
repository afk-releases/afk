import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { onFreePorts, PortTaken } from "../../cell-agent/free-ports.fixture.ts";
import { runPodScript, servesNothing } from "./pod-script.fixture";
import { A11Y_REPORT, A11Y_REPORT_ENV, READ_S, a11yReadCheck, clearLeftReads, copyReadOf, waitForRead } from "./a11y-copy";
import type { Check } from "./checks";
import { POD_COPY_WAIT_S, podReplayRun } from "./journey-replay";
import { removeTree } from "./remove-tree";

/**
 * A hub's read of its install in a copy (AFK-4511): the pod afk's e2e check
 * runs it in, the wait for the copy's read, and what the hub takes back.
 */

const e2e = { name: "e2e", where: "image", image: "playwright", run: "corepack pnpm e2e", report: "test-results/e2e.json", timeoutMs: 15 * 60_000, memoryBytes: 6 * 1024 ** 3, cpuMillis: 1250, handsBack: null, paths: ["src/**"], env: {} } as unknown as Check;
const copy = { run: `E2E_HOME=$(mktemp -d) sh e2e/serve.sh "$PORT"`, health: "/api/version", memoryBytes: 8 * 1024 ** 3, cpuMillis: 2500 };
const found = { rule: "color-contrast", impact: "serious", help: "contrast", page: "/", width: 1280, nodes: 2, sample: ["a.dim"] };

describe("the read's pod", () => {
  it("is afk's e2e check serving the tier's board, waiting on the copy's read, which it hands back as its report", () => {
    const c = a11yReadCheck(e2e, copy);
    expect(c).toMatchObject({ name: "e2e", image: "playwright", report: A11Y_REPORT, handsBack: null, paths: null, cellPool: true, memoryBytes: 8 * 1024 ** 3, cpuMillis: 2500, timeoutMs: (POD_COPY_WAIT_S + READ_S) * 1000 });
    expect(c.run).toContain(`( ${A11Y_REPORT_ENV}="$PWD/${A11Y_REPORT}" E2E_SEED=tier E2E_HOME=$(mktemp -d) sh e2e/serve.sh "$PORT" )`);
    expect(c.run).toContain(waitForRead());
    // No test runs, so no reporter follows the wait.
    expect(c.run).not.toContain("--reporter");
  });
});

describe("the wait for the copy's read", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const d of dirs) await removeTree(d);
  });
  const dir = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), "a11y-copy-"));
    dirs.push(d);
    mkdirSync(path.join(d, "test-results"));
    return d;
  };
  // Each script runs as a group of its own, ended as it exits, so no stand-in copy outlives its test (AFK-12978).
  const run = runPodScript;
  // The copy's port, picked again where another process took it before the copy bound it: podReplayRun then
  // refuses to start (exit 96), or the copy exits naming EADDRINUSE on it (exit 97) (AFK-10378).
  const runOnFreePort = (script: (port: number) => string, cwd: string) =>
    onFreePorts(1, async ([port]) => {
      const r = run(script(port), cwd);
      const named = r.out.includes(`127.0.0.1:${port}`);
      if (named && (r.code === 96 || (r.code === 97 && r.out.includes("EADDRINUSE")))) throw new PortTaken(r.out);
      return { ...r, port };
    });
  // A copy that serves, then writes its read a moment later, as the copy's clock does once its read stands.
  const serving = (then: string) => `node -e 'require("http").createServer((q, r) => r.end(q.url)).listen(process.env.PORT, "127.0.0.1"); setTimeout(() => { ${then} }, 300)'`;

  it("ends once the copy has written its read, leaving it where the pod hands it back", async () => {
    const d = dir();
    const write = `require("fs").writeFileSync(process.env.${A11Y_REPORT_ENV}, JSON.stringify({ outcome: "read" }))`;
    const r = await runOnFreePort((port) => podReplayRun({ run: `${A11Y_REPORT_ENV}="$PWD/${A11Y_REPORT}" ${serving(write)}`, health: "/", memoryBytes: null, cpuMillis: null }, "AFK_A11Y_COPY", waitForRead(A11Y_REPORT, 0.1), port, 30, { everyS: 0.1 }, undefined, 0.1, ""), d);
    expect(r.code).toBe(0);
    expect(r.out).toContain("[afk] the copy's accessibility read is done: 18 bytes");
    // The copy still serving as its read is done is gone once the run returns (AFK-12978).
    expect(await servesNothing(r.port)).toBe(true);
  });

  it("fails with the copy's last lines where the copy ends before its read", async () => {
    const d = dir();
    const r = await runOnFreePort((port) => podReplayRun({ run: serving(`console.log("the seed broke"); process.exit(1)`), health: "/", memoryBytes: null, cpuMillis: null }, "AFK_A11Y_COPY", waitForRead(A11Y_REPORT, 0.1), port, 30, { everyS: 0.1 }, undefined, 0.1, ""), d);
    expect(r.code).toBe(1);
    expect(r.out).toContain("[afk] the copy ended before its accessibility read did:");
    expect(r.out).toContain("the seed broke");
  });
});

describe("the clones a read leaves", () => {
  it("are every read's under the lander's trees, whatever install it read, and nothing else", async () => {
    const trees = mkdtempSync(path.join(os.tmpdir(), "a11y-trees-"));
    for (const d of ["a11y-1a2b3c4d/clone", "a11y-4a5b6c7d", "replay-0f0f0f0f"]) mkdirSync(path.join(trees, d), { recursive: true });
    await clearLeftReads(trees);
    expect(existsSync(path.join(trees, "a11y-1a2b3c4d"))).toBe(false);
    expect(existsSync(path.join(trees, "a11y-4a5b6c7d"))).toBe(false);
    expect(existsSync(path.join(trees, "replay-0f0f0f0f"))).toBe(true);
    await clearLeftReads(path.join(trees, "absent"));
    await removeTree(trees);
  });
});

describe("what the hub takes back from a copy's report", () => {
  const whole = { outcome: "read", detail: null, findings: [found], unsettled: [{ page: "/inbox", width: 390, rules: ["target-size"] }], undrawn: [{ name: "a design's page", page: null, why: "none" }], tries: 1 };

  it("a read, as the copy's clock wrote it", () => {
    expect(copyReadOf(JSON.stringify(whole))).toEqual(whole);
    // A place with the requests it still waited on (AFK-6723).
    const waited = { ...whole, unsettled: [{ page: "/spend", width: 390, failed: "took longer than 30s", waiting: [{ url: "/api/spend", ms: 29_100 }] }] };
    expect(copyReadOf(JSON.stringify(waited))).toEqual(waited);
    expect(copyReadOf(JSON.stringify({ ...whole, outcome: "failed", detail: "the browser wouldn't start", findings: [] }))).toMatchObject({ outcome: "failed" });
  });

  it("nothing from what isn't one", () => {
    for (const bad of [
      "not json",
      "null",
      JSON.stringify({ ...whole, outcome: 1 }),
      JSON.stringify({ ...whole, tries: "1" }),
      JSON.stringify({ ...whole, findings: [{ ...found, sample: [1] }] }),
      JSON.stringify({ ...whole, unsettled: [{ page: "/" }] }),
      JSON.stringify({ ...whole, unsettled: [{ page: "/", width: 390, waiting: [{ url: "/api/spend" }] }] }),
      JSON.stringify({ ...whole, unsettled: [{ page: "/", width: 390, waiting: "/api/spend" }] }),
      JSON.stringify({ ...whole, undrawn: [{ name: "x", page: 3, why: "y" }] }),
      JSON.stringify({ ...whole, findings: undefined }),
    ]) {
      expect(copyReadOf(bad)).toBeNull();
    }
  });
});
