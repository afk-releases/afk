import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckArgs, CheckPodRoom } from "../cells/types";
import { becameHead, freshRoom, seatOf, type RoomCar, type RoomTrain } from "../train-room";
import type { CheckContext } from "./shared";

/**
 * A check's pod as its run asks its cell for it (`runPodCheck`): its
 * train's head told to its pods, a scan under another client and a replay
 * on their own gateway, a stop before and during the ask, an adopted run's
 * every way of being lost, its cell's agent restarting under the ask, what
 * it keeps or hands back that can't be kept, and its bound for room. The
 * cell, the store and the hand-back's writer are stubbed; `tail` is
 * watched, since a takeover's kept ask (AFK-5485) drops its outcome where
 * it can't stand, and its words are the branch's only trace.
 */

type Answer = Record<string, any> | Error | ((args: CheckArgs, onPod?: (room: CheckPodRoom) => void) => Promise<Record<string, any>>);
const cell = vi.hoisted(() => ({
  asked: [] as CheckArgs[],
  answers: [] as Answer[],
  asks: [] as { action: string; args: Record<string, any> }[],
  askFails: new Set<string>(),
  getCell: (async (id: string) => ({ id, adoptsChecks: true })) as (id: string) => Promise<unknown>,
}));
const rows = vi.hoisted(() => ({
  started: [] as string[],
  finished: [] as { id: string; state: string; output: string }[],
  steps: [] as { id: string; times: Record<string, any> }[],
  gateways: [] as { job: string; productId: string; clientId: string }[],
  tails: [] as string[],
}));
const handBack = vi.hoisted(() => ({ write: null as null | (() => never) }));

vi.mock("../store/bound/cells", async (orig) => ({
  ...(await orig<typeof import("../store/bound/cells")>()),
  getCell: (id: string) => cell.getCell(id),
}));
vi.mock("../store/bound/clients", async (orig) => ({
  ...(await orig<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: id === "c-2" ? "Globex" : "Acme", cellId: id === "c-2" ? "cell-2" : "cell-1" }),
}));
vi.mock("../store/bound/landings", async (orig) => ({
  ...(await orig<typeof import("../store/bound/landings")>()),
  startCheckRun: async () => {
    const id = `NEWRUN${rows.started.length}0123456789`;
    rows.started.push(id);
    return { id };
  },
  adoptCheckRun: async () => true,
  checkRunOutput: async () => {},
  restartCheckRunClock: async () => {},
  recordCheckRunSteps: async (id: string, times: Record<string, any>) => void rows.steps.push({ id, times }),
  waitCheckRun: async () => {},
  waitCheckRunForRoom: async () => {},
  keepEndedCheckRun: async () => true,
  checkRunsOfLanding: async () => [],
  finishCheckRun: async (id: string, state: string, output: string) => void rows.finished.push({ id, state, output }),
}));
vi.mock("../store/bound/products", async (orig) => ({
  ...(await orig<typeof import("../store/bound/products")>()),
  getProduct: async (id: string) => ({ id, clientId: "c-1" }),
}));
vi.mock("../gateway/token", async (orig) => ({
  ...(await orig<typeof import("../gateway/token")>()),
  runGateway: (o: { job: string; runId: string; clientId: string; productId: string }) => {
    rows.gateways.push({ job: o.job, productId: o.productId, clientId: o.clientId });
    return { id: o.runId, token: "afkgw1.t" };
  },
}));
vi.mock("../hand-back", async (orig) => {
  const real = await orig<typeof import("../hand-back")>();
  return { ...real, writeHandBack: (...a: Parameters<typeof real.writeHandBack>) => (handBack.write ? handBack.write() : real.writeHandBack(...a)) };
});
vi.mock("./shared", async (orig) => {
  const real = await orig<typeof import("./shared")>();
  return { ...real, tail: (s: string, ...rest: unknown[]) => (rows.tails.push(s), (real.tail as (...a: unknown[]) => string)(s, ...rest)) };
});
vi.mock("../cells/coordinator", () => ({
  AGENT_POLL_TIMEOUT_MS: 30_000,
  checkInCell: async (_cellId: string, args: CheckArgs, _ms: number, _soFar: unknown, onPod?: (room: CheckPodRoom) => void) => {
    cell.asked.push(args);
    const next = cell.answers.shift() ?? { setup: null, check: { code: 0, reason: "Completed", output: "1240 passed" }, error: null };
    if (next instanceof Error) throw next;
    if (typeof next === "function") return await next(args, onPod);
    return next;
  },
  askCell: async (_cellId: string, task: { action: string; args: Record<string, any> }) => {
    cell.asks.push(task);
    if (cell.askFails.has(task.action)) throw new Error("the cell's agent didn't answer within 60 s");
    if (task.action === "check-keep") return { published: 0, discarded: 0 };
    return { removed: true, told: true };
  },
}));
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");
vi.stubEnv("AFK_CHECK_ASK_AGAIN_MS", "1");
vi.stubEnv("AFK_CHECK_ROOM_POLL_MS", "20");
vi.stubEnv("AFK_KEPT_ASK_MS", "60000");
vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "afk/runner:abc123");
vi.stubEnv("AFK_CELL_TOOLCHAIN", JSON.stringify({ image: "afk/toolchain:1" }));

