import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckContext } from "./shared";

/**
 * A landing's checks across the lander's takeover on a hub (AFK-4042): the
 * rerun joins each run its last life left running in a cell whose agent
 * adopts, under the run's own row and pod name, and runs again on a new row
 * only a run its cell has lost; every other run's pod is stopped, asked
 * again until its cell takes the stop. The cell and the store are stubbed.
 */

const cell = vi.hoisted(() => ({
  asked: [] as Record<string, any>[],
  answers: [] as Record<string, any>[],
  stops: [] as { cellId: string; name: string }[],
  stopFails: 0,
  adopts: true,
}));
const rows = vi.hoisted(() => ({ started: [] as string[], adopted: [] as { id: string; sha?: string }[], finished: [] as { id: string; state: string; output: string }[] }));

vi.mock("../store/bound/cells", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/cells")>()),
  getCell: async (id: string) => ({ id, adoptsChecks: cell.adopts }),
}));
vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "cell-1" }),
}));
vi.mock("../store/bound/landings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/landings")>()),
  startCheckRun: async () => {
    const id = `NEWRUN${rows.started.length}0123456789`;
    rows.started.push(id);
    return { id };
  },
  adoptCheckRun: async (id: string, sha?: string) => (rows.adopted.push({ id, sha }), true),
  checkRunOutput: async () => {},
  restartCheckRunClock: async () => {},
  recordCheckRunSteps: async () => {},
  waitCheckRun: async () => {},
  finishCheckRun: async (id: string, state: string, output: string) => void rows.finished.push({ id, state, output }),
}));
vi.mock("../store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/products")>()),
  getProduct: async (id: string) => ({ id, clientId: "c-1" }),
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
vi.mock("../cells/coordinator", () => ({
  checkInCell: async (_cellId: string, args: Record<string, any>) => {
    cell.asked.push(args);
    return cell.answers.shift() ?? { setup: null, check: { code: 0, reason: "Completed", output: "1240 passed" }, error: null };
  },
  askCell: async (cellId: string, task: { action: string; args: { name: string } }) => {
    if (task.action === "check-keep") return { published: 0, discarded: 0 };
    if (task.action !== "check-stop") throw new Error(`unexpected ${task.action}`);
    if (cell.stopFails-- > 0) throw new Error("the cell's agent didn't answer within 60 s");
    cell.stops.push({ cellId, name: task.args.name });
    return { removed: true };
  },
}));
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");
vi.stubEnv("AFK_CHECK_STOP_RETRY_MS", "10");
vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "afk/runner:abc123");

const { cellPlace } = await import("./cell");
const { adoptableOf, forgetAdoptable, keptAcross, leaveToAdopt, settleAdoptable, stopInterrupted, takeAdoptable } = await import("./cell-adopt");

const file = parseChecks(`checks:
  suite:
    image: node:22
    run: pnpm test
    timeout: 60
`);

const ctx = {
  product: { id: "p-1", slug: "trip", name: "Trip", clientId: "c-1", repos: [] },
  repo: { name: "trip" },
  clone: "/tmp/clone",
  bare: "/tmp/bare",
  sha: "c".repeat(40),
  mainSha: "b".repeat(40),
  landingId: "land-1",
  sessionId: null,
  trigger: "land",
  shell: {},
} as unknown as CheckContext;

const SINCE = "2026-11-02T09:51:00.000Z";
const left = { id: "0ldrun12abcdef", name: "suite", startedAt: SINCE, cellId: "cell-1", clientId: "c-1", landingId: "land-1" };
const passed = (adopted?: Record<string, unknown>) => ({ setup: null, check: { code: 0, reason: "Completed", output: "1240 passed" }, error: null, ...(adopted ? { adopted } : {}) });
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
};

beforeEach(() => {
  Object.assign(cell, { asked: [], answers: [], stops: [], stopFails: 0, adopts: true });
  Object.assign(rows, { started: [], adopted: [], finished: [] });
  forgetAdoptable();
});

