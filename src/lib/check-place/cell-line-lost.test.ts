import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckContext } from "./shared";

/**
 * A check the line ended rather than its check (AFK-4200): its pod
 * removed, evicted or lost with its node, killed at its memory limit, or
 * lost with its cell's agent. Its row ends lost, saying why, and the landing
 * runs it again once on a new row; a second such end fails it, naming both.
 * An agent that restarted is asked again under the same name, and joins the
 * pod it watched again. The cell and the store are stubbed.
 */

const cell = vi.hoisted(() => ({ asked: [] as Record<string, any>[], answers: [] as (Record<string, any> | Error)[], adopts: true }));
const rows = vi.hoisted(() => ({ started: [] as string[], finished: [] as { id: string; state: string; output: string }[] }));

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
  adoptCheckRun: async () => true,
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
    const next = cell.answers.shift() ?? { setup: null, check: { code: 0, reason: "Completed", output: "1240 passed" }, error: null };
    if (next instanceof Error) throw next;
    return next;
  },
  askCell: async (_cellId: string, task: { action: string }) => {
    if (task.action === "check-keep") return { published: 0, discarded: 0 };
    if (task.action === "check-stop") return { removed: true };
    throw new Error(`unexpected ${task.action}`);
  },
}));
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");
vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "afk/runner:abc123");

const { cellPlace } = await import("./cell");
const { LostTaskError } = await import("../dial-out/mailbox");
const { failsOnCode } = await import("./shared");

