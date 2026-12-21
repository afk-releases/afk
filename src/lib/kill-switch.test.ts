// The kill switch (AFK-1062): one act that stops the line, recorded with
// who, when and why; every start, revive, landing and delivery a session
// asks for refused while it holds; the gateway's orders saying so; and a
// drill that runs only on a quiet installation and keeps its timings.

import { format } from "date-fns/format";
import { formatDistanceStrict } from "date-fns/formatDistanceStrict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listDecisions } from "./store/bound/audit";
import { latestKillSwitchAct, listKillSwitchActs, recordKillSwitchAct } from "./store/bound/kill-switch";
import { createProduct, getTodo, retellRests, setTodoOnActivity, setTodoRest } from "./store/bound/products";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { addCell, forgetCell, getCell } from "./store/bound/cells";
import { hello, poll } from "./cells/coordinator";
import { SERVED_CHART } from "./cells/release";
import { requestNote, withRequestNote, type RequestNote } from "./request-note";
import { calledByCommand, viaCommand } from "./call-via";
import type { CellOrders, CellReport, CellSessionReport, GatewayOrders } from "./cells/types";
import type { Actor } from "./domain/jobs";
import type { KillSwitchAct } from "./domain/delivery-chains";
import {
  carryOut,
  cellActs,
  drillKillSwitch,
  engageKillSwitch,
  killSwitchEngaged,
  killSwitchRefusal,
  killSwitchView,
  KillSwitchConflict,
  recordKillSwitch,
  releaseKillSwitch,
  RELEASED_REST_LINE,
  restLine,
  type KillSwitchActs,
  type LiveOne,
} from "./kill-switch";
import { KillSwitchRefused } from "./kill-switch-refused";
import { killSwitchOrders } from "./gateway/orders";
import { forgetGatewayApplied, gatewayRecord, ordersDigest, ordersReported, ordersSent } from "./cells/gateway-applied";
import { gatewayReach, notReachedLine, quietWhy, type QuietCell } from "./kill-switch-reach";
import { GATEWAY_TOKEN_TTL_S } from "./gateway/token";

const ada: Actor = { id: "person-ada", name: "Ada Okafor" };

/** A line with `live` sessions in it, and cells that hear their orders after `reachMs`. */
function fakeLine(live: LiveOne[], opts: { cells?: string[]; reachMs?: number } = {}) {
  const stopped: { one: LiveOne; line: string }[] = [];
  let left = [...live];
  let cutAt = 0;
  const acts: KillSwitchActs = {
    live: async () => left,
    stop: async (one, line) => {
      stopped.push({ one, line });
      left = left.filter((l) => l.id !== one.id);
    },
    cutGateway: async (now) => {
      cutAt = now;
      return { cells: opts.cells ?? [], revoked: live.length };
    },
    cellsNotReached: () => ({ notReached: Date.now() - cutAt >= (opts.reachMs ?? 0) ? [] : (opts.cells ?? []).map((id) => ({ id, why: null })), byApplied: [] }),
    wakeCells: () => {},
    sandboxesRunning: () => 0,
    onReport: () => () => {},
    stopResearch: async () => 0,
  };
  return { acts, stopped };
}

/**
 * AFK-11176's cases wake a cell the gateway step gave up on: they set a limit
 * of nothing, so the step gives up at its first look rather than after a wait,
 * and a wake interval of 10 ms against production's 5 s, and poll their waits
 * at a few milliseconds rather than vitest's 50 (AFK-11802).
 */
const GIVE_UP_MS = 0;
const WAKE_MS = 10;
const quickly = { interval: 5 };
/**
 * How long a case looks for no wake once it should stop: twice what the
 * wakes it waited on took while they ran, and ten intervals at the least, so
 * code that kept waking shows at least two in it (rule 2.2).
 */
const noWakeFor = (wakesTookMs: number) => Math.max(2 * wakesTookMs, 10 * WAKE_MS);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(async () => {
  if (await killSwitchEngaged()) await releaseKillSwitch({ person: ada, why: "test over" });
});

describe("never used", () => {
  // First in the file, while its store has no act yet.
  it("costs the line nothing: released, refusing nothing, and nothing in the gateway's orders", async () => {
    expect(await latestKillSwitchAct()).toBeNull();
    expect(await killSwitchRefusal("A landing")).toBeNull();
    expect(await killSwitchOrders()).toEqual({});
  });
});

