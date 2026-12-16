import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listAlertGroupStates, listAlertSources, markAlertGroupWoken, recordAlertReading, upsertAlertSource } from "@/lib/store/bound/alert-poll";
import { createProduct, listProducts, setProductRole } from "@/lib/store/bound/products";
import { newestServerReadings, uncleanServerBefore, uncleanServerEnds, writeServerReading } from "@/lib/store/bound/server-readings";
import { type ServerReading, type ServerReadingWrite, type StoreSources } from "@/lib/store/server-readings";
import { boardDispatcher } from "@/lib/store/driver";
import { markNote, requestNote } from "./request-note";
import { timeRequest } from "./route-timings";
import { collectFromCredentials, sweepAlertPoll, type AlertPollWorld } from "./alert-poll-sweep";
import { Slots } from "./git-remote";
import { gitChildEnded, gitChildStarted } from "./git-children";
import { constants } from "node:perf_hooks";
import { noteGc, resetLiveHeap } from "./live-heap";
import { startHeapSampling, stopHeapSampling } from "./heap-sampled";
import { HOLDER } from "./leader-holder";
import {
  GIT_SLOTS_GROUP_KEY,
  GIT_SLOTS_STUCK_MS,
  gitSlotsReading,
  hubServerReadings,
  leaseGroupKey,
  LEASE_FAILING_MS,
  memoryGroupKey,
  readCgroupMemory,
  REPACK_GROUP_KEY,
  repackReading,
  SILENT_MS,
  takeKeeps,
  rowKeeps,
  serverReadingsClock,
  takeSample,
  takeWrite,
  noteLeaseFailure,
  UNCLEAN_GROUP_KEY,
  UNCLEAN_MS,
  MAX_KEEPS,
} from "./server-readings";

