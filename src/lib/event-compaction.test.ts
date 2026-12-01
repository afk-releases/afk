import { describe, expect, it } from "vitest";
import {
  CLOSED_FOR_MS,
  compactOnce,
  inWindow,
  markKey,
  outcomeLine,
  type CompactionDeps,
  type CompactionMark,
} from "./event-compaction";
import type { HubBackupsState } from "./hub-backups";
import { compactionNote, hubPgDiskReadings, noteCompaction, type HubPgDiskState } from "./hub-pg-disk";
import type { Driver } from "./store/driver-types";

const GB = 2 ** 30;
// A Monday, inside the hours.
const MONDAY = new Date("2026-12-07T05:30:00Z");

function disk(now: Date, dataUsed = 40 * GB, dataSize = 62 * GB): HubPgDiskState {
  const at = now.toISOString();
  return {
    startedAt: at,
    error: null,
    volumes: {
      data: { at, volume: { instance: "afk-pg-1", usedBytes: dataUsed, availableBytes: dataSize - dataUsed, capacityBytes: dataSize } },
      wal: { at, volume: { instance: "afk-pg-1", usedBytes: 1 * GB, availableBytes: 9 * GB, capacityBytes: 10 * GB } },
    },
  };
}

function backups(now: Date, opts: { running?: boolean; archiving?: string } = {}): HubBackupsState {
  const at = now.toISOString();
  return {
    startedAt: at,
    errors: {},
    parts: {
      "afk-pg": {
        at,
        reading: {
          cluster: {
            createdAt: "2026-10-01T00:00:00Z",
            conditions: [
              { type: "ContinuousArchiving", status: opts.archiving ?? "True", reason: opts.archiving ? "Failing" : null, message: null },
              { type: "LastBackupSucceeded", status: "True", reason: null, message: null },
            ],
          },
          backups: [
            { name: "nightly-1206", phase: "completed", createdAt: "2026-12-07T02:00:00Z", startedAt: "2026-12-07T02:00:00Z", stoppedAt: "2026-12-07T04:20:00Z", error: null },
            ...(opts.running
              ? [{ name: "nightly-1207", phase: "running", createdAt: "2026-12-07T05:00:00Z", startedAt: "2026-12-07T05:00:00Z", stoppedAt: null, error: null }]
              : []),
          ],
        },
      },
    },
  };
}