describe("engaging and releasing", () => {
  it("records who, when and why, carries out each step in time, and refuses while it holds", async () => {
    const { acts, stopped } = fakeLine([
      { id: "s-do", restsOn: "todo-1" },
      { id: "s-explore", restsOn: null },
    ], { cells: ["cell-a"] });
    expect(await killSwitchRefusal("A landing")).toBeNull();
    const a = await engageKillSwitch({ person: ada, why: "a leaked key", acts });
    expect(a.act).toBe("engage");
    expect(a.personName).toBe("Ada Okafor");
    expect(a.steps.map((s) => s.step)).toEqual(["gateway", "sessions", "landings"]);
    expect(a.steps.every((s) => s.held && s.ms < 60_000)).toBe(true);
    expect(a.steps[1].note).toBe("2 sessions stopped, 1 Do rested on its todo");
    expect(stopped.map((s) => s.one.id)).toEqual(["s-do", "s-explore"]);
    expect(stopped[0].line).toBe(restLine(a));
    // Its timings are on its row, for the card and the command.
    expect((await latestKillSwitchAct())!.steps).toHaveLength(3);
    expect(await killSwitchRefusal("A landing")).toMatch(/^A landing is refused while the kill switch is engaged \(Ada Okafor: a leaked key\)\. An Admin/);
    await expect(engageKillSwitch({ person: ada, why: "again", acts })).rejects.toBeInstanceOf(KillSwitchConflict);

    await releaseKillSwitch({ person: ada, why: "key rotated" });
    expect(await killSwitchEngaged()).toBeNull();
    expect(await killSwitchRefusal("A landing")).toBeNull();
    await expect(releaseKillSwitch({ person: ada, why: "again" })).rejects.toBeInstanceOf(KillSwitchConflict);
    const audit = (await listDecisions({ kind: "kill_switch" })).map((d) => d.what);
    expect(audit).toEqual(expect.arrayContaining(["engaged the kill switch: a leaked key", "released the kill switch: key rotated"]));
  });

  it("needs a why", async () => {
    await expect(engageKillSwitch({ person: ada, why: "  ", acts: fakeLine([]).acts })).rejects.toThrow(/say why/);
    expect(await killSwitchEngaged()).toBeNull();
  });

  it("says when a cell's gateway wasn't reached within the stated time", async () => {
    const { acts } = fakeLine([], { cells: ["cell-slow"], reachMs: 10_000 });
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "slow cell" }))!;
    const steps = await carryOut(a, acts, 300);
    expect(steps[0]).toMatchObject({ step: "gateway", held: false });
    expect(steps[0].note).toMatch(/not reached: cell-slow/);
  });

  it("keeps waking a cell it gave up on while the switch stays engaged, and stops at its release (AFK-11176)", async () => {
    const woken: string[][] = [];
    const acts: KillSwitchActs = { ...fakeLine([], { cells: ["cell-slow"], reachMs: 60_000 }).acts, wakeCells: (ids) => void woken.push(ids) };
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "slow cell" }))!;
    await carryOut(a, acts, GIVE_UP_MS, WAKE_MS);
    const atLimit = woken.length;
    const from = Date.now();
    await vi.waitFor(() => expect(woken.length).toBeGreaterThanOrEqual(atLimit + 2), quickly);
    const twoWakesMs = Date.now() - from;
    expect(woken.at(-1)).toEqual(["cell-slow"]);
    await releaseKillSwitch({ person: ada, why: "test over" });
    const atRelease = woken.length;
    await sleep(noWakeFor(twoWakesMs));
    // One wake runs at a time, and one that read the switch engaged before the
    // release can still land after it; none starts after it.
    expect(woken.length - atRelease).toBeLessThanOrEqual(1);
  });

  it("wakes a cell it gave up on outside the call and the request that engaged the switch (Verification standard 2.44)", async () => {
    const seen: { command: boolean; note: boolean }[] = [];
    let pastLimit = false;
    const acts: KillSwitchActs = {
      ...fakeLine([], { cells: ["cell-slow"], reachMs: 60_000 }).acts,
      wakeCells: () => void (pastLimit && seen.push({ command: calledByCommand(), note: requestNote() !== undefined })),
    };
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "slow cell" }))!;
    await withRequestNote({ statements: 0, bytes: null }, () => viaCommand(() => carryOut(a, acts, GIVE_UP_MS, WAKE_MS)));
    pastLimit = true;
    await vi.waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(2), quickly);
    expect(seen.every((s) => !s.command && !s.note)).toBe(true);
  });

  it("never times a step from before now, where the store's clock runs ahead", async () => {
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "clock ahead" }))!;
    const steps = await carryOut({ ...a, at: new Date(Date.now() + 5_000).toISOString() }, fakeLine([]).acts);
    expect(steps.every((s) => s.ms >= 0 && s.ms < 5_000)).toBe(true);
  });

  it("takes a command's operator by name, with no person", async () => {
    const a = await recordKillSwitch({ act: "engage", person: null, personName: "ops on call", why: "board down" });
    expect(a.person).toBeNull();
    expect(a.personName).toBe("ops on call");
    const [d] = await listDecisions({ kind: "kill_switch" });
    expect(d).toMatchObject({ personName: "ops on call", asRole: "Operator", what: "engaged the kill switch: board down" });
  });
});

/** Which of these cells the stop at `since` hasn't reached, as the step reads them from this process's record. */
const reached = (ids: string[], since: number) => gatewayReach(ids.map((id) => ({ id, record: gatewayRecord(id) })), since);
const notStoppedSince = (ids: string[], since: number) => reached(ids, since).notReached.map(notReachedLine);

/**
 * Cells whose agents report what their gateways applied (AFK-1710): each
 * cut sends stopped orders, and each cell's agent answers after `ms` with
 * the digest it applied, or with the error its apply failed on.
 */
