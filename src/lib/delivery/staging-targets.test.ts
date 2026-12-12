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
import type { SoakEndReport, SoakEvent } from "../store/soak-events";
import { resoakDue, soakFree, soakTargetsCrossed, type StagingTargetsStep, type StagingTargetsWorld } from "./staging-targets";
import { soakFigures } from "../soak-read";
import { countLongStalls, noteStallSpell } from "../store/bound/stall-readings";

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
    // Each run reports the version's running total, so the runs after the third report its crash again (AFK-13289).
    const crashed = series(STEADY).map((e, i) => (i >= 2 ? { ...e, crashes: 1 } : e));
    expect((await read(crashed, {}, inside)).free).toBe("stg-hub's soak of 18f91fc can't meet its soak:crashes line: crashes: 1 on stg-hub");
    // The line that freed it, and what each run reported, for the ops manager's *Staging freed* wake (AFK-12803).
    expect((await read(crashed, {}, inside)).line).toEqual({ key: "soak:crashes", detail: ["after round 3: 1"] });
    expect((await read(crashed, { overrides: [{ gate: "soak:crashes" }] }, inside)).free).toBeNull();
    const stalled = series(STEADY).map((e, i) => (i >= 4 ? { ...e, stalls: 3 } : e));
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

describe("a crash or stall in the place's maintenance window set aside, each counted once (AFK-13289)", () => {
  const M = 60_000;
  const WINDOWS = [
    { day: 0, minute: 480, hours: 4, text: "Sun 08:00 4h" },
    { day: 0, minute: 720, hours: 4, text: "Sun 12:00 4h" },
  ];
  const WINDOWED: SoakLine = { ...LINE, maintenance: WINDOWS, text: `${LINE.text}, maintenance Sun 08:00 4h, maintenance Sun 12:00 4h` };
  const place = { name: "stg-hub", spec: { place: { installation: "Acme's staging", rung: "staging", group: "acme" } } } as unknown as DeliveryTarget;
  /** A load run reporting the version's running totals, from `startMs` for 15 minutes. */
  const run = (i: number, startMs: number, over: Partial<SoakEvent> = {}): SoakEvent => ({
    id: `l${i}`,
    productId: "p1",
    target: "stg-hub",
    version: "c830e4620bac",
    kind: "load",
    round: i,
    state: "passed",
    load: 2,
    memoryMib: 700,
    crashes: 0,
    stalls: 0,
    proof: null,
    toolCallId: null,
    error: null,
    startedAt: new Date(startMs).toISOString(),
    endedAt: new Date(startMs + 15 * M).toISOString(),
    ...over,
  });
  /** c830e46 on 5 and 6 Dec 2026: 85 runs from 03:55 UTC with no crash, then run 86 from 12:07:54 to 12:22:46 in the node-OS window, at 1. */
  const C830_FROM = Date.parse("2026-12-05T03:55:00.000Z");
  const c830 = (crashAt = 86): SoakEvent[] => [
    ...Array.from({ length: 85 }, (_, i) => run(i + 1, C830_FROM + Math.round(i * 22.6 * M), { crashes: i + 1 >= crashAt ? 1 : 0 })),
    run(86, Date.parse("2026-12-06T12:07:54.000Z"), { crashes: 1, endedAt: "2026-12-06T12:22:46.000Z" }),
  ];
  const c830Candidate = { version: "c830e4620bac", finishedAt: new Date(C830_FROM - 5 * M).toISOString() };
  const c830At = new Date("2026-12-06T12:23:00.000Z");
  /** d8b7e24 on Friday 27 Nov 2026: runs 6 to 9 reported 1, 2, 2 and 2, its servers ending uncleanly twice. */
  const D8B_FROM = Date.parse("2026-11-27T08:00:00.000Z");
  const d8b = [0, 0, 0, 0, 0, 1, 2, 2, 2].map((n, i) => run(i + 1, D8B_FROM + i * 22 * M, { crashes: n, version: "d8b7e2400000" }));
  const d8bCandidate = { version: "d8b7e2400000", finishedAt: new Date(D8B_FROM - 5 * M).toISOString() };
  const d8bAt = new Date(D8B_FROM + 4 * H);
  const free = (candidate: { version: string; finishedAt: string }, events: SoakEvent[], at: Date, line: SoakLine = WINDOWED) =>
    soakFree({ product, step, candidate, at }, makeWorld({ readings: hours(at.getTime(), BLIP, 0), events, line }));
  /** The line under `key` that the soak's evidence reads for the candidate under the windowed line. */
  const lineOf = async (key: string, candidate: { version: string; finishedAt: string }, events: SoakEvent[], at: Date) =>
    (await soakEvidence({ product, line: WINDOWED, place, version: candidate.version, since: new Date(candidate.finishedAt), probeUrls: [URL], at }, makeWorld({ readings: hours(at.getTime(), BLIP, 0), events, line: WINDOWED }))).find((e) => e.key === key)!;
  const C830_ASIDE = "set aside: 1 after round 86, read over 2026-12-06 11:48 UTC to 2026-12-06 12:22 UTC, in its maintenance window Sun 12:00 4h";

  it("reads c830e46's crash in the node-OS window as met, one set aside, and holds staging", async () => {
    expect(await lineOf("soak:crashes", c830Candidate, c830(), c830At)).toEqual({
      key: "soak:crashes",
      label: "crashes: none on stg-hub over 86 runs, 1 set aside for its maintenance window",
      met: true,
      overridable: true,
      detail: [C830_ASIDE],
    });
    expect((await free(c830Candidate, c830(), c830At)).free).toBeNull();
  });

  it("frees staging at the same crash outside the windows, or where the line declares none", async () => {
    // The crash first reported by run 40, on Saturday 5 Dec at 18:36, every run after it reporting it again.
    expect((await free(c830Candidate, c830(40), c830At)).free).toBe("stg-hub's soak of c830e46 can't meet its soak:crashes line: crashes: 1 on stg-hub");
    expect((await free(c830Candidate, c830(40), c830At)).line).toEqual({ key: "soak:crashes", detail: ["after round 40: 1"] });
    expect((await free(c830Candidate, c830(), c830At, LINE)).free).toBe("stg-hub's soak of c830e46 can't meet its soak:crashes line: crashes: 1 on stg-hub");
  });

  it("reads d8b7e24's running totals on a Friday as two crashes, final, never summed", async () => {
    expect((await lineOf("soak:crashes", d8bCandidate, d8b, d8bAt)).label).toBe("crashes: 2 on stg-hub");
    expect(await free(d8bCandidate, d8b, d8bAt)).toMatchObject({
      free: "stg-hub's soak of d8b7e24 can't meet its soak:crashes line: crashes: 2 on stg-hub",
      line: { key: "soak:crashes", detail: ["after round 6: 1", "after round 7: 1"] },
    });
  });

  it("counts a stall where the stalls total falls, as the store's prune can lower it, and a rise after it", async () => {
    // Saturday 28 Nov 2026, outside every window: 3, then 1 (a fall), then 2.
    const from = Date.parse("2026-11-28T08:00:00.000Z");
    const events = [0, 3, 1, 2].map((n, i) => run(i + 1, from + i * 22 * M, { stalls: n }));
    const candidate = { version: "c830e4620bac", finishedAt: new Date(from - 5 * M).toISOString() };
    const stalls = await lineOf("soak:stalls", candidate, events, new Date(from + 2 * H));
    expect([stalls.label, stalls.detail]).toEqual(["stalls: 5 on stg-hub", ["after round 2: 3", "after round 3: 1", "after round 4: 1"]]);
  });

  /**
   * The stalls total staging's `/api/status/soak` reports at each run's end
   * (AFK-13296): each long stall noted in the store as the stall flush notes
   * it, in time order, and the version's figure read after each run.
   */
  async function stallTotals(version: string, stalls: { holder: string; at: number }[], runs: SoakEvent[], since: number): Promise<SoakEvent[]> {
    const sinceIso = new Date(since).toISOString();
    const left = [...stalls].sort((a, b) => a.at - b.at);
    const out: SoakEvent[] = [];
    for (const r of runs) {
      while (left.length > 0 && left[0].at <= Date.parse(r.endedAt!)) {
        const s = left.shift()!;
        await noteStallSpell({ holder: `${version}/${s.holder}`, at: new Date(s.at).toISOString(), ms: 6_000, version, role: "leader" });
      }
      out.push({ ...r, stalls: soakFigures(version, sinceIso, [], [], await countLongStalls(version, sinceIso)).stalls });
    }
    return out;
  }
  /** Sunday 6 Dec 2026: 15 runs 29 minutes apart from 12:30, the first three inside the 12:00 window, the candidate delivered at 12:25. */
  const SUNDAY = Date.parse("2026-12-06T12:30:00.000Z");
  const sundayRuns = Array.from({ length: 15 }, (_, i) => run(i + 1, SUNDAY + i * 29 * M));
  const sundayCandidate = { version: "c830e4620bac", finishedAt: new Date(SUNDAY - 5 * M).toISOString() };
  const sundayAt = new Date("2026-12-06T19:50:00.000Z");
  const hm = (t: string) => Date.parse(`2026-12-06T${t}:00.000Z`);

  it("counts a stall that starts its holder's spell again at one, after its one stall was set aside in the window", async () => {
    // The clock stalls at 12:35, in the window, then at 16:50, quiet past its two hours: its spell holds one stall both times.
    const version = `stall-once-${Math.random()}`;
    const events = await stallTotals(version, [{ holder: "clock", at: hm("12:35") }, { holder: "clock", at: hm("16:50") }], sundayRuns, hm("12:00"));
    expect(events.map((e) => e.stalls)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2]);
    const stalls = await lineOf("soak:stalls", sundayCandidate, events, sundayAt);
    expect([stalls.label, stalls.met, stalls.detail]).toEqual([
      "stalls: 1 on stg-hub, 1 set aside for its maintenance window",
      false,
      ["set aside: 1 after round 1, read over 2026-12-06 12:25 UTC to 2026-12-06 12:45 UTC, in its maintenance window Sun 12:00 4h", "after round 10: 1"],
    ]);
    expect(await free(sundayCandidate, events, sundayAt)).toMatchObject({
      free: "stg-hub's soak of c830e46 can't meet its soak:stalls line: stalls: 1 on stg-hub, 1 set aside for its maintenance window",
      line: { key: "soak:stalls" },
    });
  });

  it("counts both stalls of a run where one holder's spell of two starts again at one as another's rises by one", async () => {
    // The clock stalls twice in the window and again at 16:50, quiet past its two hours, so its spell falls from two to one;
    // the sweep stalls at 15:30, in the window, and again at 16:55, within its two hours, so its spell rises from one to two.
    const version = `stall-reset-${Math.random()}`;
    const stalls = [
      { holder: "clock", at: hm("12:35") },
      { holder: "clock", at: hm("12:50") },
      { holder: "sweep", at: hm("15:30") },
      { holder: "clock", at: hm("16:50") },
      { holder: "sweep", at: hm("16:55") },
    ];
    const events = await stallTotals(version, stalls, sundayRuns, hm("12:00"));
    expect(events.map((e) => e.stalls)).toEqual([1, 2, 2, 2, 2, 2, 3, 3, 3, 5, 5, 5, 5, 5, 5]);
    const line = await lineOf("soak:stalls", sundayCandidate, events, sundayAt);
    expect([line.label, line.met, line.detail?.at(-1)]).toEqual(["stalls: 2 on stg-hub, 3 set aside for its maintenance window", false, "after round 10: 2"]);
    expect((await free(sundayCandidate, events, sundayAt)).free).toBe("stg-hub's soak of c830e46 can't meet its soak:stalls line: stalls: 2 on stg-hub, 3 set aside for its maintenance window");
  });

  it("sets aside the first run's crash where the stretch from the delivery overlaps a window, and never a run with no end recorded", async () => {
    // Delivered at 15:50 on Sunday 6 Dec, ten minutes before the window closes: the first run, from 16:30, read over 15:50 to 16:45.
    const delivered = Date.parse("2026-12-06T15:50:00.000Z");
    const candidate = { version: "c830e4620bac", finishedAt: new Date(delivered).toISOString() };
    const at = new Date(delivered + 2 * H);
    const first = await lineOf("soak:crashes", candidate, [run(1, delivered + 40 * M, { crashes: 1 })], at);
    expect([first.label, first.met]).toEqual(["crashes: none on stg-hub over 1 run, 1 set aside for its maintenance window", true]);
    expect((await free(candidate, [run(1, delivered + 40 * M, { crashes: 1 })], at)).free).toBeNull();
    const unended = await lineOf("soak:crashes", candidate, [run(1, delivered + 40 * M, { crashes: 1, endedAt: null })], at);
    expect([unended.label, unended.met]).toEqual(["crashes: 1 on stg-hub", false]);
  });
});

