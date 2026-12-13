import { describe, expect, it } from "vitest";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import type { RouteReading } from "../domain/delivery-chains";
import type { SoakLine } from "../ops-schedule-types";
import type { PlaceProbeRow } from "../store/place-readings";
import type { SoakEvent } from "../store/soak-events";
import type { Round } from "./rounds";
import type { Resoak } from "../store/resoaks";
import { buildItem, loadRunLine, memoryItem, proofItem, setupItem, soakEvidence, soakTargetsVerdict, type SoakInput, type SoakWorld } from "./soak";

/**
 * A place's own soak (AFK-5515): each line of a `soak:` line judged from its
 * facts alone, the floor, counts and readings, met, under way ("to go"), or
 * held, a missing reading holding as an out one does. The world stands in
 * for the store and git; `soak-runs.test.ts` drives the events themselves.
 */

const HOUR = 3_600_000;
const SIGNED = { ok: true as const, targets: { Q1: 1000, Q2: 2000, Q5: 0.001 }, line: "targets: Q1 1 s p95; Q2 2 s p95; Q5 0.1%" };
const AT = new Date("2026-11-09T14:00:00.000Z");
const product = { id: "p1", name: "Acme", slug: "acme" } as Product;
const stg = { name: "stg", spec: { kind: "helm", place: { installation: "Acme's staging", rung: "staging", group: "acme", url: "https://stg.example.test" } } } as unknown as DeliveryTarget;
const LINE: SoakLine = { target: "stg", floorMs: 2 * HOUR, rounds: 3, load: 500, restarts: { count: 2, tool: "restart-stg" }, text: "stg 2h, rounds 3, load 500, restarts 2 with restart-stg" };

const round = (n: number, state: Round["state"], refusedRef?: string): Round => ({
  round: n,
  state,
  endedAt: state === "running" ? null : AT.toISOString(),
  journeys: refusedRef ? [{ journey: { journeyId: "j1", ref: refusedRef, repo: "app", sha: "a".repeat(40) }, at: { state: "refused", attempts: [] } }] : [],
});
/** Round n's load run starts 17 minutes after round n-1's, as on stg-hub; its restart 5 minutes after it. */
const runAt = (n: number, plusMin = 0) => new Date(AT.getTime() - 3 * HOUR + ((n - 1) * 17 + plusMin) * 60_000).toISOString();
const load = (n: number, over: Partial<SoakEvent> = {}): SoakEvent => ({
  id: `l${n}`,
  productId: "p1",
  target: "stg",
  version: "v1",
  kind: "load",
  round: n,
  state: "passed",
  load: 200,
  memoryMib: 300,
  crashes: 0,
  stalls: 0,
  proof: null,
  toolCallId: null,
  error: null,
  startedAt: runAt(n),
  endedAt: runAt(n, 3),
  ...over,
});
const restart = (n: number, state: SoakEvent["state"] = "passed"): SoakEvent => ({
  ...load(n),
  id: `r${n}`,
  kind: "restart",
  state,
  load: null,
  memoryMib: null,
  crashes: null,
  stalls: null,
  error: state === "failed" ? "stg didn't answer" : null,
  startedAt: runAt(n, 5),
  endedAt: runAt(n, 6),
});
const reading = (over: Partial<RouteReading> = {}): RouteReading => ({
  version: "probe",
  method: "GET",
  route: "https://stg.example.test/",
  hour: new Date(AT.getTime() - HOUR).toISOString(),
  warm: false,
  requests: 60,
  errors: 0,
  timed: 60,
  histogram: [60],
  noted: 0,
  counted: 0,
  statements: 0,
  statementsMax: 0,
  bytes: 0,
  bytesMax: 0,
  ...over,
});
const probe = (over: Partial<PlaceProbeRow> = {}): PlaceProbeRow => ({ target: "stg", url: "https://stg.example.test/", status: "200", ms: 40, at: AT.toISOString(), failures: 0, failingSince: null, ...over });

function world(over: Partial<SoakWorld> & { roundsAre?: Round[] | null; eventsAre?: SoakEvent[] } = {}): SoakWorld {
  return {
    rounds: async () => (over.roundsAre === null ? null : { journeys: 1, rounds: over.roundsAre ?? [round(1, "passed"), round(2, "passed"), round(3, "running")] }),
    events: async () => over.eventsAre ?? [load(1), load(2), restart(1)],
    loadMissing: async () => null,
    restartRefusal: async () => null,
    placeReadings: async () => [reading()],
    qualityTargets: async () => SIGNED,
    probes: async () => [probe()],
    resoaks: async () => [],
    trainAgentLimit: async () => 2 ** 30,
    eventsOfCommit: async () => [],
    ...over,
  };
}

const input = (over: Partial<SoakInput> = {}): SoakInput => ({
  product,
  line: LINE,
  place: stg,
  version: "v1",
  since: new Date(AT.getTime() - HOUR),
  probeUrls: ["https://stg.example.test/"],
  at: AT,
  ...over,
});

/** Each line's key, and its label and whether it is met. */
async function judged(q: SoakInput, w: SoakWorld): Promise<Record<string, [string, boolean]>> {
  return Object.fromEntries((await soakEvidence(q, w)).map((e) => [e.key, [e.label, e.met]]));
}

