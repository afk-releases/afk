import { describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import { becameHead, freshRoom, seatOf, type RoomCar, type RoomTrain } from "../train-room";
import type { CheckPodRoom } from "../cells/types";
import type { CheckContext } from "./shared";

/**
 * A landing's checks in a cell on a train that grows by room (AFK-4435): a
 * later landing's pods are made only once every pod of the landings ahead is
 * placed; only the head's pods may fall back, from when it became the head;
 * a later landing's checks never pass a deadline for room while one is ahead;
 * and a check the quota refused asks again as soon as another pod of its
 * cell ends. The cell and the store are stubbed.
 */

const REFUSAL = 'POST /api/v1/namespaces/acme-checks/pods: 403 pods "afk-check-abcdef12" is forbidden: exceeded quota: afk-cell, requested: requests.cpu=1, used: requests.cpu=18, limited: requests.cpu=18';

/** Each pod the hub asked of the cell, with its args, the ask's timeout, and the levers the case pulls. */
interface Asked {
  name: string;
  fallBackFrom: number | null | undefined;
  timeoutMs: number;
  pod: (room: CheckPodRoom) => void;
  end: () => void;
}
const cell = vi.hoisted(() => ({ asked: [] as Asked[], heads: [] as { name: string; at: number }[] }));

vi.mock("../store/bound/cells", async (orig) => ({
  ...(await orig<typeof import("../store/bound/cells")>()),
  getCell: async () => null,
}));
vi.mock("../store/bound/clients", async (orig) => ({
  ...(await orig<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "cell-1" }),
}));
vi.mock("../store/bound/landings", async (orig) => ({
  ...(await orig<typeof import("../store/bound/landings")>()),
  startCheckRun: async () => ({ id: `run-${Math.random().toString(16).slice(2)}` }),
  checkRunOutput: async () => {},
  restartCheckRunClock: async () => {},
  waitCheckRunForRoom: async () => {},
  finishCheckRun: async () => {},
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
vi.mock("../cells/coordinator", () => ({
  checkInCell: (_cell: string, args: { name: string; fallBackFrom?: number | null }, timeoutMs: number, _out: unknown, onPod?: (room: CheckPodRoom) => void) =>
    new Promise((resolve) => {
            cell.asked.push({
        name: args.name,
        fallBackFrom: args.fallBackFrom,
        timeoutMs,
        pod: (room) => onPod?.(room),
        end: () => resolve({ setup: null, check: { code: 0, reason: "Completed", output: "passed" }, error: null }),
      });
    }),
  askCell: async (_cell: string, task: { action: string; args: { name: string; at: number } }) => {
    if (task.action === "check-head") cell.heads.push({ name: task.args.name, at: task.args.at });
    return { told: true, removed: true };
  },
}));
vi.stubEnv("AFK_CHECK_ROOM_POLL_MS", "60000");
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");
vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "afk/runner:abc123");

const { cellPlace, withRoom, NoCellRoom, cellPodEnded, onCellPodEnd } = await import("./cell");

const file = parseChecks(`checks:
  suite:
    image: node:22
    run: pnpm test
    timeout: 60
  types:
    image: node:22
    run: tsc
    timeout: 60
`);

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

const ctxOf = (landingId: string, train: RoomTrain<RoomCar>, car: RoomCar) =>
  ({
    product: { id: "p-1", slug: "trip", name: "Trip", clientId: "c-1", repos: [] },
    repo: { name: "trip" },
    clone: "/tmp/clone",
    bare: "/tmp/bare",
    sha: "a".repeat(40),
    mainSha: "b".repeat(40),
    landingId,
    sessionId: null,
    trigger: "land",
    shell: {},
    train: seatOf(train, car),
  }) as unknown as CheckContext;

const settle = () => new Promise((r) => setTimeout(r, 50));
const reset = () => {
  cell.asked.length = 0;
  cell.heads.length = 0;
};

describe("a landing's checks in a cell on a train that grows by room (AFK-4435)", () => {
  it("makes a later landing's pods only once every pod of the landings ahead is placed", async () => {
    reset();
    const train = trainOf(2);
    const [a, b] = train.cars;
    const ranA = cellPlace.run(ctxOf("A", train, a), file, file.checks);
    const ranB = cellPlace.run(ctxOf("B", train, b), file, file.checks);
    await vi.waitFor(() => expect(cell.asked).toHaveLength(2));
    await settle();
    // Only the head's two pods are asked; the second landing waits for them.
    expect(cell.asked).toHaveLength(2);
    cell.asked[0].pod("placed");
    await settle();
    expect(cell.asked).toHaveLength(2);
    // A pod waiting for a node the autoscaler adds isn't placed yet either.
    cell.asked[1].pod("node");
    await settle();
    expect(cell.asked).toHaveLength(2);
    cell.asked[1].pod("placed");
    await vi.waitFor(() => expect(cell.asked).toHaveLength(4));
    for (const p of cell.asked) p.end();
    expect((await ranA).map((o) => o.state)).toEqual(["passed", "passed"]);
    expect((await ranB).map((o) => o.state)).toEqual(["passed", "passed"]);
  });

  it("lets only the head's pods fall back, a later one's from when its landing became the head, and gives a later one's ask the train's wait", async () => {
    reset();
    const train = trainOf(2);
    const [a, b] = train.cars;
    const one = parseChecks("checks:\n  suite:\n    image: node:22\n    run: pnpm test\n    timeout: 60\n");
    const ranA = cellPlace.run(ctxOf("A", train, a), one, one.checks);
    const ranB = cellPlace.run(ctxOf("B", train, b), one, one.checks);
    await vi.waitFor(() => expect(cell.asked).toHaveLength(1));
    expect(cell.asked[0].fallBackFrom).toBe(a.headAt);
    cell.asked[0].pod("placed");
    await vi.waitFor(() => expect(cell.asked).toHaveLength(2));
    // The second's pod never falls back while the first is ahead, and its ask outlasts its own wait.
    expect(cell.asked[1].fallBackFrom).toBeNull();
    expect(cell.asked[1].timeoutMs).toBeGreaterThan(cell.asked[0].timeoutMs + 3 * 3600_000);
    // The first lands and leaves the train: the second is the head, and its pod is told from when.
    cell.asked[0].end();
    await ranA;
    train.cars.shift();
    train.moved();
    await vi.waitFor(() => expect(cell.heads).toEqual([{ name: cell.asked[1].name, at: b.headAt! }]));
    cell.asked[1].end();
    expect((await ranB)[0].state).toBe("passed");
  });

  it("says its landing fell back where its cell made its pod again on the cell's pool, and each pod's place as its cell says it", async () => {
    reset();
    const train = trainOf(1);
    const [a] = train.cars;
    const ran = cellPlace.run(ctxOf("A", train, a), file, file.checks);
    await vi.waitFor(() => expect(cell.asked).toHaveLength(2));
    expect([...a.pods.values()]).toEqual(["asked", "asked"]);
    cell.asked[0].pod("room");
    expect(a.pods.get("suite")).toBe("room");
    cell.asked[0].pod("cell");
    expect(a.fellBack).toBe(true);
    for (const p of cell.asked) p.end();
    await ran;
    expect([...a.pods.values()]).toEqual(["ended", "ended"]);
  });
});

describe("a check the quota refuses, on a train (AFK-4435)", () => {
  const refused = async () => {
    throw new Error(REFUSAL);
  };

  it("never passes its bound while a landing is ahead of its own, and counts it from when its landing became the head", async () => {
    let head: number | null = null;
    let asks = 0;
    const waited = withRoom(async () => (asks++, refused()), { bound: 50, waiting: () => {}, head: () => head, wake: (again) => onCellPodEnd("cell-b", () => 1, again) });
    const ended = waited.catch((e: Error) => e);
    // Well past its bound, it still waits: a later landing's check waits, and doesn't fail.
    await new Promise((r) => setTimeout(r, 200));
    cellPodEnded("cell-b");
    await settle();
    expect(asks).toBe(2);
    head = Date.now();
    // Once its landing is the head, its bound runs from then.
    await new Promise((r) => setTimeout(r, 80));
    cellPodEnded("cell-b");
    const err = await ended;
    expect(err).toBeInstanceOf(NoCellRoom);
    expect(Date.now() - head).toBeGreaterThanOrEqual(50);
  });

  it("asks again within seconds of another pod of its cell ending, the earlier landing's check first", async () => {
    const order: string[] = [];
    const ask = (who: string) => {
      let left = 1;
      return async () => {
        order.push(who);
        if (left-- > 0) throw new Error(REFUSAL);
        return who;
      };
    };
    const started = Date.now();
    const later = withRoom(ask("later"), { bound: 60_000, waiting: () => {}, head: () => null, wake: (again) => onCellPodEnd("cell-c", () => 1, again) });
    const head = withRoom(ask("head"), { bound: 60_000, waiting: () => {}, head: () => started, wake: (again) => onCellPodEnd("cell-c", () => 0, again) });
    await settle();
    expect(order).toEqual(["later", "head"]);
    cellPodEnded("cell-c");
    expect(await Promise.all([head, later])).toEqual(["head", "later"]);
    // Asked again at once, not at the minute's poll, the head before the landing behind it.
    expect(order).toEqual(["later", "head", "head", "later"]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("wakes a waiter one load of the module registered when a pod ends in another, the earlier place first (rule 2.15)", async () => {
    const one = await import("./cell");
    vi.resetModules();
    const two = await import("./cell");
    expect(two.cellPodEnded).not.toBe(one.cellPodEnded);
    const woke: string[] = [];
    one.onCellPodEnd("cell-d", () => 1, () => woke.push("later, in the first"));
    two.onCellPodEnd("cell-d", () => 0, () => woke.push("head, in the second"));
    one.cellPodEnded("cell-d");
    await vi.waitFor(() => expect(woke).toEqual(["head, in the second", "later, in the first"]));
  });
});