const file = parseChecks(`checks:
  suite:
    image: node:22
    run: pnpm test
    timeout: 60
    memory: 3.5g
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

const removed = { setup: null, check: { code: null, reason: null, output: "312 passed so far" }, error: "the check's pod was removed before it finished", podEnd: { reason: "deleted" } };
const killed = { setup: null, check: { code: 137, reason: "OOMKilled", output: "<--- Last few GCs --->" }, error: null, podEnd: { reason: "oom_killed", container: "check", limitBytes: 3.5 * 1024 ** 3 } };
const passed = (adopted?: Record<string, unknown>) => ({ setup: null, check: { code: 0, reason: "Completed", output: "1240 passed" }, error: null, ...(adopted ? { adopted } : {}) });
const restarted = () => new LostTaskError("the cell's agent restarted while it ran this check, and lost it: nothing finished it, so it can be asked again");

beforeEach(() => {
  Object.assign(cell, { asked: [], answers: [], adopts: true });
  Object.assign(rows, { started: [], finished: [] });
});

describe("a check the line ended (AFK-4200)", () => {
  it("runs a check whose pod was removed mid-run again once, on a new row, and the landing has its pass", async () => {
    cell.answers.push(removed);
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ name: "suite", state: "passed", runId: rows.started[1] });
    expect(rows.started).toHaveLength(2);
    // The first run stays recorded lost, saying why.
    expect(rows.finished[0]).toMatchObject({ id: rows.started[0], state: "interrupted" });
    expect(rows.finished[0].output).toContain("[afk] lost to the line: its pod was removed before it finished");
    expect(rows.finished[1]).toMatchObject({ id: rows.started[1], state: "passed" });
    expect(outcome.output).toContain("[afk] run again: its last run was lost to the line");
    expect(outcome.lineLost).toBeUndefined();
  });

  it("records a check killed at its limit lost with its limit, and passes where its run again does", async () => {
    cell.answers.push(killed);
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("passed");
    expect(rows.finished[0]).toMatchObject({ state: "interrupted" });
    expect(rows.finished[0].output).toContain("its check was killed at its memory limit of 3.5g");
  });

  it("fails the landing on a second such end, naming both", async () => {
    cell.answers.push(removed, { ...removed, podEnd: { reason: "node_lost" } });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("interrupted");
    expect(outcome.output).toContain("lost to the line a second time, so the landing fails: first its pod was removed before it finished");
    expect(outcome.output).toContain("then its pod was lost with its node");
    expect(rows.started).toHaveLength(2);
    expect(cell.asked).toHaveLength(2);
  });

  it("fails as `failed` a check killed at its limit twice: a change that outgrew its memory", async () => {
    cell.answers.push(killed, killed);
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("failed");
    expect(outcome.output).toMatch(/first its check was killed at its memory limit of 3\.5g; then its check was killed at its memory limit of 3\.5g/);
    // Its readers see the kill, not a failure of the check's own (AFK-2586).
    expect(outcome.killed).toBe("its check was killed at its memory limit of 3.5g, as on its first run");
  });

  it("leaves a failure of its own code alone: no run again", async () => {
    cell.answers.push({ setup: null, check: { code: 1, reason: "Error", output: "1 failed" }, error: null });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("failed");
    // Its exit code goes with it, which tells gitleaks' finding from its stopping (AFK-2586).
    expect(outcome.exitCode).toBe(1);
    expect(outcome.killed).toBeUndefined();
    expect(rows.started).toHaveLength(1);
  });
});

describe("a landing's check no node took before its deadline (AFK-14834)", () => {
  // The cell's answer as the agent writes it at the deadline (`checkPastDeadline`), as on a one-node cell with no room for a 3 GiB pod.
  const unplaced = { setup: null, check: null, error: "no node took the check's pod: 0/1 nodes are available: 1 Insufficient memory. preemption: 0/1 nodes are available: 1 No preemption victims found for incoming pod." };

  it("ends room, never run again, so the landing reads it as afk's and not the change's", async () => {
    cell.answers.push(unplaced);
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect({ state: outcome.state, room: outcome.room, lineLost: outcome.lineLost ?? null, output: outcome.output, asked: cell.asked.length }).toEqual({
      state: "error",
      room: true,
      lineLost: null,
      output: expect.stringMatching(/\[afk\] no node took the check's pod: 0\/1 nodes are available: 1 Insufficient memory[^]*\n\[afk\] no node in its cell had room for its pod before its deadline, so it never ran: no failure of the change$/),
      asked: 1,
    });
  });

  it("ends room where its pod also came with an end, ahead of running it again", async () => {
    cell.answers.push({ ...unplaced, podEnd: { reason: "deleted" } });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect({ state: outcome.state, room: outcome.room, lineLost: outcome.lineLost ?? null, asked: cell.asked.length }).toEqual({ state: "error", room: true, lineLost: null, asked: 1 });
  });

  it("leaves the cell's error, as before, on a run no landing is behind", async () => {
    for (const run of [{ landingId: null, trigger: "schedule" }, { landingId: null, trigger: "land" }]) {
      cell.answers.push(unplaced);
      const [outcome] = await cellPlace.run({ ...ctx, ...run } as CheckContext, file, file.checks);
      expect({ state: outcome.state, room: outcome.room }).toEqual({ state: "error", room: undefined });
    }
  });

  it("leaves a pod that was placed and never finished the cell's error", async () => {
    cell.answers.push({ setup: null, check: null, error: "the check's pod never finished" });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("error");
    expect(outcome.room).toBeUndefined();
  });
});

describe("a check whose cell's agent restarted under it (AFK-4200)", () => {
  it("is asked again under the same name, and joins the pod the new agent watches again, on its own row", async () => {
    cell.answers.push(restarted(), passed({ how: "joined", pod: "afk-check-newrun00" }));
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ state: "passed", runId: rows.started[0] });
    expect(rows.started).toHaveLength(1);
    expect(cell.asked).toHaveLength(2);
    expect(cell.asked[1]).toMatchObject({ name: cell.asked[0].name, tree: cell.asked[0].tree, adopt: { since: expect.any(String) } });
    expect(cell.asked[0].adopt).toBeUndefined();
    expect(outcome.output).toContain("its cell's agent restarted while it ran, and joined its pod again (afk-check-newrun00)");
  });

  it("runs again once on a new row where the new agent lost it", async () => {
    const why = "its pod ended while no hub was listening, and its answer is no longer kept";
    cell.answers.push(restarted(), { setup: null, check: null, error: why, adopted: { how: "lost", pod: "afk-check-newrun00", why } });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ state: "passed", runId: rows.started[1] });
    expect(rows.finished[0]).toMatchObject({ state: "interrupted" });
    expect(rows.finished[0].output).toContain(`its cell's agent restarted while it ran, and lost it: ${why}`);
    expect(cell.asked[2].adopt).toBeUndefined();
  });

  it("runs again once on a new row where the new agent answers for a pod that ended with nothing of its own (AFK-5702)", async () => {
    const keep = { restored: false, staged: false, note: "the kept copy couldn't be copied from its image" };
    cell.answers.push(restarted(), { setup: null, check: null, error: null, keep, adopted: { how: "kept", pod: "afk-check-newrun00" } });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(rows.finished[0]).toMatchObject({ state: "interrupted" });
    expect(rows.finished[0].output).toContain("its cell's agent restarted while it ran, and its pod ended before its check ran, and its cell said nothing of why");
    expect(outcome).toMatchObject({ state: "passed", runId: rows.started[1] });
  });

  it("fails the landing where the new agent answers for a pod whose check failed", async () => {
    cell.answers.push(restarted(), { setup: null, check: { code: 1, reason: "Error", output: "3 failed" }, error: null, adopted: { how: "kept", pod: "afk-check-newrun00" } });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ state: "failed", runId: rows.started[0] });
    expect(rows.started).toHaveLength(1);
  });

  it("makes the pod under the same name where the new agent never did", async () => {
    cell.answers.push(restarted(), { setup: null, check: null, error: null, adopted: { how: "unstarted", pod: "afk-check-newrun00" } });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ state: "passed", runId: rows.started[0] });
    expect(cell.asked.map((a) => [a.name, !!a.adopt])).toEqual([
      [cell.asked[0].name, false],
      [cell.asked[0].name, true],
      [cell.asked[0].name, false],
    ]);
  });

  it("never sends an adopt to a cell whose agent doesn't say it adopts: lost, it runs again", async () => {
    cell.adopts = false;
    cell.answers.push(restarted());
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ state: "passed", runId: rows.started[1] });
    expect(cell.asked.some((a) => a.adopt)).toBe(false);
    expect(rows.finished[0].output).toContain("can't be asked to join its pod");
  });
});