describe("a place's own soak, counted in events (AFK-5515)", () => {
  it("lists the floor, each count and every reading, part met and part under way", async () => {
    expect(await judged(input(), world())).toEqual({
      soak: ["soaked 1h on stg of its floor 2h: 1h to go", false],
      "soak:rounds": ["rounds: 2 of 3 passed on stg: 1 to go", false],
      "soak:load": ["load: 400 of 500 over 2 runs on stg: 100 to go", false],
      "soak:restarts": ["restarts: 1 of 2 carried on stg with restart-stg: 1 to go", false],
      "soak:targets": ["targets: stg within the register's Q1 1 s, Q2 2 s and Q5 0.1% in the soak: 1 route read", true],
      "soak:probes": ["probes: 1 of 1 answering on stg", true],
      "soak:memory": ["memory: warming up on stg: the first run after its last restart reads a cold server, 1 run to go", false],
      "soak:crashes": ["crashes: none on stg over 2 runs", true],
      "soak:stalls": ["stalls: none on stg over 2 runs", true],
    });
  });

  it("holds until every line is met, and then is met", async () => {
    const done = world({ roundsAre: [round(1, "passed"), round(2, "passed"), round(3, "passed")], eventsAre: [load(1), restart(1), load(2), restart(2), load(3), load(4)] });
    const lines = await soakEvidence(input({ since: new Date(AT.getTime() - 3 * HOUR) }), done);
    expect(lines.filter((e) => !e.met).map((e) => e.label)).toEqual([]);
    // The floor alone holds it.
    const early = await soakEvidence(input({ since: new Date(AT.getTime() - 30 * 60_000) }), done);
    expect(early.filter((e) => !e.met).map((e) => e.key)).toEqual(["soak"]);
  });

  it("names only the counts its line names", async () => {
    const keys = (await soakEvidence(input({ line: { ...LINE, rounds: null, load: null, restarts: null } }), world())).map((e) => e.key);
    expect(keys).toEqual(["soak", "soak:targets", "soak:probes", "soak:memory", "soak:crashes", "soak:stalls"]);
  });

  it("holds a count it can't reach there, saying why", async () => {
    const off = { ...stg, spec: { ...stg.spec, place: { ...stg.spec.place!, rung: "production" } } } as DeliveryTarget;
    const r = await judged(input({ place: off }), world());
    expect(r["soak:rounds"]).toEqual(["rounds: stg isn't a staging place, so afk runs no round, load or restart there", false]);
    expect(r["soak:load"][1]).toBe(false);
    expect(r["soak:restarts"][1]).toBe(false);
    expect(r["soak:memory"]).toEqual(["memory: stg isn't a staging place, so afk runs no round, load or restart there, so nothing reports it", false]);
    expect((await judged(input(), world({ roundsAre: [round(1, "passed"), round(2, "refused", "AFK-9")] })))["soak:rounds"]).toEqual(["rounds: round 2 on stg refused it: AFK-9 failed twice at a step", false]);
    expect((await judged(input(), world({ rounds: async () => ({ journeys: 0, rounds: [] }) })))["soak:rounds"]).toEqual(["rounds: v1 declares no complete journey, so no round runs on stg", false]);
    const noLoad = await judged(input(), world({ loadMissing: async () => "app at aaaaaaa declares no .afk/load.yaml, so nothing loads stg" }));
    expect(noLoad["soak:load"]).toEqual(["load: app at aaaaaaa declares no .afk/load.yaml, so nothing loads stg", false]);
    const refused = await judged(input(), world({ restartRefusal: async () => "restart-stg's jobs on stg are ops_manager, without afk, so afk itself can't call it" }));
    expect(refused["soak:restarts"]).toEqual(["restarts: restart-stg's jobs on stg are ops_manager, without afk, so afk itself can't call it", false]);
  });

  it("holds every line while the candidate hasn't reached the place", async () => {
    const lines = await soakEvidence(input({ since: null }), world());
    expect(lines.every((e) => !e.met)).toBe(true);
    expect(lines[0].label).toBe("soak: it hasn't reached stg, so it hasn't soaked there");
  });

  it("counts only load runs that passed, and lists each run under the load line", async () => {
    const lines = await soakEvidence(input(), world({ eventsAre: [load(1, { load: 300 }), load(2, { state: "failed", load: null, error: "the load run ended other than 0:\nboom" })] }));
    const l = lines.find((e) => e.key === "soak:load")!;
    expect(l.label).toBe("load: 300 of 500 over 1 run on stg: 200 to go");
    expect(l.detail).toEqual(["after round 1: load 300, memory 300 MiB, crashes 0, stalls 0", "after round 2: failed, counting nothing: the load run ended other than 0:"]);
  });

  it("counts nothing the line lost or afk's restart cut, and says it apart from a failure (AFK-12657)", async () => {
    const lost = (n: number, kind: "load" | "restart", error: string) => ({ ...(kind === "load" ? load(n) : restart(n)), state: "lost" as const, load: null, memoryMib: null, error });
    const lines = await soakEvidence(
      input(),
      world({ eventsAre: [load(1, { load: 300 }), lost(2, "load", "the line lost each of its 3 pods, so it counts nothing of the candidate's: its pod was evicted from its node"), restart(1), lost(2, "restart", "afk restarted while it ran"), restart(3, "failed")] }),
    );
    const l = lines.find((e) => e.key === "soak:load")!;
    expect(l.label).toBe("load: 300 of 500 over 1 run on stg: 200 to go");
    expect(l.detail).toEqual(["after round 1: load 300, memory 300 MiB, crashes 0, stalls 0", "after round 2: lost, not the candidate's, counting nothing: the line lost each of its 3 pods, so it counts nothing of the candidate's: its pod was evicted from its node"]);
    const r = lines.find((e) => e.key === "soak:restarts")!;
    expect(r.label).toBe("restarts: 1 of 2 carried on stg with restart-stg: 1 to go");
    expect(r.detail).toEqual(["after round 2: lost, not the candidate's: afk restarted while it ran", "after round 3: stg didn't answer"]);
  });

  it("holds while a targets, probe, memory, crash or stall reading is out", async () => {
    const out = await judged(
      input(),
      world({
        placeReadings: async () => [reading({ errors: 30 })],
        probes: async () => [probe({ failures: 3, status: "502", failingSince: AT.toISOString() })],
        eventsAre: [load(1, { memoryMib: 300 }), load(2, { memoryMib: 400, crashes: 1, stalls: 2 })],
      }),
    );
    expect(out["soak:targets"]).toEqual(["targets: stg crossed the register's targets in the soak: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%; afk soaks it again once the hour of the spell has ended and no probe fails", false]);
    expect(out["soak:probes"]).toEqual(["probes: 1 of 1 failing on stg", false]);
    // The first run reads a cold server, so the second is the warm one it rises from.
    expect(out["soak:memory"]).toEqual(["memory: steady on stg, 400 MiB to 400 MiB over 1 run in the 2h from its warm run", true]);
    const rising = await judged(input(), world({ eventsAre: [load(1, { memoryMib: 200 }), load(2, { memoryMib: 300 }), load(3, { memoryMib: 400 })] }));
    expect(rising["soak:memory"]).toEqual(["memory: rising on stg, 300 MiB to 400 MiB over 2 runs in the 2h from its warm run, more than 25% over the warm run's", false]);
    expect(out["soak:crashes"]).toEqual(["crashes: 1 on stg", false]);
    expect(out["soak:stalls"]).toEqual(["stalls: 2 on stg", false]);
  });

  it("holds while a reading is missing", async () => {
    const missing = await judged(
      input({ probeUrls: [] }),
      world({ placeReadings: async () => null, eventsAre: [load(1), load(2, { memoryMib: null, crashes: null, stalls: null })], qualityTargets: async () => SIGNED }),
    );
    expect(missing["soak:targets"]).toEqual(["targets: no readings of stg are kept on this board, so its soak can't be read", false]);
    expect(missing["soak:probes"]).toEqual(["probes: the Ops policy names no `probe: stg …` line, so its probes can't be read", false]);
    expect(missing["soak:memory"]).toEqual(["memory: the load run after round 2 printed no `afk-soak: memory` line, so it is missing", false]);
    expect(missing["soak:crashes"]).toEqual(["crashes: the load run after round 2 printed no `afk-soak: crashes` line, so it is missing", false]);
    expect(missing["soak:stalls"]).toEqual(["stalls: the load run after round 2 printed no `afk-soak: stalls` line, so it is missing", false]);
    const none = await judged(input(), world({ placeReadings: async () => [], eventsAre: [], probes: async () => [probe({ at: new Date(AT.getTime() - 2 * HOUR).toISOString() })], qualityTargets: async () => ({ ok: false, why: "no register" }) as never }));
    expect(none["soak:targets"]).toEqual(["targets: nothing signed to hold the soak to: no register", false]);
    expect(none["soak:probes"]).toEqual(["probes: 1 of 1 on stg not read since it arrived", false]);
    expect(none["soak:memory"]).toEqual(["memory: no load run on stg has reported it yet", false]);
    const unwarmed = await judged(input(), world({ placeReadings: async () => [] }));
    expect(unwarmed["soak:targets"]).toEqual(["targets: stg has no readings past its warm-up in the soak yet", false]);
  });
});

