import { describe, expect, it } from "vitest";
import { buildkitDiskGroupKey, buildkitDiskReadings, CELL_DISK_ALERT_PCT, cellDiskGroupKey, cellDiskReadings, HUB_ZOT_DISK_GROUP_KEY, hubZotDisk, hubZotDiskReadings, readBuildkitDisks, readCellDisk, readHubZotDisk } from "./registry-disk";
import type { BuildkitDisk, Cell, CellDisk } from "./types";

const GiB = 2 ** 30;
const NOW = new Date("2026-10-22T10:30:00.000Z");

const cell = (id: string, registryDisk: CellDisk | null | undefined): Cell => ({
  id,
  name: `Cell ${id}`,
  provider: null,
  cluster: null,
  poolType: null,
  sessionBudget: 1,
  chartVersion: null,
  agentVersion: null,
  architectures: [],
  environments: null,
  registryDisk,
  kind: "hosted",
  pause: null,
  joinedAt: NOW.toISOString(),
  lastSeenAt: NOW.toISOString(),
  forgottenAt: null,
});

describe("a cell's Zot disk (AFK-1813)", () => {
  it("reads only a well-formed reading from an agent", () => {
    const ok = { usedBytes: 1, sizeBytes: 2, at: NOW.toISOString() };
    expect(readCellDisk(ok)).toEqual(ok);
    expect(readCellDisk(undefined)).toBeNull();
    expect(readCellDisk({ ...ok, sizeBytes: 0 })).toBeNull();
    expect(readCellDisk({ ...ok, usedBytes: "1" })).toBeNull();
    expect(readCellDisk({ ...ok, at: "yesterday" })).toBeNull();
  });

  it("is one alert group per cell, bad from the threshold, and says nothing of a cell with no fresh reading", () => {
    const at = new Date(NOW.getTime() - 5 * 60_000).toISOString();
    const readings = cellDiskReadings(
      [
        cell("full", { usedBytes: 27 * GiB, sizeBytes: 30 * GiB, at }),
        cell("roomy", { usedBytes: 6 * GiB, sizeBytes: 30 * GiB, at }),
        cell("edge", { usedBytes: (CELL_DISK_ALERT_PCT / 100) * 64 * GiB, sizeBytes: 64 * GiB, at }),
        cell("unread", null),
        cell("older", undefined),
        cell("stale", { usedBytes: 29 * GiB, sizeBytes: 30 * GiB, at: "2026-10-22T08:00:00.000Z" }),
      ],
      NOW,
    );
    expect(readings.map((r) => [r.groupKey, r.bad])).toEqual([
      [cellDiskGroupKey("full"), true],
      [cellDiskGroupKey("roomy"), false],
      [cellDiskGroupKey("edge"), true],
    ]);
    expect(readings[0]).toMatchObject({ label: "Cell full's Zot disk 90% full", details: { used: "27.0 GB", size: "30.0 GB", free: "3.0 GB", threshold: CELL_DISK_ALERT_PCT } });
  });
});