describe("an ask again the roll loses too (AFK-4200)", () => {
  it("is asked again until the new agent takes it, and joins its pod", async () => {
    vi.stubEnv("AFK_CHECK_ASK_AGAIN_MS", "1");
    cell.answers.push(restarted(), restarted(), passed({ how: "joined", pod: "afk-check-newrun00" }));
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ state: "passed", runId: rows.started[0] });
    expect(cell.asked.map((a) => !!a.adopt)).toEqual([false, true, true]);
  });

  it("is lost to the line, and runs again once, where every ask again is lost", async () => {
    vi.stubEnv("AFK_CHECK_ASK_AGAIN_MS", "1");
    cell.answers.push(...Array.from({ length: 7 }, restarted));
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ state: "passed", runId: rows.started[1] });
    expect(rows.finished[0].output).toContain("lost each of 6 asks to join its pod");
  });
});

describe("a check pod the cell's own webhook leaves unanswered (AFK-5386, AFK-8597)", () => {
  // A cell's refusal as it came at 12:00:20 UTC on 20 Nov 2026, while OVH swapped Konnectivity servers, but the names.
  const refused = () =>
    new Error(
      'POST /api/v1/namespaces/trip-checks/pods: 500 Internal error occurred: failed calling webhook "place.acme.cells.afk.dev-squad.com": failed to call webhook: Post "https://afk-cell-agent.afk-cell-acme.svc:8443/place?timeout=10s": EOF',
    );
  // The lander's own scan as it goes to a cell: gitleaks as one check with no setup (lander.ts's gitleaksCheck).
  const secrets = parseChecks(`checks:
  secrets:
    image: zricethezav/gitleaks:v8
    run: gitleaks dir /work
    timeout: 60
    memory: 256m
`);
  const shared = parseChecks(`checks:
  types:
    image: node:22
    run: tsc
    pod: quick
  guards:
    image: node:22
    run: pnpm guards
    pod: quick
`);
  const minutes = (n: number) => n * 60_000;
  // The cell refuses every ask for `ms` from the first, as an episode does, and then answers as `then` says.
  const refusedFor = (ms: number) => {
    const from = Date.now();
    const answers = cell.answers;
    cell.answers = new Proxy(answers, {
      get(target, prop, receiver) {
        if (prop === "shift") return () => (Date.now() - from < ms ? refused() : target.shift());
        return Reflect.get(target, prop, receiver);
      },
    });
  };
  // Runs it on fake clocks, moving them a minute at a time until it ends.
  const onClock = async <T,>(run: () => Promise<T>): Promise<T> => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let done = false;
      const p = run().finally(() => (done = true));
      for (let i = 0; i < 40 && !done; i++) await vi.advanceTimersByTimeAsync(minutes(1));
      return await p;
    } finally {
      vi.useRealTimers();
    }
  };

  for (const [what, checks] of [["a landing's check", file], ["the lander's secrets scan", secrets]] as const) {
    it(`asks again for ${what}'s pod while the webhook is unanswered for 8 min, and runs it on its one row`, async () => {
      const [outcome] = await onClock(() => (refusedFor(minutes(8)), cellPlace.run(ctx, checks, checks.checks)));
      expect(outcome).toMatchObject({ name: checks.checks[0].name, state: "passed", runId: rows.started[0] });
      expect(rows.started).toHaveLength(1);
      // 15 s, 30 s, then a minute apart: the eight minutes take 10 asks, and the 11th, at 525 s, is admitted.
      expect(cell.asked).toHaveLength(11);
      expect(outcome.output).toContain("[afk] waited 525s for the cell's own webhook to answer its pod's admission");
      expect(outcome.output).not.toContain("restart");
    });
  }

  it("ends a run still unanswered after 15 min lost to the line, naming the webhook, and doesn't run it again", async () => {
    const [outcome] = await onClock(() => (refusedFor(minutes(30)), cellPlace.run(ctx, secrets, secrets.checks)));
    expect(outcome.state).toBe("interrupted");
    expect(rows.started).toHaveLength(1);
    expect(rows.finished[0]).toMatchObject({ id: rows.started[0], state: "interrupted" });
    expect(rows.finished[0].output).toContain("[afk] lost to the line: the cell's own webhook didn't answer its pod's admission for 15 min, over 18 asks, so it isn't run again: POST /api/v1/namespaces/trip-checks/pods");
    expect(rows.finished[0].output).not.toContain("agent was restarting");
    expect(outcome.output).not.toContain("lost to the line a second time");
  });

  it("asks again for a shared pod as for a lone check, and ends both its rows lost past the bound, run once", async () => {
    const outcomes = await onClock(() => (refusedFor(minutes(30)), cellPlace.run(ctx, shared, shared.checks)));
    expect(outcomes.map((o) => o.state)).toEqual(["interrupted", "interrupted"]);
    expect(rows.started).toHaveLength(2);
    expect(rows.finished[0].output).toContain("the cell's own webhook didn't answer its pod's admission for 15 min");
  });

  it("leaves any other refusal of its pod an error, asked once", async () => {
    cell.answers.push(new Error('admission webhook "validate.kyverno.svc" denied the request: privileged containers are not allowed'));
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("error");
    expect(rows.started).toHaveLength(1);
    expect(cell.asked).toHaveLength(1);
  });
});