describe("the place's own build of the candidate's release in its cell (AFK-12618)", () => {
  const GiB = 2 ** 30;
  const built = (n: number, state: "passed" | "failed" | "running" | "unrun", limitBytes: number | null = GiB, peakMib: number | null = 400) => load(n, { build: { state, limitBytes, peakMib } });

  it("is a line only where the soak line names build, and holds where no load run reported one", async () => {
    expect(Object.keys(await judged(input(), world()))).not.toContain("soak:build");
    const lines = await judged(input({ line: { ...LINE, build: true } }), world());
    expect(lines["soak:build"]).toEqual(["build: no load run on stg has reported its build of the release yet: its values name no soakBuild product, or no load has run since it built", false]);
  });

  it("is met where it built under an agent with a limit equal to the train's, or lower, peaking within three quarters of it", () => {
    expect(buildItem([built(1, "running"), built(2, "passed")], "stg", GiB)).toMatchObject({
      key: "soak:build",
      label: "build: the release built on stg under the candidate's cell agent, its limit 1024 MiB within the train's 1024 MiB, peaking at 400 MiB",
      met: true,
      overridable: true,
      detail: ["after round 2: build passed, its agent's limit 1024 MiB, its peak 400 MiB"],
    });
    expect(buildItem([built(1, "passed", GiB / 2)], "stg", GiB).met).toBe(true);
    expect(buildItem([built(1, "passed", GiB, 768)], "stg", GiB).met).toBe(true);
  });

  it("holds where staging's agent had more room than the train's, byte for byte", () => {
    expect(buildItem([built(1, "passed", GiB + 1)], "stg", GiB)).toMatchObject({ label: "build: the release built on stg under a 1024 MiB agent, more than the 1024 MiB the train's cell gives its agent, so it proves nothing at that limit", met: false });
    expect(buildItem([built(1, "passed", 2 * GiB)], "stg", GiB).met).toBe(false);
  });

  it("holds where staging's limit is unsaid, or the train's agent is unheard", () => {
    expect(buildItem([built(1, "passed", null)], "stg", GiB)).toMatchObject({ label: expect.stringContaining("its agent's memory limit at the build's start and end is unsaid"), met: false });
    expect(buildItem([built(1, "passed")], "stg", null)).toMatchObject({ label: expect.stringContaining("hasn't said its limit to this hub in the last 30 minutes"), met: false });
  });

  it("holds where the agent's peak is unsaid, or past three quarters of the train's limit", () => {
    expect(buildItem([built(1, "passed", GiB, null)], "stg", GiB)).toMatchObject({ label: expect.stringContaining("its agent's peak across it is unsaid"), met: false });
    expect(buildItem([built(1, "passed", GiB, 769)], "stg", GiB)).toMatchObject({ label: "build: the release built on stg, but its agent peaked at 769 MiB, past three quarters of the 1024 MiB the train's cell gives its agent (768 MiB)", met: false });
  });

  it("holds while it runs, where it failed or the agent restarted across it, and where staging kept it from running", () => {
    expect(buildItem([built(1, "running")], "stg", GiB)).toMatchObject({ label: "build: the release build on stg is under way: its end to go", met: false });
    expect(buildItem([built(1, "failed")], "stg", GiB)).toMatchObject({ label: "build: the release build on stg failed, or its cell's agent restarted across it", met: false });
    expect(buildItem([built(1, "unrun")], "stg", GiB)).toMatchObject({ label: expect.stringContaining("the release build on stg reached no verdict"), met: false });
  });

  it("reads the newest run that reported one, past a run that printed none, against the train's agent the world reads", async () => {
    const lines = await judged(input({ line: { ...LINE, build: true } }), world({ eventsAre: [built(1, "running"), built(2, "passed"), load(3), restart(1)] }));
    expect(lines["soak:build"]).toEqual(["build: the release built on stg under the candidate's cell agent, its limit 1024 MiB within the train's 1024 MiB, peaking at 400 MiB", true]);
    const unheard = await judged(input({ line: { ...LINE, build: true } }), world({ eventsAre: [built(1, "passed")], trainAgentLimit: async () => null }));
    expect(unheard["soak:build"][1]).toBe(false);
  });
});