const { cellPlace, probeInCell, cellPodEnded } = await import("./cell");
const { forgetAdoptable, leaveEnded, leaveToAdopt } = await import("./cell-adopt");
const { LostTaskError } = await import("../dial-out/mailbox");
const { REPLAY_JOB } = await import("../gateway/token");
const { LANDER_ROOT } = await import("../repo-path");
const { log } = await import("../log");

const REFUSAL = 'POST /api/v1/namespaces/acme-checks/pods: 403 pods "afk-check-abcdef12" is forbidden: exceeded quota: afk-cell, requested: requests.cpu=1, used: requests.cpu=18, limited: requests.cpu=18';

const file = parseChecks(`checks:
  suite:
    image: node:22
    run: pnpm test
    timeout: 60
`);
const suite = file.checks[0];

const ctx = {
  product: { id: "p-1", slug: "fixture", name: "Fixture", clientId: "c-1", repos: [] },
  repo: { name: "fixture" },
  clone: "/tmp/clone",
  bare: "/tmp/bare",
  sha: "c".repeat(40),
  mainSha: "b".repeat(40),
  landingId: "land-1",
  sessionId: null,
  trigger: "land",
  shell: {},
} as unknown as CheckContext;
const scheduled = { ...ctx, landingId: null, trigger: "schedule" } as unknown as CheckContext;

const SINCE = "2026-12-20T09:51:00.000Z";
const left = { id: "0ldrun12abcdef", name: "suite", startedAt: SINCE, cellId: "cell-1", clientId: "c-1", landingId: "land-1" };
const passed = (extra: Record<string, unknown> = {}) => ({ setup: null, check: { code: 0, reason: "Completed", output: "1240 passed" }, error: null, ...extra });
const restarted = () => new LostTaskError("the cell's agent restarted while it ran this check, and lost it: nothing finished it, so it can be asked again");
const never = () => new Promise<Record<string, any>>(() => {});
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  Object.assign(cell, { asked: [], answers: [], asks: [], askFails: new Set(), getCell: async (id: string) => ({ id, adoptsChecks: true }) });
  Object.assign(rows, { started: [], finished: [], steps: [], gateways: [], tails: [] });
  handBack.write = null;
  forgetAdoptable();
  warn = vi.spyOn(log, "warn");
});
afterEach(() => {
  warn.mockRestore();
  vi.stubEnv("AFK_CHECK_ROOM_POLL_MS", "20");
});

const warned = (part: string) => warn.mock.calls.some((c: unknown[]) => String(c[1]).includes(part));