describe("a lost lease that ended inside the candidate's own delivery set aside (AFK-13985)", () => {
  const M = 60_000;
  const MiB = 2 ** 20;
  const place = { name: "stg-hub", spec: { place: { installation: "Acme's staging", rung: "staging", group: "acme" } } } as unknown as DeliveryTarget;
  /**
   * 82a883f on 12 Dec 2026: its delivery changed Cluster afk-pg's pod spec,
   * CloudNativePG recreated staging's only instance, ready again at
   * 00:25:55, and the leader's container ended at 00:25:45 with its lease
   * unrenewed. With install.sh waiting for afk-pg to settle, the delivery
   * finishes after the roll, at 00:26:01.
   */
  const FINISHED = "2026-12-12T00:26:01.000Z";
  const leaderEnd = (over: Partial<SoakEndReport> = {}): SoakEndReport => ({
    holder: "afk-hub-54d7f7f5cb-b69cv/1/c98eafa0",
    role: "leader",
    foundAt: "2026-12-12T00:25:58.000Z",
    lastAt: "2026-12-12T00:24:42.000Z",
    cgBytes: 382 * MiB,
    cgMax: 2048 * MiB,
    rssBytes: null,
    heapBytes: null,
    heapLimit: null,
    liveHeapBytes: 79 * MiB,
    leaseFailedAt: null,
    leaseError: null,
    exitCause: "unrenewed",
    exitReason: "the lease has not been renewed for 10 s",
    termCode: 1,
    termReason: "Error",
    termSignal: null,
    termAt: "2026-12-12T00:25:45.000Z",
    ...over,
  });
  const load = (round: number, state: SoakEvent["state"], [startedAt, endedAt]: [string, string], over: Partial<SoakEvent> = {}): SoakEvent => ({
    id: `l${round}`,
    productId: "p1",
    target: "stg-hub",
    version: "82a883f33e5e",
    kind: "load",
    round,
    state,
    load: 2,
    memoryMib: state === "passed" ? 420 : null,
    crashes: state === "passed" ? 0 : null,
    stalls: state === "passed" ? 0 : null,
    proof: null,
    toolCallId: null,
    error: null,
    startedAt,
    endedAt,
    ...over,
  });
  /** Round 1's run failed on its own; round 2's reported the end. */
  const runs = (end: SoakEndReport) => [
    load(1, "failed", ["2026-12-12T00:38:47.000Z", "2026-12-12T01:11:46.000Z"]),
    load(2, "passed", ["2026-12-12T01:28:47.000Z", "2026-12-12T01:32:13.000Z"], { crashes: 1, ends: [end] }),
  ];
  const at = new Date("2026-12-12T01:32:30.000Z");
  const candidate = (finishedAt = FINISHED) => ({ version: "82a883f33e5e", finishedAt });
  const free = (finishedAt: string, events: SoakEvent[]) => soakFree({ product, step, candidate: candidate(finishedAt), at }, makeWorld({ readings: hours(at.getTime(), BLIP, 0), events }));
  const crashes = async (finishedAt: string, events: SoakEvent[]) =>
    (await soakEvidence({ product, line: LINE, place, version: "82a883f33e5e", since: new Date(finishedAt), probeUrls: [URL], at }, makeWorld({ readings: hours(at.getTime(), BLIP, 0), events }))).find((e) => e.key === "soak:crashes")!;
  const WORDS =
    "the leader afk-hub-54d7f7f5cb-b69cv/1/c98eafa0 ended with no stop mark after its last write at 2026-12-12 00:24:42 UTC, found by the process after it at 2026-12-12 00:25:58 UTC: it lost its lease (unrenewed): the lease has not been renewed for 10 s; working set 382 MiB of 2048 MiB, live heap 79 MiB; no lease failure in its last row; its container ended at 2026-12-12 00:25:45 UTC with exit code 1, reason Error";

  it("reads 82a883f's lease lost in the afk-pg roll before its delivery finished as met, one set aside, and holds staging", async () => {
    expect(await crashes(FINISHED, runs(leaderEnd()))).toEqual({
      key: "soak:crashes",
      label: "crashes: none on stg-hub over 1 run, 1 set aside for ending inside its delivery",
      met: true,
      overridable: true,
      detail: [`after round 2, ${WORDS}; set aside, as it lost its lease before its delivery finished at 2026-12-12 00:26:01 UTC`],
    });
    expect((await free(FINISHED, runs(leaderEnd()))).free).toBeNull();
  });

  it("sets aside an end whose container's exit is unread by when the process after it found it, before the finish", async () => {
    expect((await crashes(FINISHED, runs(leaderEnd({ termAt: null })))).met).toBe(true);
    // Found after the finish: the end may have come after it, so it counts.
    expect((await free(FINISHED, runs(leaderEnd({ termAt: null, foundAt: "2026-12-12T00:26:30.000Z" })))).free).toBe("stg-hub's soak of 82a883f can't meet its soak:crashes line: crashes: 1 on stg-hub");
  });

  it("frees staging at an end of another cause, at a lost lease after the finish, or where the delivery finished before the roll", async () => {
    const freed = "stg-hub's soak of 82a883f can't meet its soak:crashes line: crashes: 1 on stg-hub";
    const stopped = await free(FINISHED, runs(leaderEnd({ exitCause: "stop-deadline", exitReason: "the stop ran past its deadline" })));
    expect(stopped.free).toBe(freed);
    expect(stopped.line?.detail).toEqual(["after round 2: 1", expect.stringMatching(/^after round 2, the leader .*the stop ran past its deadline.*exit code 1, reason Error$/)]);
    expect((await free(FINISHED, runs(leaderEnd({ exitCause: null, exitReason: null })))).free).toBe(freed);
    // An unrenewed end at 01:00 with no roll near it.
    expect((await free(FINISHED, runs(leaderEnd({ lastAt: "2026-12-12T00:59:40.000Z", termAt: "2026-12-12T01:00:00.000Z", foundAt: "2026-12-12T01:00:13.000Z" })))).free).toBe(freed);
    // The delivery as it ran, finishing at 00:23:55 before CloudNativePG rolled afk-pg.
    expect((await free("2026-12-12T00:23:55.000Z", runs(leaderEnd()))).free).toBe(freed);
  });

  it("counts a crash beside a set-aside one in the same run, each end named once", async () => {
    const later = leaderEnd({ holder: "afk-hub-54d7f7f5cb-q2x9z/1/0a1b2c3d", role: "standby", exitCause: "stop-deadline", termAt: "2026-12-12T01:20:00.000Z", foundAt: "2026-12-12T01:20:12.000Z" });
    const events = [...runs(leaderEnd()).slice(0, 1), load(2, "passed", ["2026-12-12T01:28:47.000Z", "2026-12-12T01:32:13.000Z"], { crashes: 2, ends: [leaderEnd(), later] })];
    expect(await crashes(FINISHED, events)).toMatchObject({
      label: "crashes: 1 on stg-hub, 1 set aside for ending inside its delivery",
      met: false,
      detail: ["after round 2: 1", `after round 2, ${WORDS}; set aside, as it lost its lease before its delivery finished at 2026-12-12 00:26:01 UTC`, expect.stringMatching(/^after round 2, the standby afk-hub-54d7f7f5cb-q2x9z\/1\/0a1b2c3d .*exit code 1, reason Error$/)],
    });
  });
});