describe("the place's own run of afk's setup in its cell (AFK-14021)", () => {
  const ran = (n: number, state: "passed" | "failed" | "running" | "unrun", o: { pods?: string[]; cause?: string | null; why?: string | null; tail?: string | null } = {}) =>
    load(n, { setup: { state, pods: o.pods ?? ["linked"], cause: o.cause ?? null, why: o.why ?? null, tail: o.tail ?? null } });

  it("is a line only where the soak line names setup, and holds where no load run reported one", async () => {
    expect(Object.keys(await judged(input(), world()))).not.toContain("soak:setup");
    const lines = await judged(input({ line: { ...LINE, setup: true } }), world());
    expect(lines["soak:setup"]).toEqual(["setup: no load run on stg has reported its run of afk's setup yet: its values name no soakSetup product, or no load has run since it started", false]);
  });

  it("is met only where the newest load run reported it passed through the kept copy linked from its image", () => {
    expect(setupItem([ran(1, "running"), ran(2, "passed", { pods: ["staged", "fetched", "linked"] })], "stg")).toEqual({
      key: "soak:setup",
      label: "setup: afk's setup passed on stg through the kept copy linked from its image, under the candidate's cell agent",
      met: true,
      overridable: true,
      detail: ["after round 2: setup passed (its pods: staged, fetched, linked)"],
    });
    expect(setupItem([ran(1, "passed"), ran(2, "running")], "stg")).toMatchObject({ label: "setup: afk's setup on stg is under way: its end to go", met: false });
  });

  it("holds on a failed run, naming its why and setup's tail a line each", () => {
    const tail = " EROFS  EROFS: read-only file system, chmod '/work/node_modules/.pnpm/x/bin/cli'\n\n    at async linkBin (pnpm.cjs:103498:9)";
    expect(setupItem([ran(1, "failed", { why: "setup failed through the kept copy linked from its image: EROFS\n…", tail })], "stg")).toEqual({
      key: "soak:setup",
      label: "setup: afk's setup failed on stg under the candidate's cell agent: setup failed through the kept copy linked from its image: EROFS",
      met: false,
      overridable: true,
      detail: ["after round 1: setup failed (its pods: linked)", " EROFS  EROFS: read-only file system, chmod '/work/node_modules/.pnpm/x/bin/cli'", "    at async linkBin (pnpm.cjs:103498:9)"],
    });
  });

  it("holds on an unrun run with its cause and why, which never passes", () => {
    expect(setupItem([ran(1, "passed"), ran(2, "unrun", { cause: "staging", pods: ["fetched"], why: "3 tries kept from running by staging itself" })], "stg")).toMatchObject({
      label: "setup: afk's setup on stg reached no verdict (staging), so nothing has proved the layout the candidate's cell agent renders; the ops manager is told why",
      met: false,
      detail: ["after round 2: setup unrun (its pods: fetched)", "3 tries kept from running by staging itself"],
    });
  });
});

describe("the candidate's build peak against the build of the version the step after runs (AFK-12718)", () => {
  const GiB = 2 ** 30;
  const CANDIDATE = "ccf4b9db6a1e2f3d4c5b6a7980716253a4b5c6d7";
  const HUB_RUNS = "f03810df5246";
  const report = (peakMib: number | null, state: "passed" | "failed" | "running" | "unrun" = "passed", limitBytes: number | null = GiB) => ({ state, limitBytes, peakMib });
  const built = (peakMib: number) => load(1, { build: report(peakMib) });
  const before = (build: ReturnType<typeof report> | null, version: string | null = HUB_RUNS) => ({ target: "hub", candidate: CANDIDATE, version, build });

  it("holds ccf4b9db6's figures, 549 MiB against the 95 MiB the version hub runs peaked at, naming both peaks and versions", () => {
    expect(buildItem([built(549)], "stg-hub", GiB, before(report(95)))).toMatchObject({
      key: "soak:build",
      label: "build: the release built on stg-hub, but its agent peaked at 549 MiB under ccf4b9d, 454 MiB above the 95 MiB the build of f03810d, which hub runs, peaked at there: more than the 128 MiB a build may rise",
      met: false,
    });
  });

  it("meets the head's figures, 95 MiB against 95", () => {
    expect(buildItem([built(95)], "stg-hub", GiB, before(report(95)))).toMatchObject({
      label: "build: the release built on stg-hub under the candidate's cell agent, its limit 1024 MiB within the train's 1024 MiB, peaking at 95 MiB, within 128 MiB of the 95 MiB the build of f03810d, which hub runs, peaked at",
      met: true,
    });
  });

  it("holds at the margin's edge: 223 MiB over 95 meets, 224 holds", () => {
    expect(buildItem([built(223)], "stg-hub", GiB, before(report(95))).met).toBe(true);
    expect(buildItem([built(224)], "stg-hub", GiB, before(report(95)))).toMatchObject({ label: expect.stringContaining("129 MiB above the 95 MiB"), met: false });
  });

  it("keeps three quarters of the train's limit beside the rise, a peak past it holding however near the earlier one", () => {
    expect(buildItem([built(769)], "stg-hub", GiB, before(report(700)))).toMatchObject({ label: expect.stringContaining("past three quarters of the 1024 MiB"), met: false });
  });

  it("falls back to three quarters of the train's limit alone where no earlier peak was kept, saying why", () => {
    const why = (b: ReturnType<typeof before> | undefined, peak = 549) => buildItem([built(peak)], "stg-hub", GiB, b);
    const cases: [ReturnType<typeof before>, string][] = [
      [before(null, null), "hub has had no delivery"],
      [before(null), "f03810d, which hub runs, kept no build on stg-hub"],
      [before(report(95, "failed")), "the build of f03810d, which hub runs, read failed on stg-hub"],
      [before(report(95, "unrun")), "the build of f03810d, which hub runs, read unrun on stg-hub"],
      [before(report(null)), "the build of f03810d, which hub runs, said no peak"],
      [before(report(95, "passed", GiB / 2)), "the build of f03810d, which hub runs, had an agent limit of 536870912 bytes, not this build's 1073741824 bytes"],
      [before(report(95, "passed", GiB + 1)), "the build of f03810d, which hub runs, had an agent limit of 1073741825 bytes, not this build's 1073741824 bytes"],
    ];
    for (const [b, said] of cases) expect(why(b)).toMatchObject({ met: true, detail: [expect.any(String), `no earlier peak to compare: ${said}, so three quarters of the train's limit judges it alone`] });
    expect(why(undefined)).toMatchObject({ met: true, detail: [expect.any(String)] });
    expect(why(before(null), 769)).toMatchObject({ label: expect.stringContaining("past three quarters of the 1024 MiB the train's cell gives its agent (768 MiB)"), met: false });
  });

  it("reads the newest passed load's build of the version the step after runs, by its commit", async () => {
    const asked: string[] = [];
    const kept = [load(1, { version: HUB_RUNS, build: report(400) }), load(2, { version: HUB_RUNS, build: report(95) }), load(3, { version: HUB_RUNS, state: "failed", build: report(900) }), load(4, { version: HUB_RUNS })];
    const w = world({
      eventsAre: [load(1, { build: report(549) })],
      eventsOfCommit: async (_p, place, commit) => (asked.push(`${place} ${commit}`), kept),
    });
    const lines = await judged(input({ line: { ...LINE, build: true }, version: CANDIDATE, running: { target: "hub", version: HUB_RUNS } }), w);
    expect(lines["soak:build"]).toEqual([expect.stringContaining("549 MiB under ccf4b9d, 454 MiB above the 95 MiB the build of f03810d"), false]);
    expect(asked).toEqual([`stg ${HUB_RUNS}`]);
    const none = await judged(input({ line: { ...LINE, build: true }, running: { target: "hub", version: null } }), w);
    expect(none["soak:build"][1]).toBe(true);
    expect(asked).toHaveLength(1);
  });
});

