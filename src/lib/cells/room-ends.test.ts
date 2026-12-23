import { beforeEach, describe, expect, it } from "vitest";
import { ADOPTED_VIEWERS_BACK_MS } from "../rest-holds";
import { CHECK_WORD_MS, ROOM_END_SETTLE_MS, endIdleForRoom, resetRoomEnds, roomWaiter, type RoomEndWorld } from "./room-ends";
import { startRoom, type RoomAsk } from "./session-queue";
import type { CellView, Placement } from "./session-state";
import type { CellSessionReport } from "./types";

/**
 * Idle role sessions end where a Do or a Verify waits for room on a cell
 * whose pool can't add a node (AFK-11533), on a one-node cell as the local
 * sample's: which work counts as waiting, which idle sessions end and in
 * what order, one at a time, and that nothing ends where the pool can grow
 * or nothing waits. Whether a session's rest lets it end is `endsForRoom`'s,
 * in `rest-holds.test.ts`; here a session says so through `endForRoom`.
 */

const GiB = 1024 ** 3;
const CELL = "cell-1";
type Sandbox = CellSessionReport["sandboxes"][number];

/** A one-node cell of 10 GiB that keeps a 1 GiB reserve, so its pool can't add a node. */
const ONE_NODE: CellSessionReport["budget"] = { memoryBytes: 10 * GiB, reserveBytes: GiB };

const role = (session: string, job = "tech_lead"): Sandbox => ({ session, job, mode: "Running", memoryBytes: 1.5 * GiB, node: "n1" });
const doRunning = (session: string): Sandbox => ({ session, job: "do", mode: "Running", memoryBytes: 4 * GiB, node: "n1" });
const pending = (session: string, job = "do", over: Partial<Sandbox> = {}): Sandbox => ({ session, job, mode: "Running", memoryBytes: 4 * GiB, node: null, waiting: "room", ...over });

function view(sandboxes: Sandbox[], budget = ONE_NODE, queued: Placement[] = []): CellView {
  return {
    reports: new Map([[CELL, { budget, server: "s", sandboxes, at: 0 } as CellSessionReport & { at: number }]]),
    starting: new Map(),
    queued: new Map(queued.map((q) => [q.sessionId, q])),
    claiming: new Map(),
    paced: new Map(),
    checkWaits: new Map(),
    podWaits: new Map(),
    backPods: new Map(),
  } as CellView;
}

const queuedDo = (sessionId: string): Placement =>
  ({ sessionId, cellId: CELL, cellName: "Cell", clientId: "c1", clientSlug: "fixture", productId: "p1", productSlug: "fixture", job: "do", size: { cpuRequestMillis: 2000, cpuLimitMillis: 2000, memoryBytes: 4 * GiB }, warm: null }) as Placement;

interface Live {
  status: "idle" | "running" | "ended";
  /** When it came to rest. */
  statusSince: number;
  adoptedAt: number | null;
  /** Whether its rest lets it end for room. */
  ends: boolean;
  ended: { ref: string | null; job: string }[];
}

/** A world of live sessions by id, a clock, and the refs of the work waiting. */
function world(v: CellView, live: Record<string, Partial<Live>>): RoomEndWorld & { live: RoomEndWorld["live"]; sessions: Record<string, Live>; clock: { now: number }; pool: { checks: boolean } } {
  const sessions = Object.fromEntries(Object.entries(live).map(([id, l]) => [id, { status: "idle", statusSince: 0, adoptedAt: null, ends: true, ended: [], ...l } as Live]));
  const clock = { now: 1_000_000 };
  const pool = { checks: false };
  return {
    view: v,
    sessions,
    clock,
    pool,
    live: (id) => {
      const s = sessions[id];
      if (!s) return undefined;
      return {
        status: s.status,
        statusSince: s.statusSince,
        adoptedAt: s.adoptedAt,
        endForRoom: async (roomFor) => {
          if (!s.ends) return false;
          s.ended.push(roomFor);
          s.status = "ended";
          return true;
        },
      };
    },
    refOf: async (id) => (id === "do-1" ? "AFK-12" : id === "verify-1" ? "AFK-34" : null),
    checksPool: async () => pool.checks,
    now: () => clock.now,
  };
}