describe("a run stopped before its pod is asked for", () => {
  it("ends stopped at once, its cell never asked, where its signal had already aborted", async () => {
    const stop = new AbortController();
    stop.abort("another check failed first");
    const outcome = await probeInCell(scheduled, file, suite, stop.signal);
    expect(outcome).toMatchObject({ name: "suite", state: "stopped" });
    expect(outcome.output).toContain("[afk] stopped: another check failed first");
    expect(cell.asked).toEqual([]);
  });
});

describe("the run's gateway (AFK-1453, AFK-6584)", () => {
  it("sends a scan placed under another client out as that client's own, never as the product's", async () => {
    const spec = { name: "trivy", image: "aquasec/trivy:0.58", command: "trivy fs /work", timeoutMs: 60_000, memoryBytes: 512 * 1024 ** 2 };
    const outcome = await cellPlace.scan({ checkout: scheduled, where: { clientId: "c-2", cellId: "cell-2" } }, spec);
    expect(outcome.state).toBe("passed");
    expect(rows.gateways).toEqual([{ job: "check", productId: "client-c-2", clientId: "c-2" }]);
  });

  it("sends a replay out as a replay, and ends a recording that never came back in its cell's words, its agent's age, or none", async () => {
    for (const [recording, after] of [
      [{ sent: true }, /\[afk\] its recording never reached the hub$/],
      [{ error: "compose said OOMKilled" }, /\[afk\] its recording never reached the hub; its cell said: compose said OOMKilled$/],
      [undefined, /\[afk\] its recording never reached the hub; its cell's agent is older than the afk-cell that hands a recording back \(AFK-3519\)$/],
    ] as const) {
      rows.gateways.length = 0;
      const out = mkdtempSync(path.join(tmpdir(), "afk-asks-replay-"));
      cell.answers.push(passed(recording ? { recording } : {}));
      const r = await cellPlace.record(scheduled, file, suite, { kit: null, out, test: { file: "e2e/a.spec.ts", name: "books" }, replay: true });
      expect(rows.gateways.map((g) => g.job)).toEqual([REPLAY_JOB]);
      expect(r.output).toMatch(after);
      expect(r.result).toBeNull();
    }
  });
});

describe("a stop that comes while its pod is asked for (AFK-2483, AFK-4477)", () => {
  it("stops a record run's pod and waits for its cell's answer, warning where the stop isn't taken", async () => {
    const stop = new AbortController();
    cell.askFails.add("check-stop");
    cell.answers.push(() => (setTimeout(() => stop.abort("the replay is no longer wanted"), 5), never()));
    const out = mkdtempSync(path.join(tmpdir(), "afk-asks-stop-"));
    const r = await cellPlace.record(scheduled, file, suite, { kit: null, out, test: { file: "e2e/a.spec.ts", name: "books" }, signal: stop.signal });
    expect(r.state).toBe("stopped");
    expect(cell.asks).toEqual([{ action: "check-stop", args: { clientId: "c-1", name: cell.asked[0].name } }]);
    expect(warned(`${cell.asked[0].name}'s pod was not stopped, so it runs out its deadline`)).toBe(true);
  });

  it("stops an adopted run's pod and its retry's where another check fails while its cell joins it", async () => {
    const two = parseChecks(`checks:
  suite:
    image: node:22
    run: pnpm test
    timeout: 60
  lint:
    image: node:22
    run: pnpm lint
    timeout: 60
`);
    leaveToAdopt([left]);
    cell.askFails.add("check-stop");
    const answer = async (args: CheckArgs) => (args.adopt ? await never() : { setup: null, check: { code: 1, reason: "Error", output: "2 problems" }, error: null });
    cell.answers.push(answer, answer);
    const outcomes = await cellPlace.run(ctx, two, two.checks);
    const byName = Object.fromEntries(outcomes.map((o) => [o.name, o]));
    expect(byName.lint.state).toBe("failed");
    expect(byName.suite.state).toBe("stopped");
    expect(byName.suite.output).toContain("[afk] stopped: lint failed first");
    const name = cell.asked.find((a) => a.adopt)!.name;
    await vi.waitFor(() => expect(cell.asks.filter((a) => a.action === "check-stop").map((a) => a.args.name).sort()).toEqual([name, `${name}-retry`]));
    await vi.waitFor(() => expect(warned(`${name}-retry's pod was not stopped`)).toBe(true));
  });
});

describe("an adopted run its cell can't join (AFK-4042, AFK-5485)", () => {
  /** The words a kept ask's outcome was lost with, which `askKept` drops. */
  const keptLost = () => rows.tails.map((t) => t.match(/afk restarted while this check ran, and it is lost: (.*); it runs again/)?.[1]).filter(Boolean);
  const askKeptWith = async (answer: Record<string, unknown>, checks = file) => {
    leaveEnded([{ ...left, landingId: "land-k", state: "passed", sha: ctx.sha, output: "1240 passed" }]);
    cell.answers.push(answer);
    const kept = await cellPlace.keptEnds!({ ...ctx, landingId: "land-k" } as CheckContext, checks, checks.checks);
    expect(kept).not.toBeNull();
    expect(await kept!.settled).toEqual([]);
    expect(cell.asked[0]).toMatchObject({ adopt: { since: SINCE, keptOnly: true } });
  };

  it("drops a kept ask its cell answered other than kept, in each of its words", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ setup: null, check: null, error: null, adopted: { how: "lost", pod: "afk-check-0ldrun12", why: "its answer is no longer kept" } }, "its answer is no longer kept"],
      [{ setup: null, check: null, error: null, adopted: { how: "unstarted", pod: "afk-check-0ldrun12" } }, "its cell never made its pod"],
      [passed({ adopted: { how: "joined", pod: "afk-check-0ldrun12" } }), "its cell answered joined"],
      [{ setup: null, check: null, error: "no pod by that name" }, "no pod by that name"],
      [{ setup: null, check: null, error: null }, "its cell's agent said nothing of it"],
    ];
    for (const [answer, words] of cases) {
      Object.assign(cell, { asked: [] });
      rows.tails.length = 0;
      await askKeptWith(answer);
      expect(keptLost()).toEqual([words]);
    }
  });

  it("drops a kept pass whose cell's agent sent back no word of what it keeps", async () => {
    const keeping = parseChecks(`checks:
  suite:
    image: node:22
    run: pnpm test
    keep: [dist]
    timeout: 60
`);
    await askKeptWith(passed({ adopted: { how: "kept", pod: "afk-check-0ldrun12" } }), keeping);
    expect(rows.tails.some((t) => t.includes("the check passed, but what it keeps (dist) never reached its cell's agent: its cell's agent is older than the afk-cell that keeps a check's paths"))).toBe(true);
  });

  it("runs again on a new row a joined run its cell answered neither joined nor kept, in its error's words or the default", async () => {
    for (const [answer, words] of [
      [{ setup: null, check: null, error: "its pod is gone", adopted: { how: "lost", pod: "afk-check-0ldrun12" } }, "its pod is gone"],
      [{ setup: null, check: null, error: null, adopted: { how: "lost", pod: "afk-check-0ldrun12" } }, "its cell's agent said nothing of it"],
    ] as const) {
      Object.assign(rows, { started: [], finished: [] });
      leaveToAdopt([left]);
      cell.answers.push(answer);
      const [outcome] = await cellPlace.run(ctx, file, file.checks);
      expect(rows.finished[0]).toMatchObject({ id: left.id, state: "interrupted" });
      expect(rows.finished[0].output).toContain(`afk restarted while this check ran, and it is lost: ${words}; it runs again`);
      expect(outcome).toMatchObject({ state: "passed", runId: "NEWRUN00123456789" });
    }
  });
});