describe("the place's own release proof of the candidate (AFK-5519)", () => {
  const proved = (n: number, state: "passed" | "failed" | "running" | "unrun", todo: string | null = "PRF-3", cause: "spent" | "cap" | null = null) => load(n, { proof: { state, todo, cause } });

  it("has no line where no load run reported a proof, so a place that runs none holds on nothing", async () => {
    expect(proofItem([load(1), load(2)], "stg")).toBeNull();
    expect(Object.keys(await judged(input(), world()))).not.toContain("soak:proof");
  });

  it("is met once a real session passed there, and holds while it runs, failed or couldn't run", () => {
    expect(proofItem([proved(1, "running"), proved(2, "passed")], "stg")).toMatchObject({ key: "soak:proof", label: "proof: a real session passed on stg (PRF-3)", met: true, overridable: true, detail: ["read by the load run after round 2"] });
    expect(proofItem([proved(1, "running")], "stg")).toMatchObject({ label: "proof: a real session is running on stg (PRF-3): its end to go", met: false });
    expect(proofItem([proved(1, "failed")], "stg")).toMatchObject({ label: "proof: a real session failed on stg (PRF-3)", met: false });
    expect(proofItem([proved(1, "unrun", null)], "stg")).toMatchObject({ label: "proof: a real session couldn't run on stg, so nothing has proved it", met: false });
  });

  it("says why it couldn't run, where it was the day's count or the key's spend limit (AFK-10322)", () => {
    expect(proofItem([proved(1, "unrun", null, "spent")], "stg")).toMatchObject({
      label: "proof: a real session couldn't run on stg: the day's release proofs were spent, so it is tried again once the next UTC day begins",
      met: false,
    });
    expect(proofItem([proved(1, "unrun", "PRF-4", "cap")], "stg")).toMatchObject({
      label: "proof: a real session couldn't run on stg (PRF-4): the proof's key reached its spend limit, which only a person raises",
      met: false,
    });
  });

  it("reads the newest run that reported one, past a run that printed none", async () => {
    const lines = await judged(input(), world({ eventsAre: [proved(1, "running"), proved(2, "passed"), load(3), restart(1)] }));
    expect(lines["soak:proof"]).toEqual(["proof: a real session passed on stg (PRF-3)", true]);
    // A failed run's report counts for nothing.
    expect(proofItem([proved(1, "passed"), { ...proved(2, "failed"), state: "failed" as const }].filter((e) => e.state === "passed"), "stg")?.met).toBe(true);
  });
});

describe("memory, judged against the candidate's own warm-up (AFK-9106)", () => {
  /** df8d33d's load runs on stg-hub from 19:10 UTC on 20 Nov 2026, each as minutes after the first and MiB, every run's load 2. */
  const DF8D33D =
    "0:394,19:475,37:483,54:506,71:522,88:524,105:525,122:527,139:528,156:557,173:558,190:559,207:509,224:495,241:509,259:517,276:527,293:528,312:529,329:535,346:536,363:537,380:538,397:538,414:540,431:541,448:542,465:542,482:543,499:544,516:545,535:546,552:548,569:549,587:560,604:562,621:572,638:571,655:573,672:595,689:596,706:597,723:597,740:598,757:599,774:609,791:609,808:610,825:611,842:612,859:612,876:613,894:613,911:614,928:615,945:615,962:616,979:617,996:618,1013:618,1030:619,1047:620,1064:620,1082:620,1099:622,1117:641,1134:642,1151:642,1168:643,1185:644,1203:644,1220:644,1237:645,1254:647,1271:647,1288:647,1305:668,1322:668,1339:602,1356:605,1375:606,1392:621,1409:622,1426:622,1443:623,1461:624,1478:624,1495:625,1512:626,1529:626,1546:648,1568:648,1585:649,1619:650,1637:650,1654:651,1671:651,1688:651,1705:651,1722:652,1739:653,1756:653,1773:653,1791:657,1809:657,1826:658,1844:661,1863:615,1880:645,1897:646,1914:647,1931:656,1948:671,1965:672,1982:672,1999:672,2016:673,2034:673,2052:699,2070:700,2087:701,2105:701,2123:701,2140:702,2157:703,2174:703,2191:703,2208:704,2225:704,2242:705,2259:716,2276:717,2293:717,2310:717,2327:718";
  const T0 = Date.parse("2026-11-20T19:10:00.000Z");
  const series = (text: string): SoakEvent[] =>
    text.split(",").map((pair, i) => {
      const [min, mib] = pair.split(":").map(Number);
      return load(i + 1, { memoryMib: mib, startedAt: new Date(T0 + min * 60_000).toISOString() });
    });
  const df = series(DF8D33D);
  const judge = (runs: SoakEvent[], events: SoakEvent[] = runs) => {
    const e = memoryItem(runs, events, 2 * HOUR, "stg-hub");
    return [e.label, e.met];
  };

  it("reads df8d33d steady from its first eight runs on, past its cold first run's 33%", () => {
    expect(judge(df.slice(0, 8))).toEqual(["memory: steady on stg-hub, 475 MiB to 527 MiB over 7 runs in the 2h from its warm run", true]);
    // The window closes 2h after the warm run, so 38h of the hub's creep, to 718 MiB, moves nothing.
    expect(judge(df)).toEqual(["memory: steady on stg-hub, 475 MiB to 528 MiB over 8 runs in the 2h from its warm run", true]);
  });

  it("holds a series that keeps climbing past the warm-up inside the window, however long it then waits", () => {
    const climbing = series("0:400,17:450,34:500,51:540,68:580,85:620,102:660");
    expect(judge(climbing)).toEqual(["memory: rising on stg-hub, 450 MiB to 660 MiB over 6 runs in the 2h from its warm run, more than 25% over the warm run's", false]);
    // A run past the window, back down, moves nothing.
    expect(judge(series("0:400,17:450,34:500,51:540,68:580,85:620,102:660,600:450"))[1]).toBe(false);
  });

  it("warms up again after each restart it carries, judging from the warm run after the last", () => {
    // 4d654cd: 457 MiB, a restart, then 455 MiB cold.
    const runs = series("0:457,17:455");
    const restarted = [runs[0], { ...restart(1), startedAt: new Date(T0 + 5 * 60_000).toISOString() }, runs[1]];
    expect(judge(runs, restarted)).toEqual(["memory: warming up on stg-hub: the first run after its last restart reads a cold server, 1 run to go", false]);
    const warmed = series("0:457,17:455,34:520");
    expect(judge(warmed, [...restarted, warmed[2]])).toEqual(["memory: steady on stg-hub, 520 MiB to 520 MiB over 1 run in the 2h from its warm run", true]);
    // A restart that failed doesn't cool it.
    expect(judge(runs, [runs[0], { ...restart(1, "failed"), startedAt: new Date(T0 + 5 * 60_000).toISOString() }, runs[1]])[1]).toBe(true);
  });
});

