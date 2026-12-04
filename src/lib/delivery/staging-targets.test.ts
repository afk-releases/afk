import { describe, expect, it } from "vitest";
import type { DeliveryOverride, RouteReading } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import type { SoakLine } from "../ops-schedule-types";
import type { TargetsReading } from "../quality-targets";
import { TARGETS } from "../route-judge";
import type { PlaceProbeRow } from "../store/place-readings";
import { soakEvidence, type SoakWorld } from "./soak";
import type { Resoak } from "../store/resoaks";
import type { SoakEvent } from "../store/soak-events";
import { resoakDue, soakFree, soakTargetsCrossed, type StagingTargetsStep, type StagingTargetsWorld } from "./staging-targets";

/**
 * Whether a staging candidate's soak crossed the register's targets, which
 * soaks it again while its `soak:` line allows (AFK-12235) and then frees
 * staging for a newer build (AFK-11798), judged as the soak's own
 * `soak:targets` line judges it. The cases of AFK-11798 run under `again 0`,
 * which keeps its free at the first crossing.
 */

const URL = "https://stg.example.test/api/version";
const H = 3_600_000;
/** Today's case, on 29 Nov 2026: the candidate delivered at 17:47, nine 503s in the 12:00 hour of the next day's node-OS window. */
const DELIVERED = Date.parse("2026-11-28T17:47:00.000Z");
const BLIP = Date.parse("2026-11-29T12:00:00.000Z");
const LINE: SoakLine = { target: "stg-hub", floorMs: 2 * H, rounds: 3, load: 4, restarts: null, again: 0, text: "stg-hub 2h, rounds 3, load 4, again 0" };
/** The line without the clause, which soaks a crossed candidate again once. */
const ONCE: SoakLine = { target: "stg-hub", floorMs: 2 * H, rounds: 3, load: 4, restarts: null, text: "stg-hub 2h, rounds 3, load 4" };

const reading = (hourMs: number, requests: number, errors: number, slowBucket: number | null = null): RouteReading => {
  const histogram = new Array(60).fill(0);
  histogram[slowBucket ?? 0] = requests;
  return { version: "v1", method: "GET", route: URL, hour: new Date(hourMs).toISOString(), warm: false, requests, errors, timed: requests, histogram, noted: 0, counted: 0, statements: 0, statementsMax: 0, bytes: 0, bytesMax: 0 };
};

/** One reading an hour from the candidate's delivery to `untilMs`, 57 probes each, with the blip's nine failures in its hour. */
function hours(untilMs: number, blip = BLIP, errors = 9): RouteReading[] {
  const out: RouteReading[] = [];
  for (let h = Math.floor(DELIVERED / H) * H; h < untilMs; h += H) out.push(reading(h, 57, h === blip ? errors : 0));
  return out;
}

const product = { id: "p1" } as Product;
const step: StagingTargetsStep = {
  chain: { spec: { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [{ gate: "soak" }, { gate: "journeys-replayed" }] }] } },
  staging: { name: "stg-hub" },
  next: "hub",
};
const candidate = { version: "18f91fcf0000", finishedAt: new Date(DELIVERED).toISOString() };