describe("a check whose cell's agent restarted under the ask (AFK-4200)", () => {
  it("is lost to the line where its cell can't be read to say it adopts", async () => {
    cell.getCell = async () => {
      throw new Error("the store is unreachable");
    };
    cell.answers.push(restarted());
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(rows.finished[0].output).toContain("[afk] lost to the line: its cell's agent restarted while it ran, and can't be asked to join its pod");
    expect(cell.asked.some((a) => a.adopt)).toBe(false);
    expect(outcome).toMatchObject({ state: "passed", runId: rows.started[1] });
  });

  it("is asked with room again where the new agent never made its pod", async () => {
    cell.answers.push(restarted(), { setup: null, check: null, error: null, adopted: { how: "unstarted", pod: "afk-check-newrun00" } });
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ state: "passed", runId: rows.started[0] });
    expect(cell.asked.map((a) => !!a.adopt)).toEqual([false, true, false]);
  });

  it("ends in its cell's words where its ask with room again is refused outright", async () => {
    const denied = 'admission webhook "validate.kyverno.svc" denied the request: privileged containers are not allowed';
    cell.answers.push(restarted(), { setup: null, check: null, error: null, adopted: { how: "unstarted", pod: "afk-check-newrun00" } }, new Error(denied));
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("error");
    expect(outcome.output).toContain(denied);
    expect(cell.asked.map((a) => !!a.adopt)).toEqual([false, true, false]);
    expect(rows.started).toHaveLength(1);
  });

  it("is lost to the line in the new agent's error, or in no words, where it answers neither joined, kept nor unstarted", async () => {
    for (const [answer, words] of [
      [{ setup: null, check: null, error: "no such pod", adopted: { how: "lost", pod: "afk-check-newrun00" } }, "no such pod"],
      [{ setup: null, check: null, error: null }, "it said nothing of it"],
    ] as const) {
      Object.assign(rows, { started: [], finished: [] });
      cell.answers.push(restarted(), answer);
      const [outcome] = await cellPlace.run(ctx, file, file.checks);
      expect(rows.finished[0]).toMatchObject({ state: "interrupted", output: expect.stringContaining(`[afk] lost to the line: its cell's agent restarted while it ran, and lost it: ${words}`) });
      expect(outcome).toMatchObject({ state: "passed", runId: rows.started[1] });
    }
  });
});