beforeEach(() => resetRoomEnds());

describe("which work waits for room on a cell that can't grow", () => {
  it.each([
    { name: "a Do's pod Pending for room", sandboxes: [role("r1"), pending("do-1")], want: { sessionId: "do-1", job: "do" } },
    { name: "a Verify's pod Pending for room", sandboxes: [role("r1"), pending("verify-1", "verify")], want: { sessionId: "verify-1", job: "verify" } },
    { name: "nothing, where every pod is placed", sandboxes: [role("r1"), doRunning("d0")], want: null },
    { name: "a role's pod Pending for room (AFK-14628)", sandboxes: [role("r1"), pending("r2", "tech_lead")], want: { sessionId: "r2", job: "tech_lead" } },
    { name: "a Do's pod ahead of a role's", sandboxes: [pending("r2", "tech_lead"), pending("do-1")], want: { sessionId: "do-1", job: "do" } },
    { name: "nothing, for a pod no node there could take", sandboxes: [role("r1"), pending("do-1", "do", { nowhere: true })], want: null },
  ])("$name", ({ sandboxes, want }) => {
    expect(roomWaiter(CELL, view(sandboxes))).toEqual(want);
  });

  it("a Do afk holds in its queue because it would take the reserve the cell keeps", () => {
    // 4 GiB of a Do running and 3 GiB of roles leave no 4 GiB beside the 1 GiB reserve of 10.
    expect(roomWaiter(CELL, view([doRunning("d0"), role("r1"), role("r2")], ONE_NODE, [queuedDo("do-1")]))).toEqual({ sessionId: "do-1", job: "do" });
  });

  it("nothing, for a queued Do that fits beside the reserve", () => {
    expect(roomWaiter(CELL, view([doRunning("d0")], ONE_NODE, [queuedDo("do-1")]))).toBeNull();
  });
});

describe("ending idle role sessions for it (criterion 1)", () => {
  it("ends the oldest-rested idle session first, naming the work, then the next only once its pod has gone and work still waits", async () => {
    const w = world(view([role("r-new"), role("r-old"), pending("do-1")]), { "r-new": { statusSince: 200 }, "r-old": { statusSince: 100 } });
    expect(await endIdleForRoom(CELL, w)).toBe("r-old");
    expect(w.sessions["r-old"].ended).toEqual([{ ref: "AFK-12", job: "do" }]);

    // Its pod is still in the report: nothing more ends.
    w.clock.now += 5_000;
    expect(await endIdleForRoom(CELL, w)).toBeNull();

    // Its pod has gone: the report that shows it so ends nothing; the one after, with the Do still Pending, ends the next.
    w.view = view([role("r-new"), pending("do-1")]);
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    expect(await endIdleForRoom(CELL, w)).toBe("r-new");
    expect(w.sessions["r-new"].ended).toEqual([{ ref: "AFK-12", job: "do" }]);
  });

  it("ends no more once the waiting Do is placed", async () => {
    const w = world(view([role("r1"), role("r2"), pending("do-1")]), { r1: { statusSince: 100 }, r2: { statusSince: 200 } });
    expect(await endIdleForRoom(CELL, w)).toBe("r1");
    w.view = view([role("r2"), doRunning("do-1")]);
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    expect(w.sessions.r2.ended).toEqual([]);
  });

  it("ends one for a Verify waiting for room, and an exploration among them", async () => {
    const w = world(view([role("e1", "explore"), pending("verify-1", "verify")]), { e1: {} });
    expect(await endIdleForRoom(CELL, w)).toBe("e1");
    expect(w.sessions.e1.ended).toEqual([{ ref: "AFK-34", job: "verify" }]);
  });

  it("ends one for a Do held in afk's queue for the reserve", async () => {
    const w = world(view([doRunning("d0"), role("r1"), role("r2")], ONE_NODE, [queuedDo("do-1")]), { r1: { statusSince: 300 }, r2: { statusSince: 100 } });
    expect(await endIdleForRoom(CELL, w)).toBe("r2");
  });

  it("stops holding the next back once the last one's pod has stayed past the settle", async () => {
    const w = world(view([role("r1"), role("r2"), pending("do-1")]), { r1: { statusSince: 100 }, r2: { statusSince: 200 } });
    expect(await endIdleForRoom(CELL, w)).toBe("r1");
    w.clock.now += ROOM_END_SETTLE_MS - 1;
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    w.clock.now += 2;
    expect(await endIdleForRoom(CELL, w)).toBe("r2");
  });
});