function makeWorld(o: { readings?: RouteReading[] | null; line?: SoakLine | null; overrides?: Pick<DeliveryOverride, "gate">[]; probes?: Pick<PlaceProbeRow, "target" | "failures">[]; signed?: boolean; resoaks?: Resoak[]; events?: SoakEvent[] } = {}): StagingTargetsWorld & SoakWorld {
  const readings = o.readings === undefined ? hours(Date.parse("2026-11-29T15:00:00.000Z")) : o.readings;
  return {
    soakLine: async () => (o.line === undefined ? LINE : o.line),
    qualityTargets: async (): Promise<TargetsReading> => (o.signed === false ? { ok: false, why: "the product has no Quality register" } : { ok: true, targets: TARGETS, line: "targets: Q1 1 s p95; Q2 2 s p95; Q5 0.1%" }),
    placeReadings: async (_p, _t, fromIso, toIso) => readings && readings.filter((r) => Date.parse(r.hour) >= Math.floor(Date.parse(fromIso) / H) * H && Date.parse(r.hour) < Date.parse(toIso)),
    probes: async () => (o.probes ?? []).map((p) => ({ url: URL, status: p.failures ? "503" : "200", ms: 5, at: new Date().toISOString(), failingSince: null, ...p })),
    overrides: async () => (o.overrides ?? []).map((x, i) => ({ id: `o${i}`, productId: "p1", target: "hub", version: candidate.version, reason: "seen", by: null, createdAt: new Date().toISOString(), ...x })),
    rounds: async () => null,
    events: async () => o.events ?? [],
    loadMissing: async () => null,
    restartRefusal: async () => null,
    resoaks: async () => o.resoaks ?? [],
    trainAgentLimit: async () => 2 ** 30,
    eventsOfCommit: async () => [],
  };
}

const at = new Date("2026-11-29T14:32:00.000Z");
const crossedWhy = "stg-hub's soak of 18f91fc crossed the register's targets: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%";

describe("a staging candidate's soak crossing the register's targets (AFK-11798)", () => {
  it("reads today's case crossed, once the blip's hour has ended and the place answers", async () => {
    expect(await soakTargetsCrossed({ product, step, candidate, at }, makeWorld())).toBe(crossedWhy);
  });

  it("judges exactly as the soak's own targets line does, crossed and within", async () => {
    const place = { name: "stg-hub", spec: { place: { installation: "Acme's staging", rung: "staging", group: "acme" } } } as unknown as DeliveryTarget;
    const soakTargets = async (world: SoakWorld) =>
      (await soakEvidence({ product, line: LINE, place, version: candidate.version, since: new Date(DELIVERED), probeUrls: [URL], at }, world)).find((e) => e.key === "soak:targets")!;
    const crossed = makeWorld();
    expect((await soakTargets(crossed)).met).toBe(false);
    expect(await soakTargetsCrossed({ product, step, candidate, at }, crossed)).not.toBeNull();
    // A single failure in 1,200 probes is within Q5's 0.1%: both read it met.
    const within = makeWorld({ readings: hours(at.getTime(), BLIP, 1) });
    expect((await soakTargets(within)).met).toBe(true);
    expect(await soakTargetsCrossed({ product, step, candidate, at }, within)).toBeNull();
  });

  it("holds staging while the newest failure's hour hasn't ended, or a probe of the place fails now", async () => {
    expect(await soakTargetsCrossed({ product, step, candidate, at: new Date(BLIP + 50 * 60_000) }, makeWorld())).toBeNull();
    expect(await soakTargetsCrossed({ product, step, candidate, at: new Date(BLIP + H) }, makeWorld())).toBe(crossedWhy);
    expect(await soakTargetsCrossed({ product, step, candidate, at }, makeWorld({ probes: [{ target: "stg-hub", failures: 2 }] }))).toBeNull();
    // Another place's failing probe holds nothing here.
    expect(await soakTargetsCrossed({ product, step, candidate, at }, makeWorld({ probes: [{ target: "hub", failures: 2 }] }))).toBe(crossedWhy);
  });

  it("holds staging while a Production approver's override of the targets line stands on the next step", async () => {
    expect(await soakTargetsCrossed({ product, step, candidate, at }, makeWorld({ overrides: [{ gate: "soak:targets" }] }))).toBeNull();
    expect(await soakTargetsCrossed({ product, step, candidate, at }, makeWorld({ overrides: [{ gate: "soak:proof" }] }))).toBe(crossedWhy);
  });

  it("frees nothing where no soak:targets line holds the candidate: no soak gate next, no soak: line, nothing signed or no readings", async () => {
    const noGate = { ...step, chain: { spec: { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [{ gate: "journeys-replayed" as const }] }] } } };
    expect(await soakTargetsCrossed({ product, step: noGate, candidate, at }, makeWorld())).toBeNull();
    expect(await soakTargetsCrossed({ product, step, candidate, at }, makeWorld({ line: null }))).toBeNull();
    expect(await soakTargetsCrossed({ product, step, candidate, at }, makeWorld({ signed: false }))).toBeNull();
    expect(await soakTargetsCrossed({ product, step, candidate, at }, makeWorld({ readings: null }))).toBeNull();
    expect(await soakTargetsCrossed({ product, step: { ...step, next: null }, candidate, at }, makeWorld())).toBeNull();
    expect(await soakTargetsCrossed({ product, step, candidate: { ...candidate, finishedAt: null }, at }, makeWorld())).toBeNull();
  });
});