describe("memory, judged on what the place holds where it says (AFK-13490)", () => {
  const T0 = Date.parse("2026-12-08T23:23:57.000Z");
  /** Runs as `minutes:working set:heap:external:native`, a figure left out where its part is empty. */
  const series = (text: string): SoakEvent[] =>
    text.split(",").map((run, i) => {
      const [min, mib, heap, external, native] = run.split(":");
      const said = (v: string | undefined) => (v === undefined || v === "" ? null : Number(v));
      return load(i + 1, { memoryMib: Number(mib), heapMib: said(heap), externalMib: said(external), nativeMib: said(native), startedAt: new Date(T0 + Number(min) * 60_000).toISOString() });
    });
  /** 12b72cb's runs after its restart at 23:28:57 UTC on 8 Dec 2026, the working set as staging said it. */
  const restartAt = { ...restart(1), startedAt: new Date(T0 + 5 * 60_000).toISOString() };
  const judge = (runs: SoakEvent[]) => {
    const e = memoryItem(runs, [runs[0], restartAt, ...runs.slice(1)], 2 * HOUR, "stg-hub");
    return [e.label, e.met];
  };

  it("reads a working set rising on V8's slack alone steady, where heap and external hold flat, whatever native does", () => {
    // 12b72cb's working set, 607 to 781 MiB from its warm run, which froze staging; heap, external and native as a copy of this change read them (native moving opposite to the heap).
    const slack = series("0:589:199:10:250,22:562:203:11:250,44:607:203:11:250,70:658:207:12:393,92:601:205:11:239,114:717:206:12:380,139:781:207:12:393");
    expect(judge(slack)).toEqual(["memory: steady on stg-hub, heap 203 MiB to 207 MiB and external 11 MiB to 12 MiB over 5 runs in the 2h from its warm run, native 250 MiB to 393 MiB and working set 607 MiB to 781 MiB", true]);
    // The same runs without the new figures read the working set, as a place before AFK-13490 says them.
    expect(judge(series("0:589,22:562,44:607,70:658,92:601,114:717,139:781"))).toEqual(["memory: rising on stg-hub, 607 MiB to 781 MiB over 5 runs in the 2h from its warm run, more than 25% over the warm run's", false]);
  });

  it("reads a live heap growing as the read memo's did rising, whatever the working set", () => {
    // AFK-12742's read memo kept dead answers, its heap climbing with its lead while 04721c0's working set rose 636 to 761 MiB in its window.
    const memo = series("0:711:180:10:,22:623:182:10:,44:636:190:11:,70:665:205:11:,92:633:214:11:,114:733:228:12:,139:761:247:12:");
    expect(judge(memo)).toEqual(["memory: rising on stg-hub, heap 190 MiB to 247 MiB over 5 runs in the 2h from its warm run, more than 25% over the warm run's; working set 636 MiB to 761 MiB", false]);
  });

  it("reads Buffers kept rising once external has risen 25% and 32 MiB, and a few more Buffers at one run steady", () => {
    const buffers = series("0:589:199:10,22:562:203:11,44:607:203:11,70:658:207:20,92:601:205:30,114:717:206:40,139:781:207:52");
    expect(judge(buffers)).toEqual(["memory: rising on stg-hub, external 11 MiB to 52 MiB over 5 runs in the 2h from its warm run, more than 25% over the warm run's and by more than 32 MiB; working set 607 MiB to 781 MiB", false]);
    // 11 to 40 MiB is far past 25%, but short of 32 MiB.
    expect(judge(series("0:589:199:10,22:562:203:11,44:607:203:11,139:781:207:40"))[1]).toBe(true);
    // 200 to 249 MiB is past 32 MiB, but short of 25%.
    expect(judge(series("0:589:199:200,22:562:203:200,44:607:203:200,139:781:207:249"))[1]).toBe(true);
  });

  it("lists each run's heap, external and native memory beside its working set, where it said them", () => {
    expect(loadRunLine(load(3, { memoryMib: 781, heapMib: 207, externalMib: 12, nativeMib: 393 }))).toBe("after round 3: load 200, memory 781 MiB, heap 207 MiB, external 12 MiB, native 393 MiB, crashes 0, stalls 0");
    expect(loadRunLine(load(3, { memoryMib: 781 }))).toBe("after round 3: load 200, memory 781 MiB, crashes 0, stalls 0");
  });

  it("judges the working set where the warm run or the newest lacks the heap or external", () => {
    // The warm run came from a place before AFK-13490, the newest from one after it.
    const mixed = series("0:589,22:562,44:607,70:658,92:601,114:717,139:781:207:12:393");
    expect(judge(mixed)[0]).toBe("memory: rising on stg-hub, 607 MiB to 781 MiB over 5 runs in the 2h from its warm run, more than 25% over the warm run's");
    expect(judge(series("0:589:199:10,22:562:203:11,44:607:203:11,139:781:207:"))[0]).toBe("memory: rising on stg-hub, 607 MiB to 781 MiB over 2 runs in the 2h from its warm run, more than 25% over the warm run's");
  });
});

/**
 * A crossed soak soaked again once (AFK-12235), in 29 Nov 2026's case: the
 * candidate on stg-hub since 17:47 the day before, nine of 1,277 probes
 * failed in the 12:00 hour, and afk soaking it again from 13:00. Each line
 * reads as todo 1's rows of the plan's words table give it; Releases' short
 * labels and marks for the same lines are held in releases-read.test.ts.
 */
