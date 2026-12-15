import { afterEach, describe, expect, it, vi } from "vitest";
import { listAlertGroupStates, listAlertSources, markAlertGroupWoken, recordAlertReading, upsertAlertSource } from "@/lib/store/bound/alert-poll";
import { connection } from "@/lib/store/bound/connection";
import { createProduct, listProducts, setProductRole } from "@/lib/store/bound/products";
import { replicaSlots } from "@/lib/store/bound/replication-slots";
import { makeReplicationSlots, type ReplicationSlot } from "@/lib/store/replication-slots";
import { collectFromCredentials, sweepAlertPoll, type AlertPollWorld } from "./alert-poll-sweep";
import { HUB_PG_DISK_SOURCE_LABEL, hubPgDiskClock } from "./hub-pg-disk";
import { HUB_PG_STREAM_GROUP_KEY, hubPgStream, readHubPgStream } from "./hub-pg-stream";

/** The store's half of whether afk-pg's replicas stream (AFK-14059): the slots read on the store, and the wake through the alert poll. The readings' own cases are in hub-pg-stream.test.ts. */
const T0 = new Date("2026-12-13T01:33:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const MIN = 60_000;

const g = globalThis as unknown as { __afkHubPgStream?: unknown; __afkHubPgDisk?: unknown };
afterEach(() => {
  delete g.__afkHubPgStream;
  delete g.__afkHubPgDisk;
  vi.useRealTimers();
});

const streaming: ReplicationSlot = { name: "_cnpg_afk_pg_1", active: true, walStatus: "reserved", inactiveSince: null, invalidationReason: null };
const stopped: ReplicationSlot = { ...streaming, active: false, inactiveSince: T0.toISOString() };
const answers = (slots: ReplicationSlot[]) => async () => slots;

describe("whether afk-pg's replicas stream, on the store (AFK-14059)", () => {
  it("reads the store's own slots, none on a store with no replica", async () => {
    expect((await replicaSlots()).filter((s) => s.name.startsWith("_cnpg_afk_pg_t"))).toEqual([]);
  });

  it("maps the view's rows, a slot in use and Postgres's timestamp among them", async () => {
    const at = new Date("2026-12-13T01:33:00.000Z");
    const rows = [
      { slot_name: "_cnpg_afk_pg_1", active: true, wal_status: "reserved", inactive_since: null, invalidation_reason: null },
      { slot_name: "_cnpg_afk_pg_3", active: false, wal_status: "lost", inactive_since: at, invalidation_reason: "wal_removed" },
    ];
    let sql = "";
    const db = { prepare: (s: string) => ((sql = s), { all: async () => rows }) } as unknown as Parameters<typeof makeReplicationSlots>[0];
    expect(await makeReplicationSlots(db).replicaSlots()).toEqual([
      { name: "_cnpg_afk_pg_1", active: true, walStatus: "reserved", inactiveSince: null, invalidationReason: null },
      { name: "_cnpg_afk_pg_3", active: false, walStatus: "lost", inactiveSince: "2026-12-13T01:33:00.000Z", invalidationReason: "wal_removed" },
    ]);
    // Physical slots alone: a logical slot can't be made on a wal_level=replica Postgres, so the filter is read here.
    expect(sql).toMatch(/slot_type = 'physical'/);
  });

  it("reads the slots at each tick of the disk sweep's clock", async () => {
    await hubPgDiskClock.tick(new Date());
    expect(hubPgStream()?.last?.slots).toEqual(expect.any(Array));
  });

  // Slots are the cluster's, so only a run on a Postgres of its own makes one (AFK_TEST_STORE=postgres, as superuser).
  it.runIf(process.env.AFK_TEST_STORE === "postgres")("reads CloudNativePG's slot on a real Postgres, with Postgres's own inactive_since, and no other slot", async () => {
    const name = `_cnpg_afk_pg_t${process.pid}`;
    await connection.db.exec(`SELECT pg_create_physical_replication_slot('${name}', true); SELECT pg_create_physical_replication_slot('other_t${process.pid}', true)`);
    try {
      const mine = (await replicaSlots()).filter((s) => s.name.startsWith("_cnpg_afk_pg_t") || s.name.startsWith("other_t"));
      expect(mine).toEqual([{ name, active: false, walStatus: "reserved", inactiveSince: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/), invalidationReason: null }]);
    } finally {
      await connection.db.exec(`SELECT pg_drop_replication_slot('${name}'); SELECT pg_drop_replication_slot('other_t${process.pid}')`);
    }
  });

  it("wakes the ops manager within the hour of a replica stopping, on the hub_pg_disk source", async () => {
    const product = await createProduct(`pg stream ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "hub_pg_disk", label: HUB_PG_DISK_SOURCE_LABEL });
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
    const state = async () => (await listAlertGroupStates(product.id)).find((s) => s.sourceId === source.id && s.groupKey === HUB_PG_STREAM_GROUP_KEY);
    // The disk sweep reads the slots every 5 minutes, and the poll reads its state.
    const tick = async (m: number, slots: ReplicationSlot[]) => {
      vi.setSystemTime(at(m * MIN));
      await readHubPgStream(answers(slots), at(m * MIN));
      await sweepAlertPoll(at(m * MIN), w);
    };
    await tick(-5, [streaming]);
    expect(await state()).toMatchObject({ state: "ok" });
    let m = 0;
    for (; m <= 60 && woken.length === 0; m += 5) await tick(m, [stopped]);
    expect(woken).toHaveLength(1);
    expect(m).toBeLessThanOrEqual(60);
    expect(await state()).toMatchObject({ state: "bad", lastWokenState: "bad", label: "afk-pg's replica afk-pg-1 not streaming since 2026-12-13 01:33 UTC" });
  });
});