function reportingLine(cells: Record<string, { ms: number; error?: string } | null>, live: LiveOne[] = []) {
  const base = fakeLine(live).acts;
  const reports: Record<string, number> = {};
  const acts: KillSwitchActs = {
    ...base,
    cutGateway: async (now) => {
      for (const [id, agent] of Object.entries(cells)) {
        const before: GatewayOrders = { publicKey: "k", revoked: {}, base: [], clients: [], credentials: [] };
        const stopped: GatewayOrders = { ...before, stopped: true, revokedBefore: Math.floor(now / 1000) };
        // What it applied before the engagement, then the stop, built now.
        ordersSent(id, before, now - 60_000);
        ordersReported(id, { applied: ordersDigest(before) }, now - 50_000);
        ordersSent(id, stopped);
        if (!agent) continue;
        setTimeout(() => {
          reports[id] = Date.now();
          ordersReported(id, agent.error ? { applied: ordersDigest(before), error: agent.error } : { applied: ordersDigest(stopped) });
        }, agent.ms);
      }
      return { cells: Object.keys(cells), revoked: 0 };
    },
    cellsNotReached: (since) => reached(Object.keys(cells), since),
  };
  return { acts, reports };
}

describe("the gateway step counts what each cell applied (AFK-1710)", () => {
  afterEach(() => forgetGatewayApplied());

  it("isn't held where a cell's agent reports a failed apply, and names that cell with its error", async () => {
    const { acts } = reportingLine({ "cell-ok": { ms: 50 }, "cell-frozen": { ms: 50, error: "ConfigMap afk-gateway is invalid: 1203012 bytes" } });
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "a frozen gateway" }))!;
    const steps = await carryOut(a, acts, 400);
    expect(steps[0]).toMatchObject({ step: "gateway", held: false });
    expect(steps[0].note).toBe(
      "2 cells sent orders to refuse every request; read by what its agent applied on cell-ok, cell-frozen; not reached: cell-frozen (ConfigMap afk-gateway is invalid: 1203012 bytes)",
    );
  });

  it("is held once every cell reports the stop applied, timed to those reports", async () => {
    const { acts, reports } = reportingLine({ "cell-a": { ms: 120 }, "cell-b": { ms: 250 } });
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "both apply" }))!;
    const since = Math.min(Date.parse(a.at), Date.now());
    const steps = await carryOut(a, acts, 5_000);
    expect(steps[0]).toMatchObject({ step: "gateway", held: true });
    // An agent that says nothing of its replicas is read by what it applied, as before AFK-3229.
    expect(steps[0].note).toBe("2 cells sent orders to refuse every request; read by what its agent applied on cell-a, cell-b");
    // Held at the later report, within a poll of the step's wait.
    const last = Math.max(reports["cell-a"], reports["cell-b"]) - since;
    expect(steps[0].ms).toBeGreaterThanOrEqual(last);
    expect(steps[0].ms).toBeLessThan(last + 500);
  });

  it("never counts sent orders as applied: orders built before the engagement, or an agent that reports nothing", async () => {
    const before: GatewayOrders = { publicKey: "k", revoked: {}, base: [], clients: [], credentials: [], stopped: true };
    ordersSent("cell-old", before, 1_000);
    ordersReported("cell-old", { applied: ordersDigest(before) });
    ordersSent("cell-silent", { ...before, revokedBefore: 3 }, 3_000);
    ordersReported("cell-silent", {});
    expect(notStoppedSince(["cell-old", "cell-silent", "cell-never"], 2_000)).toEqual(["cell-old", "cell-silent (its agent reports no applied orders)", "cell-never (its agent reports no applied orders)"]);
  });

  it("stops sessions within their step's time while a cell never confirms", async () => {
    const { acts } = reportingLine({ "cell-gone": null }, [{ id: "s-do", restsOn: "todo-1" }]);
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "a cell that never answers" }))!;
    const steps = await carryOut(a, acts, 600);
    expect(steps.map((s) => [s.step, s.held])).toEqual([
      ["gateway", false],
      ["sessions", true],
      ["landings", true],
    ]);
    // Sessions stopped at once, not after the gateway's wait ran out.
    expect(steps[1].ms).toBeLessThan(300);
    expect(steps[0].ms).toBeGreaterThanOrEqual(600);
  });
});