describe("a crossed soak soaked again once, worded as the plan's table (AFK-12235)", () => {
  const URL_ = "https://stg.example.test/api/version";
  const hub = { ...stg, name: "stg-hub" } as DeliveryTarget;
  const STG_HUB: SoakLine = { target: "stg-hub", floorMs: 2 * HOUR, rounds: 3, load: 4, restarts: null, text: "stg-hub 2h, rounds 3, load 4" };
  const SINCE = new Date("2026-11-28T17:47:00.000Z");
  const BLIP = Date.parse("2026-11-29T12:00:00.000Z");
  const FROM = new Date(BLIP + HOUR).toISOString();
  /** An hour's probes of stg-hub: 57 a quiet hour, the blip's 194 with nine failed, so 1,277 by its end. */
  const hourOf = (ms: number, errors = 0, requests = 57) => reading({ route: URL_, hour: new Date(ms).toISOString(), requests, errors, timed: requests, histogram: [requests] });
  const hours = (until: number, extra: RouteReading[] = []) => {
    const out: RouteReading[] = [];
    for (let h = Math.floor(SINCE.getTime() / HOUR) * HOUR; h < until; h += HOUR) out.push(h === BLIP ? hourOf(h, 9, 194) : hourOf(h));
    return [...out, ...extra];
  };
  const resoak: Resoak = {
    productId: "p1",
    target: "stg-hub",
    version: "v1",
    n: 1,
    startedAt: FROM,
    why: `GET ${URL_}: 9 of 1,277 requests failed with a 5xx or no answer (0.7%), over Q5's 0.1%, the newest in the hour from 2026-11-29 12:00 UTC`,
    recordedAt: FROM,
  };
  const SPELL = `soaked again after: ${resoak.why}`;
  const lines = async (at: string, o: { readings?: RouteReading[]; resoaks?: Resoak[]; line?: SoakLine; probeAt?: string; since?: Date } = {}) => {
    const kept = o.readings ?? hours(Date.parse(at));
    const w = world({
      placeReadings: async (_p, _t, fromIso, toIso) => kept.filter((r) => Date.parse(r.hour) >= Math.floor(Date.parse(fromIso) / HOUR) * HOUR && Date.parse(r.hour) < Date.parse(toIso)),
      probes: async () => [probe({ target: "stg-hub", url: URL_, at: o.probeAt ?? at })],
      resoaks: async () => o.resoaks ?? [resoak],
    });
    const out = await soakEvidence({ product, line: o.line ?? STG_HUB, place: hub, version: "v1", since: o.since ?? SINCE, probeUrls: [URL_], at: new Date(at) }, w);
    return Object.fromEntries(out.map((e) => [e.key, e]));
  };

  it("records the spell's crossing in the words its spell line repeats, from the end of the spell's hour", async () => {
    const at = new Date("2026-11-29T13:05:00.000Z");
    const w = world({ placeReadings: async (_p, _t, fromIso, toIso) => hours(BLIP + HOUR).filter((r) => Date.parse(r.hour) >= Math.floor(Date.parse(fromIso) / HOUR) * HOUR && Date.parse(r.hour) < Date.parse(toIso)) });
    const v = await soakTargetsVerdict({ productId: "p1", place: "stg-hub", version: "v1", since: SINCE, line: STG_HUB, at }, { ...w, probes: async () => [] });
    expect(v.act).toBe("again");
    expect(v.reading).toMatchObject({ kind: "crossed", lines: [resoak.why], startsAt: new Date(FROM) });
    // Inside the spell's hour nothing is earned yet.
    expect((await soakTargetsVerdict({ productId: "p1", place: "stg-hub", version: "v1", since: SINCE, line: STG_HUB, at: new Date(BLIP + 50 * 60_000) }, w)).act).toBeNull();
  });

  it("words the floor soaking again, and met after soaking again, from the re-soak's start", async () => {
    expect((await lines("2026-11-29T13:40:00.000Z")).soak).toMatchObject({
      label: "soaked again on stg-hub 40m of its floor 2h, from 2026-11-29 13:00 UTC, after a spell crossed its targets: 1h 20m to go",
      met: false,
    });
    expect((await lines("2026-11-29T15:00:00.000Z")).soak).toMatchObject({ label: "soaked again on stg-hub 2h of its floor 2h, from 2026-11-29 13:00 UTC, after a spell crossed its targets", met: true });
  });

  it("words the targets line crossed and soaked again next, then soaking again with no reading yet, then within since", async () => {
    expect((await lines("2026-11-29T13:05:00.000Z", { resoaks: [], readings: hours(BLIP + HOUR) }))["soak:targets"]).toMatchObject({
      label: "targets: stg-hub crossed the register's targets in the soak: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%; afk soaks it again once the hour of the spell has ended and no probe fails",
      met: false,
      detail: [resoak.why],
    });
    expect((await lines("2026-11-29T13:05:00.000Z", { readings: hours(BLIP + HOUR) }))["soak:targets"]).toMatchObject({
      label: "targets: stg-hub has no readings past its warm-up since afk soaked it again from 2026-11-29 13:00 UTC yet",
      met: false,
      detail: [SPELL],
    });
    expect((await lines("2026-11-29T14:05:00.000Z"))["soak:targets"]).toMatchObject({
      label: "targets: stg-hub within the register's Q1 1 s, Q2 2 s and Q5 0.1% since afk soaked it again from 2026-11-29 13:00 UTC: 1 route read",
      met: true,
      detail: [SPELL],
    });
  });

  it("words a crossing after the re-soak as crossed again, with its spell and its own breach and hour", async () => {
    const again = await lines("2026-11-29T15:05:00.000Z", { readings: hours(BLIP + 3 * HOUR, [hourOf(BLIP + 2 * HOUR, 9)]) });
    expect(again["soak:targets"]).toMatchObject({
      label: "targets: stg-hub crossed the register's targets again after afk soaked it again from 2026-11-29 13:00 UTC: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%",
      met: false,
      detail: [SPELL, `GET ${URL_}: 9 of 171 requests failed with a 5xx or no answer (5.3%), over Q5's 0.1%, the newest in the hour from 2026-11-29 14:00 UTC`],
    });
  });

  it("keeps today's crossed line where the soak: line says again 0", async () => {
    const out = await lines("2026-11-29T13:05:00.000Z", { resoaks: [], line: { ...STG_HUB, again: 0 }, readings: hours(BLIP + HOUR) });
    expect(out["soak:targets"]).toMatchObject({
      label: "targets: stg-hub crossed the register's targets in the soak: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%",
      met: false,
      detail: [`GET ${URL_}: 9 of 1,277 requests failed with a 5xx or no answer (0.7%), over Q5's 0.1%`],
    });
    expect(out.soak.label).toBe("soaked 19h 18m on stg-hub of its floor 2h");
  });

  it("words the probes not read since the re-soak, and counts rounds, load and restarts met before it as met", async () => {
    const out = await lines("2026-11-29T13:05:00.000Z", { probeAt: "2026-11-29T12:59:00.000Z" });
    expect(out["soak:probes"]).toMatchObject({ label: "probes: 1 of 1 on stg-hub not read since afk soaked it again from 2026-11-29 13:00 UTC", met: false });
    // The events before the re-soak stand: 2 of 3 rounds passed, 400 of 4 load.
    expect(out["soak:rounds"].label).toBe("rounds: 2 of 3 passed on stg-hub: 1 to go");
    expect(out["soak:load"]).toMatchObject({ label: "load: 400 of 4 over 2 runs on stg-hub", met: true });
    expect((await lines("2026-11-29T13:05:00.000Z"))["soak:probes"]).toMatchObject({ label: "probes: 1 of 1 answering on stg-hub", met: true });
  });
  it("words its lines from the delivery the soak counts from, where the version reached the place again after its re-soak", async () => {
    const out = await lines("2026-11-29T15:40:00.000Z", { since: new Date("2026-11-29T15:00:00.000Z"), probeAt: "2026-11-29T14:59:00.000Z" });
    expect(out.soak.label).toBe("soaked 40m on stg-hub of its floor 2h: 1h 20m to go");
    expect(out["soak:targets"].label).toBe("targets: stg-hub within the register's Q1 1 s, Q2 2 s and Q5 0.1% in the soak: 1 route read");
    expect(out["soak:probes"].label).toBe("probes: 1 of 1 on stg-hub not read since it arrived");
  });

  it("says no more to go than its floor before a re-soak's start at the next hour boundary", async () => {
    const next: Resoak = { ...resoak, startedAt: "2026-11-29T14:00:00.000Z" };
    expect((await lines("2026-11-29T13:20:00.000Z", { resoaks: [next] })).soak).toMatchObject({
      label: "soaked again on stg-hub 0m of its floor 2h, from 2026-11-29 14:00 UTC, after a spell crossed its targets: 2h to go",
      met: false,
    });
  });

  describe("readings in the place's maintenance window set aside (AFK-12236)", () => {
    const WINDOWED: SoakLine = { ...STG_HUB, maintenance: [{ day: 0, minute: 720, hours: 4, text: "Sun 12:00 4h" }], text: `${STG_HUB.text}, maintenance Sun 12:00 4h` };
    const ASIDE = "set aside: 2026-11-29 12:00 UTC to 2026-11-29 16:00 UTC, in its maintenance window Sun 12:00 4h";
    const verdict = (at: string, line: SoakLine) =>
      soakTargetsVerdict(
        { productId: "p1", place: "stg-hub", version: "v1", since: SINCE, line, at: new Date(at) },
        world({ placeReadings: async (_p, _t, fromIso, toIso) => hours(Date.parse(toIso)).filter((r) => Date.parse(r.hour) >= Math.floor(Date.parse(fromIso) / HOUR) * HOUR), probes: async () => [], resoaks: async () => [] }),
      );

    it("reads 29 Nov's nine failures inside a declared window as within, with 4h set aside, and neither soaks it again nor frees staging", async () => {
      const v = await verdict("2026-11-29T16:05:00.000Z", WINDOWED);
      expect(v.reading).toMatchObject({ kind: "within", routes: 1 });
      expect(v.act).toBeNull();
      expect(v.aside.readings.ms).toBe(4 * HOUR);
      const out = await lines("2026-11-29T16:05:00.000Z", { resoaks: [], line: WINDOWED });
      expect(out["soak:targets"]).toMatchObject({
        label: "targets: stg-hub within the register's Q1 1 s, Q2 2 s and Q5 0.1% in the soak: 1 route read, 4h set aside for its maintenance window",
        met: true,
        detail: [ASIDE],
      });
      // The same readings with no window cross, and earn a re-soak; with `again 0`, staging's free.
      expect((await verdict("2026-11-29T16:05:00.000Z", STG_HUB)).act).toBe("again");
      expect((await verdict("2026-11-29T16:05:00.000Z", { ...WINDOWED, again: 0 })).act).toBeNull();
      expect((await verdict("2026-11-29T16:05:00.000Z", { ...STG_HUB, again: 0 })).act).toBe("free");
    });

    it("counts the floor only outside the window, saying how long it didn't count", async () => {
      const since = new Date("2026-11-29T10:30:00.000Z");
      expect((await lines("2026-11-29T16:00:00.000Z", { resoaks: [], line: WINDOWED, since })).soak).toMatchObject({
        label: "soaked 1h 30m on stg-hub of its floor 2h, not counting 4h in its maintenance window: 30m to go",
        met: false,
        detail: [ASIDE],
      });
      expect((await lines("2026-11-29T16:30:00.000Z", { resoaks: [], line: WINDOWED, since })).soak).toMatchObject({ label: "soaked 2h on stg-hub of its floor 2h, not counting 4h in its maintenance window", met: true });
    });

    it("says no reading yet outside the window, and words a crossing outside it with the hours set aside", async () => {
      const since = new Date("2026-11-29T12:10:00.000Z");
      expect((await lines("2026-11-29T15:30:00.000Z", { resoaks: [], line: WINDOWED, since }))["soak:targets"]).toMatchObject({
        label: "targets: stg-hub has no readings past its warm-up outside its maintenance window in the soak yet",
        met: false,
      });
      const crossed = await lines("2026-11-29T18:05:00.000Z", { resoaks: [], line: { ...WINDOWED, again: 0 }, readings: hours(BLIP + 6 * HOUR, [hourOf(BLIP + 5 * HOUR, 9)]) });
      expect(crossed["soak:targets"]).toMatchObject({
        label: "targets: stg-hub crossed the register's targets in the soak: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%, 4h set aside for its maintenance window",
        met: false,
        detail: [`GET ${URL_}: 9 of 1,254 requests failed with a 5xx or no answer (0.7%), over Q5's 0.1%`, ASIDE],
      });
    });

    it("keeps todo 1's words where a re-soak's lines set hours aside", async () => {
      const out = await lines("2026-11-29T13:40:00.000Z", { line: WINDOWED, probeAt: "2026-11-29T12:59:00.000Z" });
      expect(out.soak.label).toBe("soaked again on stg-hub 0m of its floor 2h, from 2026-11-29 13:00 UTC, after a spell crossed its targets, not counting 40m in its maintenance window: 2h to go");
      expect(out["soak:targets"].label).toBe("targets: stg-hub has no readings past its warm-up outside its maintenance window since afk soaked it again from 2026-11-29 13:00 UTC yet");
      expect(out["soak:probes"].label).toBe("probes: 1 of 1 on stg-hub not read since afk soaked it again from 2026-11-29 13:00 UTC, 1h set aside for its maintenance window");
    });
  });
});