describe("a rerun after the lander's takeover (AFK-4042)", () => {
  it("joins the run its last life left in the cell, under its own row and pod, rather than starting it again", async () => {
    leaveToAdopt([left]);
    cell.answers.push(passed({ how: "joined", pod: "afk-check-0ldrun12" }));
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ name: "suite", state: "passed", runId: left.id });
    expect(cell.asked).toHaveLength(1);
    expect(cell.asked[0]).toMatchObject({ name: "afk-check-0ldrun12", adopt: { since: SINCE } });
    // Its row keeps going, naming the rerun's candidate once its cell joined it (AFK-8733), and ends with its own outcome: no new row, nothing lost.
    expect(rows.started).toEqual([]);
    expect(rows.adopted).toEqual([
      { id: left.id, sha: undefined },
      { id: left.id, sha: ctx.sha },
    ]);
    expect(rows.finished).toEqual([{ id: left.id, state: "passed", output: outcome.output }]);
    expect(outcome.output).toContain("afk restarted while this check ran, and its cell joined its pod (afk-check-0ldrun12)");
  });

  it("keeps the answer of a run that ended while no server listened, where its cell kept it", async () => {
    leaveToAdopt([left]);
    cell.answers.push(passed({ how: "kept", pod: "afk-check-0ldrun12" }));
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ state: "passed", runId: left.id });
    expect(cell.asked).toHaveLength(1);
    expect(outcome.output).toContain("answered for its pod, which ended meanwhile");
  });

  it("runs a run its cell lost again on a new row, once its cell has said its pod is gone, and ends the old row lost saying why", async () => {
    leaveToAdopt([left]);
    const why = "its pod ended while no hub was listening, and its answer is no longer kept";
    cell.answers.push({ setup: null, check: null, error: why, adopted: { how: "lost", pod: "afk-check-0ldrun12", why } });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(cell.asked.map((a) => [a.name, !!a.adopt])).toEqual([
      ["afk-check-0ldrun12", true],
      ["afk-check-newrun00", false],
    ]);
    expect(rows.finished[0]).toMatchObject({ id: left.id, state: "interrupted" });
    expect(rows.finished[0].output).toContain(`afk restarted while this check ran, and it is lost: ${why}; it runs again`);
    // The lost row keeps the commit its pod checked (AFK-8733).
    expect(rows.adopted).toEqual([{ id: left.id, sha: undefined }]);
    expect(outcome).toMatchObject({ state: "passed", runId: "NEWRUN00123456789" });
    expect(outcome.adoptLost).toBeUndefined();
  });

  it("runs a joined pod that never got the old server's tree again, lost rather than failed", async () => {
    leaveToAdopt([left]);
    cell.answers.push({ setup: null, check: null, error: "the candidate's tree did not reach the pod: 502", adopted: { how: "joined", pod: "afk-check-0ldrun12" } });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(rows.finished[0]).toMatchObject({ id: left.id, state: "interrupted" });
    expect(rows.finished[0].output).toContain("the candidate's tree did not reach the pod, since the server that offered it restarted");
    expect(outcome).toMatchObject({ state: "passed", runId: "NEWRUN00123456789" });
  });

  it("runs a joined pod whose image didn't pull again, lost to the line rather than failed (AFK-6315)", async () => {
    leaveToAdopt([left]);
    cell.answers.push({ setup: null, check: null, error: 'setup: ImagePullBackOff: Back-off pulling image "zot.cell.example/mirror/node@sha256:2015e2c8"', adopted: { how: "joined", pod: "afk-check-0ldrun12" } });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(rows.finished[0]).toMatchObject({ id: left.id, state: "interrupted" });
    expect(rows.finished[0].output).toContain('[afk] lost to the line: its setup image didn\'t pull from its cell\'s registry: setup: ImagePullBackOff: Back-off pulling image "zot.cell.example/mirror/node@sha256:2015e2c8"');
    expect(outcome).toMatchObject({ state: "passed", runId: "NEWRUN00123456789" });
    expect(outcome.output).toContain("[afk] run again: its last run was lost to the line, as its setup image didn't pull");
  });

  it("runs again on a new row a run whose pod its cell joined or kept with nothing of its own, and the landing goes on (AFK-5702)", async () => {
    for (const how of ["kept", "joined"]) {
      leaveToAdopt([left]);
      Object.assign(rows, { started: [], adopted: [], finished: [] });
      // As two `suite` shards answered at the takeover of 7 Nov 2026: a keep's note, and no setup, check or error.
      cell.answers.push({ setup: null, check: null, error: null, keep: { restored: false, staged: false, note: "the kept copy couldn't be copied from its image" }, adopted: { how, pod: "afk-check-0ldrun12" } });
      const [outcome] = await cellPlace.run(ctx, file, file.checks);
      expect(rows.finished[0]).toMatchObject({ id: left.id, state: "interrupted" });
      expect(rows.finished[0].output).toContain("afk restarted while this check ran, and it is lost: its pod ended before its check ran, and its cell said nothing of why; it runs again");
      expect(outcome).toMatchObject({ state: "passed", runId: "NEWRUN00123456789" });
    }
  });

  it("fails the landing on a kept answer whose check failed, judged on its own end", async () => {
    leaveToAdopt([left]);
    cell.answers.push({ setup: null, check: { code: 1, reason: "Error", output: "3 failed" }, error: null, adopted: { how: "kept", pod: "afk-check-0ldrun12" } });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ state: "failed", runId: left.id });
    expect(rows.started).toEqual([]);
    expect(rows.finished).toEqual([{ id: left.id, state: "failed", output: outcome.output }]);
  });

  it("judges a kept answer whose setup failed on that end", async () => {
    leaveToAdopt([left]);
    cell.answers.push({ setup: { code: 1, reason: "Error", output: "ERR_PNPM_LOCKFILE" }, check: null, error: null, adopted: { how: "kept", pod: "afk-check-0ldrun12" } });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("failed");
    expect(rows.finished[0]).toMatchObject({ id: left.id, state: "failed" });
  });

  it("runs one whose pod never started under its own row, as ever", async () => {
    leaveToAdopt([left]);
    cell.answers.push({ setup: null, check: null, error: null, adopted: { how: "unstarted", pod: "afk-check-0ldrun12" } });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(cell.asked.map((a) => [a.name, !!a.adopt])).toEqual([
      ["afk-check-0ldrun12", true],
      ["afk-check-0ldrun12", false],
    ]);
    expect(rows.started).toEqual([]);
    expect(outcome).toMatchObject({ state: "passed", runId: left.id });
  });

  it("joins each run once: the next landing's run of the same check starts afresh", async () => {
    leaveToAdopt([left]);
    cell.answers.push(passed({ how: "joined", pod: "afk-check-0ldrun12" }));
    await cellPlace.run(ctx, file, file.checks);
    const [again] = await cellPlace.run(ctx, file, file.checks);
    expect(cell.asked[1].adopt).toBeUndefined();
    expect(again.runId).toBe("NEWRUN00123456789");
  });

  it("runs again, on a new row, a check that keeps for others, its old pod stopped: what it kept was filed under its last run", async () => {
    const keeping = parseChecks(`checks:
  suite:
    image: node:22
    run: pnpm test
    keep: [dist]
    timeout: 60
`);
    leaveToAdopt([left]);
    cell.answers.push({ ...passed(), outputs: { sent: true, note: null } });
    const [outcome] = await cellPlace.run(ctx, keeping, keeping.checks);
    expect(cell.asked.map((a) => [a.name, !!a.adopt])).toEqual([["afk-check-newrun00", false]]);
    expect(rows.finished[0]).toMatchObject({ id: left.id, state: "interrupted", output: expect.stringContaining("needs or keeps for others") });
    expect(outcome).toMatchObject({ state: "passed", runId: "NEWRUN00123456789" });
    await until(() => cell.stops.length === 2);
    expect(cell.stops.map((s) => s.name).sort()).toEqual(["afk-check-0ldrun12", "afk-check-0ldrun12-retry"]);
  });

  it("stops the pod and ends the row of a run its rerun never reached, once the landing ends", async () => {
    leaveToAdopt([left]);
    await settleAdoptable("land-1");
    expect(rows.finished).toEqual([{ id: left.id, state: "interrupted", output: expect.stringContaining("its landing's rerun never reached it") }]);
    await until(() => cell.stops.length === 2);
    expect(cell.stops.map((s) => s.name).sort()).toEqual(["afk-check-0ldrun12", "afk-check-0ldrun12-retry"]);
  });
});