const GiB = 2 ** 30;
const T0 = new Date("2026-11-01T18:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const min = (m: number) => m * 60_000;

const g = globalThis as unknown as { __afkServerReadings?: unknown; __afkGitChildren?: unknown };
afterEach(() => {
  resetLiveHeap();
  delete g.__afkServerReadings;
  delete g.__afkGitChildren;
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** A process's row, at ease unless told otherwise. */
const row = (o: Partial<ServerReading> = {}): ServerReading => ({
  hour: "2026-11-01T18:00:00.000Z",
  holder: "afk-hub-a/1/aaaa",
  role: "leader",
  pod: "afk-hub-a",
  version: "test",
  started: T0.toISOString(),
  readAt: T0.toISOString(),
  rssBytes: 1 * GiB,
  rssPeak: 1 * GiB,
  heapBytes: 0.5 * GiB,
  heapPeak: 0.5 * GiB,
  heapLimit: 2 * GiB,
  cgBytes: 1.5 * GiB,
  cgPeak: 1.5 * GiB,
  cgMax: 4 * GiB,
  gitChildren: 0,
  gitChildrenPeak: 2,
  leaseFailures: 0,
  leaseFailedAt: null,
  leaseError: null,
  stoppedAt: null,
  stopCode: null,
  unclean: null,
  sources: null,
  keeps: null,
  ...o,
});

const byKey = (readings: ReturnType<typeof hubServerReadings>) => Object.fromEntries(readings.map((r) => [r.groupKey, r]));
const ROLES = ["leader", "standby"];
const both = (o: Partial<ServerReading> = {}, s: Partial<ServerReading> = {}) => [
  row(o),
  row({ holder: "afk-hub-b/1/bbbb", pod: "afk-hub-b", role: "standby", ...s }),
];

describe("readCgroupMemory", () => {
  const files = (f: Record<string, string>) => async (p: string) => {
    if (p in f) return f[p];
    throw new Error(`ENOENT ${p}`);
  };

  it("reads cgroup v2's working set as the kubelet does, against memory.max", async () => {
    const read = files({
      "/sys/fs/cgroup/memory.current": `${3 * GiB}\n`,
      "/sys/fs/cgroup/memory.stat": `anon 100\ninactive_file ${GiB}\nactive_file 5\n`,
      "/sys/fs/cgroup/memory.max": `${4 * GiB}\n`,
    });
    expect(await readCgroupMemory(read)).toEqual({ bytes: 2 * GiB, max: 4 * GiB });
  });

  it("reads no limit from v2's max, and falls back to v1", async () => {
    expect(await readCgroupMemory(files({ "/sys/fs/cgroup/memory.current": "100", "/sys/fs/cgroup/memory.max": "max" }))).toEqual({ bytes: 100, max: null });
    const v1 = files({
      "/sys/fs/cgroup/memory/memory.usage_in_bytes": "500",
      "/sys/fs/cgroup/memory/memory.stat": "total_inactive_file 200\n",
      "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712",
    });
    expect(await readCgroupMemory(v1)).toEqual({ bytes: 300, max: null });
  });

  it("is null where there is no cgroup, as on a Mac", async () => {
    expect(await readCgroupMemory(files({}))).toBeNull();
  });
});

describe("the sampler", () => {
  it("says a sample crossed the line only the first time, and again once it came back under", () => {
    const at = (pct: number) => ({ rss: GiB, heap: 0.1 * GiB, heapLimit: 2 * GiB, cg: { bytes: (pct / 100) * 4 * GiB, max: 4 * GiB } });
    expect(takeSample(at(50))).toBe(false);
    expect(takeSample(at(85))).toBe(true);
    expect(takeSample(at(90))).toBe(false);
    expect(takeSample(at(60))).toBe(false);
    expect(takeSample({ rss: GiB, heap: 1.7 * GiB, heapLimit: 2 * GiB, cg: null })).toBe(true);
  });

  it("hands a write the peaks and lease failures since the last, then forgets them", () => {
    takeSample({ rss: 2 * GiB, heap: GiB, heapLimit: 2 * GiB, cg: { bytes: 3 * GiB, max: 4 * GiB } });
    takeSample({ rss: GiB, heap: 0.5 * GiB, heapLimit: 2 * GiB, cg: { bytes: 2 * GiB, max: 4 * GiB } });
    noteLeaseFailure("connection refused", T0);
    gitChildStarted();
    gitChildStarted();
    gitChildEnded();
    const w = takeWrite("standby", at(min(1)))!;
    expect(w).toMatchObject({ role: "standby", rssBytes: GiB, rssPeak: 2 * GiB, cgBytes: 2 * GiB, cgPeak: 3 * GiB, cgMax: 4 * GiB, leaseFailures: 1, leaseError: "connection refused", gitChildren: 1, gitChildrenPeak: 2 });
    expect(w.hour).toBe("2026-11-01T18:00:00.000Z");
    expect(takeWrite("standby", at(min(2)))).toMatchObject({ rssPeak: GiB, cgPeak: 2 * GiB, leaseFailures: 0, leaseError: null, gitChildren: 1, gitChildrenPeak: 1 });
  });

  it("hands a write the lowest old generation a mark-compact left, external, and RSS less the committed heap, over the last ten minutes (AFK-13490)", () => {
    const MiB = 2 ** 20;
    const t = (m: number) => at(min(m)).getTime();
    const sample = (heapTotal: number, external = 12) => ({ rss: 807 * MiB, heap: 300 * MiB, heapTotal: heapTotal * MiB, external: external * MiB, heapLimit: 2 * GiB, cg: null });
    const major = (oldSpace: number, m: number) =>
      noteGc({ detail: { kind: constants.NODE_PERFORMANCE_GC_MAJOR } }, () => [
        { space_name: "new_space", space_used_size: 24 * MiB },
        { space_name: "old_space", space_used_size: oldSpace * MiB },
        { space_name: "code_space", space_used_size: 19 * MiB },
      ], t(m));
    // The branch's copy on 9 Dec 2026: RSS flat at 807 MiB while V8's committed heap swung 382 to 458 MiB.
    takeSample(sample(401), t(0));
    expect(takeWrite("leader", at(min(1)))).toMatchObject({ liveHeapBytes: null, nativeBytes: 406 * MiB, externalBytes: 12 * MiB });
    takeSample(sample(458, 10), t(2));
    takeSample(sample(382, 14), t(3));
    major(240, 2);
    major(202, 3);
    major(249, 4);
    expect(takeWrite("leader", at(min(4)))).toMatchObject({ liveHeapBytes: 221 * MiB, nativeBytes: 349 * MiB, externalBytes: 10 * MiB });
    // Past ten minutes the window has let the lows go, keeping the newest where nothing new came.
    takeSample(sample(420, 13), t(13));
    expect(takeWrite("leader", at(min(14)))).toMatchObject({ liveHeapBytes: 268 * MiB, nativeBytes: 387 * MiB, externalBytes: 13 * MiB });
    // A sample that read no committed heap or external adds nothing to either low.
    takeSample({ rss: 900 * MiB, heap: 300 * MiB, heapLimit: 2 * GiB, cg: null }, t(15));
    expect(takeWrite("leader", at(min(15)))).toMatchObject({ nativeBytes: 387 * MiB, externalBytes: 13 * MiB });
  });

  it("hands a write the store's counts since the last write took them (AFK-4277)", () => {
    const counts = (n: number): StoreSources => ({
      pool: 10,
      person: { sent: 10 * n, waited: n, waitMs: 100 * n, heldMs: 50 * n },
      line: { sent: 20 * n, waited: 2 * n, waitMs: 200 * n, heldMs: 500 * n },
      server: { sent: 5 * n, waited: 0, waitMs: 0, heldMs: 30 * n },
    });
    takeSample({ rss: GiB, heap: 0.5 * GiB, heapLimit: 2 * GiB, cg: null });
    expect(takeWrite("leader", at(min(1)), {}, counts(1))!.sources).toEqual(counts(1));
    expect(takeWrite("leader", at(min(2)), {}, counts(3))!.sources).toEqual(counts(2));
    expect(takeWrite("leader", at(min(3)))!.sources).toBeNull();
  });
});

describe("the keeps (AFK-12742)", () => {
  it("carries each keep's peak in the hour on every write of it, and starts again at a new hour", () => {
    expect(takeKeeps("2026-12-02T00:00:00.000Z", { "__afkA": 5, "__afkB": 0 })).toEqual({ __afkA: 5 });
    expect(takeKeeps("2026-12-02T00:00:00.000Z", { "__afkA": 3, "__afkB": 7 })).toEqual({ __afkB: 7, __afkA: 5 });
    expect(takeKeeps("2026-12-02T01:00:00.000Z", { "__afkA": 2 })).toEqual({ __afkA: 2 });
  });

  it("writes only the largest MAX_KEEPS of them", () => {
    const read = Object.fromEntries(Array.from({ length: MAX_KEEPS + 10 }, (_, i) => [`__afkK${i}`, i + 1]));
    const kept = takeKeeps("2026-12-02T00:00:00.000Z", read);
    expect(Object.keys(kept)).toHaveLength(MAX_KEEPS);
    expect(kept[`__afkK${MAX_KEEPS + 9}`]).toBe(MAX_KEEPS + 10);
    expect(kept.__afkK0).toBeUndefined();
  });
});

describe("the sampled heap beside the keeps (AFK-14333)", () => {
  it("rides every write whole, outside the keeps' cap", () => {
    const read = Object.fromEntries(Array.from({ length: MAX_KEEPS + 10 }, (_, i) => [`__afkK${i}`, i + 1]));
    const sampled = { "heap sampled total bytes": 9e8, "heap sampled src/lib/a.ts bytes": 1 };
    const kept = rowKeeps("2026-12-02T00:00:00.000Z", read, sampled);
    expect(Object.keys(kept)).toHaveLength(MAX_KEEPS + 2);
    expect(kept).toMatchObject(sampled);
  });
});

describe("the readings clock's tick and the sampled heap (AFK-14333)", () => {
  afterEach(() => stopHeapSampling());

  it("reads the sampler on its tick and writes what it read on that minute's row", async () => {
    vi.stubEnv("POD_NAME", `afk-hub-sampled-${Math.random()}`);
    startHeapSampling();
    takeSample({ rss: GiB, heap: GiB / 2, heapLimit: 2 * GiB, cg: null });
    await serverReadingsClock.tick(new Date("2026-01-07T10:00:00.000Z"));
    const [kept] = (await newestServerReadings("2026-01-07T10:00:00.000Z")).filter((r) => r.holder === HOLDER);
    expect(Object.keys(kept.keeps ?? {})).toContain("heap sampled total bytes");
  });
});

describe("hubServerReadings", () => {
  const now = at(min(1));

  it("names the sampled heap's largest files apart from the keeps in the memory group's details (AFK-14333)", () => {
    const sampled = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`heap sampled src/lib/f${i}.ts bytes`, (i + 1) * 1e8]));
    const keeps = { ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`__afkK${i}`, i + 1])), ...sampled, "heap sampled total bytes": 4e9 };
    const r = byKey(hubServerReadings(both({ keeps }), [], ROLES, now, 0));
    const details = r[memoryGroupKey("leader")].details!;
    expect(Object.keys(details.keeps as Record<string, number>).every((k) => k.startsWith("__afkK"))).toBe(true);
    expect(Object.keys(details.keeps as Record<string, number>)).toHaveLength(12);
    expect(details.sampled).toEqual({
      "heap sampled total bytes": 4e9,
      "heap sampled src/lib/f7.ts bytes": 8e8,
      "heap sampled src/lib/f6.ts bytes": 7e8,
      "heap sampled src/lib/f5.ts bytes": 6e8,
      "heap sampled src/lib/f4.ts bytes": 5e8,
      "heap sampled src/lib/f3.ts bytes": 4e8,
    });
    expect(r[memoryGroupKey("standby")].details!.sampled).toBeNull();
  });

  it("names the hour's largest keeps in the memory group's details (AFK-12742)", () => {
    const keeps = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`__afkK${i}`, i + 1]));
    const r = byKey(hubServerReadings(both({ keeps }), [], ROLES, now, 0));
    const named = r[memoryGroupKey("leader")].details!.keeps as Record<string, number>;
    expect(Object.keys(named)).toHaveLength(12);
    expect(named.__afkK19).toBe(20);
    expect(r[memoryGroupKey("standby")].details!.keeps).toBeNull();
  });

  it("reads every group ok at ease, quoting the figures", () => {
    const r = byKey(hubServerReadings(both(), [], ROLES, now, 0));
    expect(Object.keys(r).sort()).toEqual([leaseGroupKey("leader"), leaseGroupKey("standby"), memoryGroupKey("leader"), memoryGroupKey("standby"), UNCLEAN_GROUP_KEY].sort());
    expect(Object.values(r).every((x) => !x.bad)).toBe(true);
    expect(r[memoryGroupKey("leader")].label).toBe("The hub's leader at 38% of its memory limit (1.50 GB of 4.00 GB), heap 25%");
    expect(r[memoryGroupKey("leader")].details).toMatchObject({ workingSet: "1.50 GB", limit: "4.00 GB", gitChildrenPeak: 2 });
  });

  it("reads memory bad on a working set past 80% of the container's limit, whatever RSS says", () => {
    const r = byKey(hubServerReadings(both({ cgBytes: 3.4 * GiB, rssBytes: GiB }), [], ROLES, now, 0));
    expect(r[memoryGroupKey("leader")]).toMatchObject({ bad: true, label: "The hub's leader at 85% of its memory limit (3.40 GB of 4.00 GB), heap 25%" });
    expect(r[memoryGroupKey("standby")].bad).toBe(false);
  });

  it("reads memory bad on a heap past 80% of V8's limit, with no cgroup to read", () => {
    const r = byKey(hubServerReadings(both({}, { heapBytes: 1.7 * GiB, cgBytes: null, cgMax: null }), [], ROLES, now, 0));
    expect(r[memoryGroupKey("standby")]).toMatchObject({ bad: true, label: "The hub's standby heap at 85% of its limit (1.70 GB of 2.00 GB)" });
  });

  it("reads the lease bad while a role's reads keep failing, and ok once they stopped", () => {
    const failing = both({}, { leaseFailures: 30, leaseFailedAt: now.toISOString(), leaseError: "the lease could not be read: timeout" });
    const r = byKey(hubServerReadings(failing, [], ROLES, now, 0));
    expect(r[leaseGroupKey("standby")]).toMatchObject({ bad: true, details: { failuresThisHour: 30 } });
    expect(r[leaseGroupKey("standby")].label).toContain("timeout");
    expect(r[leaseGroupKey("leader")].bad).toBe(false);
    const later = new Date(now.getTime() + LEASE_FAILING_MS + 1);
    const quiet = failing.map((x) => ({ ...x, readAt: later.toISOString() }));
    expect(byKey(hubServerReadings(quiet, [], ROLES, later, 0))[leaseGroupKey("standby")].bad).toBe(false);
  });

  it("reads a role that stopped writing bad, but not before the reader has been up long enough to know", () => {
    const leaderOnly = [row()];
    expect(byKey(hubServerReadings(leaderOnly, [], ROLES, now, T0.getTime()))[memoryGroupKey("standby")]).toBeUndefined();
    const late = at(SILENT_MS + min(1));
    const stale = [row({ readAt: late.toISOString() }), row({ role: "standby", holder: "b", readAt: T0.toISOString() })];
    const r = byKey(hubServerReadings(stale, [], ROLES, late, T0.getTime()));
    expect(r[memoryGroupKey("standby")]).toMatchObject({ bad: true, label: "The hub's standby unread since 2026-11-01 18:00 UTC" });
    expect(r[leaseGroupKey("standby")].bad).toBe(true);
    const never = byKey(hubServerReadings([row({ readAt: late.toISOString() })], [], ROLES, late, T0.getTime()));
    expect(never[leaseGroupKey("standby")].bad).toBe(true);
  });

  it("reads an unclean end bad for an hour, once a process however many hours it carries it", () => {
    const unclean = { holder: "afk-hub-a/1/old", role: "leader", lastAt: T0.toISOString(), cgBytes: 3.9 * GiB, cgMax: 4 * GiB, rssBytes: 1.3 * GiB, leaseFailedAt: null, leaseError: null };
    const found = [row({ role: "standby", unclean }), row({ role: "standby", hour: "2026-11-01T19:00:00.000Z", unclean })];
    const r = byKey(hubServerReadings(both(), found, ROLES, now, 0));
    expect(r[UNCLEAN_GROUP_KEY]).toMatchObject({ bad: true, label: "The hub's leader in pod afk-hub-a ended with no stop mark after 2026-11-01 18:00 UTC" });
    expect((r[UNCLEAN_GROUP_KEY].details as { ended: unknown[] }).ended).toEqual([
      expect.objectContaining({ lastWorkingSet: "3.90 GB", limit: "4.00 GB", restartedAs: "afk-hub-a/1/aaaa" }),
    ]);
    expect(byKey(hubServerReadings(both(), found, ROLES, at(UNCLEAN_MS + 1), 0))[UNCLEAN_GROUP_KEY].bad).toBe(false);
  });

  it("names a lost lease or a stop that couldn't finish, with its line, where the ended process left a note, apart from an end with none (AFK-13589)", () => {
    const base = { role: "leader", lastAt: T0.toISOString(), cgBytes: GiB, cgMax: 4 * GiB, rssBytes: GiB, leaseFailedAt: null, leaseError: null };
    const fenced = { ...base, holder: "afk-hub-a/1/old", exitNote: { cause: "refused", reason: "another server holds the lease now", at: T0.toISOString() } };
    const r = byKey(hubServerReadings(both(), [row({ role: "standby", unclean: fenced })], ROLES, now, 0));
    expect(r[UNCLEAN_GROUP_KEY].label).toBe(
      "The hub's leader in pod afk-hub-a ended with no stop mark after 2026-11-01 18:00 UTC: it lost its lease (refused): another server holds the lease now",
    );
    expect((r[UNCLEAN_GROUP_KEY].details as { ended: { exit: unknown }[] }).ended[0].exit).toEqual({
      words: "it lost its lease (refused): another server holds the lease now",
      cause: "refused",
      reason: "another server holds the lease now",
      at: T0.toISOString(),
    });

    const stop = { ...base, holder: "afk-hub-a/1/old", exitNote: { cause: "stop-deadline", reason: "the lease was not given up within its hold", at: T0.toISOString() } };
    expect(byKey(hubServerReadings(both(), [row({ role: "standby", unclean: stop })], ROLES, now, 0))[UNCLEAN_GROUP_KEY].label).toMatch(
      /: its stop couldn't finish \(stop-deadline\): the lease was not given up within its hold$/,
    );

    const crashed = byKey(hubServerReadings(both(), [row({ role: "standby", unclean: { ...base, holder: "afk-hub-a/1/old", exitNote: null } })], ROLES, now, 0));
    expect(crashed[UNCLEAN_GROUP_KEY].label).toBe("The hub's leader in pod afk-hub-a ended with no stop mark after 2026-11-01 18:00 UTC");
    expect((crashed[UNCLEAN_GROUP_KEY].details as { ended: { exit: unknown }[] }).ended[0].exit).toBeNull();
  });
});