describe("a check pod whose fetch of the candidate's tree failed on the network (AFK-5846)", () => {
  // The cell's answer as it came on 8 Nov 2026, but the names.
  const unreached = (log: string) => ({ setup: null, check: null, error: `the candidate's tree did not reach the pod: ${log}` });
  const dns = () => unreached("wget: bad address 'afk-cell-agent.afk-cell-acme.svc:8082'\n");
  const shared = parseChecks(`checks:
  types:
    image: node:22
    run: tsc
    pod: quick
  guards:
    image: node:22
    run: pnpm guards
    pod: quick
`);
  const at = (s: number) => `2026-11-09T00:00:0${s}.000Z`;
  const podPassed = { setup: null, check: { code: 0, reason: "Completed", output: [`[afk-pod] 0 started ${at(0)}`, "tsc ok", `[afk-pod] 0 ended 0 ${at(1)}`, `[afk-pod] 1 started ${at(1)}`, "guards ok", `[afk-pod] 1 ended 0 ${at(2)}`].join("\n") }, error: null };

  it("ends a lone check's run lost to the line, and runs it again once on a new row", async () => {
    cell.answers.push(dns());
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ name: "suite", state: "passed", runId: rows.started[1] });
    expect(rows.finished[0]).toMatchObject({ id: rows.started[0], state: "interrupted" });
    expect(rows.finished[0].output).toContain("[afk] lost to the line: its pod couldn't fetch the candidate's tree, on the network: wget: bad address 'afk-cell-agent.afk-cell-acme.svc:8082'");
    expect(outcome.network).toBeUndefined();
  });

  it("ends a lone check lost so twice as the network's, which the landing reads as no failure of the change", async () => {
    cell.answers.push(dns(), dns());
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("interrupted");
    expect(outcome.network).toBe("wget: bad address 'afk-cell-agent.afk-cell-acme.svc:8082'");
    expect(outcome.output).toContain("lost to the line a second time");
    expect(failsOnCode(outcome)).toBe(false);
    expect(rows.started).toHaveLength(2);
  });

  it("runs a shared pod again whole where its tree fetch failed so, and passes each of its checks", async () => {
    cell.answers.push(dns(), podPassed);
    const outcomes = await cellPlace.run(ctx, shared, shared.checks);
    expect(outcomes.map((o) => [o.name, o.state])).toEqual([["types", "passed"], ["guards", "passed"]]);
    expect(cell.asked).toHaveLength(2);
    expect(rows.finished.slice(0, 2).map((r) => r.state)).toEqual(["interrupted", "interrupted"]);
    expect(rows.finished[0].output).toContain("its pod couldn't fetch the candidate's tree, on the network");
  });

  it("ends a shared pod lost so twice as the network's", async () => {
    cell.answers.push(dns(), dns());
    const outcomes = await cellPlace.run(ctx, shared, shared.checks);
    expect(outcomes.map((o) => o.state)).toEqual(["interrupted", "interrupted"]);
    expect(outcomes.every((o) => o.network === "wget: bad address 'afk-cell-agent.afk-cell-acme.svc:8082'")).toBe(true);
    expect(outcomes.some(failsOnCode)).toBe(false);
  });

  it("runs a check again whose tree fetch closed before any answer (AFK-9552)", async () => {
    // The cell's answer as it came on 22 Nov 2026.
    cell.answers.push(unreached("wget: error getting response\n"));
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ name: "suite", state: "passed", runId: rows.started[1] });
    expect(rows.finished[0]).toMatchObject({ id: rows.started[0], state: "interrupted" });
    expect(rows.finished[0].output).toContain("[afk] lost to the line: its pod couldn't fetch the candidate's tree, on the network: wget: error getting response");
  });

  it("reads a closed fetch with a reason after it, and runs a shared pod again whole", async () => {
    const reset = () => unreached("Connecting to afk-cell-agent.afk-cell-acme.svc:8082 (10.0.0.9:8082)\nwget: error getting response: Connection reset by peer\n");
    cell.answers.push(reset(), podPassed);
    const outcomes = await cellPlace.run(ctx, shared, shared.checks);
    expect(outcomes.map((o) => [o.name, o.state])).toEqual([["types", "passed"], ["guards", "passed"]]);
    expect(rows.finished.slice(0, 2).map((r) => r.state)).toEqual(["interrupted", "interrupted"]);
    expect(rows.finished[0].output).toContain("on the network: wget: error getting response: Connection reset by peer");
  });

  it("leaves a tree fetch that failed on anything else an error, run once", async () => {
    cell.answers.push(unreached("wget: server returned error: HTTP/1.1 404 Not Found\n"));
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("error");
    expect(outcome.output).toContain("the candidate's tree did not reach the pod: wget: server returned error: HTTP/1.1 404 Not Found");
    expect(outcome.network).toBeUndefined();
    expect(rows.started).toHaveLength(1);
  });
});