describe("the floor, for a cell whose agent doesn't adopt (AFK-4042)", () => {
  const inFlight = [{ id: left.id, productId: "p-1", landingId: "land-1", name: "suite", startedAt: SINCE, shard: null }];

  it("leaves nothing to adopt where its hello didn't say it adopts, so no adopt is ever asked", async () => {
    cell.adopts = false;
    expect(await adoptableOf(inFlight)).toEqual([]);
    cell.adopts = true;
    expect(await adoptableOf(inFlight)).toEqual([{ ...left, shard: null }]);
  });

  it("stops every pod the takeover interrupted, a run's and its retry's, asking again until its cell takes it", async () => {
    cell.stopFails = 2;
    stopInterrupted([{ id: left.id, productId: "p-1", landingId: "land-1", startedAt: new Date().toISOString() }]);
    await until(() => cell.stops.length === 2);
    expect(cell.stops).toEqual(
      expect.arrayContaining([
        { cellId: "cell-1", name: "afk-check-0ldrun12" },
        { cellId: "cell-1", name: "afk-check-0ldrun12-retry" },
      ]),
    );
    expect(cell.stopFails).toBeLessThan(0);
  });

  it("gives up asking once the pod has surely passed its deadline", async () => {
    cell.stopFails = 1_000;
    stopInterrupted([{ id: left.id, productId: "p-1", landingId: null, startedAt: "2026-11-01T00:00:00.000Z" }]);
    await new Promise((r) => setTimeout(r, 100));
    expect(cell.stops).toEqual([]);
    expect(cell.stopFails).toBeGreaterThan(990);
  });
});