describe("repackReading (AFK-4407)", () => {
  const held = { why: "killed", holder: "afk-hub-x/1/dead0001", since: "2026-11-02T13:47:52.000Z", at: "2026-11-02T14:18:00.000Z", bound: "b" };

  it("reads bad while a repo is held, naming it and why, and lists every repo with something to say", () => {
    const r = repackReading([
      { repo: "p/big.git", packs: 14, tmpPacks: 1, lock: null, held },
      { repo: "p/busy.git", packs: 9, tmpPacks: 0, lock: { holder: "afk-hub-y/1/live0001", since: "2026-11-02T14:20:00.000Z" }, held: null },
    ]);
    expect(r).toMatchObject({ groupKey: REPACK_GROUP_KEY, bad: true, label: "1 repo on afk's remote left unrepacked: p/big.git (killed)" });
    expect((r.details!.repos as unknown[]).length).toBe(2);
  });

  it("reads ok with nothing held", () => {
    expect(repackReading([])).toEqual({ groupKey: REPACK_GROUP_KEY, label: "Every repo on afk's remote repacks", bad: false, details: null });
  });
});

describe("gitSlotsReading (AFK-4557)", () => {
  it("reads bad while every slot stays taken past its line, and ok once one comes back", async () => {
    let t = Date.parse("2026-11-03T01:17:00.000Z");
    const slots = new Slots(2, () => t);
    const a = await slots.take(0);
    t += 60_000;
    await slots.take(0);
    void slots.take(20_000);
    const read = () => gitSlotsReading(slots, new Date(t), 36_000);

    // Full, but the newest slot is younger than the line: clones still turning over.
    t += GIT_SLOTS_STUCK_MS;
    expect(read()).toMatchObject({ groupKey: GIT_SLOTS_GROUP_KEY, bad: false });

    t += 1;
    const stuck = read();
    expect(stuck).toMatchObject({ bad: true, label: "Every one of afk's 2 upload-pack slots taken since 2026-11-03 01:18 UTC, 1 waiting" });
    expect(stuck.details).toMatchObject({ busy: 2, waiting: 1, size: 2, newestTakenAt: "2026-11-03T01:18:00.000Z", lineMinutes: 11 });

    // A slot back goes straight to the waiter, taken afresh now: the set has turned over.
    a!();
    expect(read()).toMatchObject({ bad: false, label: "afk's git remote turns its upload-pack slots over", details: { busy: 2, waiting: 0 } });
  });

  it("reads ok with slots free, however long the others are held", async () => {
    let t = 0;
    const slots = new Slots(2, () => t);
    await slots.take(0);
    t += GIT_SLOTS_STUCK_MS * 10;
    expect(gitSlotsReading(slots, new Date(t), 36_000)).toMatchObject({ bad: false, details: { busy: 1, size: 2 } });
    expect(gitSlotsReading(new Slots(6), new Date(), 36_000).details).toMatchObject({ busy: 0, newestTakenAt: null });
  });
});