describe("a check pod one of whose images didn't pull from its cell's registry (AFK-6315)", () => {
  // The cell's answers as they came on 10 and 7 Nov 2026, but the names.
  const notFound = { setup: null, check: null, error: 'setup: ErrImagePull: rpc error: code = NotFound desc = failed to pull and unpack image "zot.cell.example/mirror/node@sha256:2015e2c8": failed to copy: httpReadSeeker: failed open: content at sha256:5992fb15 not found: from remote: not found' };
  const deadline = { setup: null, check: null, error: "check: ErrImagePull: rpc error: code = DeadlineExceeded desc = failed to pull and unpack image \"zot.cell.example/mirror/playwright@sha256:47b510dd\"" };

  it("runs a check whose setup image wasn't found again once, and the landing has its pass", async () => {
    cell.answers.push(notFound);
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ name: "suite", state: "passed", runId: rows.started[1] });
    expect(rows.finished[0]).toMatchObject({ id: rows.started[0], state: "interrupted" });
    expect(rows.finished[0].output).toContain("[afk] lost to the line: its setup image didn't pull from its cell's registry: setup: ErrImagePull: rpc error: code = NotFound");
    expect(outcome.output).toContain("[afk] run again: its last run was lost to the line, as its setup image didn't pull");
  });

  it("runs a check whose own image's pull passed its deadline again once, and the landing has its pass", async () => {
    cell.answers.push(deadline);
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("passed");
    expect(rows.started).toHaveLength(2);
    expect(rows.finished[0].output).toContain("its check image didn't pull from its cell's registry: check: ErrImagePull: rpc error: code = DeadlineExceeded");
  });

  it("ends a check whose image didn't pull twice lost, naming the image and the registry's words, as no failure of the change", async () => {
    cell.answers.push(notFound, { ...deadline, error: deadline.error.replace("check: ErrImagePull", "setup: ImagePullBackOff") });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("interrupted");
    expect(outcome.output).toContain("lost to the line a second time");
    expect(outcome.output).toContain('setup: ImagePullBackOff: rpc error: code = DeadlineExceeded desc = failed to pull and unpack image "zot.cell.example/mirror/playwright@sha256:47b510dd"');
    expect(outcome.network).toContain("zot.cell.example/mirror/playwright@sha256:47b510dd");
    expect(failsOnCode(outcome)).toBe(false);
    expect(rows.started).toHaveLength(2);
  });

  it("leaves an image that can't be named the run's error, run once", async () => {
    cell.answers.push({ setup: null, check: null, error: 'check: InvalidImageName: Failed to apply default image tag "node:": couldn\'t parse image name' });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("error");
    expect(outcome.network).toBeUndefined();
    expect(rows.started).toHaveLength(1);
  });
});