describe("the gateway step reads what every replica serves (AFK-3229)", () => {
  afterEach(() => forgetGatewayApplied());

  const before: GatewayOrders = { publicKey: "k", revoked: {}, base: [], clients: [], credentials: [] };
  const stoppedAt = (now: number): GatewayOrders => ({ ...before, stopped: true, revokedBefore: Math.floor(now / 1000) });
  const served = (o: GatewayOrders) => ({ digest: ordersDigest(o), pending: [] });

  it("waits while a replica serves the orders from before the stop, and is held once every replica serves the stop", async () => {
    let loadedAt = 0;
    const acts: KillSwitchActs = {
      ...fakeLine([]).acts,
      cutGateway: async (now) => {
        ordersSent("c", before, now - 60_000);
        ordersReported("c", { applied: ordersDigest(before), served: served(before) }, now - 50_000);
        const stopped = stoppedAt(now);
        ordersSent("c", stopped, now);
        // The agent writes the stop at once; one replica loads it 200 ms later.
        setTimeout(() => ordersReported("c", { applied: ordersDigest(stopped), served: served(before) }), 20);
        setTimeout(() => {
          loadedAt = Date.now();
          ordersReported("c", { applied: ordersDigest(stopped), served: served(stopped) });
        }, 200);
        return { cells: ["c"], revoked: 0 };
      },
      cellsNotReached: (since) => reached(["c"], since),
    };
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "replicas apart" }))!;
    const since = Math.min(Date.parse(a.at), Date.now());
    let mid: string[] = [];
    setTimeout(() => (mid = notStoppedSince(["c"], since)), 120);
    const steps = await carryOut(a, acts, 5_000);
    // Written but not yet loaded by every replica: not reached.
    expect(mid).toEqual(["c (a replica serves orders from before the stop)"]);
    expect(steps[0]).toMatchObject({ step: "gateway", held: true });
    expect(steps[0].ms).toBeGreaterThanOrEqual(loadedAt - since);
    expect(steps[0].note).toBe("1 cell sent orders to refuse every request; read by what every replica serves");
  });

  it("isn't held where its agent can't say what every replica serves, and says so", async () => {
    const acts: KillSwitchActs = {
      ...fakeLine([]).acts,
      cutGateway: async (now) => {
        const stopped = stoppedAt(now);
        ordersSent("c", stopped, now);
        ordersReported("c", { applied: ordersDigest(stopped), served: null });
        return { cells: ["c"], revoked: 0 };
      },
      cellsNotReached: (since) => reached(["c"], since),
    };
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "no replica answers" }))!;
    const steps = await carryOut(a, acts, 300);
    expect(steps[0]).toMatchObject({ step: "gateway", held: false });
    expect(steps[0].note).toMatch(/; read by what every replica serves; not reached: c \(its agent can't say what every replica serves\)$/);
  });

  it("counts a cell reached whose first stopped orders were built by a poll begun before the stop, once a poll since sends the same", () => {
    const since = 10_000;
    const stopped = stoppedAt(since);
    // A poll in flight at the engagement builds the stop, stamped 2 s before it.
    ordersSent("c", stopped, since - 2_000);
    ordersReported("c", { applied: ordersDigest(stopped), served: served(stopped) }, since + 500);
    expect(notStoppedSince(["c"], since)).toEqual(["c (a replica serves orders from before the stop)"]);
    // Every poll since builds the same orders, which keep their first stamp.
    for (const at of [since + 1_000, since + 15_000, since + 30_000]) ordersSent("c", stopped, at);
    ordersReported("c", { applied: ordersDigest(stopped), served: served(stopped) }, since + 31_000);
    expect(notStoppedSince(["c"], since)).toEqual([]);
    // And so read by what its agent applied, where it says nothing of its replicas.
    ordersReported("c", { applied: ordersDigest(stopped) }, since + 32_000);
    expect(reached(["c"], since)).toEqual({ notReached: [], byApplied: ["c"] });
  });

  it("wakes each cell it still waits on every interval, and stops once it is reached", async () => {
    const woken: { at: number; ids: string[] }[] = [];
    let stoppedOrders: GatewayOrders = before;
    const acts: KillSwitchActs = {
      ...fakeLine([]).acts,
      cutGateway: async (now) => {
        stoppedOrders = stoppedAt(now);
        ordersSent("c", before, now - 60_000);
        ordersReported("c", { applied: ordersDigest(before), served: served(before) }, now - 50_000);
        ordersSent("c", stoppedOrders, now);
        ordersSent("d", stoppedOrders, now);
        ordersReported("d", { applied: ordersDigest(stoppedOrders), served: served(stoppedOrders) });
        return { cells: ["c", "d"], revoked: 0 };
      },
      cellsNotReached: (since) => reached(["c", "d"], since),
      // Its agent reports what every replica serves only when it polls: at its third wake.
      // This clock is read after the one carryOut stamps a wake with, so a loaded
      // runner can read the first wake late (AFK-5240).
      wakeCells: (ids) => {
        woken.push({ at: Date.now(), ids });
        if (woken.length === 3) ordersReported("c", { applied: ordersDigest(stoppedOrders), served: served(stoppedOrders) });
      },
    };
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "a quiet cell" }))!;
    // Woken every 250 ms against the 100 ms poll, so a wake on every poll shows.
    const steps = await carryOut(a, acts, 5_000, 250);
    expect(steps[0]).toMatchObject({ step: "gateway", held: true });
    expect(woken.map((w) => w.ids)).toEqual([["c"], ["c"], ["c"]]);
    expect(woken[1].at - woken[0].at).toBeGreaterThanOrEqual(250);
    await new Promise((r) => setTimeout(r, 600));
    expect(woken).toHaveLength(3);
  });
});

