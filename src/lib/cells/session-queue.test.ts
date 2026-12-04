import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessions, sessionState, admit, reportSessions, released, sizeFor, SESSION_SIZES, budget, GiB } from "./sessions.fixture";
import type { Placement } from "./sessions";
import type { CellSessionReport } from "./types";
import { cellStartReading, resetStartWatchForTests, startAsked, startFirstTurn, watchCellStarts } from "./start-watch";

/**
 * Sessions in cells (AFK-639), off-cluster: how a capped cell placed by
 * Kubernetes queues its starts behind the landings waiting at the lander
 * (AFK-4037). The agent's side is `cell-agent/agent.test.ts`, and the mocks
 * and values these files share are `sessions.fixture.ts`, imported first.
 */

describe("a capped cell placed by Kubernetes finishes before it starts (AFK-4037)", () => {
  // No reserve, so no room kept for conversations holds a Do (AFK-10246): these read the queue alone.
  const placed = { budget: { ...budget, reserveBytes: 0 }, server: "", queueDepth: 2 };
  const doBytes = SESSION_SIZES.do.memoryBytes;
  /** A Do, new unless `back`: its session never ran, its todo no incident. */
  const aDo = (id: string, cellId: string, back = false): Placement => ({
    sessionId: id,
    cellId,
    cellName: "Local cell",
    clientId: "client",
    clientSlug: "client",
    productId: "p",
    productSlug: "afk",
    job: "do",
    size: sizeFor("do", "afk"),
    warm: null,
    ...(back ? {} : { fresh: true }),
  });
  const running = (session: string, job = "do") => ({ session, job, mode: "Running" as const, memoryBytes: doBytes, node: "n1" });
  const waits = (session: string, job: string, waiting: "room" | "node" = "room") => ({ session, job, mode: "Running" as const, memoryBytes: doBytes, node: null, waiting });
  const tick = () => new Promise((r) => setTimeout(r, 10));

  afterEach(() => {
    for (const id of ["d1", "d2", "d3", "n1", "n2", "n3", "b1", "v1", "e1", "p1"]) released(id);
    for (const k of ["c:1", "c:2"]) sessions.checkWaitsForRoom("", k, false);
  });

  it("holds a new Do in afk while a Verify waits for room, saying how many wait ahead, and hands it over once it is placed", async () => {
    reportSessions("f1", { ...placed, sandboxes: [running("d1"), waits("v1", "verify")] });
    expect(sessions.waitsForRoomIn("f1")).toBe(1);
    const lines: string[] = [];
    let handed = false;
    const n1 = admit(aDo("n1", "f1"), (l) => void lines.push(l), 5_000).then((how) => ((handed = true), how));
    await tick();
    // Room for it in the queue depth, and still held: the Verify is ahead.
    expect(handed).toBe(false);
    expect(lines).toEqual(["waiting for room in Local cell, 1 ahead"]);
    reportSessions("f1", { ...placed, sandboxes: [running("d1"), running("v1", "verify")] });
    expect(await n1).toBe("cold");
  });

  it("holds a new Do behind a conversation, a person's or any other, waiting for room", async () => {
    reportSessions("f2", { ...placed, sandboxes: [waits("e1", "explore")] });
    await expect(admit(aDo("n1", "f2"), undefined, 50)).rejects.toThrow(/no room came free/);
  });

  it("doesn't hold a new Do behind a session whose pod waits only for a node its pool is making", async () => {
    reportSessions("f3", { ...placed, sandboxes: [waits("v1", "verify", "node"), waits("e1", "explore", "node")] });
    expect(sessions.waitsForRoomIn("f3")).toBe(0);
    expect(await admit(aDo("n1", "f3"), undefined, 1_000)).toBe("cold");
  });

  it("holds a new Do behind a landing's check waiting for room or the checks quota, until it is placed or ends", async () => {
    reportSessions("f4", { ...placed, sandboxes: [] });
    sessions.checkWaitsForRoom("f4", "c:1", true);
    let handed = false;
    const n1 = admit(aDo("n1", "f4"), undefined, 5_000).then((how) => ((handed = true), how));
    await tick();
    expect(handed).toBe(false);
    // The check is ahead of it, and both are ahead of the next new Do.
    expect(sessions.aheadOfNew("f4", undefined, "n1")).toBe(1);
    expect(sessions.aheadOfNew("f4")).toBe(2);
    sessions.checkWaitsForRoom("f4", "c:1", false);
    expect(await n1).toBe("cold");
  });

  it("doesn't hold a Do coming back, or an incident's, behind work waiting for room", async () => {
    reportSessions("f5", { ...placed, sandboxes: [waits("v1", "verify")] });
    expect(await admit(aDo("b1", "f5", true), undefined, 1_000)).toBe("cold");
  });

  it("hands a Do coming back over ahead of every new Do that came to afk's queue before it, and holds new ones while it waits", async () => {
    // The queue is full: two new Dos' pods wait, and a third waits in afk.
    reportSessions("f6", { ...placed, sandboxes: [waits("d1", "do"), waits("d2", "do")] });
    // New Dos' own pods wait in the queue depth, holding no new Do by the rule.
    expect(sessions.waitsForRoomIn("f6")).toBe(0);
    const order: string[] = [];
    const n1 = admit(aDo("n1", "f6"), undefined, 5_000).then(() => order.push("n1"));
    await tick();
    const b1 = admit(aDo("b1", "f6", true), undefined, 5_000).then(() => order.push("b1"));
    await tick();
    // The Do coming back, waiting in afk, is ahead of the new one.
    expect(sessions.waitsForRoomIn("f6")).toBe(1);
    expect(sessions.aheadOfNew("f6", undefined, "n1")).toBe(3);
    reportSessions("f6", { ...placed, sandboxes: [running("d1"), waits("d2", "do")] });
    await b1;
    expect(order).toEqual(["b1"]);
    // Its pod waits for room now, and the new Do still waits behind it.
    reportSessions("f6", { ...placed, sandboxes: [running("d1"), running("d2"), waits("b1", "do")] });
    await tick();
    expect(order).toEqual(["b1"]);
    reportSessions("f6", { ...placed, sandboxes: [running("d1"), running("d2"), running("b1")] });
    await n1;
    expect(order).toEqual(["b1", "n1"]);
  });

  it("hands a Do back for its verdict over at once, past a full queue and ahead of a Do coming back that waits in afk (AFK-6072)", async () => {
    reportSessions("f8", { ...placed, sandboxes: [waits("d1", "do"), waits("d2", "do")] });
    let handed = false;
    const b1 = admit(aDo("b1", "f8", true), undefined, 5_000).then(() => (handed = true));
    await tick();
    expect(handed).toBe(false);
    expect(await admit({ ...aDo("v1", "f8", true), verdict: true }, undefined, 50)).toBe("cold");
    // Its pod waits beside the queue's two, and the Do coming back still waits in afk behind them.
    expect(sessions.dosAheadIn("f8")).toBe(4);
    expect(handed).toBe(false);
    reportSessions("f8", { ...placed, sandboxes: [running("d1"), running("d2"), running("v1")] });
    await b1;
  });

  /** A pod Pending on a node selector or taint no node there matches (AFK-7391), as its cell's agent reports it. */
  const nowhere = (session: string, job: string) => ({ ...waits(session, job), nowhere: true as const });

  it("hands an incident's Do over at once, past a full queue and a Do coming back in afk (AFK-7391)", async () => {
    // Incident AFK-7367's cell: Dos resumed from a rest, each handed over and then Pending on a selector no node
    // matched, which an agent from before AFK-7391 reports as waiting for room.
    reportSessions("f9", { ...placed, sandboxes: [] });
    for (const id of ["d1", "d2"]) expect(await admit(aDo(id, "f9", true), undefined, 1_000)).toBe("cold");
    reportSessions("f9", { ...placed, sandboxes: [waits("d1", "do"), waits("d2", "do"), waits("e1", "ops_manager")] });
    // Another Do coming back waits in afk, the queue full.
    let handed = false;
    const b1 = admit(aDo("b1", "f9", true), undefined, 5_000).then(() => (handed = true));
    await tick();
    expect(handed).toBe(false);
    const incident: Placement = { ...aDo("p1", "f9", true), incident: true };
    expect(await admit(incident, undefined, 50)).toBe("cold");
    // Its pod waits beside the queue's two, and the Do coming back still waits in afk behind them.
    expect(sessions.dosAheadIn("f9")).toBe(4);
    expect(handed).toBe(false);
    released("p1");
    reportSessions("f9", { ...placed, sandboxes: [running("d1"), running("d2"), running("e1", "ops_manager")] });
    await b1;
  });

  it("leaves a pod no node can take out of the room a new Do waits on and the Do queue depth, whatever its job (AFK-7391)", async () => {
    // From 01:04 on 16 Nov an exploration's pod held every new Do in Dev Squad's cell for six hours.
    reportSessions("f10", { ...placed, sandboxes: [nowhere("e1", "explore"), nowhere("v1", "verify")] });
    expect(sessions.waitsForRoomIn("f10")).toBe(0);
    expect(sessions.aheadOfNew("f10")).toBe(0);
    expect(await admit(aDo("n1", "f10"), undefined, 1_000)).toBe("cold");
    released("n1");
    // Two Dos' pods no node can take fill no place in the queue.
    reportSessions("f10", { ...placed, sandboxes: [nowhere("d1", "do"), nowhere("d2", "do")] });
    expect(sessions.cellQueue("f10")).toMatchObject({ waiting: 2, dos: 0 });
    expect(await admit(aDo("n2", "f10"), undefined, 1_000)).toBe("cold");
    // A pod that waits for room still holds a new Do off.
    released("n2");
    reportSessions("f10", { ...placed, sandboxes: [waits("e1", "explore")] });
    await expect(admit(aDo("n1", "f10"), undefined, 50)).rejects.toThrow(/no room came free/);
  });

  describe("behind the landings waiting at the lander (AFK-7973)", () => {
    /** What the lander says waits for room, by landing, with its cell. */
    const lander = new Map<string, string>();
    beforeEach(() => sessions.landingWaitsFrom(() => lander));
    afterEach(() => {
      lander.clear();
      sessions.landingWaitsFrom(() => new Map());
    });

    it("holds a new Do while a landing whose checks run in its cell waits at the lander, saying it is ahead, and hands it over once it no longer waits", async () => {
      // 17 Nov 2026: the head landing's pods just placed, the next not yet asked for its pods, and a new Do ready.
      reportSessions("g1", { ...placed, sandboxes: [running("d1")] });
      lander.set("L2", "g1");
      expect(sessions.waitsForRoomIn("g1")).toBe(1);
      const lines: string[] = [];
      let handed = false;
      const n1 = admit(aDo("n1", "g1"), (l) => void lines.push(l), 5_000).then((how) => ((handed = true), how));
      await tick();
      expect(handed).toBe(false);
      expect(lines).toEqual(["waiting for room in Local cell, 1 ahead"]);
      // Its pods placed, the lander no longer says so, and the Do goes.
      lander.delete("L2");
      sessions.landingsMoved();
      expect(await n1).toBe("cold");
    });

    it("holds new Dos of every client in the cell, and none in another cell", async () => {
      reportSessions("g2", { ...placed, sandboxes: [] });
      reportSessions("g3", { ...placed, sandboxes: [] });
      lander.set("L1", "g2");
      await expect(admit({ ...aDo("n1", "g2"), clientId: "other", clientSlug: "other" }, undefined, 50)).rejects.toThrow(/no room came free/);
      expect(await admit(aDo("n2", "g3"), undefined, 1_000)).toBe("cold");
    });

    it("counts a landing once, whether the lander holds it or pods of its own wait for room, and each check of no landing's once", () => {
      reportSessions("g4", { ...placed, sandboxes: [] });
      lander.set("L1", "g4");
      lander.set("L2", "g4");
      // L1's suite has three shards Pending for room, and a scheduled scan of no landing's waits too.
      for (const k of ["c:1", "c:2", "c:3"]) sessions.checkWaitsForRoom("g4", k, true, "L1");
      sessions.checkWaitsForRoom("g4", "s:1", true);
      expect(sessions.waitsForRoomIn("g4")).toBe(3);
      expect(sessions.aheadOfNew("g4")).toBe(3);
      for (const k of ["c:1", "c:2", "c:3", "s:1"]) sessions.checkWaitsForRoom("g4", k, false);
    });

    it("starts a Do coming back, an incident's Do and a conversation while a landing waits", async () => {
      reportSessions("g5", { ...placed, sandboxes: [] });
      lander.set("L1", "g5");
      expect(await admit(aDo("b1", "g5", true), undefined, 1_000)).toBe("cold");
      expect(await admit({ ...aDo("p1", "g5", true), incident: true }, undefined, 1_000)).toBe("cold");
      const { fresh: _, ...talk } = aDo("e1", "g5");
      expect(await admit({ ...talk, job: "explore", size: sizeFor("explore", "afk") }, undefined, 1_000)).toBe("cold");
    });

    it("says no figure for a cell that hasn't reported", () => {
      lander.set("L1", "g6");
      expect(sessions.waitsForRoomIn("g6")).toBe(0);
      expect(sessions.aheadOfNew("g6")).toBeNull();
    });
  });

  describe("paced by the landings that land while landings of their repo wait (AFK-8178, AFK-9291)", () => {
    const lander = new Map<string, string>();
    beforeEach(() => sessions.landingWaitsFrom(() => lander));
    afterEach(() => {
      lander.clear();
      sessions.landingWaitsFrom(() => new Map());
    });
    /** Landings L<from>..L<to> wait at the lander for room in `cell`. */
    const queue = (cell: string, from: number, to: number) => {
      for (let i = from; i <= to; i++) lander.set(`L${i}`, cell);
    };
    /** Landing L<i> of `cell` lands, as the lander says, its repo's landings being every L still waiting. */
    const ends = (cell: string, i: number) => {
      lander.delete(`L${i}`);
      sessions.landingLanded(cell, new Set(lander.keys()));
    };

    it("owes nothing for a landing of another repo that lands while only this repo's landings wait: 22 Nov's afk-deploy landings", () => {
      reportSessions("h7", { ...placed, sandboxes: [] });
      queue("h7", 1, 3);
      // D1, of afk-deploy, lands: none of afk-deploy's landings waits in the cell.
      sessions.landingLanded("h7", new Set(["D1"]));
      expect(sessions.pacedIn("h7")).toBe(0);
      // One of afk's lands: afk's L2 and L3 still wait, so one is owed.
      lander.delete("L1");
      sessions.landingLanded("h7", new Set(["L2", "L3"]));
      expect(sessions.pacedIn("h7")).toBe(1);
    });

    it("counts a landing of the repo whose own pods wait for room, not only one the lander holds", () => {
      reportSessions("h8", { ...placed, sandboxes: [] });
      sessions.checkWaitsForRoom("h8", "L9:suite", true, "L9");
      sessions.landingLanded("h8", new Set(["D1"]));
      expect(sessions.pacedIn("h8")).toBe(0);
      sessions.landingLanded("h8", new Set(["L9"]));
      expect(sessions.pacedIn("h8")).toBe(1);
      sessions.checkWaitsForRoom("h8", "L9:suite", false);
      expect(sessions.pacedIn("h8")).toBe(0);
    });

    it("hands one new Do over for each landing that ends, and holds the next until another does: 18 Nov's nine queued", async () => {
      reportSessions("h1", { ...placed, sandboxes: [running("d1")] });
      queue("h1", 1, 9);
      let handed = 0;
      const n1 = admit(aDo("n1", "h1"), undefined, 5_000).then((how) => (handed++, how));
      await tick();
      expect(handed).toBe(0);
      ends("h1", 1);
      expect(await n1).toBe("cold");
      // The one it owed is spent: the next new Do waits for the next landing to end.
      expect(sessions.pacedIn("h1")).toBe(0);
      const n2 = admit(aDo("n2", "h1"), undefined, 5_000).then((how) => (handed++, how));
      await tick();
      expect(handed).toBe(1);
      ends("h1", 2);
      expect(await n2).toBe("cold");
      expect(handed).toBe(2);
    });

    it("owes one new Do however many landings land before one takes it, and banks none for Dos not yet there (AFK-8991)", async () => {
      reportSessions("h2", { ...placed, sandboxes: [] });
      queue("h2", 1, 9);
      ends("h2", 1);
      expect(sessions.pacedIn("h2")).toBe(1);
      for (const i of [2, 3, 4]) ends("h2", i);
      expect(sessions.pacedIn("h2")).toBe(sessions.PACED_MOST);
      expect(sessions.PACED_MOST).toBe(1);
      expect(await admit(aDo("n1", "h2"), undefined, 1_000)).toBe("cold");
      reportSessions("h2", { ...placed, sandboxes: [running("n1")] });
      // Four landed with no Do ready, one owed and spent: the second waits for the next landing.
      await expect(admit(aDo("n2", "h2"), undefined, 50)).rejects.toThrow(/no room came free/);
    });

    it("owes nothing for a landing that ends while something else holds new Dos, nor once no landing waits", async () => {
      // A conversation Pending for room, and a check of no landing's: a landing ending frees room for them, not a new Do.
      reportSessions("h3", { ...placed, sandboxes: [waits("x1", "explore")] });
      lander.set("L1", "h3");
      lander.set("L2", "h3");
      sessions.checkWaitsForRoom("h3", "s:1", true);
      ends("h3", 1);
      expect(sessions.pacedIn("h3")).toBe(0);
      sessions.checkWaitsForRoom("h3", "s:1", false);
      reportSessions("h3", { ...placed, sandboxes: [] });
      await expect(admit(aDo("n1", "h3"), undefined, 50)).rejects.toThrow(/no room came free/);
      // The last landing ends: none waits, so nothing holds and nothing is owed.
      ends("h3", 2);
      expect(sessions.pacedIn("h3")).toBe(0);
      expect(await admit(aDo("n1", "h3"), undefined, 1_000)).toBe("cold");
    });

    it("forgets what it owed once no landing waits, so a queue that forms again holds new Dos from the start", async () => {
      reportSessions("h4", { ...placed, sandboxes: [] });
      queue("h4", 1, 3);
      ends("h4", 1);
      ends("h4", 2);
      expect(sessions.pacedIn("h4")).toBe(1);
      ends("h4", 3);
      expect(sessions.pacedIn("h4")).toBe(0);
      queue("h4", 4, 5);
      await expect(admit(aDo("n1", "h4"), undefined, 50)).rejects.toThrow(/no room came free/);
    });

    it("forgets what it owed once the last landing stops waiting without ending, its pods placed", async () => {
      reportSessions("h6", { ...placed, sandboxes: [] });
      queue("h6", 1, 3);
      ends("h6", 1);
      ends("h6", 2);
      expect(sessions.pacedIn("h6")).toBe(1);
      // L3's pods are placed: the lander no longer says it waits, and it hasn't ended.
      lander.delete("L3");
      sessions.landingsMoved();
      expect(sessions.pacedIn("h6")).toBe(0);
      queue("h6", 4, 5);
      await expect(admit(aDo("n1", "h6"), undefined, 50)).rejects.toThrow(/no room came free/);
    });

    it("starts a Do coming back, an incident's Do and a conversation without spending what it owes", async () => {
      reportSessions("h5", { ...placed, sandboxes: [] });
      queue("h5", 1, 3);
      ends("h5", 1);
      expect(await admit(aDo("b1", "h5", true), undefined, 1_000)).toBe("cold");
      expect(await admit({ ...aDo("p1", "h5", true), incident: true }, undefined, 1_000)).toBe("cold");
      const { fresh: _, ...talk } = aDo("e1", "h5");
      expect(await admit({ ...talk, job: "explore", size: sizeFor("explore", "afk") }, undefined, 1_000)).toBe("cold");
      expect(sessions.pacedIn("h5")).toBe(1);
    });
  });
});

