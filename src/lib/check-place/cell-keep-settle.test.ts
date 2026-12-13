import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckArgs } from "../cells/types";
import type { CheckContext } from "./shared";

/**
 * What a landing's check may stage of setup is settled as the landing ends,
 * whatever became of the check (AFK-4586): one stopped by another check's
 * failure, or lost by its cell, never answers, and what it staged held the
 * key in the cell until its sweep, so every landing after it set up cold.
 * A lost check stands for both: neither says what its pod staged.
 * The cell and the store are stubbed; the tree is a real repo.
 */

const cell = vi.hoisted(() => ({ asked: [] as CheckArgs[], settled: [] as { action: string; args: { landing: string; publish: boolean } }[] }));
const rows = vi.hoisted(() => ({ n: 0 }));

vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "cell-1" }),
}));
vi.mock("../store/bound/landings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/landings")>()),
  startCheckRun: async () => ({ id: `run-${++rows.n}-abcdef12345` }),
  checkRunOutput: async () => {},
  waitCheckRun: async () => {},
  restartCheckRunClock: async () => {},
  recordCheckRunSteps: async () => {},
  finishCheckRun: async () => {},
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
// Its pod staged setup's copy, then its cell lost the task, as a cell lost suite-1 at 03:13 UTC on 3 Nov 2026: no answer says it staged.
vi.mock("../cells/coordinator", () => ({
  checkInCell: async (_cell: string, args: CheckArgs) => {
    cell.asked.push(args);
    throw new Error("the cell's agent restarted while it ran this check, and lost it: nothing finished it, so it can be asked again");
  },
  askCell: async (_cell: string, ask: { action: string; args: { landing: string; publish: boolean } }) => {
    if (ask.action === "check-keep") cell.settled.push(ask);
    return { published: 0, discarded: 1 };
  },
}));
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");

const { cellPlace, probeInCell } = await import("./cell");
const { settleKeeps, stagedLandings } = await import("../cells/keeps");

const repo = mkdtempSync(path.join(tmpdir(), "afk-keep-settle-"));
afterAll(() => rmSync(repo, { recursive: true, force: true }));
const g = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { cwd: repo, encoding: "utf8" }).trim();
g("init", "-q", "-b", "main");
g("config", "user.email", "t@example.test");
g("config", "user.name", "t");
writeFileSync(path.join(repo, "pnpm-lock.yaml"), "lock\n");
g("add", "-A");
g("commit", "-q", "-m", "c");
const head = g("rev-parse", "HEAD");

const file = parseChecks(`image: node:24
setup: [pnpm install]
keep: [node_modules]
checks:
  suite:
    run: pnpm test
`);

const ctx = (landingId: string) =>
  ({
    product: { id: "p-1", slug: "trip", name: "Trip", clientId: "c-1", repos: [] },
    repo: { name: "trip" },
    clone: repo,
    bare: repo,
    sha: head,
    mainSha: head,
    landingId,
    sessionId: null,
    trigger: "land",
    shell: {},
  }) as unknown as CheckContext;

describe("a landing's stage of setup, where its stager never answers (AFK-4586)", () => {
  it("is settled as the landing ends, so the cell discards what the lost pod staged", async () => {
    const outcomes = await cellPlace.run(ctx("land-1"), file, file.checks);
    expect(outcomes.map((o) => [o.name, o.state])).toEqual([["suite", "error"]]);
    // It was asked to stage for its landing, and never said it did.
    expect(cell.asked.map((a) => a.keep?.landing)).toEqual(["land-1"]);
    expect(stagedLandings()).toContain("land-1");
    await settleKeeps("land-1", false);
    expect(cell.settled).toEqual([{ action: "check-keep", args: { clientId: "c-1", landing: "land-1", publish: false } }]);
    expect(stagedLandings()).not.toContain("land-1");
  });
});

describe("a run of the base's floor on a landing (AFK-9937)", () => {
  it("stages nothing for its landing, of setup or of a keyed check, so nothing it keeps is published once it lands", async () => {
    const keyed = parseChecks(`image: node:24
setup: [pnpm install]
keep: [node_modules]
checks:
  build:
    run: pnpm build
    keep: [dist]
    key: ["src/**"]
`);
    cell.asked.length = 0;
    const outcomes = await cellPlace.run({ ...ctx("land-2"), floor: true }, keyed, keyed.checks);
    expect(outcomes.map((o) => o.name)).toEqual(["build"]);
    expect(cell.asked).toHaveLength(1);
    // Setup's kept copy and the keyed check's are each still read, and staged for no landing.
    expect(cell.asked[0].keep).toBeDefined();
    expect(cell.asked[0].keep).not.toHaveProperty("landing");
    expect(cell.asked[0].outputs?.reuse).toBeDefined();
    expect(cell.asked[0].outputs?.reuse).not.toHaveProperty("landing");
    expect(stagedLandings()).not.toContain("land-2");
  });
});

describe("a staging hub's run of afk's setup, with no landing behind it (AFK-14021)", () => {
  it("stages setup's copy under the name it gives, and writes no check run's row", async () => {
    cell.asked.length = 0;
    const before = rows.n;
    const run = { ...ctx("unused"), landingId: null, trigger: "schedule" as const, keepAs: "soak-setup-abc-1" };
    const o = await probeInCell(run, file, file.checks[0], new AbortController().signal);
    expect(o.state).toBe("error");
    expect(cell.asked.map((a) => a.keep?.landing)).toEqual(["soak-setup-abc-1"]);
    expect(stagedLandings()).toContain("soak-setup-abc-1");
    expect(rows.n).toBe(before);
    await settleKeeps("soak-setup-abc-1", false);
  });

  it("stages nothing where it names no name, as a scheduled run doesn't", async () => {
    cell.asked.length = 0;
    await probeInCell({ ...ctx("unused"), landingId: null, trigger: "schedule" as const }, file, file.checks[0], new AbortController().signal);
    expect(cell.asked[0].keep).toBeDefined();
    expect(cell.asked[0].keep).not.toHaveProperty("landing");
  });
});