describe("a pull only a held landing's branch declares (AFK-10003)", () => {
  const withDb = parseChecks(`checks:
  suite:
    image: node:22
    run: pnpm test
    services:
      db: { image: postgres:17 }
`);
  const svc = { setup: null, check: null, error: 'svc-db: ErrImagePull: rpc error: code = NotFound desc = failed to pull and unpack image "zot.cell.example/mirror/postgres:17": not found' };
  const branch = { ...ctx, branchImages: [{ image: "postgres:17", arch: null }] } as CheckContext;

  it("runs again once, then fails on the change, naming the service's image", async () => {
    cell.answers.push(svc, svc);
    const [outcome] = await cellPlace.run(branch, withDb, withDb.checks);
    expect(rows.started).toHaveLength(2);
    expect(outcome.state).toBe("interrupted");
    expect(outcome.network).toBeUndefined();
    expect(failsOnCode(outcome)).toBe(true);
    expect(outcome.output).toContain("its svc-db image postgres:17, which your branch declares and the base's checks file doesn't, didn't pull");
  });

  it("stays the line's in a run of the base's floor, and for an image on another arch", async () => {
    cell.answers.push(svc, svc);
    const [floor] = await cellPlace.run({ ...branch, floor: true }, withDb, withDb.checks);
    expect(floor.network).toContain("postgres:17");
    cell.answers.push(svc, svc);
    const [arm] = await cellPlace.run({ ...ctx, branchImages: [{ image: "postgres:17", arch: "arm64" }] } as CheckContext, withDb, withDb.checks);
    expect(failsOnCode(arm)).toBe(false);
  });
});