describe("after a restart", () => {
  it("passes over a session adopted too lately for its viewers to be known, and ends it once that has passed", async () => {
    const w = world(view([role("r1"), pending("do-1")]), { r1: { statusSince: 100 } });
    w.sessions.r1.adoptedAt = w.clock.now - ADOPTED_VIEWERS_BACK_MS + 1_000;
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    w.clock.now += 1_000;
    expect(await endIdleForRoom(CELL, w)).toBe("r1");
  });

  it("ends the adopted session that came to rest first, whichever was adopted first", async () => {
    const w = world(view([role("rested-late"), role("rested-early"), pending("do-1")]), {
      "rested-late": { statusSince: 500, adoptedAt: 1 },
      "rested-early": { statusSince: 100, adoptedAt: 2 },
    });
    expect(await endIdleForRoom(CELL, w)).toBe("rested-early");
  });
});

describe("what is never ended this way (criteria 2 and 3)", () => {
  it("passes over a session whose rest doesn't let it end, a busy one and one this server doesn't hold, to the next", async () => {
    const w = world(view([role("held"), role("busy"), role("gone"), role("free"), pending("do-1")]), {
      held: { statusSince: 100, ends: false },
      busy: { statusSince: 50, status: "running" },
      free: { statusSince: 300 },
    });
    expect(await endIdleForRoom(CELL, w)).toBe("free");
    expect(w.sessions.held.ended).toEqual([]);
    expect(w.sessions.busy.ended).toEqual([]);
  });

  it("ends nothing where none may end", async () => {
    const w = world(view([role("held"), pending("do-1")]), { held: { ends: false } });
    expect(await endIdleForRoom(CELL, w)).toBeNull();
  });

  it("never ends a Do or a Verify placed beside the waiting one", async () => {
    const w = world(view([doRunning("d0"), { ...pending("v0", "verify"), node: "n1", waiting: undefined }, pending("do-1")]), { d0: {}, v0: {} });
    expect(await endIdleForRoom(CELL, w)).toBeNull();
  });

  it.each([
    { name: "whose pool can still add a node", budget: { ...ONE_NODE, pools: { burst: { nodeBytes: 10 * GiB, mostNodes: 2, nodes: ["n1"] } } } },
    { name: "that keeps no reserve", budget: { memoryBytes: 10 * GiB, reserveBytes: 0 } },
  ])("ends nothing on a cell $name", async ({ budget }) => {
    const w = world(view([role("r1"), pending("do-1")], budget), { r1: {} });
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    expect(w.sessions.r1.ended).toEqual([]);
  });

  it("ends nothing while no session waits for room", async () => {
    const w = world(view([role("r1"), doRunning("d0")]), { r1: {} });
    expect(await endIdleForRoom(CELL, w)).toBeNull();
  });

  it("ends nothing on a cell that hasn't reported", async () => {
    const w = world(view([]), { r1: {} });
    expect(await endIdleForRoom("cell-unreported", w)).toBeNull();
  });
});

const MiB = 1024 ** 2;