describe("the hub's own Zot disk (AFK-1817)", () => {
  const json = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("keeps what the sidecar says, and no reading where it doesn't answer or says nonsense", async () => {
    const url = "http://zot-disk.afk.svc:5001/";
    expect(await readHubZotDisk(url, NOW, json({ sizeBytes: 30 * GiB, usedBytes: 27 * GiB, availableBytes: 3 * GiB }))).toEqual({ usedBytes: 27 * GiB, sizeBytes: 30 * GiB, at: NOW.toISOString() });
    expect(hubZotDisk()).toEqual({ usedBytes: 27 * GiB, sizeBytes: 30 * GiB, at: NOW.toISOString() });
    expect(await readHubZotDisk(url, NOW, json({}, 500))).toBeNull();
    expect(await readHubZotDisk(url, NOW, json({ sizeBytes: 0, usedBytes: 1 }))).toBeNull();
    expect(await readHubZotDisk(url, NOW, (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch)).toBeNull();
    expect(hubZotDisk()).toBeNull();
    expect(await readHubZotDisk(undefined, NOW, json({ sizeBytes: 1, usedBytes: 1 }))).toBeNull();
  });

  it("is one group, bad from the threshold, and says nothing of a stale reading", () => {
    const at = new Date(NOW.getTime() - 5 * 60_000).toISOString();
    const full = hubZotDiskReadings({ usedBytes: 27.3 * GiB, sizeBytes: 29.4 * GiB, at }, NOW);
    expect(full).toHaveLength(1);
    expect(full[0]).toMatchObject({ groupKey: HUB_ZOT_DISK_GROUP_KEY, label: "The hub's Zot disk 93% full", bad: true, details: { free: "2.1 GB", threshold: CELL_DISK_ALERT_PCT } });
    expect(hubZotDiskReadings({ usedBytes: 20 * GiB, sizeBytes: 64 * GiB, at }, NOW)[0].bad).toBe(false);
    expect(hubZotDiskReadings({ usedBytes: 29 * GiB, sizeBytes: 30 * GiB, at: "2026-10-22T08:00:00.000Z" }, NOW)).toEqual([]);
    expect(hubZotDiskReadings(null, NOW)).toEqual([]);
  });
});

describe("a cell's BuildKits' disks (AFK-6222)", () => {
  // As Dev Squad's fenced BuildKit stood at 00:10 on 10 Nov 2026: full, under eight copies of afk.
  const full: BuildkitDisk = { kind: "fenced", clientId: "c1", usedBytes: 31.5 * GiB, sizeBytes: 32 * GiB, at: "2026-10-22T08:00:00.000Z", sharedBytes: 10 * GiB, privateBytes: 15 * GiB, ingestBytes: 3 * GiB, made: { by: "remake", usedBytes: 0 } };
  const open: BuildkitDisk = { kind: "open", clientId: null, usedBytes: 20 * GiB, sizeBytes: 64 * GiB, at: "2026-10-22T09:00:00.000Z", sharedBytes: null, privateBytes: null, ingestBytes: null, made: null };

  it("reads only well-formed readings, sizes alone, absent where the agent said nothing", () => {
    expect(readBuildkitDisks(undefined)).toBeUndefined();
    expect(readBuildkitDisks([full, open])).toEqual([full, open]);
    expect(readBuildkitDisks([{ ...full, kind: "other" }, { ...full, clientId: undefined }, { ...open, usedBytes: "1" }])).toEqual([]);
    // A figure that doesn't read as bytes reads as unknown, an open one's client as none, and anything else is dropped.
    const [got] = readBuildkitDisks([{ ...open, clientId: "c9", sharedBytes: -1, made: { by: "elsewhere" }, path: "/state/x" }])!;
    expect(got).toEqual({ ...open, sharedBytes: null });
  });

  it("is one alert group per BuildKit, bad from the threshold as the build found it, with what the cache's records hold and what is outside them", () => {
    const readings = buildkitDiskReadings([{ ...cell("a", null), buildkitDisks: [full, open] }], NOW);
    expect(readings.map((r) => [r.groupKey, r.bad])).toEqual([
      [buildkitDiskGroupKey("a", full), true],
      [buildkitDiskGroupKey("a", open), false],
    ]);
    expect(readings[0].groupKey).toBe("buildkit-disk:a:c1");
    expect(readings[0].label).toBe("Cell a's fenced BuildKit for client c1: disk 98% full as a build took its turn");
    expect(readings[0].details).toMatchObject({ percent: 98, threshold: CELL_DISK_ALERT_PCT, private: "15.0 GB", shared: "10.0 GB", outsideRecords: "6.5 GB", ingests: "3.0 GB", made: "remake", usedAfter: "0.0 GB" });
    expect(readings[1].label).toBe("Cell a's BuildKit: disk 31% full as a build took its turn");
    expect(readings[1].details).not.toHaveProperty("private");
  });

  it("holds a reading however old while its cell says hello, and says nothing for one that has stopped", () => {
    const quiet = { ...cell("b", null), buildkitDisks: [full], lastSeenAt: new Date(NOW.getTime() - 2 * 60 * 60_000).toISOString() };
    expect(buildkitDiskReadings([quiet], NOW)).toEqual([]);
    expect(buildkitDiskReadings([{ ...cell("c", null), buildkitDisks: [full] }], NOW)).toHaveLength(1);
    expect(buildkitDiskReadings([cell("d", null)], NOW)).toEqual([]);
  });
});