describe("a gateway cell whose agent is quiet (AFK-2339)", () => {
  const cells: string[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    forgetGatewayApplied();
    for (const id of cells.splice(0)) await forgetCell(id);
  });

  const said = (name: string, over: Partial<CellReport> = {}): CellReport => ({
    name,
    provider: null,
    cluster: null,
    poolType: null,
    sessionBudget: 2,
    chartVersion: "0.2.160",
    agentVersion: "test",
    architectures: ["arm64"],
    environments: null,
    gatewayConfig: { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: "2026-11-21T00:00:00.000Z" },
    ...over,
  });
  /** A cell joined to this hub, whose agent said at its hello that it runs a gateway. */
  const gatewayCell = async (name: string, over: Partial<CellReport> = {}) => {
    const id = `quiet-${cells.length}-${Date.now().toString(36)}`;
    cells.push(id);
    await addCell(id, name);
    await hello(id, said(name, over));
    return id;
  };
  const sessions = (running: number, gateway: Record<string, unknown> = {}): CellSessionReport => ({
    budget: { memoryBytes: 1, reserveBytes: 0 },
    server: "",
    sandboxes: Array.from({ length: running }, (_, i) => ({ session: `quiet-s${i}`, job: "do", mode: "Running" as const, memoryBytes: 1 })),
    gateway: { host: "afk-gateway.cell.svc.cluster.local", ...gateway },
  });
  /** Its agent's poll, as the hub's clock read it `agoMs` before now. */
  const pollAgo = async (id: string, agoMs: number, report: CellSessionReport) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now - agoMs);
    try {
      return (await poll(id, 0, report)) as CellOrders;
    } finally {
      clock.mockRestore();
    }
  };
  const lastSeen = async (id: string, a: KillSwitchAct) =>
    `its agent last seen ${formatDistanceStrict(Date.parse((await getCell(id))!.lastSeenAt!), Date.parse(a.at))} before the switch was engaged`;
  const line = async (): Promise<KillSwitchActs> => ({ ...fakeLine([]).acts, ...(await cellActs()) });
  /**
   * The line's acts for a cell, recording each read of which cells the stop
   * hasn't reached, by the report polled last before it, and whether a wake
   * made it: a wake reads it and then wakes them, while a look at a report
   * reads it alone. `pollLookedAt` is the cell's agent's poll, then the look
   * at its report, which reads it not reached.
   */
  const lookedAt = async (id: string) => {
    const woken: string[][] = [];
    const reads: { afterPoll: number; wake: boolean; notReached: number }[] = [];
    let polled = 0;
    const real = await line();
    const acts: KillSwitchActs = {
      ...real,
      cellsNotReached: (since) => {
        const r = real.cellsNotReached(since);
        reads.push({ afterPoll: polled, wake: false, notReached: r.notReached.length });
        return r;
      },
      wakeCells: (ids) => {
        const last = reads.at(-1);
        if (last) last.wake = true;
        woken.push(ids);
        real.wakeCells(ids);
      },
    };
    const pollLookedAt = async (report: CellSessionReport) => {
      const n = ++polled;
      const orders = (await poll(id, 0, report)) as CellOrders;
      await vi.waitFor(() => expect(reads.some((r) => r.afterPoll === n && !r.wake)).toBe(true), quickly);
      expect(reads.filter((r) => r.afterPoll === n && !r.wake).every((r) => r.notReached === 1)).toBe(true);
      return orders;
    };
    return { acts, woken, pollLookedAt };
  };
  /** A note without its tokens revoked, which counts every Sandbox any cell in this file reported. */
  const unrevoked = (note: string) => note.replace(/, \d+ (session's token|sessions' tokens) revoked/, "");

  it("isn't held while a cell's agent has been quiet over a minute, and names it with when it was last seen", async () => {
    const id = await gatewayCell("Quiet cell");
    // Its agent polled a minute and a half ago, running two Sandboxes, and has said nothing since.
    const sent = (await pollAgo(id, 90_000, sessions(2))).gateway!;
    await pollAgo(id, 89_000, sessions(2, { applied: ordersDigest(sent) }));
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "a quiet cell" }))!;
    const steps = await carryOut(a, await line(), 300);
    expect(steps[0]).toMatchObject({ step: "gateway", held: false });
    // Sent no orders, as it holds no poll, and read by nothing until it reports the stop.
    expect(unrevoked(steps[0].note)).toBe(`0 cells sent orders to refuse every request; read by what every replica serves; not reached: ${id} (${await lastSeen(id, a)})`);
    expect(steps[1]).toMatchObject({ step: "sessions", held: false, note: `0 sessions stopped; 2 sessions in ${id} couldn't be confirmed stopped: its agent is quiet` });
    expect(steps[2]).toMatchObject({ step: "landings", held: true });
    expect(steps[2].ms).toBeLessThan(300);
  });

  it("turns each step held at that agent's report once it applies the stop and runs no Sandbox, timed to it", async () => {
    const id = await gatewayCell("Cell back");
    const before = (await pollAgo(id, 90_000, sessions(1))).gateway!;
    await pollAgo(id, 89_000, sessions(1, { applied: ordersDigest(before) }));
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "a cell coming back" }))!;
    const since = Math.min(Date.parse(a.at), Date.now());
    const steps = await carryOut(a, await line(), 200);
    expect(steps.map((s) => s.held)).toEqual([false, false, true]);
    // Its agent comes back: the stop it is sent is applied at its next poll, its Sandbox suspended by the switch's verdict.
    const stop = (await poll(id, 0, sessions(1, { applied: ordersDigest(before) })) as CellOrders).gateway!;
    expect(stop.stopped).toBe(true);
    expect((await latestKillSwitchAct())!.steps[0].held).toBe(false);
    const reportedAt = Date.now();
    await poll(id, 0, { ...sessions(0, { applied: ordersDigest(stop) }), sandboxes: [{ session: "quiet-s0", job: "do", mode: "Suspended", memoryBytes: 1 }] });
    await vi.waitFor(async () => expect((await latestKillSwitchAct())!.steps[1].held).toBe(true));
    const [gw, ss] = (await latestKillSwitchAct())!.steps;
    expect(gw.held).toBe(true);
    expect(unrevoked(gw.note)).toBe(`0 cells sent orders to refuse every request; read by what its agent applied on ${id}`);
    expect(ss).toMatchObject({ held: true, note: "0 sessions stopped" });
    for (const s of [gw, ss]) {
      expect(s.ms).toBeGreaterThanOrEqual(reportedAt - since);
      expect(s.ms).toBeLessThan(Date.now() - since + 1);
    }
    // Its report ages past a minute again, so the cases after this one don't find it polling.
    await pollAgo(id, 120_000, sessions(0));
  });

  it("records when a cell not quiet is reached after the stated time, and keeps the step not held (AFK-11176)", async () => {
    const id = await gatewayCell("Late cell");
    const served = (o: GatewayOrders) => ({ digest: ordersDigest(o), pending: [] });
    // Its agent polls now, so it isn't quiet, serving the orders from before the stop.
    const before = (await poll(id, 0, sessions(0)) as CellOrders).gateway!;
    await poll(id, 0, sessions(0, { applied: ordersDigest(before), served: served(before) }));
    try {
      const { acts, woken, pollLookedAt } = await lookedAt(id);
      const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "a late replica" }))!;
      const since = Math.min(Date.parse(a.at), Date.now());
      await carryOut(a, acts, GIVE_UP_MS, WAKE_MS);
      // Woken past the limit, its agent polls: the stop is written, and one replica still serves the orders from before it.
      const [wokenAtLimit, from] = [woken.length, Date.now()];
      await vi.waitFor(() => expect(woken.length).toBeGreaterThanOrEqual(wokenAtLimit + 2), quickly);
      const twoWakesMs = Date.now() - from;
      expect(woken.at(-1)).toEqual([id]);
      const stop = (await pollLookedAt(sessions(0, { applied: ordersDigest(before), served: served(before) }))).gateway!;
      expect(stop.stopped).toBe(true);
      // Each report is looked at, and read not reached, before the next poll (rule 2.2).
      await pollLookedAt(sessions(0, { applied: ordersDigest(stop), served: served(before) }));
      expect((await latestKillSwitchAct())!.steps[0].reachedMs).toBeUndefined();
      // The later replica loads it.
      const reportedAt = Date.now();
      await poll(id, 0, sessions(0, { applied: ordersDigest(stop), served: served(stop) }));
      await vi.waitFor(async () => expect((await latestKillSwitchAct())!.steps[0].reachedMs).toBeDefined(), quickly);
      const [gw, readAt] = [(await latestKillSwitchAct())!.steps[0], Date.now()];
      const wokenAtReach = woken.length; // Reached, it is woken no more.
      await sleep(noWakeFor(twoWakesMs));
      // Not held, timed at the limit, and reached at the report that served the stop.
      expect({ ...gw, note: unrevoked(gw.note) }).toMatchObject({
        held: false,
        note: `1 cell sent orders to refuse every request; read by what every replica serves; reached at ${(gw.reachedMs! / 1000).toFixed(1)} s, after the ${GIVE_UP_MS / 1000} s limit`,
      });
      expect([gw.ms < reportedAt - since, gw.reachedMs! >= reportedAt - since, gw.reachedMs! <= readAt - since, woken.length === wokenAtReach]).toEqual([true, true, true, true]);
    } finally {
      // Its report ages past a minute, so the cases after this one don't find it polling.
      await pollAgo(id, 120_000, sessions(0));
    }
  });

  it("looks at a cell's report outside the poll request that carried it", async () => {
    const id = await gatewayCell("Cell in a request");
    const seen: (RequestNote | undefined)[] = [];
    let watching = false;
    let report: (cellId: string) => void = () => {};
    const acts: KillSwitchActs = {
      ...(await line()),
      live: async () => {
        if (watching) seen.push(requestNote());
        return [];
      },
      onReport: (fn) => {
        report = fn;
        return () => {};
      },
    };
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "a request's note" }))!;
    await carryOut(a, acts, 200);
    // Its first look, at the watch's start, ends before the report, which is then looked at as it comes.
    await new Promise((r) => setTimeout(r, 200));
    watching = true;
    // As heldPoll calls it, inside the agent's poll request.
    const note: RequestNote = { statements: 0, bytes: null };
    withRequestNote(note, () => report(id));
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen.every((n) => n === undefined)).toBe(true);
    expect(note.statements).toBe(0);
  });

  it("marks a cell's sessions unknown where this hub holds no report from its agent, as after a restart", async () => {
    // Its agent said its gateway's config at a hello, and hasn't polled since this hub started.
    const id = await gatewayCell("Unheard cell");
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "a restarted hub" }))!;
    const steps = await carryOut(a, await line(), 200);
    expect(unrevoked(steps[0].note)).toBe(`0 cells sent orders to refuse every request; read by what every replica serves; not reached: ${id} (${await lastSeen(id, a)})`);
    expect(steps[1]).toMatchObject({ held: false, note: `0 sessions stopped; sessions in ${id} unknown: this hub holds no report from its agent` });
  });

  it("names the refusal of an agent this hub sends nothing, rather than when it was last seen", async () => {
    vi.stubEnv("AFK_CELL_CHART_VERSION", "0.2.160");
    vi.stubEnv("AFK_CELL_CHART_DIGEST", "sha256:named");
    const id = await gatewayCell("Old agent", { chartVersion: "0.2.146" });
    // It polls still, and is answered only with its refusal.
    expect(await poll(id, 0, sessions(0))).toHaveProperty("refused");
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "an old agent" }))!;
    const steps = await carryOut(a, await line(), 200);
    expect(steps[0]).toMatchObject({ held: false });
    expect(steps[0].note.endsWith(`not reached: ${id} (this hub refuses its agent, which runs afk-cell 0.2.146, below the ${SERVED_CHART} it serves)`)).toBe(true);
  });

  it("counts no cell whose agent said it runs no gateway, nor one forgotten", async () => {
    const none = await gatewayCell("No gateway", { gatewayConfig: null });
    const gone = await gatewayCell("Forgotten");
    await forgetCell(gone);
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "nothing quiet" }))!;
    const steps = await carryOut(a, await line(), 200);
    expect(steps[0]).toMatchObject({ held: true, note: "no cell runs a gateway" });
    expect(steps[1]).toMatchObject({ held: true });
    expect([none, gone]).toHaveLength(2);
  });
});