describe("a sharded check's runs left by a takeover (AFK-4129)", () => {
  it("are joined each by its own shard, never one shard's run by another", () => {
    const shard = (n: number) => ({ ...left, id: `run-shard-${n}`, landingId: "land-9", shard: n });
    leaveToAdopt([shard(1), shard(2)]);
    expect(takeAdoptable("land-9", "suite", 2)?.id).toBe("run-shard-2");
    expect(takeAdoptable("land-9", "suite", 2)).toBeNull();
    expect(takeAdoptable("land-9", "suite")).toBeNull();
    expect(takeAdoptable("land-9", "suite", 1)?.id).toBe("run-shard-1");
  });
});

describe("which checks may keep a run that ended before afk restarted (AFK-5485)", () => {
  const all = parseChecks(`image: alpine:3
checks:
  suite: { run: echo fine }
  e2e: { run: echo fine, shards: 2 }
  pool: { run: echo fine, keep: [/cache/pool], pod: quick }
  guards: { run: echo fine, pod: quick }
  bins: { run: echo fine, keep: [/cache/bins] }
  mounts: { run: echo fine, repos: { other: main } }
  built: { run: echo fine, build: { context: tools/ci, dockerfile: images/ci.Dockerfile } }
  rooted: { run: echo fine, build: . }
`).checks;
  // A Mac check, as its file would declare it, but for its mac: block.
  all.splice(5, 0, { ...all[0], name: "ios", where: "mac" });
  const names = (changed: string[]) => keptAcross(all, changed, ".afk/checks.yaml").map((c) => c.name);

  it("keeps only checks whose every input is the candidate's tree and whose answer carries their end whole", () => {
    expect(names(["src/a.ts"])).toEqual(["suite", "e2e", "built"]);
  });

  it("keeps none where the change touches the checks file, read at the base", () => {
    expect(names(["src/a.ts", ".afk/checks.yaml"])).toEqual([]);
  });

  it("keeps no check whose image's context or Dockerfile the change touches, built from the base", () => {
    expect(names(["tools/ci/run.sh"])).toEqual(["suite", "e2e"]);
    expect(names(["images/ci.Dockerfile"])).toEqual(["suite", "e2e"]);
    expect(names(["tools/cinema.txt"])).toEqual(["suite", "e2e", "built"]);
  });
});