describe("server_readings", () => {
  const H = "2026-01-05T10:00:00.000Z";
  const w = (o: Partial<ServerReadingWrite>): ServerReadingWrite => {
    const { stoppedAt, stopCode, unclean, ...r } = row({ hour: H, started: H, readAt: H, ...o });
    return { ...r, stoppedAt, stopCode, unclean };
  };

  it("folds a process's writes in one hour into one row: the hour's peaks, the failures added, the rest the newest", async () => {
    const holder = `p/${Math.random()}`;
    await writeServerReading(w({ holder, pod: holder, rssBytes: 2 * GiB, rssPeak: 2 * GiB, leaseFailures: 2, leaseFailedAt: H, leaseError: "one" }));
    await writeServerReading(w({ holder, pod: holder, readAt: "2026-01-05T10:01:00.000Z", rssBytes: GiB, rssPeak: GiB, cgPeak: 0.5 * GiB, leaseFailures: 1 }));
    const rows = (await newestServerReadings(H)).filter((r) => r.holder === holder);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ rssBytes: GiB, rssPeak: 2 * GiB, cgPeak: 1.5 * GiB, leaseFailures: 3, leaseError: "one", readAt: "2026-01-05T10:01:00.000Z" });
  });

  it("names the last holder of a pod that left no stop mark, and none that did", async () => {
    const pod = `afk-hub-${Math.random()}`;
    await writeServerReading(w({ pod, holder: `${pod}/1/a`, role: "leader", cgBytes: 3.75 * GiB }));
    expect(await uncleanServerBefore(pod, `${pod}/2/b`)).toMatchObject({ holder: `${pod}/1/a`, role: "leader", cgBytes: 3.75 * GiB, cgMax: 4 * GiB, leaseFailedAt: null });
    expect(await uncleanServerBefore(pod, `${pod}/1/a`)).toBeNull();
    await writeServerReading(w({ pod, holder: `${pod}/1/a`, role: "leader", stoppedAt: H, stopCode: 1 }));
    expect(await uncleanServerBefore(pod, `${pod}/2/b`)).toBeNull();
  });

  it("keeps a person's request, a runner's call and a clock's tick each under its own source, the hour's writes added (AFK-4277)", async () => {
    vi.stubEnv("NEXT_PUBLIC_AFK_VERSION", `sources-${Math.random()}`);
    const lanes = boardDispatcher(10);
    const send = () => lanes.run(requestNote() ?? markNote(), () => Promise.resolve());
    // A request as the board's server hands it over, through the notes route timings make.
    const request = (method: string, url: string) =>
      new Promise<void>((resolve, reject) => {
        const req = new IncomingMessage(new Socket());
        Object.assign(req, { method, url, headers: { "user-agent": "Mozilla/5.0 (iPhone)" } });
        timeRequest(req, new ServerResponse(req), () => {
          send().then(() => resolve(), reject);
          return true;
        });
      });
    await request("GET", "/api/todos/t1/spend");
    await request("POST", "/api/runner/s1/call");
    await request("POST", "/api/runner/s1/call");
    // A clock's tick, outside any request.
    await send();
    takeSample({ rss: GiB, heap: 0.5 * GiB, heapLimit: 2 * GiB, cg: null });
    const holder = `p/${Math.random()}`;
    const role = `leader-${holder}`;
    await writeServerReading(takeWrite(role, new Date(H), { holder, pod: holder }, { pool: 10, ...lanes.bySource!() })!);
    await send();
    await writeServerReading(takeWrite(role, new Date("2026-01-05T10:01:00.000Z"), { holder, pod: holder }, { pool: 10, ...lanes.bySource!() })!);
    const [kept] = (await newestServerReadings(H)).filter((r) => r.holder === holder);
    expect(kept.sources).toMatchObject({
      pool: 10,
      person: { sent: 1, waited: 0, waitMs: 0 },
      line: { sent: 2, waited: 0, waitMs: 0 },
      server: { sent: 2, waited: 0, waitMs: 0 },
    });
  });

  it("reads a row the release before wrote as not counted", async () => {
    const holder = `p/${Math.random()}`;
    await writeServerReading(w({ holder, pod: holder, role: `leader-${holder}` }));
    const [kept] = (await newestServerReadings(H)).filter((r) => r.holder === holder);
    expect(kept.sources).toBeNull();
    expect(kept.keeps).toBeNull();
  });

  it("keeps the newest write's keeps on the hour's row, and the last ones where a write carries none (AFK-12742)", async () => {
    const holder = `p/${Math.random()}`;
    const role = `leader-${holder}`;
    await writeServerReading(w({ holder, pod: holder, role, keeps: { "__afkReadMemoV3.entries": 1_200, "fold cache bytes": 9e8 } }));
    await writeServerReading(w({ holder, pod: holder, role, readAt: "2026-01-05T10:01:00.000Z", keeps: { "__afkReadMemoV3.entries": 1_500, "fold cache bytes": 9e8 } }));
    await writeServerReading(w({ holder, pod: holder, role, readAt: "2026-01-05T10:02:00.000Z", keeps: null }));
    const [kept] = (await newestServerReadings(H)).filter((r) => r.holder === holder);
    expect(kept.keeps).toEqual({ "__afkReadMemoV3.entries": 1_500, "fold cache bytes": 9e8 });
  });

  it("lists the processes that found an unclean end since a time", async () => {
    const holder = `p/${Math.random()}`;
    const unclean = { holder: "gone", role: "leader", lastAt: H, cgBytes: null, cgMax: null, rssBytes: GiB, leaseFailedAt: H, leaseError: "timeout", exitNote: null };
    await writeServerReading(w({ holder, pod: holder, unclean }));
    expect((await uncleanServerEnds(H)).find((r) => r.holder === holder)?.unclean).toEqual(unclean);
  });

  it("keeps why the process before exited, where it left a note, through every write of its finder's hour (AFK-13589)", async () => {
    const holder = `p/${Math.random()}`;
    const exitNote = { cause: "refused", reason: "another server holds the lease now", at: "2026-01-05T09:59:58.000Z" };
    const unclean = { holder: "fenced", role: "leader", lastAt: H, cgBytes: null, cgMax: null, rssBytes: GiB, leaseFailedAt: null, leaseError: null, exitNote };
    await writeServerReading(w({ holder, pod: holder, unclean }));
    // A later write of the hour that carries none never takes it off.
    await writeServerReading(w({ holder, pod: holder, readAt: "2026-01-05T10:01:00.000Z", unclean: null }));
    expect((await uncleanServerEnds(H)).find((r) => r.holder === holder)?.unclean).toEqual(unclean);
  });
});