describe("the drill", () => {
  it("is refused while a session is live, and changes nothing", async () => {
    const before = (await listKillSwitchActs()).length;
    await expect(drillKillSwitch({ person: ada, acts: fakeLine([{ id: "s1", restsOn: null }]).acts })).rejects.toThrow(/quiet installation/);
    expect((await listKillSwitchActs()).length).toBe(before);
  });

  it("engages and releases on a quiet line, keeping each step's time", async () => {
    const a = await drillKillSwitch({ person: ada, acts: fakeLine([]).acts });
    expect(a.drill).toBe(true);
    expect(await killSwitchEngaged()).toBeNull();
    const [release, engage] = await listKillSwitchActs(2);
    expect(release).toMatchObject({ act: "release", drill: true });
    expect(engage).toMatchObject({ act: "engage", drill: true, id: a.id });
    expect(engage.steps.map((s) => [s.step, s.held])).toEqual([
      ["gateway", true],
      ["sessions", true],
      ["landings", true],
    ]);
  });
});

describe("what it refuses", () => {
  it("refuses a session's start", async () => {
    const product = await createProduct(`Kill switch ${Math.random()}`);
    await engageKillSwitch({ person: ada, why: "test", acts: fakeLine([]).acts });
    const { sessionStarts } = await import("./session-starts");
    await expect(sessionStarts.startProductSession(product.id, { text: "hello", attachments: [] })).rejects.toBeInstanceOf(KillSwitchRefused);
    await expect(sessionStarts.startTodoSession("no-such-todo")).rejects.toBeInstanceOf(KillSwitchRefused);
  });

  it("refuses a session's delivery, and lets a person's own through to its other gates", async () => {
    const product = await createProduct(`Kill switch ${Math.random()}`);
    await engageKillSwitch({ person: ada, why: "test", acts: fakeLine([]).acts });
    const { evaluateDelivery } = await import("./delivery/deliver");
    await expect(evaluateDelivery(product, "prd", "main", { sessionId: "s1", job: "do", person: null })).rejects.toBeInstanceOf(KillSwitchRefused);
    // Install now's: past the switch, to the target, which this product hasn't.
    await expect(evaluateDelivery(product, "prd", "main", { sessionId: null, job: null, person: ada.name })).rejects.not.toBeInstanceOf(KillSwitchRefused);
  });

  it("holds the ready sweep", async () => {
    await engageKillSwitch({ person: ada, why: "test", acts: fakeLine([]).acts });
    const { sweep } = await import("./ready-sweep");
    expect(await sweep()).toEqual([]);
  });

  it("refuses research", async () => {
    await engageKillSwitch({ person: ada, why: "test", acts: fakeLine([]).acts });
    const { research } = await import("./research/research");
    const r = await research("no-such-session", "what is afk?", { inCell: async () => { throw new Error("never runs"); } });
    expect(r).toMatchObject({ status: "refused" });
    expect((r as { reason: string }).reason).toMatch(/^Research is refused while the kill switch is engaged/);
  });
});