describe("a Kubernetes-placed cell whose Dos' pool has no node yet (AFK-13020)", () => {
  const doBytes = SESSION_SIZES.do.memoryBytes;
  // After a quiet night: the Dos' pool at none of its three nodes, each giving a Do 2.5 Dos' room, the steady pool up.
  const pools = (nodes: string[], mostNodes = 3) => ({ burst: { nodeBytes: 2.5 * doBytes, mostNodes, nodes }, steady: { nodeBytes: 12 * GiB, mostNodes: 1, nodes: ["s1"] } });
  const cell = (sandboxes: CellSessionReport["sandboxes"], nodes: string[] = [], mostNodes = 3) => ({ budget: { ...budget, reserveBytes: 0, pools: pools(nodes, mostNodes) }, server: "", sandboxes });
  /** A new Do's pod Pending with every node turned away for another pool's taint, as its cell's agent reports it (AFK-7391). */
  const nowhere = (session: string, job = "do") => ({ session, job, mode: "Running" as const, memoryBytes: doBytes, pool: "burst" as const, node: null, waiting: "room" as const, nowhere: true as const });
  const aDo = (id: string, cellId: string): Placement => ({
    sessionId: id,
    cellId,
    cellName: "Local cell",
    clientId: "client",
    clientSlug: "client",
    productId: "p",
    productSlug: "afk",
    job: "do",
    size: sizeFor("do", "afk"),
    warm: null,
    fresh: true,
  });

  afterEach(() => {
    for (const id of ["d1", "d2", "d3", "n1"]) released(id);
  });

  it("counts a Do's pod read nowhere as one waiting for the node its pool makes, full at a node's worth", async () => {
    // Two Dos ask 2 of a node's 2.5: room for a third, and neither says no node is coming.
    reportSessions("z1", cell([nowhere("d1"), nowhere("d2")]));
    expect(sessions.cellQueue("z1")).toEqual({ running: 0, waiting: 2, dos: 2, full: false });
    expect(sessions.dosAheadIn("z1")).toBe(2);
    expect(await admit(aDo("n1", "z1"), undefined, 1_000)).toBe("cold");
    released("n1");
    // A third fills the node: the next new Do waits in afk, saying so.
    reportSessions("z1", cell([nowhere("d1"), nowhere("d2"), nowhere("d3")]));
    expect(sessions.cellQueue("z1")).toMatchObject({ dos: 3, full: true });
    const lines: string[] = [];
    await expect(admit(aDo("n1", "z1"), (l) => void lines.push(l), 50)).rejects.toThrow(/no room came free/);
    expect(lines).toEqual(["waiting for room in Local cell, 3 ahead"]);
    // None of them waits for room a new Do waits behind.
    expect(sessions.waitsForRoomIn("z1")).toBe(0);
  });

  it("keeps a pod read nowhere out of the queue where the Dos' pool has a node, can add none, or isn't reported (AFK-7391)", () => {
    reportSessions("z2", cell([nowhere("d1"), nowhere("d2"), nowhere("d3")], ["b1"]));
    expect(sessions.cellQueue("z2")).toEqual({ running: 0, waiting: 3, dos: 0, full: false });
    reportSessions("z2", cell([nowhere("d1")], [], 0));
    expect(sessions.cellQueue("z2")).toMatchObject({ waiting: 1, dos: 0, full: false });
    reportSessions("z2", { budget: { ...budget, reserveBytes: 0 }, server: "", sandboxes: [nowhere("d1")] });
    expect(sessions.cellQueue("z2")).toMatchObject({ waiting: 1, dos: 0, full: false });
    // A conversation's pod on the steady pool waits for no node the Dos' pool makes.
    reportSessions("z2", cell([{ ...nowhere("e1", "explore"), pool: "steady" }]));
    expect(sessions.aheadOfNew("z2")).toBe(0);
  });

  it("tells the cell's start watch and the booting session the Do waits for a node, so an overdue one doesn't stop a busy cell", () => {
    const now = Date.now();
    const told: (string | null)[] = [];
    sessions.onPodWaits("d1", "z3", (waiting) => void told.push(waiting));
    resetStartWatchForTests(now - 60 * 60_000);
    // A busy cell: two conversations reached their first turns while a Do waited 11 minutes for the first node.
    startAsked("z3", "Local cell", "d1", now - 11 * 60_000, "do");
    startFirstTurn("z3", now - 5 * 60_000);
    startFirstTurn("z3", now - 4 * 60_000);
    reportSessions("z3", cell([nowhere("d1")]));
    watchCellStarts([{ id: "z3", name: "Local cell", pause: null }], now);
    expect(told).toEqual(["node"]);
    expect(cellStartReading("z3", now).failing).toBe(false);
    // The same pod where the pool has a node no node there could take: the watch calls the cell stopped (AFK-7447).
    reportSessions("z3", cell([nowhere("d1")], ["b1"]));
    watchCellStarts([{ id: "z3", name: "Local cell", pause: null }], now);
    expect(told).toEqual(["node", "room"]);
    expect(cellStartReading("z3", now).failing).toBe(true);
    sessionState.state.nodeWaits.delete("d1");
    resetStartWatchForTests();
  });
});