describe("the hub_server source", () => {
  it("wakes the ops manager when the standby's lease reads keep failing and when the leader's memory crosses the line", async () => {
    vi.stubEnv("AFK_LEADER_LEASE", "1");
    const product = await createProduct(`hub server ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "hub_server", label: "The hub's server processes" });
    const woken: string[] = [];
    const w: AlertPollWorld = {
      listActiveProducts: async () => (await listProducts("active")).filter((p) => p.id === product.id),
      listAlertSources,
      listAlertGroupStates,
      recordAlertReading,
      markAlertGroupWoken,
      collect: async (s) => await collectFromCredentials(s),
      tell: async (_productId, say, settled) => {
        const said = await say(null);
        if (!said) return { dropped: true };
        woken.push(String(said.message));
        const r = { woke: `s${woken.length}` };
        await settled(r);
        return r;
      },
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    const states = async () =>
      Object.fromEntries((await listAlertGroupStates(product.id)).filter((s) => s.sourceId === source.id).map((s) => [s.groupKey, s.state]));
    const tag = Math.random().toString(36).slice(2);
    const write = async (m: number, leader: Partial<ServerReading>, standby: Partial<ServerReading>) => {
      const t = at(min(m)).toISOString();
      for (const r of both({ holder: `l-${tag}`, readAt: t, ...leader }, { holder: `s-${tag}`, readAt: t, ...standby })) {
        const { stoppedAt, stopCode, unclean, ...rest } = r;
        await writeServerReading({ ...rest, hour: "2026-11-01T18:00:00.000Z", stoppedAt, stopCode, unclean });
      }
    };
    const sweep = async (m: number) => {
      vi.setSystemTime(at(min(m)));
      await sweepAlertPoll(at(min(m)), w);
    };

    await write(0, {}, {});
    await sweep(0);
    expect(await states()).toMatchObject({ [memoryGroupKey("leader")]: "ok", [leaseGroupKey("standby")]: "ok", [UNCLEAN_GROUP_KEY]: "ok" });

    for (const m of [5, 10, 15, 20]) {
      await write(m, { cgBytes: 3.5 * GiB }, { leaseFailures: 12, leaseFailedAt: at(min(m)).toISOString(), leaseError: "the lease could not be read: timeout" });
      await sweep(m);
    }
    expect(await states()).toMatchObject({ [memoryGroupKey("leader")]: "bad", [leaseGroupKey("standby")]: "bad", [memoryGroupKey("standby")]: "ok" });
    expect(woken.length).toBeGreaterThan(0);
  });
});