describe("the gateway's orders", () => {
  it("stop everything while engaged, and revoke every earlier token for a token's life after", async () => {
    const a = await engageKillSwitch({ person: ada, why: "test", acts: fakeLine([]).acts });
    const at = Math.floor(Date.parse(a.at) / 1000);
    expect(await killSwitchOrders()).toEqual({ stopped: true, revokedBefore: at });
    const r = await releaseKillSwitch({ person: ada, why: "done" });
    const released = Math.floor(Date.parse(r.at) / 1000);
    expect(await killSwitchOrders()).toEqual({ revokedBefore: released });
    expect(await killSwitchOrders(Date.parse(r.at) + (GATEWAY_TOKEN_TTL_S + 1) * 1000)).toEqual({});
  });
});

describe("its words name no clock time (AFK-8973)", () => {
  const T = Date.parse("2026-11-21T23:05:00.000Z");
  const MIN = 60_000;

  it("names a quiet cell's agent by how long before or after the engagement it was last seen", () => {
    const quiet = (lastSeenAt: string | null): QuietCell => ({ id: "cell-a", lastSeenAt, refused: null });
    expect(quietWhy(quiet(new Date(T - 12 * MIN).toISOString()), T)).toBe("its agent last seen 12 minutes before the switch was engaged");
    expect(quietWhy(quiet(new Date(T + 3 * MIN).toISOString()), T)).toBe("its agent last seen 3 minutes after the switch was engaged");
    expect(quietWhy(quiet(null), T)).toBe("its agent never seen");
  });

  it("lists a Do rested with the words before AFK-8973 among those its release revives", async () => {
    const a = await engageKillSwitch({ person: ada, why: "a leaked key", acts: fakeLine([]).acts });
    expect(restLine(a)).toBe("Stopped by the kill switch (Ada Okafor: a leaked key). It's revived once an Admin releases the switch.");
    const product = await createProduct(`Kill switch ${Math.random()}`);
    const rest = async (title: string, why: string) => {
      const todo = await createTodo(product.id, title, BY_HUMAN);
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      await setTodoRest(BY_PLATFORM, todo.id, { at: "2026-01-01T00:00:00.000Z", why, for: "blocked" });
      return todo;
    };
    const now = await rest("rested now", restLine(a));
    const before = await rest(
      "rested before",
      `Stopped by the kill switch (Ada Okafor at ${format(new Date(a.at), "HH:mm 'on' d MMM")}: a leaked key). It's revived once an Admin releases the switch.`,
    );
    await rest("resting on something else", "the deploy");
    const ids = (await killSwitchView()).rested.map((r) => r.todoId);
    expect(ids).toEqual(expect.arrayContaining([now.id, before.id]));
    expect(ids).toHaveLength(2);
  });
});

