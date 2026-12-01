import { afterEach, describe, expect, it, vi } from "vitest";
import type { Delivery } from "../domain/declared-tools";
import type { DeliveryChain, RouteReading } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { BUCKETS, bucketOf } from "../route-timings";
import { breachLine, installCommit, targetsBreachesDue, targetsEvidence, type TargetsGateWorld, type TargetsInput } from "./targets-gate";

const SHA = "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
const SIGNED = { ok: true as const, targets: { Q1: 1000, Q2: 2000, Q5: 0.001 }, line: "targets: Q1 1 s p95; Q2 2 s p95; Q5 0.1%" };
const HOUR = 3_600_000;

function reading(over: Partial<RouteReading> & { ms: number; n?: number }): RouteReading {
  const h = new Array<number>(BUCKETS).fill(0);
  const n = over.n ?? 40;
  h[bucketOf(over.ms)] = n;
  return { version: `tier-${SHA.slice(0, 8)}`, method: "GET", route: "/api/releases", hour: "2026-10-21T10:00:00.000Z", warm: false, requests: n, errors: 0, timed: n, counted: 0, statements: 0, statementsMax: 0, bytes: 0, bytesMax: 0, histogram: h, ...over };
}

function world(readings: RouteReading[], over: Partial<TargetsGateWorld> = {}): TargetsGateWorld {
  return {
    routeInstalls: async () => [{ version: `tier-${SHA.slice(0, 8)}`, first: "2026-10-21T10:00:00.000Z", last: "2026-10-22T11:00:00.000Z" }],
    routeReadingsOf: async (versions) => readings.filter((r) => versions.includes(r.version)),
    qualityTargets: async () => SIGNED,
    placeReadings: async () => null,
    routeReadingsBetween: async () => [],
    ...over,
  };
}

const target = { name: "prd", spec: { kind: "helm", repo: "afk" } } as unknown as DeliveryTarget;
const chain = { name: "afk", repo: "afk", baseline: SHA, spec: { artefact: "afk", steps: [{ target: "prd", gates: [{ gate: "targets" }] }] } } as unknown as DeliveryChain;

function input(over: Partial<TargetsInput> = {}): TargetsInput {
  return {
    product: { id: "p", slug: "afk", name: "afk" } as Product,
    chain,
    index: 0,
    target,
    version: SHA,
    prior: null,
    schedule: { soakMs: 24 * HOUR, watchMs: HOUR } as TargetsInput["schedule"],
    passedAt: null,
    git: "/nowhere",
    at: new Date("2026-10-22T12:00:00.000Z"),
    watch: true,
    ...over,
  };
}