describe("a role's pod waiting for room on a cell that can't grow (AFK-14628)", () => {
  // The local sample of 21 Dec 2026: a 19.5 GiB node whose own pods ask 10.7 GiB, leaving the sessions 8.8 GiB beside its 4 GiB reserve.
  const SAMPLE: CellSessionReport["budget"] = { memoryBytes: 19.5 * GiB - 10.7 * GiB, reserveBytes: 4096 * MiB };
  const explore = (session: string): Sandbox => ({ session, job: "explore", mode: "Running", memoryBytes: 1536 * MiB, node: "n1" });
  const techLead = (over: Partial<Sandbox> = {}): Sandbox => ({ session: "tl", job: "tech_lead", mode: "Running", memoryBytes: 1536 * MiB, node: null, waiting: "room", ...over });
  const EXPLORATIONS = ["e1", "e2", "e3", "e4", "e5"];
  const headDo: RoomAsk = { sessionId: "", cellId: CELL, clientId: "c1", job: "do", fresh: true };

  it("ends the oldest idle exploration, the tech lead pod is placed, and the head Do is admitted (criteria 1 to 3)", async () => {
    const idle = Object.fromEntries(EXPLORATIONS.map((id, i) => [id, { statusSince: 100 + i }]));
    const w = world(view([...EXPLORATIONS.map(explore), techLead()], SAMPLE), idle);
    expect(startRoom(headDo, w.view)).toBe("finish");

    expect(await endIdleForRoom(CELL, w)).toBe("e1");
    expect(w.sessions.e1.ended).toEqual([{ ref: null, job: "tech_lead" }]);

    // e1's pod has gone, and the next report has the tech lead placed: nothing more ends, and the head Do is admitted.
    w.view = view([...EXPLORATIONS.slice(1).map(explore), techLead({ node: "n1", waiting: undefined })], SAMPLE);
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    expect(EXPLORATIONS.slice(1).map((id) => w.sessions[id].ended)).toEqual([[], [], [], []]);
    expect(startRoom(headDo, w.view)).toBeNull();
  });

  it("passes over a session a person is viewing, as endForRoom says, to the next oldest (criterion 5)", async () => {
    const w = world(view([explore("viewed"), explore("e2"), techLead()], SAMPLE), { viewed: { statusSince: 100, ends: false }, e2: { statusSince: 200 } });
    expect(await endIdleForRoom(CELL, w)).toBe("e2");
    expect(w.sessions.viewed.ended).toEqual([]);
  });

  it("passes over a session adopted too lately for its viewers to be known (criterion 5)", async () => {
    const w = world(view([explore("e1"), techLead()], SAMPLE), { e1: { statusSince: 100 } });
    w.sessions.e1.adoptedAt = w.clock.now - 1_000;
    expect(await endIdleForRoom(CELL, w)).toBeNull();
  });

  it("ends nothing for a role's pod no node there could take", async () => {
    const w = world(view([explore("e1"), techLead({ nowhere: true })], SAMPLE), { e1: {} });
    expect(await endIdleForRoom(CELL, w)).toBeNull();
  });

  describe("on a cell that reports its pools", () => {
    const pools = (steadyMost: number): CellSessionReport["budget"] => ({
      ...SAMPLE,
      pools: { burst: { nodeBytes: 16 * GiB, mostNodes: 2, nodes: ["b1"] }, steady: { nodeBytes: 8 * GiB, mostNodes: steadyMost, nodes: ["s1"] } },
    });
    const on = (x: Sandbox, pool: "burst" | "steady"): Sandbox => ({ ...x, pool });

    it("ends an idle session on the role's own pool, at its most nodes, though the Dos' pool can still add one, and passes over one on another pool", async () => {
      const w = world(view([on(explore("burst-old"), "burst"), on(explore("steady-new"), "steady"), on(techLead(), "steady")], pools(1)), {
        "burst-old": { statusSince: 100 },
        "steady-new": { statusSince: 200 },
      });
      expect(roomWaiter(CELL, w.view)).toEqual({ sessionId: "tl", job: "tech_lead", pool: "steady" });
      expect(await endIdleForRoom(CELL, w)).toBe("steady-new");
      expect(w.sessions["burst-old"].ended).toEqual([]);
    });

    it("ends nothing where the role's own pool can still add a node (criterion 4)", async () => {
      const w = world(view([on(explore("e1"), "steady"), on(techLead(), "steady")], pools(2)), { e1: {} });
      expect(roomWaiter(CELL, w.view)).toBeNull();
      expect(await endIdleForRoom(CELL, w)).toBeNull();
    });

    it("reads a pod that names no pool as on the Dos' pool", () => {
      expect(roomWaiter(CELL, view([explore("e1"), techLead()], pools(1)))).toBeNull();
      const atMost = { ...pools(1), pools: { ...pools(1).pools!, burst: { nodeBytes: 16 * GiB, mostNodes: 1, nodes: ["b1"] } } };
      expect(roomWaiter(CELL, view([explore("e1"), techLead()], atMost))).toEqual({ sessionId: "tl", job: "tech_lead", pool: "burst" });
    });
  });
});

