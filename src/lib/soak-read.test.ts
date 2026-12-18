import { describe, expect, it } from "vitest";
import { writeServerReading } from "@/lib/store/bound/server-readings";
import { noteStallSpell, pruneStallReadings } from "@/lib/store/bound/stall-readings";
import type { ServerReadingWrite } from "@/lib/store/server-readings";
import { API_ROUTES } from "./route-manifest";
import { driverReaches } from "./sign-in";
import { buildFigure, FRESH_MS, proofFigure, readSoakFigures, setupFigure, soakCut } from "./soak-read";

const GiB = 2 ** 30;
// Far enough ahead that no other test's leader row is newer than these.
const T0 = Date.parse("2031-03-02T09:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

const write = (o: Partial<ServerReadingWrite> & Pick<ServerReadingWrite, "holder" | "version">): Promise<void> =>
  writeServerReading({
    hour: at(0),
    role: "leader",
    pod: o.holder,
    started: at(0),
    readAt: at(0),
    rssBytes: GiB,
    rssPeak: GiB,
    heapBytes: GiB / 2,
    heapPeak: GiB / 2,
    heapLimit: 2 * GiB,
    cgBytes: 1.5 * GiB,
    cgPeak: 1.5 * GiB,
    cgMax: 4 * GiB,
    gitChildren: 0,
    gitChildrenPeak: 0,
    leaseFailures: 0,
    leaseFailedAt: null,
    leaseError: null,
    ...o,
  });

describe("a soak's figures for the running version (AFK-5517)", () => {
  it("reads the leader's memory, this version's unclean ends and long stalls since it first started, and nothing of another version", async () => {
    const v = `soak-${Math.random()}`;
    const other = `soak-other-${Math.random()}`;
    // The version's first process, then the one that found it gone unclean and leads now.
    await write({ holder: `${v}/a`, version: v, started: at(0), readAt: at(5) });
    const unclean = { holder: `${v}/a`, role: "leader", lastAt: at(5), cgBytes: null, cgMax: null, rssBytes: GiB, leaseFailedAt: null, leaseError: null };
    await write({ holder: `${v}/b`, version: v, started: at(6), readAt: at(30), cgBytes: 2 * GiB, unclean });
    // Another version's crash and stall, which this one doesn't carry.
    await write({ holder: `${other}/a`, version: other, role: "standby", started: at(1), readAt: at(2), unclean });
    await noteStallSpell({ holder: `clock-${v}`, at: at(10), ms: 6_000, version: v, role: "leader" });
    await noteStallSpell({ holder: `clock-${v}`, at: at(12), ms: 7_000, version: v, role: "leader" });
    await noteStallSpell({ holder: `clock-${other}`, at: at(12), ms: 9_000, version: other, role: "leader" });
    const figures = await readSoakFigures(new Date(at(31)), v);
    expect(figures).toEqual({
      version: v,
      since: at(0),
      memoryMib: 2048,
      heapMib: null,
      nativeMib: null,
      externalMib: null,
      crashes: 1,
      // Each process here has a pod of its own, so no row of the ended one's is in its finder's pod.
      ends: [{ ...unclean, foundAt: at(6), heapBytes: null, heapLimit: null, liveHeapBytes: null, exitCause: null, exitReason: null }],
      stalls: 2,
      proof: null,
      proofSpend: null,
      build: null,
      setup: null,
    });
  });

  it("reads the leader's live heap, external and native memory beside its working set, the newest write's in its hour standing till one says another (AFK-13490)", async () => {
    const v = `soak-${Math.random()}`;
    const MiB = 2 ** 20;
    await write({ holder: `${v}/a`, version: v, started: at(0), readAt: at(500), hour: at(500), cgBytes: 781 * MiB, liveHeapBytes: 150 * MiB, nativeBytes: 380 * MiB, externalBytes: 12 * MiB });
    expect(await readSoakFigures(new Date(at(501)), v)).toMatchObject({ memoryMib: 781, heapMib: 150, nativeMib: 380, externalMib: 12 });
    // A write before the process's next mark-compact says no live heap, and the hour's row keeps the last one said.
    await write({ holder: `${v}/a`, version: v, started: at(0), readAt: at(501), hour: at(500), cgBytes: 790 * MiB, liveHeapBytes: null, nativeBytes: 386 * MiB, externalBytes: null });
    expect(await readSoakFigures(new Date(at(502)), v)).toMatchObject({ memoryMib: 790, heapMib: 150, nativeMib: 386, externalMib: 12 });
  });

  it("counts each long stall once, where its holder's spell starts again at one and where a put-back flush notes it again (AFK-13296)", async () => {
    const v = `soak-${Math.random()}`;
    await write({ holder: `${v}/a`, version: v, started: at(0), readAt: at(300) });
    const stall = (min: number) => noteStallSpell({ holder: `clock-${v}`, at: at(min), ms: 6_000, version: v, role: "leader" });
    await stall(10);
    // Three hours on, past the spell's two quiet hours: the spell holds one stall again, and the figure rises.
    await stall(190);
    await stall(190);
    expect((await readSoakFigures(new Date(at(300)), v)).stalls).toBe(2);
    // A stall before the version's first start isn't its own.
    await noteStallSpell({ holder: `sweep-${v}`, at: at(-5), ms: 6_000, version: v, role: "leader" });
    expect((await readSoakFigures(new Date(at(300)), v)).stalls).toBe(2);
    // The stall check's prune drops a stall past its keep.
    await pruneStallReadings(at(100));
    expect((await readSoakFigures(new Date(at(300)), v)).stalls).toBe(1);
  });

  it("reads no memory where the leader hasn't written lately, and every figure missing for a version that never wrote", async () => {
    const v = `soak-${Math.random()}`;
    await write({ holder: `${v}/a`, version: v, started: at(100), readAt: at(100), hour: at(100) });
    expect(await readSoakFigures(new Date(Date.parse(at(100)) + FRESH_MS + 60_000), v)).toMatchObject({ memoryMib: null, crashes: 0, stalls: 0 });
    expect(await readSoakFigures(new Date(at(100)), `never-${Math.random()}`)).toEqual({ version: expect.any(String), since: null, memoryMib: null, crashes: null, ends: null, stalls: null, proof: null, proofSpend: null, build: null, setup: null });
  });

  it("is gated as /api/status is, bar a Guest's Inbox (AFK-14304), and a staging place's replay driver reaches it", () => {
    const { guest, ...status } = API_ROUTES["/api/status"]!.GET!;
    expect(guest).toBe("inbox");
    expect(API_ROUTES["/api/status/soak"]).toEqual({ GET: status });
    expect(driverReaches("/api/status/soak", true, "GET")).toBe(true);
  });

  it("sends the figures whole to a reader holding a role anywhere, and blank to one holding none", () => {
    const figures = { version: "v1", since: at(0), memoryMib: 512, heapMib: 150, nativeMib: 380, externalMib: 12, crashes: 0, stalls: 1, proof: { state: "passed" as const, todo: "PRF-3", cause: null } };
    expect(soakCut(figures, { all: "viewer", clients: {}, products: {} })).toEqual(figures);
    expect(soakCut(figures, { all: null, clients: {}, products: { p1: "viewer" } })).toEqual(figures);
    expect(soakCut(figures, { all: null, clients: { c1: "member" }, products: {} })).toEqual(figures);
    expect(soakCut(figures, { all: null, clients: {}, products: {} })).toEqual({ version: "v1", since: null, memoryMib: null, heapMib: null, nativeMib: null, externalMib: null, crashes: null, ends: null, stalls: null, proof: null, proofSpend: null, build: null, setup: null });
  });

  it("gives each unclean end once, with the heap of the ended process's own last row, however many rows its finder wrote (AFK-13579)", async () => {
    const v = `soak-${Math.random()}`;
    const MiB = 2 ** 20;
    // The process that ends: its last row holds its heap and live heap.
    await write({ holder: `${v}/a`, pod: `${v}-pod`, version: v, started: at(0), readAt: at(20), hour: at(0), heapBytes: 270 * MiB, heapLimit: 1090 * MiB, liveHeapBytes: 210 * MiB });
    const unclean = { holder: `${v}/a`, role: "leader", lastAt: at(20), cgBytes: 580 * MiB, cgMax: 2 * GiB, rssBytes: 700 * MiB, leaseFailedAt: at(19), leaseError: "renewal refused" };
    // Its finder, in the same pod, writes a row as standby, then as leader, then in the next hour, each naming the end it found.
    await write({ holder: `${v}/b`, pod: `${v}-pod`, version: v, role: "standby", started: at(21), readAt: at(22), hour: at(0), unclean });
    await write({ holder: `${v}/b`, pod: `${v}-pod`, version: v, started: at(21), readAt: at(59), hour: at(0), unclean });
    await write({ holder: `${v}/b`, pod: `${v}-pod`, version: v, started: at(21), readAt: at(61), hour: at(60), unclean });
    const figures = await readSoakFigures(new Date(at(62)), v);
    expect(figures.crashes).toBe(1);
    expect(figures.ends).toEqual([{ ...unclean, foundAt: at(21), heapBytes: 270 * MiB, heapLimit: 1090 * MiB, liveHeapBytes: 210 * MiB, exitCause: null, exitReason: null }]);
    // A reader holding no role gets none of them.
    expect(soakCut(figures, { all: null, clients: {}, products: {} }).ends).toBeNull();
  });
});

describe("the board's release proof of the running version (AFK-5519)", () => {
  const kept = (o: object) => JSON.stringify({ commit: "0123456789abcdef", todo: "PRF-3", sessionId: null, why: null, startedAt: at(0), endedAt: null, ...o });

  it("reads the kept proof where it is of this version, a skipped one as couldn't run", () => {
    expect(proofFigure(kept({ state: "passed" }), "0123456789ab")).toEqual({ state: "passed", todo: "PRF-3", cause: null });
    expect(proofFigure(kept({ state: "failed" }), "0123456")).toEqual({ state: "failed", todo: "PRF-3", cause: null });
    expect(proofFigure(kept({ state: "starting" }), "0123456789ab")).toEqual({ state: "running", todo: "PRF-3", cause: null });
    expect(proofFigure(kept({ state: "running" }), "0123456789ab")).toEqual({ state: "running", todo: "PRF-3", cause: null });
    expect(proofFigure(kept({ state: "skipped", todo: null }), "0123456789ab")).toEqual({ state: "unrun", todo: null, cause: null });
  });

  it("says why a skipped one couldn't run, where it was the day's count or the key's cap (AFK-10322)", () => {
    expect(proofFigure(kept({ state: "skipped", todo: null, cause: "spent" }), "0123456789ab")).toEqual({ state: "unrun", todo: null, cause: "spent" });
    expect(proofFigure(kept({ state: "skipped", cause: "cap" }), "0123456789ab")).toEqual({ state: "unrun", todo: "PRF-3", cause: "cap" });
    expect(proofFigure(kept({ state: "skipped", cause: "else" }), "0123456789ab")).toEqual({ state: "unrun", todo: "PRF-3", cause: null });
    // A cause left on a proof started again says nothing once it runs.
    expect(proofFigure(kept({ state: "starting", cause: "spent" }), "0123456789ab")).toEqual({ state: "running", todo: "PRF-3", cause: null });
  });

  it("reads none of another version, of nothing kept, or of a setting it can't parse", () => {
    expect(proofFigure(kept({ state: "passed" }), "fedcba987654")).toBeNull();
    expect(proofFigure(null, "0123456789ab")).toBeNull();
    expect(proofFigure("{not json", "0123456789ab")).toBeNull();
    expect(proofFigure(kept({ state: "passed" }), "unknown")).toBeNull();
  });
});

describe("the board's run of afk's setup at the running version (AFK-14021)", () => {
  const kept = (o: Record<string, unknown>) => JSON.stringify({ product: "release-proof", commit: "0123456789abcdef", state: "passed", why: null, cause: null, tries: 1, since: at(0), startedAt: at(0), endedAt: at(9), pod: null, pods: ["staged", "fetched", "linked"], tail: "Already up to date", ...o });

  it("reads a judged run as it stands with its pods, a waiting or running one as running, and a failed or unrun one's why and tail", () => {
    const runs: [string | null, string][] = [
      [kept({}), "0123456789ab"],
      [kept({ state: "failed", why: "setup failed through the kept copy linked from its image", tail: "EROFS" }), "0123456"],
      [kept({ state: "unrun", cause: "staging", why: "3 tries kept from running by staging itself", tail: null }), "0123456789ab"],
      [kept({ state: "running", pods: [], tail: null }), "0123456789ab"],
      [kept({ state: "waiting", pods: [], tail: null, why: "waiting for the open BuildKit to stand at zero" }), "0123456789ab"],
    ];
    expect(runs.map(([v, version]) => setupFigure(v, version))).toEqual([
      { state: "passed", cause: null, pods: ["staged", "fetched", "linked"], tail: "Already up to date", why: null },
      { state: "failed", cause: null, pods: ["staged", "fetched", "linked"], tail: "EROFS", why: "setup failed through the kept copy linked from its image" },
      { state: "unrun", cause: "staging", pods: ["staged", "fetched", "linked"], tail: null, why: "3 tries kept from running by staging itself" },
      { state: "running", cause: null, pods: [], tail: null, why: null },
      { state: "running", cause: null, pods: [], tail: null, why: null },
    ]);
  });

  it("reads nothing of another version's run, an unread setting or one that isn't JSON", () => {
    expect([setupFigure(kept({}), "fedcba987654"), setupFigure(null, "0123456789ab"), setupFigure("{not json", "0123456789ab")]).toEqual([null, null, null]);
  });
});

describe("the board's build of its own release at the running version (AFK-12618)", () => {
  const GiB = 2 ** 30;
  const kept = (o: Record<string, unknown>) => JSON.stringify({ commit: "0123456789abcdef", state: "passed", why: null, tries: 1, startedAt: at(0), endedAt: at(9), pod: null, limitBytes: GiB, endLimitBytes: GiB, peakBytes: 400 * 2 ** 20 + 1, ...o });

  it("reads a passed, failed or unrun build as it stands, a waiting or building one as running, with the agent's limit and peak, and an unrun one's cause", () => {
    const builds: [string, string][] = [
      [kept({}), "0123456789ab"],
      [kept({ state: "failed", cause: "agent" }), "0123456"],
      [kept({ state: "unrun", cause: "agent" }), "0123456789ab"],
      [kept({ state: "unrun", cause: "whatever" }), "0123456789ab"],
      [kept({ state: "waiting", limitBytes: null, endLimitBytes: null, peakBytes: null }), "0123456789ab"],
      [kept({ state: "building", endLimitBytes: null, peakBytes: null }), "0123456789ab"],
    ];
    expect(builds.map(([v, version]) => buildFigure(v, version))).toEqual([
      { state: "passed", limitBytes: GiB, peakMib: 401, cause: null },
      { state: "failed", limitBytes: GiB, peakMib: 401, cause: null },
      { state: "unrun", limitBytes: GiB, peakMib: 401, cause: "agent" },
      { state: "unrun", limitBytes: GiB, peakMib: 401, cause: null },
      { state: "running", limitBytes: null, peakMib: null, cause: null },
      { state: "running", limitBytes: null, peakMib: null, cause: null },
    ]);
  });

  it("says the higher of the limits the agent's pod said at the build's start and end, and none where either is unsaid", () => {
    expect(buildFigure(kept({ endLimitBytes: 2 * GiB }), "0123456789ab")).toMatchObject({ limitBytes: 2 * GiB });
    expect(buildFigure(kept({ endLimitBytes: null }), "0123456789ab")).toMatchObject({ limitBytes: null });
    expect(buildFigure(kept({ limitBytes: 0.5 }), "0123456789ab")).toMatchObject({ limitBytes: null });
  });

  it("reads nothing of another version's build, an unread setting or an unknown version", () => {
    const unread: [string | null, string][] = [[kept({}), "fedcba987654"], [null, "0123456789ab"], ["{not json", "0123456789ab"], [kept({}), "unknown"]];
    expect(unread.map(([v, version]) => buildFigure(v, version))).toEqual([null, null, null, null]);
  });
});