describe("a crossed soak soaked again once before it frees staging (AFK-12235)", () => {
  const once = (o: Parameters<typeof makeWorld>[0] = {}) => makeWorld({ line: ONCE, ...o });
  const RESOAK: Resoak = { productId: "p1", target: "stg-hub", version: candidate.version, n: 1, startedAt: new Date(BLIP + H).toISOString(), why: "the spell", recordedAt: new Date(BLIP + H).toISOString() };

  it("earns one re-soak from the end of the spell's hour at the first crossing, and frees nothing", async () => {
    expect(await resoakDue({ product, step, candidate, at }, once())).toEqual({
      n: 1,
      startedAt: new Date(BLIP + H).toISOString(),
      why: `GET ${URL}: 9 of 1,254 requests failed with a 5xx or no answer (0.7%), over Q5's 0.1%, the newest in the hour from 2026-11-29 12:00 UTC`,
    });
    expect(await soakTargetsCrossed({ product, step, candidate, at }, once())).toBeNull();
    // `again 0` earns none, and frees staging as before.
    expect(await resoakDue({ product, step, candidate, at }, makeWorld())).toBeNull();
    expect(await soakTargetsCrossed({ product, step, candidate, at }, makeWorld())).toBe(crossedWhy);
  });

  it("earns it only once the spell's hour has ended, no probe fails and no override stands, and only once", async () => {
    expect(await resoakDue({ product, step, candidate, at: new Date(BLIP + 50 * 60_000) }, once())).toBeNull();
    expect(await resoakDue({ product, step, candidate, at }, once({ probes: [{ target: "stg-hub", failures: 2 }] }))).toBeNull();
    expect(await resoakDue({ product, step, candidate, at }, once({ overrides: [{ gate: "soak:targets" }] }))).toBeNull();
    // Soaked again, a later reading clean, nothing more is earned and staging holds the candidate, marked.
    const after = once({ resoaks: [RESOAK] });
    expect(await resoakDue({ product, step, candidate, at }, after)).toBeNull();
    expect(await soakFree({ product, step, candidate, at }, after)).toEqual({ free: null, soak: { state: "again", from: RESOAK.startedAt } });
  });

  it("frees staging at a crossing after the re-soak, once its own hour has ended, unless an override stands", async () => {
    const readings = [...hours(Date.parse("2026-11-29T15:00:00.000Z")), reading(BLIP + 2 * H, 57, 9)];
    const crossedAgain = once({ resoaks: [RESOAK], readings });
    const why = "stg-hub's soak of 18f91fc crossed the register's targets again after afk soaked it again: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%";
    expect(await soakFree({ product, step, candidate, at: new Date(BLIP + 3 * H) }, crossedAgain)).toEqual({
      free: why,
      soak: { state: "crossed-again", from: RESOAK.startedAt },
      line: { key: "soak:targets", detail: [`GET ${URL}: 9 of 171 requests failed with a 5xx or no answer (5.3%), over Q5's 0.1%, the newest in the hour from 2026-11-29 14:00 UTC`] },
    });
    expect(await soakTargetsCrossed({ product, step, candidate, at: new Date(BLIP + 2 * H + 30 * 60_000) }, crossedAgain)).toBeNull();
    expect(await soakTargetsCrossed({ product, step, candidate, at: new Date(BLIP + 3 * H) }, once({ resoaks: [RESOAK], readings, overrides: [{ gate: "soak:targets" }] }))).toBeNull();
  });

  it("waits for the end of the hour of a crossing made only of slow readings before it frees or soaks again (AFK-12188)", async () => {
    // An hour of 200 probes past Q1's 1 s, from 12:00, enough to take the soak's p95 over it: bucket 44 is about 2 s.
    const slow = [...hours(Date.parse("2026-11-29T15:00:00.000Z"), BLIP, 0).filter((r) => r.hour !== new Date(BLIP).toISOString()), reading(BLIP, 200, 0, 44)];
    const inside = new Date(BLIP + 50 * 60_000);
    expect(await soakTargetsCrossed({ product, step, candidate, at: inside }, makeWorld({ readings: slow }))).toBeNull();
    expect(await resoakDue({ product, step, candidate, at: inside }, once({ readings: slow }))).toBeNull();
    expect(await soakTargetsCrossed({ product, step, candidate, at: new Date(BLIP + H) }, makeWorld({ readings: slow }))).toMatch(/crossed the register's targets/);
    expect(await resoakDue({ product, step, candidate, at: new Date(BLIP + H) }, once({ readings: slow }))).toMatchObject({ startedAt: new Date(BLIP + H).toISOString() });
  });
});

/**
 * A reading the candidate's load runs report that can no longer be met frees
 * staging (AFK-12789), as 04721c0's memory did on stg-hub on 1 Dec 2026: 636
 * MiB at its warm run to 804 MiB two hours on, and still climbing a day later
 * under a verdict its window had fixed.
 */
describe("a staging candidate's soak reading that can no longer be met (AFK-12789)", () => {
  const M = 60_000;
  /** 04721c0's load runs, each as minutes after its delivery and MiB: the warm run the second, at 50, and its window to 170. */
  const RISING = "30:600,50:636,73:680,95:720,117:760,139:790,161:804";
  const STEADY = "30:600,50:636,73:640,95:650,117:655,139:660,161:662";
  const load = (i: number, min: number, over: Partial<SoakEvent> = {}): SoakEvent => ({
    id: `l${i}`,
    productId: "p1",
    target: "stg-hub",
    version: candidate.version,
    kind: "load",
    round: i,
    state: "passed",
    load: 2,
    memoryMib: 500,
    crashes: 0,
    stalls: 0,
    proof: null,
    toolCallId: null,
    error: null,
    startedAt: new Date(DELIVERED + min * M).toISOString(),
    endedAt: new Date(DELIVERED + (min + 5) * M).toISOString(),
    ...over,
  });
  const series = (text: string): SoakEvent[] =>
    text.split(",").map((pair, i) => {
      const [min, mib] = pair.split(":").map(Number);
      return load(i + 1, min, { memoryMib: mib });
    });
  const restart = (min: number): SoakEvent => ({ ...load(99, min), id: "r1", kind: "restart", load: null, memoryMib: null, crashes: null, stalls: null });
  /** Past the window, with the place's readings within the register's targets, so only the readings line can free staging. */
  const past = new Date(DELIVERED + 4 * H);
  const read = (events: SoakEvent[], o: Parameters<typeof makeWorld>[0] = {}, when = past) => soakFree({ product, step, candidate, at: when }, makeWorld({ readings: hours(when.getTime(), BLIP, 0), events, ...o }));
  const memoryWhy = "stg-hub's soak of 18f91fc can't meet its soak:memory line: memory: rising on stg-hub, 636 MiB to 804 MiB over 6 runs in the 2h from its warm run, more than 25% over the warm run's";

  it("frees staging once memory reads rising and its window has ended, unless an override of soak:memory stands on the next step", async () => {
    expect(await read(series(RISING))).toEqual({ free: memoryWhy, soak: null, line: { key: "soak:memory", detail: [] } });
    expect((await read(series(RISING), { overrides: [{ gate: "soak:memory" }] })).free).toBeNull();
    expect((await read(series(RISING), { overrides: [{ gate: "soak:proof" }] })).free).toBe(memoryWhy);
  });

  it("holds staging while memory's window lasts, while it reads steady, or while a run inside the window still runs", async () => {
    expect((await read(series(RISING), {}, new Date(DELIVERED + 165 * M))).free).toBeNull();
    expect((await read(series(STEADY))).free).toBeNull();
    expect((await read([...series(RISING), load(8, 165, { state: "running", memoryMib: null })])).free).toBeNull();
  });

  it("holds staging while a restart the line names is owed, since a carried one starts memory's window again", async () => {
    const events = [restart(10), ...series(RISING)];
    const restarts = (count: number): SoakLine => ({ ...LINE, restarts: { count, tool: "restart-stg" } });
    expect((await read(events, { line: restarts(2) })).free).toBeNull();
    expect((await read(events, { line: restarts(1) })).free).toBe(memoryWhy);
  });

  it("holds staging where a run printed no memory, or no soak: line holds the candidate", async () => {
    const lacking = series(RISING).map((e, i) => (i === 3 ? { ...e, memoryMib: null } : e));
    expect((await read(lacking)).free).toBeNull();
    expect((await read(series(RISING), { line: null })).free).toBeNull();
    const noGate = { ...step, chain: { spec: { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [{ gate: "journeys-replayed" as const }] }] } } };
    expect((await soakFree({ product, step: noGate, candidate, at: past }, makeWorld({ readings: hours(past.getTime(), BLIP, 0), events: series(RISING) }))).free).toBeNull();
  });

  it("frees staging at any crash or stall, whatever the window, unless an override of that line stands", async () => {
    const inside = new Date(DELIVERED + 100 * M);
    const crashed = series(STEADY).map((e, i) => (i === 2 ? { ...e, crashes: 1 } : e));
    expect((await read(crashed, {}, inside)).free).toBe("stg-hub's soak of 18f91fc can't meet its soak:crashes line: crashes: 1 on stg-hub");
    // The line that freed it, and what each run reported, for the ops manager's *Staging freed* wake (AFK-12803).
    expect((await read(crashed, {}, inside)).line).toEqual({ key: "soak:crashes", detail: ["after round 3: 1"] });
    expect((await read(crashed, { overrides: [{ gate: "soak:crashes" }] }, inside)).free).toBeNull();
    const stalled = series(STEADY).map((e, i) => (i === 4 ? { ...e, stalls: 3 } : e));
    expect((await read(stalled, {}, inside)).free).toBe("stg-hub's soak of 18f91fc can't meet its soak:stalls line: stalls: 3 on stg-hub");
    expect((await read(stalled, {}, inside)).line).toEqual({ key: "soak:stalls", detail: ["after round 5: 3"] });
    expect((await read(stalled, { overrides: [{ gate: "soak:stalls" }] }, inside)).free).toBeNull();
  });

  it("names the line that freed staging, its proof's included, which files its own fix todo (AFK-12803)", async () => {
    const proved = series(STEADY).map((e, i) => (i === 6 ? { ...e, proof: { state: "failed" as const, todo: "AFK-1", cause: null } } : e));
    expect(await read(proved)).toEqual({ free: "stg-hub's release proof of 18f91fc failed (AFK-1)", soak: null, line: { key: "soak:proof", detail: [] } });
    expect((await read(series(STEADY))).line).toBeUndefined();
  });

  it("reads each line once its window has ended exactly as the soak's own lines do", async () => {
    const place = { name: "stg-hub", spec: { place: { installation: "Acme's staging", rung: "staging", group: "acme" } } } as unknown as DeliveryTarget;
    const events = series(RISING);
    const lines = await soakEvidence({ product, line: LINE, place, version: candidate.version, since: new Date(DELIVERED), probeUrls: [URL], at: past }, makeWorld({ readings: hours(past.getTime(), BLIP, 0), events }));
    expect(lines.find((e) => e.key === "soak:memory")).toMatchObject({ met: false, label: memoryWhy.replace(/^.*line: /, "") });
  });
});