/**
 * Its release tells the Dos it rested that it is released (AFK-14619), both
 * lines `killSwitchView` reads, whichever way it is released: here the
 * command's, with the board down, which records the act and nothing more.
 */
describe("its release retells the rests it left (AFK-14619)", () => {
  const AT = "2026-01-01T00:00:00.000Z";
  async function rested(why: string) {
    const product = await createProduct(`Kill switch ${Math.random()}`);
    const todo = await createTodo(product.id, "rested", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoRest(BY_PLATFORM, todo.id, { at: AT, why, for: "blocked" });
    return todo;
  }

  it("says the switch is released on both its lines through the command's release, keeping each rest due", async () => {
    const a = await engageKillSwitch({ person: ada, why: "a leaked key", acts: fakeLine([]).acts });
    const now = await rested(restLine(a));
    const before = await rested(`Stopped by the kill switch (Ada Okafor at ${format(new Date(a.at), "HH:mm 'on' d MMM")}: a leaked key). It's revived once an Admin releases the switch.`);
    const other = await rested("the deploy");
    // While it holds, they say so.
    expect((await getTodo(now.id))!.restWhy).toBe(restLine(a));
    await recordKillSwitch({ act: "release", person: null, personName: "ops on call", why: "key rotated" });
    for (const t of [now, before]) {
      expect(await getTodo(t.id)).toMatchObject({ restWhy: RELEASED_REST_LINE, restAt: AT, restFor: "blocked" });
    }
    expect((await getTodo(other.id))!.restWhy).toBe("the deploy");
  });

  it("leaves a line alone while an engagement stands, as one written after the release would", async () => {
    const a = await engageKillSwitch({ person: ada, why: "engaged again", acts: fakeLine([]).acts });
    const todo = await rested(restLine(a));
    expect(await retellRests(BY_PLATFORM, [restLine(a)], RELEASED_REST_LINE, { released: true })).toEqual([]);
    expect((await getTodo(todo.id))!.restWhy).toBe(restLine(a));
  });
});