const MONTHS = [
  { name: "session_events_202610", from: "2026-10-01T00:00:00.000Z", to: "2026-11-01T00:00:00.000Z" },
  { name: "session_events_202611", from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z" },
  { name: "session_events_202612", from: "2026-12-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" },
];

const INDEXES: Record<string, { name: string; bytes: number }[]> = {
  session_events_202610: [
    { name: "session_events_202610_pkey", bytes: 0.7 * GB },
    { name: "session_events_202610_session_id_seq_idx", bytes: 2.1 * GB },
  ],
  session_events_202611: [{ name: "session_events_202611_pkey", bytes: 1.1 * GB }],
};

function world(opts: { now?: Date; disk?: (now: Date) => HubPgDiskState; backups?: HubBackupsState | null; locked?: boolean; leftovers?: string[]; fail?: string } = {}) {
  let now = opts.now ?? MONDAY;
  const settings = new Map<string, string>();
  const calls: string[] = [];
  const driver = { close: async () => void calls.push("close") } as unknown as Driver;
  const deps: CompactionDeps = {
    now: () => now,
    months: async () => MONTHS,
    getSetting: async (k) => settings.get(k) ?? null,
    setSetting: async (k, v) => void settings.set(k, v),
    readDisk: async () => (opts.disk ?? disk)(now),
    backups: () => (opts.backups === undefined ? backups(now) : opts.backups),
    open: async () => driver,
    build: {
      tryLock: async () => (calls.push("lock"), !opts.locked),
      unlock: async () => void calls.push("unlock"),
      indexes: async (_d, p) => INDEXES[p] ?? [],
      leftovers: async () => opts.leftovers ?? [],
      drop: async (_d, name) => void calls.push(`drop ${name}`),
      reindex: async (_d, name) => {
        if (name === opts.fail) throw new Error("canceling statement due to user request");
        calls.push(`reindex ${name}`);
        now = new Date(now.getTime() + 10 * 60_000);
        return Math.round((INDEXES.session_events_202610.find((i) => i.name === name)?.bytes ?? GB) / 8);
      },
    },
  };
  const mark = (p: string) => (settings.has(markKey(p)) ? (JSON.parse(settings.get(markKey(p))!) as CompactionMark) : null);
  return { deps, settings, calls, mark, setNow: (d: Date) => (now = d) };
}

describe("the hours a build may start in", () => {
  it("are 05:00 to 07:00 UTC, Monday to Saturday", () => {
    expect(inWindow(new Date("2026-12-07T04:59:59Z"))).toBe(false);
    expect(inWindow(new Date("2026-12-07T05:00:00Z"))).toBe(true);
    expect(inWindow(new Date("2026-12-07T06:59:59Z"))).toBe(true);
    expect(inWindow(new Date("2026-12-07T07:00:00Z"))).toBe(false);
    expect(inWindow(new Date("2026-12-12T05:30:00Z"))).toBe(true); // Saturday
    expect(inWindow(new Date("2026-12-06T05:30:00Z"))).toBe(false); // Sunday
  });
});

describe("a compaction run", () => {
  it("rebuilds the oldest closed month's indexes one at a time, and marks it done with their bytes and the disk's", async () => {
    let used = 40 * GB;
    const w = world({ disk: (now) => disk(now, (used -= GB)) });
    const out = await compactOnce(w.deps);
    expect(out.kind).toBe("done");
    expect(w.calls).toEqual(["lock", "reindex session_events_202610_pkey", "reindex session_events_202610_session_id_seq_idx", "unlock", "close"]);
    const mark = w.mark("session_events_202610")!;
    expect(mark.finishedAt).not.toBeNull();
    expect(mark.indexes.session_events_202610_pkey).toEqual({ before: 0.7 * GB, after: Math.round((0.7 * GB) / 8) });
    expect(mark.dataUsedBefore).toBeGreaterThan(mark.dataUsedAfter!);
    expect(outcomeLine(out)).toBe("session_events_202610: 2 indexes rebuilt compact, 2.80 GB to 0.35 GB");
    // One partition a run: November, two days closed, is the next one's, and the open month never is.
    expect(w.mark("session_events_202611")).toBeNull();
    expect(await compactOnce(w.deps)).toMatchObject({ kind: "done", partition: "session_events_202611" });
    expect((await compactOnce(w.deps)).kind).toBe("nothing");
    expect(w.mark("session_events_202612")).toBeNull();
  });

  it("takes a month once it has been closed two days", async () => {
    const w = world({ now: new Date(Date.parse("2026-12-01T00:00:00Z") + CLOSED_FOR_MS - 1) });
    w.settings.set(markKey("session_events_202610"), JSON.stringify({ finishedAt: "2026-11-23T05:40:00Z", indexes: {} }));
    expect((await compactOnce(w.deps)).kind).toBe("outside");
    w.setNow(new Date("2026-12-03T05:00:00Z"));
    const out = await compactOnce(w.deps);
    expect(out).toMatchObject({ kind: "done", partition: "session_events_202611" });
  });

  it("starts nothing outside the hours or on a Sunday, and opens no connection", async () => {
    for (const now of [new Date("2026-12-07T04:30:00Z"), new Date("2026-12-06T05:30:00Z")]) {
      const w = world({ now });
      expect(await compactOnce(w.deps)).toEqual({ kind: "outside" });
      expect(w.calls).toEqual([]);
    }
  });

  it("stops between indexes once the hours end, and carries on from its mark the next day", async () => {
    const w = world({ now: new Date("2026-12-07T06:55:00Z") });
    const out = await compactOnce(w.deps);
    expect(out).toMatchObject({ kind: "stopped", line: "session_events_202610: the hours ended before session_events_202610_session_id_seq_idx" });
    expect(Object.keys(w.mark("session_events_202610")!.indexes)).toEqual(["session_events_202610_pkey"]);
    w.setNow(new Date("2026-12-08T05:10:00Z"));
    w.calls.length = 0;
    expect((await compactOnce(w.deps)).kind).toBe("done");
    expect(w.calls.filter((c) => c.startsWith("reindex"))).toEqual(["reindex session_events_202610_session_id_seq_idx"]);
  });

  it("waits out a base backup under way, archiving that isn't True, and a reading 15 minutes old", async () => {
    for (const [held, line] of [
      [backups(MONDAY, { running: true }), "afk-pg's base backup nightly-1207 is under way"],
      [backups(MONDAY, { archiving: "False" }), "afk-pg's WAL archiving reads Failing"],
      [backups(new Date(MONDAY.getTime() - 16 * 60_000)), "afk-pg's backups are unread for 15 minutes"],
      [null, "afk-pg's backups are unread for 15 minutes"],
    ] as const) {
      const w = world({ backups: held });
      const out = await compactOnce(w.deps);
      expect(out).toEqual({ kind: "skipped", partition: "session_events_202610", line: `session_events_202610: session_events_202610_pkey not rebuilt, since ${line}` });
      expect(w.calls).toEqual(["lock", "unlock", "close"]);
    }
  });

  it("asks the disks afresh before each index, and skips one that would take either volume to the alert", async () => {
    // 47.9 GB of 62: the 0.7 GB key fits under 80%, the 2.1 GB index doesn't.
    let reads = 0;
    const w = world({ disk: (now) => (reads++, disk(now, 47.9 * GB)) });
    const out = await compactOnce(w.deps);
    expect(out).toMatchObject({ kind: "skipped" });
    expect(outcomeLine(out)).toMatch(/session_id_seq_idx not rebuilt, since afk-pg's data disk would read 81% with 2\.10 GB more/);
    expect(w.calls.filter((c) => c.startsWith("reindex"))).toEqual(["reindex session_events_202610_pkey"]);
    expect(reads).toBe(3); // room for each index, and the used bytes before the first build
  });

  it("skips where the disk reader didn't answer", async () => {
    const stale = disk(new Date(MONDAY.getTime() - 20 * 60_000));
    const w = world({ disk: () => ({ ...stale, error: "the reader answered 403" }) });
    expect(outcomeLine(await compactOnce(w.deps))).toBe(
      "session_events_202610: session_events_202610_pkey not rebuilt, since afk-pg's data disk is unread: the reader answered 403",
    );
  });

  it("does nothing while another run holds the lock, leftovers included", async () => {
    const w = world({ locked: true, leftovers: ["session_events_202610_pkey_ccnew"] });
    expect(await compactOnce(w.deps)).toEqual({ kind: "locked" });
    expect(w.calls).toEqual(["lock", "close"]);
  });

  it("drops a dead build's leftovers under the lock before it rebuilds", async () => {
    const w = world({ leftovers: ["session_events_202610_pkey_ccnew", "session_events_202610_pkey_ccold1"] });
    await compactOnce(w.deps);
    expect(w.calls.slice(0, 4)).toEqual(["lock", "drop session_events_202610_pkey_ccnew", "drop session_events_202610_pkey_ccold1", "reindex session_events_202610_pkey"]);
  });

  it("stops at a failed build, keeping what it had done", async () => {
    const w = world({ fail: "session_events_202610_session_id_seq_idx" });
    const out = await compactOnce(w.deps);
    expect(outcomeLine(out)).toBe("session_events_202610: rebuilding session_events_202610_session_id_seq_idx failed: canceling statement due to user request");
    expect(w.mark("session_events_202610")).toMatchObject({ finishedAt: null, indexes: { session_events_202610_pkey: { before: 0.7 * GB } } });
    expect(w.calls.slice(-2)).toEqual(["unlock", "close"]);
  });
});

describe("the data disk's alert group", () => {
  it("carries the compaction's last outcome, and its runbook names the clock", () => {
    noteCompaction("session_events_202610: 4 indexes rebuilt compact, 6.29 GB to 0.80 GB", MONDAY);
    const [data, wal] = hubPgDiskReadings(disk(MONDAY), MONDAY);
    expect(data.details).toMatchObject({ compaction: compactionNote() });
    expect(String(data.details!.runbook)).toContain("session_events index compaction");
    expect(wal.details).not.toHaveProperty("compaction");
  });
});