describe("a landing's check pod waiting for room on a cell that can't grow (AFK-14833)", () => {
  // The local sample of 23 Dec 2026: a 19.5 GiB node whose own pods ask 10.7 GiB, leaving the sessions 8.8 GiB beside its 4 GiB reserve.
  const NODE = 19.5 * GiB;
  const OWN = 10.7 * GiB;
  const SAMPLE: CellSessionReport["budget"] = { memoryBytes: NODE - OWN, reserveBytes: 4096 * MiB };
  const CHECK_POD = 3136 * MiB;
  const KEY = "run-1:suite";
  const explore = (session: string): Sandbox => ({ session, job: "explore", mode: "Running", memoryBytes: 1536 * MiB, node: "n1" });
  // A person's warm conversation pod, which no live session holds, so nothing ends it.
  const warm: Sandbox = { session: "warm-1", job: "conversation", mode: "Running", memoryBytes: 1536 * MiB, node: "n1" };
  const checkWaits = (v: CellView, job: "check" | "record" = "check", fellBack = false) => {
    v.podWaits!.set(KEY, { cellId: CELL, job, fellBack, waiting: true });
    return v;
  };

  it("ends the oldest idle explorations until the check's pod fits, one at a time, and no more, though its word comes late (criteria 1, 3 and 9)", async () => {
    // Three explorations at client altitude, rested 11h52m, 9h56m and 2h16m ago, and one on a product 19 minutes ago.
    const rested = { "client-1": 100, "client-2": 200, "client-3": 300, product: 400 };
    const w = world(view([], SAMPLE), Object.fromEntries(Object.entries(rested).map(([id, at]) => [id, { statusSince: at }])));
    // The node as the scheduler sees it: the check's pod is placed once what the pods on it ask leaves it room, and its word reaches afk only when told.
    const placed = () => Object.values(w.sessions).filter((x) => x.status !== "ended").length * 1536 * MiB + warm.memoryBytes + OWN + CHECK_POD <= NODE;
    const report = (word: boolean) => {
      const v = view([warm, ...Object.keys(rested).filter((id) => w.sessions[id].status !== "ended").map(explore)], SAMPLE);
      w.view = word && placed() ? v : checkWaits(v);
    };
    report(false);
    expect(placed()).toBe(false);
    expect(roomWaiter(CELL, w.view)).toEqual({ sessionId: KEY, job: "check", roomFor: { ref: null, job: "check" }, fellBack: false });

    expect(await endIdleForRoom(CELL, w)).toBe("client-1");
    expect(w.sessions["client-1"].ended).toEqual([{ ref: null, job: "check" }]);
    // Its pod has gone, and 1.3 GiB and its 1.5 GiB still leave no 3,136 MiB: the next ends once the check's word could have come.
    report(true);
    expect(placed()).toBe(false);
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    w.clock.now += CHECK_WORD_MS - 1;
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    w.clock.now += 1;
    expect(await endIdleForRoom(CELL, w)).toBe("client-2");

    // Its pod gone, the check's pod fits; a report comes before the check's word, and one more at the word's bound.
    expect(placed()).toBe(true);
    report(false);
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    w.clock.now += CHECK_WORD_MS - 1;
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    // Then the word that it was placed: nothing more ends.
    report(true);
    w.clock.now += ROOM_END_SETTLE_MS;
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    expect(await endIdleForRoom(CELL, w)).toBeNull();
    expect(["client-3", "product"].map((id) => w.sessions[id].ended)).toEqual([[], []]);
  });

  it("ends one the same way for a journey recording's pod, naming no session's work (criteria 2 and 8)", async () => {
    const w = world(checkWaits(view([explore("e1")], SAMPLE), "record"), { e1: {} });
    // Its key is no session's, whatever a read of it would say.
    w.refOf = async () => "AFK-99";
    expect(await endIdleForRoom(CELL, w)).toBe("e1");
    expect(w.sessions.e1.ended).toEqual([{ ref: null, job: "record" }]);
  });

  it("names the sessions waiting ahead of it first", () => {
    const v = checkWaits(view([explore("e1"), pending("do-1")], SAMPLE));
    expect(roomWaiter(CELL, v)).toEqual({ sessionId: "do-1", job: "do" });
  });

  it("passes over a session endForRoom spares, to the next oldest (criterion 5)", async () => {
    const w = world(checkWaits(view([explore("viewed"), explore("e2")], SAMPLE)), { viewed: { statusSince: 100, ends: false }, e2: { statusSince: 200 } });
    expect(await endIdleForRoom(CELL, w)).toBe("e2");
    expect(w.sessions.viewed.ended).toEqual([]);
  });

  it.each([
    { name: "whose pool can still add a node", budget: { ...SAMPLE, pools: { burst: { nodeBytes: 16 * GiB, mostNodes: 2, nodes: ["b1"] } } } },
    { name: "that keeps no reserve", budget: { memoryBytes: NODE - OWN, reserveBytes: 0 } },
  ])("ends nothing on a cell $name (criterion 7)", async ({ budget }) => {
    const w = world(checkWaits(view([explore("e1")], budget)), { e1: {} });
    expect(roomWaiter(CELL, w.view)).toBeNull();
    expect(await endIdleForRoom(CELL, w)).toBeNull();
  });

  it("ends nothing for a check's pod its cell last said was placed", async () => {
    const v = view([explore("e1")], SAMPLE);
    v.podWaits!.set(KEY, { cellId: CELL, job: "check", fellBack: false, waiting: false });
    expect(await endIdleForRoom(CELL, world(v, { e1: {} }))).toBeNull();
  });

  it("ends nothing for a check's pod waiting in another cell", async () => {
    const v = view([explore("e1")], SAMPLE);
    v.podWaits!.set(KEY, { cellId: "cell-2", job: "check", fellBack: false, waiting: true });
    expect(await endIdleForRoom(CELL, world(v, { e1: {} }))).toBeNull();
  });

  describe("where the cell's agent places check pods on a checks pool", () => {
    const atMost: CellSessionReport["budget"] = { ...SAMPLE, pools: { burst: { nodeBytes: 16 * GiB, mostNodes: 1, nodes: ["b1"] }, steady: { nodeBytes: 8 * GiB, mostNodes: 1, nodes: ["s1"] } } };
    const on = (x: Sandbox, pool: "burst" | "steady"): Sandbox => ({ ...x, pool });

    it("ends nothing for a pod waiting on that pool, which holds no session", async () => {
      const w = world(checkWaits(view([on(explore("e1"), "burst")], atMost)), { e1: {} });
      w.pool.checks = true;
      expect(await endIdleForRoom(CELL, w)).toBeNull();
    });

    it("ends an idle session on the Dos' pool, and none on another, for a pod fallen back to the cell's pool", async () => {
      const w = world(checkWaits(view([on(explore("steady-old"), "steady"), on(explore("burst-new"), "burst")], atMost), "check", true), {
        "steady-old": { statusSince: 100 },
        "burst-new": { statusSince: 200 },
      });
      w.pool.checks = true;
      expect(await endIdleForRoom(CELL, w)).toBe("burst-new");
      expect(w.sessions["steady-old"].ended).toEqual([]);
    });

    it("still ends one for a session's pod waiting on the Dos' pool", async () => {
      const w = world(checkWaits(view([on(explore("e1"), "burst"), on(pending("tl", "tech_lead"), "burst")], atMost)), { e1: {} });
      w.pool.checks = true;
      expect(await endIdleForRoom(CELL, w)).toBe("e1");
    });

    it("ends one on the Dos' pool for a pod on a cell with no checks pool", async () => {
      const w = world(checkWaits(view([on(explore("e1"), "burst")], atMost)), { e1: {} });
      expect(await endIdleForRoom(CELL, w)).toBe("e1");
    });
  });
});
