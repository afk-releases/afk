import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReplicationSlot } from "@/lib/store/replication-slots";
import { HUB_PG_SILENT_MS, HUB_PG_STREAM_GROUP_KEY, HUB_PG_STREAM_STOPPED_MS, hubPgStream, hubPgStreamReading, readHubPgStream, slotInstance } from "./hub-pg-stream";

const T0 = new Date("2026-12-13T01:33:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const MIN = 60_000;

const g = globalThis as unknown as { __afkHubPgStream?: unknown };
afterEach(() => {
  delete g.__afkHubPgStream;
  vi.useRealTimers();
});

const streaming: ReplicationSlot = { name: "_cnpg_afk_pg_1", active: true, walStatus: "reserved", inactiveSince: null, invalidationReason: null };
/** The replica's slot as the primary keeps it once the replica stops asking for it at T0. */
const stopped = (overrides: Partial<ReplicationSlot> = {}): ReplicationSlot => ({ ...streaming, active: false, inactiveSince: T0.toISOString(), ...overrides });
const answers = (slots: ReplicationSlot[]) => async () => slots;
const fails = async (): Promise<ReplicationSlot[]> => {
  throw new Error('column "inactive_since" does not exist');
};

describe("whether afk-pg's replicas stream (AFK-14059)", () => {
  it("names the instance CloudNativePG made a slot for", () => {
    expect([slotInstance("_cnpg_afk_pg_1"), slotInstance("_cnpg_afk_pg_12")]).toEqual(["afk-pg-1", "afk-pg-12"]);
  });

  it("reads a streaming replica as ok, and one instance, with no slot, as no group", async () => {
    await readHubPgStream(answers([streaming]), T0);
    const ok = hubPgStreamReading(hubPgStream(), T0);
    expect(ok).toMatchObject({ groupKey: HUB_PG_STREAM_GROUP_KEY, label: "afk-pg's replica streams from the primary", bad: false });
    expect(ok?.details).toMatchObject({ slots: [{ instance: "afk-pg-1", active: true, walStatus: "reserved" }], thresholdMinutes: 15, readAt: T0.toISOString() });
    await readHubPgStream(answers([]), at(MIN));
    expect(hubPgStreamReading(hubPgStream(), at(MIN))).toBeNull();
  });

  it("reads a slot inactive for 15 minutes by Postgres's own inactive_since as bad, and one a moment short of it as ok", async () => {
    await readHubPgStream(answers([stopped()]), at(HUB_PG_STREAM_STOPPED_MS - 1));
    expect(hubPgStreamReading(hubPgStream(), at(HUB_PG_STREAM_STOPPED_MS - 1))?.bad).toBe(false);
    await readHubPgStream(answers([stopped()]), at(HUB_PG_STREAM_STOPPED_MS));
    const bad = hubPgStreamReading(hubPgStream(), at(HUB_PG_STREAM_STOPPED_MS));
    expect(bad).toMatchObject({ label: "afk-pg's replica afk-pg-1 not streaming since 2026-12-13 01:33 UTC", bad: true });
    expect(String(bad?.details?.runbook)).toMatch(/max_slot_wal_keep_size[^]*read_hub_log[^]*drop the lost slot[^]*change Cluster afk-pg/);
    expect(String(bad?.details?.runbook)).toMatch(/restart-pg-replica deletes a replica's pod, never the primary's, and remake-pg-slot drops an inactive slot/);
  });

  it("reads a slot in use as streaming, whatever time it last stopped", async () => {
    await readHubPgStream(answers([stopped({ active: true })]), at(60 * MIN));
    expect(hubPgStreamReading(hubPgStream(), at(60 * MIN))?.bad).toBe(false);
  });

  it("names when the first of two stopped replicas stopped", async () => {
    const later = stopped({ name: "_cnpg_afk_pg_3", inactiveSince: at(20 * MIN).toISOString() });
    await readHubPgStream(answers([later, stopped()]), at(60 * MIN));
    expect(hubPgStreamReading(hubPgStream(), at(60 * MIN))?.label).toBe("afk-pg's replicas afk-pg-3 and afk-pg-1 not streaming since 2026-12-13 01:33 UTC");
  });

  it("reads an inactive slot with no inactive_since, which Postgres leaves only on a slot in use, as no stop", async () => {
    await readHubPgStream(answers([stopped({ inactiveSince: null })]), at(60 * MIN));
    expect(hubPgStreamReading(hubPgStream(), at(60 * MIN))?.bad).toBe(false);
  });

  it("reads a slot the cap invalidated as bad, naming why, and only the stopped one of two replicas", async () => {
    const lost = stopped({ name: "_cnpg_afk_pg_3", walStatus: "lost", invalidationReason: "wal_removed" });
    await readHubPgStream(answers([streaming, lost]), at(31 * 60 * MIN));
    const bad = hubPgStreamReading(hubPgStream(), at(31 * 60 * MIN));
    expect(bad).toMatchObject({ label: "afk-pg's replica afk-pg-3 not streaming since 2026-12-13 01:33 UTC", bad: true });
    expect((bad?.details?.slots as unknown[])[1]).toMatchObject({ instance: "afk-pg-3", walStatus: "lost", invalidationReason: "wal_removed" });
    await readHubPgStream(answers([stopped(), lost]), at(31 * 60 * MIN));
    expect(hubPgStreamReading(hubPgStream(), at(31 * 60 * MIN))?.label).toBe("afk-pg's replicas afk-pg-1 and afk-pg-3 not streaming since 2026-12-13 01:33 UTC");
  });

  it("keeps the last answer through failed reads until it is too old, then reads the silence as bad", async () => {
    expect(hubPgStreamReading(null, T0)).toBeNull();
    await readHubPgStream(fails, T0);
    expect(hubPgStream()?.error).toMatch(/inactive_since/);
    expect(hubPgStreamReading(hubPgStream(), at(HUB_PG_SILENT_MS - 1))).toBeNull();
    expect(hubPgStreamReading(hubPgStream(), at(HUB_PG_SILENT_MS))).toMatchObject({ label: "afk-pg's replication slots unread since 2026-12-13 01:33 UTC", bad: true });
    await readHubPgStream(answers([streaming]), at(MIN));
    expect(hubPgStream()?.error).toBeNull();
    await readHubPgStream(fails, at(2 * MIN));
    expect(hubPgStreamReading(hubPgStream(), at(MIN + HUB_PG_SILENT_MS))?.bad).toBe(false);
    expect(hubPgStreamReading(hubPgStream(), at(MIN + HUB_PG_SILENT_MS + 1))).toMatchObject({ bad: true, details: { error: expect.stringMatching(/inactive_since/) } });
  });
});