describe("what a pod's answer brings back", () => {
  it("keeps its pod's times with when the hub asked for it (AFK-5295)", async () => {
    const before = new Date().toISOString();
    cell.answers.push(passed({ times: { podAt: "2026-12-20T10:00:00.000Z", steps: [] } }));
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("passed");
    expect(rows.steps).toHaveLength(1);
    expect(rows.steps[0].id).toBe(rows.started[0]);
    expect(rows.steps[0].times.askedAt >= before).toBe(true);
  });

  it("ends in error a pass whose kept paths never arrived whole, where its agent gave no note", async () => {
    const keeping = parseChecks(`checks:
  build:
    image: node:22
    run: pnpm build
    keep: [dist]
    timeout: 60
`);
    cell.answers.push(passed({ outputs: { sent: false, note: null } }));
    const [outcome] = await cellPlace.run(ctx, keeping, keeping.checks);
    expect(outcome.state).toBe("error");
    expect(outcome.output).toContain("[afk] the check passed, but what it keeps (dist) never reached its cell's agent: they never arrived whole");
  });

  it("ends in error, its directory gone, a hand-back that couldn't be written", async () => {
    const gen = parseChecks(`image: alpine:3
checks:
  gen: { run: pnpm gen, hands_back: [gen] }
`);
    const trees = path.join(LANDER_ROOT, "fixture", ".trees");
    const handBacks = () => (existsSync(trees) ? readdirSync(trees).filter((d) => d.startsWith("handback-gen-")) : []);
    const already = handBacks();
    handBack.write = () => {
      throw new Error("ENOSPC: no space left on device");
    };
    cell.answers.push(passed({ handBack: { files: [{ path: "gen/a.ts", content: "export {}" }], removed: [], odd: [] } }));
    const [outcome] = await cellPlace.run(ctx, gen, gen.checks);
    expect(outcome.state).toBe("error");
    expect(outcome.output).toContain("[afk] what the check handed back could not be kept: ENOSPC: no space left on device");
    expect(outcome.handedBack).toBeUndefined();
    expect(handBacks()).toEqual(already);
  });
});