describe("the targets gate before a delivery", () => {
  it("holds a version whose run on this board crossed a target over its soak, saying what it read against which target over which window", async () => {
    const [soak] = await targetsEvidence(input(), world([reading({ ms: 300 }), reading({ ms: 1800, hour: "2026-10-21T14:00:00.000Z" })]));
    expect(soak).toMatchObject({ key: "targets", met: false, label: `targets: afk 1a2b3c4 on this board (tier-1a2b3c4d) crossed the register's targets over 2026-10-21 10:00 UTC to 2026-10-22 12:00 UTC: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%` });
    expect(soak.detail).toEqual([expect.stringMatching(/^GET \/api\/releases: p95 [\d,]+ ms over 80 requests, over Q1's 1 s$/)]);
  });

  it("lets through one that stayed within its targets for the policy's soak, past the warm-up", async () => {
    const [soak] = await targetsEvidence(input(), world([reading({ ms: 300 }), reading({ ms: 5000, warm: true })]));
    expect(soak).toMatchObject({ met: true, label: "targets: afk 1a2b3c4 on this board (tier-1a2b3c4d) ran 26h, 2026-10-21 10:00 UTC to 2026-10-22 12:00 UTC: 1 route past the warm-up within the register's Q1 1 s, Q2 2 s and Q5 0.1%" });
  });

  it("counts down a soak not yet run, and fails a 5xx share over Q5", async () => {
    const at = new Date("2026-10-21T20:00:00.000Z");
    const [counting] = await targetsEvidence(input({ at }), world([reading({ ms: 300 })]));
    expect(counting).toMatchObject({ met: false, label: expect.stringMatching(/has run 10h of the policy's soak 24h within .*: 14h to go$/) });
    const [errors] = await targetsEvidence(input(), world([reading({ ms: 300, n: 300, errors: 3 })]));
    expect(errors.detail).toEqual(["GET /api/releases: 3 of 300 requests failed with a 5xx (1%), over Q5's 0.1%"]);
    // A probe's route is its URL, which a timeout fails too (AFK-1753).
    const probed = { version: "", method: "GET", route: "https://stg.example.com/", kind: "target" as const, quality: "Q5", reading: { p95: 300, beforeP95: null, beforeVersion: null, requests: 60, errors: 2, target: 0.001 } };
    expect(breachLine(probed, { Q1: 1_000, Q2: 2_000, Q5: 0.001 })).toBe("GET https://stg.example.com/: 2 of 60 requests failed with a 5xx or no answer (3.3%), over Q5's 0.1%");
  });

  it("holds where a reading is missing: no signed targets, no soak, a commit this board never ran, or code it doesn't run", async () => {
    const lines = async (q: TargetsInput, w: TargetsGateWorld) => (await targetsEvidence(q, w))[0].label;
    expect(await lines(input(), world([], { qualityTargets: async () => ({ ok: false, why: "its Quality register: it has no targets: line" }) }))).toBe("targets: nothing signed to hold the soak to: its Quality register: it has no targets: line");
    expect(await lines(input({ schedule: { soakMs: null, watchMs: null } as TargetsInput["schedule"] }), world([]))).toBe("targets: the accepted Ops policy names no soak: to read the place over");
    expect(await lines(input({ version: "f".repeat(40) }), world([]))).toBe("targets: afk fffffff hasn't run on this board, so its soak has no readings");
    expect(await lines(input({ product: { id: "p", slug: "fixture", name: "Fixture" } as Product }), world([]))).toBe("targets: afk 1a2b3c4 runs no code this board runs, so the workshop has no readings of it");
    expect(await lines(input(), world([reading({ ms: 300, warm: true })]))).toMatch(/has no readings past its warm-up/);
  });
});

describe("the targets gate after a delivery", () => {
  const prior = { id: "d1", version: "9".repeat(40), state: "delivered", finishedAt: "2026-10-22T11:00:00.000Z" } as Delivery;

  it("holds while this board keeps no readings of the place, and is left out with watch: false", async () => {
    const out = await targetsEvidence(input({ prior }), world([reading({ ms: 300 })]));
    expect(out[1]).toMatchObject({ key: "targets:watch", met: false, label: "targets: no readings of prd are kept on this board, so the watch after 9999999 can't be read" });
    expect(await targetsEvidence(input({ prior, watch: false }), world([reading({ ms: 300 })]))).toHaveLength(1);
  });

  it("reads the place's readings over its watch: a breach says roll back first, within passes once the watch has run", async () => {
    const breached = world([], { placeReadings: async () => [reading({ ms: 4000, hour: "2026-10-22T11:00:00.000Z" })] });
    expect((await targetsEvidence(input({ prior }), breached))[1]).toMatchObject({ met: false, label: expect.stringMatching(/^targets: prd crossed the register's targets in the watch after 9999999: 1 route .*; roll back first$/) });
    const within = world([], { placeReadings: async () => [reading({ ms: 300, hour: "2026-10-22T11:00:00.000Z" })] });
    expect((await targetsEvidence(input({ prior, at: new Date("2026-10-22T11:30:00.000Z") }), within))[1]).toMatchObject({ met: false, label: expect.stringMatching(/for 30m of the watch after 9999999's 1h: 30m to go$/) });
    expect((await targetsEvidence(input({ prior }), within))[1]).toMatchObject({ met: true });
    expect((await targetsEvidence(input(), within))[1]).toMatchObject({ met: true, label: "targets: no watch open: prd has had no delivery" });
  });

  it("names each delivery in its watch whose place crossed, once, for the ops manager's wake", async () => {
    const woken = new Set<string>();
    const w = {
      ...world([], { placeReadings: async () => [reading({ ms: 4000, hour: "2026-10-22T11:00:00.000Z" })] }),
      listDeliveryChains: async () => [chain],
      listDeliveryTargets: async () => [target],
      listDeliveries: async () => [prior],
      opsWokenFor: async (_p: string, _k: "targets", subject: string) => woken.has(subject),
    };
    const now = new Date("2026-10-22T11:20:00.000Z");
    expect(await targetsBreachesDue({ id: "p", slug: "afk" }, HOUR, now, w)).toEqual(["d1"]);
    woken.add("d1");
    expect(await targetsBreachesDue({ id: "p", slug: "afk" }, HOUR, now, w)).toEqual([]);
    expect(await targetsBreachesDue({ id: "p", slug: "afk" }, HOUR, new Date("2026-10-22T12:30:00.000Z"), { ...w, opsWokenFor: async () => false })).toEqual([]);
  });
});

describe("a watch-only gate on the board itself (AFK-3573)", () => {
  afterEach(() => vi.unstubAllEnvs());
  const watchOnly = { ...chain, spec: { artefact: "afk", steps: [{ target: "prd", gates: [{ gate: "targets", before: false }] }] } } as unknown as DeliveryChain;
  // The delivery carried SHA; the board then ran it, beside rows of an install before it in the same hours.
  const prior = { id: "d1", version: SHA, state: "delivered", finishedAt: "2026-10-22T11:20:00.000Z" } as Delivery;
  const old = (ms: number) => reading({ ms, version: "0f0f0f0f0f0f", hour: "2026-10-22T11:00:00.000Z" });
  const board = (readings: RouteReading[]) =>
    world([], {
      routeReadingsBetween: async (from, to) => readings.filter((r) => r.hour >= from && r.hour < to),
      placeReadings: async () => [reading({ ms: 300 })],
    });

  it("holds the next delivery while the board's readings of the delivered commit cross a target after the last delivery, and lets one through within target, with no before-half line", async () => {
    vi.stubEnv("AFK_RELEASE_TARGET", "afk/prd");
    const q = input({ chain: watchOnly, prior, before: false });
    // The hour the delivery finished in is read from its start, as the board keeps readings by the hour.
    const breached = await targetsEvidence(q, board([reading({ ms: 4000, hour: "2026-10-22T11:00:00.000Z" }), old(300)]));
    expect(breached).toHaveLength(1);
    expect(breached[0]).toMatchObject({ key: "targets:watch", met: false, label: expect.stringMatching(/^targets: prd crossed the register's targets in the watch after 1a2b3c4: 1 route .*; roll back first$/) });
    expect(breached[0].detail).toEqual([expect.stringMatching(/^GET \/api\/releases: p95 [\d,]+ ms over 40 requests, over Q1's 1 s$/)]);

    // The install before it crossed, not the delivered commit: that isn't this delivery's watch.
    const within = await targetsEvidence({ ...q, at: new Date("2026-10-22T12:30:00.000Z") }, board([reading({ ms: 300, hour: "2026-10-22T11:00:00.000Z" }), old(4000)]));
    expect(within).toEqual([expect.objectContaining({ key: "targets:watch", met: true, label: "targets: prd stayed within the register's Q1 1 s, Q2 2 s and Q5 0.1% for the watch after 1a2b3c4: 1 route read" })]);
  });

  it("holds where the board kept no readings of the delivered commit, and reads probes on a place that isn't the board", async () => {
    vi.stubEnv("AFK_RELEASE_TARGET", "afk/prd");
    const q = input({ chain: watchOnly, prior, before: false, at: new Date("2026-10-22T12:30:00.000Z") });
    expect((await targetsEvidence(q, board([old(300)])))[0]).toMatchObject({ met: false, label: "targets: prd has no readings past its warm-up in the watch after 1a2b3c4" });
    vi.stubEnv("AFK_RELEASE_TARGET", "afk/hub");
    expect((await targetsEvidence(q, board([])))[0]).toMatchObject({ met: true, label: expect.stringMatching(/^targets: prd stayed within/) });
  });

  it("wakes the ops manager on a breach in the board's watch", async () => {
    vi.stubEnv("AFK_RELEASE_TARGET", "afk/prd");
    const w = {
      ...board([reading({ ms: 4000, hour: "2026-10-22T11:00:00.000Z" })]),
      listDeliveryChains: async () => [watchOnly],
      listDeliveryTargets: async () => [target],
      listDeliveries: async () => [prior],
      opsWokenFor: async () => false,
    };
    expect(await targetsBreachesDue({ id: "p", slug: "afk" }, HOUR, new Date("2026-10-22T11:40:00.000Z"), w)).toEqual(["d1"]);
    expect(await targetsBreachesDue({ id: "p", slug: "afk" }, HOUR, new Date("2026-10-22T11:40:00.000Z"), { ...w, routeReadingsBetween: async () => [reading({ ms: 300, hour: "2026-10-22T11:00:00.000Z" })] })).toEqual([]);
  });
});

describe("an install's commit", () => {
  it("is a release's sha or a tier's tier-<sha>", () => {
    expect([installCommit("1a2b3c4d"), installCommit("tier-1a2b3c4d"), installCommit("unknown"), installCommit("20261022-095002-b61f5f99")]).toEqual(["1a2b3c4d", "1a2b3c4d", null, null]);
  });
});
