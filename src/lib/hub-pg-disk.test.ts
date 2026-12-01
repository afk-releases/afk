import { afterEach, describe, expect, it, vi } from "vitest";
import { listAlertGroupStates, listAlertSources, markAlertGroupWoken, recordAlertReading, upsertAlertSource } from "@/lib/store/bound/alert-poll";
import { createProduct, listProducts, setProductRole } from "@/lib/store/bound/products";
import { collectFromCredentials, sweepAlertPoll, type AlertPollWorld } from "./alert-poll-sweep";
import {
  fullestVolumes,
  HUB_PG_DISK_ALERT_PCT,
  HUB_PG_DISK_SILENT_MS,
  hubPgDisk,
  hubPgDiskGroupKey,
  hubPgDiskReadings,
  OPENBAO_DISK_GROUP_KEY,
  pgVolumePercent,
  readHubPgDisk,
} from "./hub-pg-disk";

const GiB = 2 ** 30;
const T0 = new Date("2026-10-25T18:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const URL_ = "http://afk-pg-disk.afk.svc:5001/";

const g = globalThis as unknown as { __afkHubPgDisk?: unknown };
afterEach(() => {
  delete g.__afkHubPgDisk;
  vi.useRealTimers();
});

const MiB = 2 ** 20;
/** OpenBao's raft disk as the reader answers it: used and free in MiB of a 2 GiB claim. */
const bao = (used: number, free: number) => ({ name: "openbao-0", data: { usedBytes: used * MiB, availableBytes: free * MiB, capacityBytes: 2 * GiB } });

/** What the reader answers: data and WAL used out of usable, in GiB, per instance, and OpenBao's raft disk with room to spare. */
const answer = (...instances: [string, number, number, number, number][]) => ({
  openbao: bao(40, 1900),
  instances: instances.map(([name, dataUsed, dataFree, walUsed, walFree]) => ({
    name,
    data: { usedBytes: dataUsed * GiB, availableBytes: dataFree * GiB, capacityBytes: 40 * GiB },
    wal: { usedBytes: walUsed * GiB, availableBytes: walFree * GiB, capacityBytes: 10 * GiB },
  })),
});
const json = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const refused = (async () => {
  throw new Error("connect ECONNREFUSED 10.0.0.9:5001");
}) as unknown as typeof fetch;

describe("the hub's afk-pg disks (AFK-2740)", () => {
  it("counts full against what Postgres may use, so ext4's reserve reads as full", () => {
    // 36 GiB used and 2 GiB free of a 40 GiB claim: the 2 GiB reserve is not Postgres's.
    expect(pgVolumePercent({ instance: "afk-pg-1", usedBytes: 36 * GiB, availableBytes: 2 * GiB, capacityBytes: 40 * GiB })).toBe(95);
    expect(pgVolumePercent({ instance: "afk-pg-1", usedBytes: 0, availableBytes: 1, capacityBytes: 1 })).toBe(0);
  });

  it("takes each kind's fullest instance, and ignores what isn't a volume", () => {
    const body = answer(["afk-pg-1", 10, 28, 1, 8], ["afk-pg-2", 30, 8, 0.5, 8.5]);
    const fullest = fullestVolumes(body);
    expect(fullest.data?.instance).toBe("afk-pg-2");
    expect(fullest.wal?.instance).toBe("afk-pg-1");
    expect(fullestVolumes({ instances: [{ name: "afk-pg-1", data: null, wal: { usedBytes: -1, availableBytes: 1, capacityBytes: 1 } }] })).toEqual({});
    expect(fullestVolumes(null)).toEqual({});
    expect(fullestVolumes({ instances: "x" })).toEqual({});
  });

  it("is a group per volume, bad from the threshold", async () => {
    await readHubPgDisk(URL_, T0, json(answer(["afk-pg-1", 31, 7, 1, 8])));
    const [data, wal] = hubPgDiskReadings(hubPgDisk(), T0);
    expect(data).toMatchObject({ groupKey: hubPgDiskGroupKey("data"), label: "The hub's afk-pg data disk 82% full", bad: true });
    expect(data.details).toMatchObject({ instance: "afk-pg-1", percent: 82, threshold: HUB_PG_DISK_ALERT_PCT, used: "31.0 GB", free: "7.0 GB", size: "40.0 GB" });
    expect(String(data.details?.runbook)).toMatch(/postgres\.storage.*`hub` delivery, on the user's card/);
    expect(String(data.details?.runbook)).toMatch(/session_events/);
    expect(wal).toMatchObject({ groupKey: hubPgDiskGroupKey("wal"), label: "The hub's afk-pg WAL disk 12% full", bad: false });
    expect(String(wal.details?.runbook)).toMatch(/archiving is stuck[^]*postgres\.walStorage/);
  });

  it("says nothing before the reader has had its time, and reads its silence as bad after", async () => {
    expect(hubPgDiskReadings(null, T0)).toEqual([]);
    await readHubPgDisk(URL_, T0, refused);
    expect(hubPgDisk()?.error).toMatch(/ECONNREFUSED/);
    expect(hubPgDiskReadings(hubPgDisk(), at(HUB_PG_DISK_SILENT_MS - 1))).toEqual([]);
    const silent = hubPgDiskReadings(hubPgDisk(), at(HUB_PG_DISK_SILENT_MS));
    expect(silent.map((r) => [r.groupKey, r.bad])).toEqual([
      ["hub-pg-disk:data", true],
      ["hub-pg-disk:wal", true],
      ["hub-pg-disk:openbao", true],
    ]);
    expect(silent[2]).toMatchObject({ label: "OpenBao's raft disk unread since 2026-10-25 18:00 UTC", details: { error: expect.stringMatching(/ECONNREFUSED/) } });
    expect(silent[0].label).toBe("The hub's afk-pg data disk unread since 2026-10-25 18:00 UTC");
    expect(silent[0].details).toMatchObject({ lastReadAt: null, error: expect.stringMatching(/ECONNREFUSED/) });
    expect(String(silent[0].details?.runbook)).toMatch(/ClusterRoleBinding afk-pg-disk.*`hub-bundle` delivery/);
  });

  it("keeps a volume's last answer until it is too old, whatever fails since", async () => {
    await readHubPgDisk(URL_, T0, json(answer(["afk-pg-1", 10, 28, 1, 8])));
    // The reader's kubelet read is refused, and it says why.
    await readHubPgDisk(URL_, at(5 * 60_000), json({ error: "10.224.0.7:10250/stats/summary answered 403" }, 502));
    expect(hubPgDisk()?.error).toBe("10.224.0.7:10250/stats/summary answered 403");
    expect(hubPgDiskReadings(hubPgDisk(), at(25 * 60_000)).map((r) => r.bad)).toEqual([false, false, false]);
    const silent = hubPgDiskReadings(hubPgDisk(), at(HUB_PG_DISK_SILENT_MS + 1));
    expect(silent.map((r) => r.label)).toEqual([
      "The hub's afk-pg data disk unread since 2026-10-25 18:00 UTC",
      "The hub's afk-pg WAL disk unread since 2026-10-25 18:00 UTC",
      "OpenBao's raft disk unread since 2026-10-25 18:00 UTC",
    ]);
    // A reader from before AFK-9854 failing whole says why for OpenBao's disk too.
    expect(silent[2].details).toMatchObject({ error: "10.224.0.7:10250/stats/summary answered 403" });
    expect(silent[0].details).toMatchObject({ lastReadAt: T0.toISOString(), error: "10.224.0.7:10250/stats/summary answered 403" });
  });

  it("reads one kind as silent where the reader names only the other", async () => {
    await readHubPgDisk(URL_, T0, json({ instances: [{ name: "afk-pg-1", data: answer(["afk-pg-1", 10, 28, 1, 8]).instances[0].data, wal: null }] }));
    expect(hubPgDisk()?.error).toBe("the reader named no wal volume");
    const later = hubPgDiskReadings(hubPgDisk(), at(HUB_PG_DISK_SILENT_MS));
    expect(later.map((r) => [r.groupKey, r.bad])).toEqual([
      ["hub-pg-disk:data", false],
      ["hub-pg-disk:wal", true],
      ["hub-pg-disk:openbao", true],
    ]);
  });

  it("keeps OpenBao's raft disk as a group of its own, bad from the same threshold, with its bytes and its runbook (AFK-9854)", async () => {
    await readHubPgDisk(URL_, T0, json({ ...answer(["afk-pg-1", 10, 28, 1, 8]), openbao: bao(1700, 300) }));
    const [, , openbao] = hubPgDiskReadings(hubPgDisk(), T0);
    expect(openbao).toMatchObject({ groupKey: OPENBAO_DISK_GROUP_KEY, label: "OpenBao's raft disk 85% full", bad: true });
    expect(openbao.details).toMatchObject({
      pod: "openbao-0",
      percent: 85,
      threshold: HUB_PG_DISK_ALERT_PCT,
      used: "1.7 GB",
      free: "300.0 MB",
      size: "2.0 GB",
      usedBytes: 1700 * MiB,
      availableBytes: 300 * MiB,
      capacityBytes: 2 * GiB,
      readAt: T0.toISOString(),
    });
    const runbook = String(openbao.details?.runbook);
    expect(runbook).toMatch(/`hub` delivery: set AFK_OPENBAO_STORAGE[^]*approval the Ops policy gives a restart of the secret store/);
    expect(runbook).toMatch(/VolumeAttachment[^]*openbao_grow\.py/);
    await readHubPgDisk(URL_, at(5 * 60_000), json(answer(["afk-pg-1", 10, 28, 1, 8])));
    expect(hubPgDiskReadings(hubPgDisk(), at(5 * 60_000))[2]).toMatchObject({ label: "OpenBao's raft disk 3% full", bad: false });
  });

  it("reads OpenBao's part and afk-pg's apart, so either failing leaves the other standing (AFK-9854)", async () => {
    await readHubPgDisk(URL_, T0, json({ ...answer(["afk-pg-1", 10, 28, 1, 8]), openbao: { error: "10.0.0.1:443/api/v1/namespaces/openbao/pods/openbao-0 answered 403" } }));
    expect(hubPgDisk()).toMatchObject({ error: null, openbaoError: "10.0.0.1:443/api/v1/namespaces/openbao/pods/openbao-0 answered 403" });
    const silent = hubPgDiskReadings(hubPgDisk(), at(HUB_PG_DISK_SILENT_MS));
    expect(silent.map((r) => [r.groupKey, r.bad])).toEqual([
      ["hub-pg-disk:data", false],
      ["hub-pg-disk:wal", false],
      ["hub-pg-disk:openbao", true],
    ]);
    expect(String(silent[2].details?.runbook)).toMatch(/Role afk-pg-disk in namespace openbao/);

    delete g.__afkHubPgDisk;
    await readHubPgDisk(URL_, T0, json({ error: "10.0.0.1:443/api/v1/namespaces/afk/pods answered 403", openbao: bao(40, 1900) }));
    expect(hubPgDisk()).toMatchObject({ error: "10.0.0.1:443/api/v1/namespaces/afk/pods answered 403", openbaoError: null });
    expect(hubPgDiskReadings(hubPgDisk(), at(HUB_PG_DISK_SILENT_MS)).map((r) => [r.groupKey, r.bad])).toEqual([
      ["hub-pg-disk:data", true],
      ["hub-pg-disk:wal", true],
      ["hub-pg-disk:openbao", false],
    ]);
  });

  it("reads silent from the start where no reader is named", async () => {
    await readHubPgDisk(undefined, T0, json(answer(["afk-pg-1", 10, 28, 1, 8])));
    expect(hubPgDisk()?.error).toBe("no reader is named");
    expect(hubPgDisk()?.volumes).toEqual({});
  });

  it("wakes the ops manager once a volume crosses the line, again when it comes back, and when the reader falls silent", async () => {
    const product = await createProduct(`pg disk ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "hub_pg_disk", label: "The hub's afk-pg disks" });
    // Read as the live poll reads it, from the sweep's state, with no credential.
    const woken: { task: string }[] = [];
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
        woken.push({ task: String(said.message) });
        const r = { woke: `s${woken.length}` };
        await settled(r);
        return r;
      },
    };
    // The poll reads the sweep's state at the clock's now, so the clock moves with each sweep.
    vi.useFakeTimers({ toFake: ["Date"] });
    const sweep = async (m: number) => {
      vi.setSystemTime(at(m * 60_000));
      await sweepAlertPoll(at(m * 60_000), w);
    };
    const labels = async () => (await listAlertGroupStates(product.id)).filter((s) => s.sourceId === source.id).map((s) => s.label);
    const states = async () =>
      Object.fromEntries(
        (await listAlertGroupStates(product.id)).filter((s) => s.sourceId === source.id).map((s) => [s.groupKey, [s.state, s.lastWokenState]]),
      );

    // Room to spare: both ok, and nobody woken.
    await readHubPgDisk(URL_, T0, json(answer(["afk-pg-1", 20, 18, 1, 8])));
    await sweep(0);
    await sweep(5);
    expect(await states()).toMatchObject({ "hub-pg-disk:data": ["ok", null], "hub-pg-disk:wal": ["ok", null] });
    expect(woken).toEqual([]);

    // The data volume crosses 80%: bad once it persists, and one wake for it.
    await readHubPgDisk(URL_, at(10 * 60_000), json(answer(["afk-pg-1", 31, 7, 1, 8])));
    for (const m of [10, 15, 20, 25]) await sweep(m);
    expect(await states()).toMatchObject({ "hub-pg-disk:data": ["bad", "bad"], "hub-pg-disk:wal": ["ok", null] });
    expect(woken).toHaveLength(1);
    expect(await labels()).toContain("The hub's afk-pg data disk 82% full");

    // Grown: it comes back, and the ops manager hears so once.
    await readHubPgDisk(URL_, at(30 * 60_000), json(answer(["afk-pg-1", 31, 47, 1, 8])));
    for (const m of [30, 35, 40]) await sweep(m);
    expect(await states()).toMatchObject({ "hub-pg-disk:data": ["ok", "ok"] });
    expect(woken).toHaveLength(2);

    // The reader stops answering: both groups read bad once its silence is old, and wake.
    await readHubPgDisk(URL_, at(45 * 60_000), refused);
    for (const m of [45, 60, 65, 70, 75]) await sweep(m);
    expect(await states()).toMatchObject({ "hub-pg-disk:data": ["bad", "bad"], "hub-pg-disk:wal": ["bad", "bad"] });
    expect(woken.length).toBeGreaterThan(2);
    expect(await labels()).toContain("The hub's afk-pg WAL disk unread since 2026-10-25 18:30 UTC");
  });
});