describe("a pod's wait for room (AFK-4041, AFK-4435)", () => {
  const reading = { ...suite, name: "code-health", report: "code-health.csv" };

  it("ends room, no failure of the change, past its bound for room", async () => {
    cell.answers.push(...Array.from({ length: 50 }, () => new Error(REFUSAL)));
    const r = await cellPlace.readReport(scheduled, file, reading, { roomMs: 1 });
    expect(r).toMatchObject({ state: "error", room: true, report: null });
    expect(r.output).toContain("[afk] its cell's checks namespace had no room for its pod for 0 min");
  });

  it("asks again at once as another pod of its cell ends, a landing on its train before a run outside every train", async () => {
    vi.stubEnv("AFK_CHECK_ROOM_POLL_MS", "600000");
    const train = trainOf(1);
    const order: string[] = [];
    const refusedOnce = (who: string) => {
      let left = 1;
      return async () => {
        order.push(who);
        if (left-- > 0) throw new Error(REFUSAL);
        return passed();
      };
    };
    const probe = refusedOnce("probe");
    const landing = refusedOnce("landing");
    cell.answers.push(probe);
    const probed = probeInCell(scheduled, file, suite, new AbortController().signal);
    await vi.waitFor(() => expect(order).toEqual(["probe"]));
    cell.answers.push(landing);
    const ran = cellPlace.run(onTrain("land-a", train, train.cars[0]), file, file.checks);
    await vi.waitFor(() => expect(order).toEqual(["probe", "landing"]));
    cell.answers.push(landing, probe);
    await settle();
    cellPodEnded("cell-1");
    expect((await ran)[0].state).toBe("passed");
    expect((await probed).state).toBe("passed");
    // The train's landing first, the run outside every train after it, each well before its poll.
    expect(order).toEqual(["probe", "landing", "landing", "probe"]);
  });
});

describe("a landing that becomes its train's head (AFK-4435)", () => {
  it("tells each pod it asked so far, and warns where its cell doesn't take it", async () => {
    const train = trainOf(2);
    const [a, b] = train.cars;
    const ends: (() => void)[] = [];
    const held = async (_args: CheckArgs, onPod?: (room: CheckPodRoom) => void) => {
      onPod?.("placed");
      return await new Promise<Record<string, any>>((resolve) => ends.push(() => resolve(passed())));
    };
    cell.answers.push(held, held);
    cell.askFails.add("check-head");
    const ranA = cellPlace.run(onTrain("land-a", train, a), file, file.checks);
    const ranB = cellPlace.run(onTrain("land-b", train, b), file, file.checks);
    await vi.waitFor(() => expect(cell.asked).toHaveLength(2));
    ends[0]();
    expect((await ranA)[0].state).toBe("passed");
    train.cars.shift();
    train.moved();
    const bName = cell.asked[1].name;
    await vi.waitFor(() => expect(cell.asks).toEqual([{ action: "check-head", args: { clientId: "c-1", name: bName, at: b.headAt } }]));
    await vi.waitFor(() => expect(warned(`${bName} wasn't told its landing is the head`)).toBe(true));
    ends[1]();
    expect((await ranB)[0].state).toBe("passed");
  });
});

/** A train of `n` landings, as the lander keeps one: the head stamped as it moves. */
function trainOf(n: number) {
  const wakers = new Set<() => void>();
  const train: RoomTrain<RoomCar> = {
    cars: Array.from({ length: n }, () => freshRoom()),
    moved() {
      if (train.cars[0]) becameHead(train.cars[0]);
      const w = [...wakers];
      wakers.clear();
      for (const wake of w) wake();
    },
    change: () => new Promise<void>((r) => wakers.add(r)),
  };
  train.moved();
  return train;
}

const onTrain = (landingId: string, train: RoomTrain<RoomCar>, car: RoomCar) => ({ ...ctx, landingId, train: seatOf(train, car) }) as unknown as CheckContext;
