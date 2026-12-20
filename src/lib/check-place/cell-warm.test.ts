import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckArgs } from "../cells/types";
import type { CheckContext } from "./shared";

/**
 * Which of a cell's check runs start warm and send back what they start
 * from (AFK-13247): a landing's own run alone, whose copy is kept only once
 * the landing lands. A release's, a schedule's, a listed probe's, a floor's
 * and a staging hub's run start cold and send nothing. The cell and the
 * store are stubbed, the cell losing every task, as cell-keep-settle.test.ts
 * has it; the tree is a real repo.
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
vi.mock("../cells/coordinator", () => ({
  checkInCell: async (_cell: string, args: CheckArgs) => {
    cell.asked.push(args);
    throw new Error("the cell's agent restarted while it ran this check, and lost it: nothing finished it, so it can be asked again");
  },
  askCell: async (_cell: string, ask: { action: string; args: { landing: string; publish: boolean } }) => {
    if (ask.action === "check-keep") cell.settled.push(ask);
    return { published: 0, discarded: 0 };
  },
}));
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");

const { cellPlace, probeInCell } = await import("./cell");
const { settleKeeps, stagedLandings } = await import("../cells/keeps");

const repo = mkdtempSync(path.join(tmpdir(), "afk-warm-"));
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
  types:
    run: node scripts/typecheck.mjs app
    warm: [node_modules/.cache/tsc]
`);

const pod = parseChecks(`image: node:24
setup: [pnpm install]
keep: [node_modules]
checks:
  guards:
    run: pnpm guards
    pod: quick
  types:
    run: node scripts/typecheck.mjs app
    warm: [node_modules/.cache/tsc]
    pod: quick
`);

const ctx = (landingId: string | null) =>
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

beforeEach(() => {
  cell.asked.length = 0;
  cell.settled.length = 0;
});

describe("a landing's own run of a check that declares warm: (AFK-13247)", () => {
  it("asks its cell to start it warm and send back under its landing, settled as the landing ends", async () => {
    // No setup keep beside it, so the landing is noted for what it starts from warm alone.
    const alone = parseChecks(`image: node:24
setup: [pnpm install]
checks:
  types:
    run: node scripts/typecheck.mjs app
    warm: [node_modules/.cache/tsc]
`);
    await cellPlace.run(ctx("land-1"), alone, alone.checks);
    expect(cell.asked[0]).not.toHaveProperty("keep");
    expect(cell.asked).toHaveLength(1);
    expect(cell.asked[0].warm).toMatchObject({ product: "trip", repo: "trip", check: "types", paths: ["node_modules/.cache/tsc"], landing: "land-1" });
    expect(cell.asked[0].warm!.inputs).toMatch(/^[0-9a-f]{64}$/);
    expect(stagedLandings()).toContain("land-1");
    await settleKeeps("land-1", true);
    expect(cell.settled).toEqual([{ action: "check-keep", args: { clientId: "c-1", landing: "land-1", publish: true } }]);
  });

  it("asks a pod's warm copy for the pod, its paths its members'", async () => {
    await cellPlace.run(ctx("land-2"), pod, pod.checks);
    expect(cell.asked).toHaveLength(1);
    expect(cell.asked[0].warm).toMatchObject({ check: "pod quick", paths: ["node_modules/.cache/tsc"], landing: "land-2" });
    await settleKeeps("land-2", false);
    expect(cell.settled).toEqual([{ action: "check-keep", args: { clientId: "c-1", landing: "land-2", publish: false } }]);
  });

  it("asks none of a pod whose landing runs no member that declares one", async () => {
    await cellPlace.run(ctx("land-3"), pod, pod.checks.filter((c) => c.name === "guards"));
    expect(cell.asked).toHaveLength(1);
    expect(cell.asked[0]).not.toHaveProperty("warm");
    await settleKeeps("land-3", false);
  });

  it("keys the copy on the check's command, so another command never starts from it", async () => {
    await cellPlace.run(ctx("land-4"), file, file.checks);
    const other = parseChecks(`image: node:24
setup: [pnpm install]
keep: [node_modules]
checks:
  types:
    run: node scripts/typecheck.mjs app mac
    warm: [node_modules/.cache/tsc]
`);
    await cellPlace.run(ctx("land-5"), other, other.checks);
    expect(cell.asked.map((a) => a.warm!.inputs)[0]).not.toBe(cell.asked[1].warm!.inputs);
    await settleKeeps("land-4", false);
    await settleKeeps("land-5", false);
  });
});

describe("a run with no landing of its own (AFK-13247)", () => {
  const cold = (args: CheckArgs) => expect(args).not.toHaveProperty("warm");

  it("starts a release's whole run cold and sends nothing back", async () => {
    await cellPlace.run({ ...ctx(null), trigger: "release" }, file, file.checks);
    cold(cell.asked[0]);
  });

  it("starts a scheduled run cold", async () => {
    await probeInCell({ ...ctx(null), trigger: "schedule" }, file, file.checks[0], new AbortController().signal);
    cold(cell.asked[0]);
  });

  it("starts a listed probe cold, which has changed paths but no landing", async () => {
    await cellPlace.run({ ...ctx(null), changed: ["src/a.ts"] }, file, file.checks);
    cold(cell.asked[0]);
  });

  it("starts a floor's run on a landing cold, so nothing it sends is kept once the landing lands", async () => {
    await cellPlace.run({ ...ctx("land-6"), floor: true }, file, file.checks);
    cold(cell.asked[0]);
    expect(stagedLandings()).not.toContain("land-6");
  });

  it("starts a staging hub's named run cold, though it stages setup's copy", async () => {
    await probeInCell({ ...ctx(null), trigger: "schedule", keepAs: "soak-setup-abc-2" }, file, file.checks[0], new AbortController().signal);
    expect(cell.asked[0].keep?.landing).toBe("soak-setup-abc-2");
    cold(cell.asked[0]);
    await settleKeeps("soak-setup-abc-2", false);
  });
});
