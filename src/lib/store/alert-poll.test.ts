import { describe, expect, it } from "vitest";
import { ALERT_PERSISTENCE_MS, isPersistentBad } from "../alert-poll-logic";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";

async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("shop");
  return { store, product };
}

describe("alert sources", () => {
  it("holds Colima's VM disk as a source of its own kind, with no URL or credential (AFK-900)", async () => {
    const { store, product } = await board();
    const row = await store.upsertAlertSource({ productId: product.id, kind: "vm_disk", label: "Colima's VM disk" });
    expect(row).toMatchObject({ kind: "vm_disk", baseUrl: null, enabled: true });
    const group = await store.recordAlertReading(row.id, { groupKey: "vm-disk", label: "Colima's VM disk 86% full", bad: true });
    expect(await store.listAlertGroupStates(product.id)).toEqual([group]);
  });

  it("creates a source on first write and reports it back", async () => {
    const { store, product } = await board();
    const row = await store.upsertAlertSource({
      productId: product.id,
      kind: "grafana",
      label: "Platform cluster",
      baseUrl: "https://grafana.example.com",
      filter: "Platform",
    });
    expect(row.id).toBeGreaterThan(0);
    expect(row.kind).toBe("grafana");
    expect(row.baseUrl).toBe("https://grafana.example.com");
    expect(row.enabled).toBe(true);
    expect(await store.listAlertSources(product.id)).toEqual([row]);
  });

  it("renames a source in place, keeping its settings and its groups, and never onto a label another holds (AFK-9854)", async () => {
    const { store, product } = await board();
    const old = await store.upsertAlertSource({ productId: product.id, kind: "hub_pg_disk", label: "The hub's afk-pg disks", enabled: false, place: "hub" });
    const group = await store.recordAlertReading(old.id, { groupKey: "hub-pg-disk:data", label: "The hub's afk-pg data disk 40% full", bad: false });
    expect(await store.renameAlertSource(product.id, "hub_pg_disk", "The hub's afk-pg disks", "The hub's afk-pg and OpenBao disks")).toBe(true);
    const [row] = await store.listAlertSources(product.id);
    expect(row).toMatchObject({ id: old.id, label: "The hub's afk-pg and OpenBao disks", enabled: false, place: "hub" });
    expect(await store.listAlertGroupStates(product.id)).toEqual([group]);
    // Again, or from a label nobody holds: nothing.
    expect(await store.renameAlertSource(product.id, "hub_pg_disk", "The hub's afk-pg disks", "The hub's afk-pg and OpenBao disks")).toBe(false);
    await store.upsertAlertSource({ productId: product.id, kind: "hub_pg_disk", label: "Other" });
    expect(await store.renameAlertSource(product.id, "hub_pg_disk", "Other", "The hub's afk-pg and OpenBao disks")).toBe(false);
    expect((await store.listAlertSources(product.id)).map((r) => r.label).sort()).toEqual(["Other", "The hub's afk-pg and OpenBao disks"]);
  });

  it("upserts by the natural key (product, kind, label): a second write updates in place", async () => {
    const { store, product } = await board();
    const first = await store.upsertAlertSource({
      productId: product.id,
      kind: "grafana",
      label: "Platform cluster",
      baseUrl: "https://old.example.com",
    });
    const second = await store.upsertAlertSource({
      productId: product.id,
      kind: "grafana",
      label: "Platform cluster",
      baseUrl: "https://new.example.com",
    });
    expect(second.id).toBe(first.id);
    expect(second.baseUrl).toBe("https://new.example.com");
    expect(await store.listAlertSources(product.id)).toHaveLength(1);
  });

  it("a field left out of a repeat call keeps whatever the row already held", async () => {
    const { store, product } = await board();
    await store.upsertAlertSource({
      productId: product.id,
      kind: "healthchecks",
      label: "afk heartbeat",
      filter: "prod",
    });
    const updated = await store.upsertAlertSource({
      productId: product.id,
      kind: "healthchecks",
      label: "afk heartbeat",
      enabled: false,
    });
    expect(updated.filter).toBe("prod");
    expect(updated.enabled).toBe(false);
  });

  it("two different products may each name their own source under the same label", async () => {
    const { store, product } = await board();
    const other = await store.createProduct("acme-web");
    await store.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform cluster" });
    await store.upsertAlertSource({ productId: other.id, kind: "grafana", label: "Platform cluster" });
    expect(await store.listAlertSources(product.id)).toHaveLength(1);
    expect(await store.listAlertSources(other.id)).toHaveLength(1);
  });
});

describe("recordAlertReading", () => {
  it("creates a fresh row on the first ok reading", async () => {
    const { store, product } = await board();
    const source = await store.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const row = await store.recordAlertReading(source.id, { groupKey: "Platform/capacity", label: "capacity", bad: false });
    expect(row.state).toBe("ok");
    expect(row.consecutiveBadReads).toBe(0);
    expect(row.firstBadAt).toBeNull();
  });

  it("a fresh bad reading sets first_bad_at and a streak of one", async () => {
    const { store, product } = await board();
    const source = await store.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const row = await store.recordAlertReading(source.id, { groupKey: "Platform/capacity", label: "capacity", bad: true });
    expect(row.state).toBe("bad");
    expect(row.consecutiveBadReads).toBe(1);
    expect(row.firstBadAt).not.toBeNull();
  });

  it("a second consecutive bad reading advances the streak but keeps the original first_bad_at", async () => {
    const { store, product } = await board();
    const source = await store.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const first = await store.recordAlertReading(source.id, { groupKey: "g", label: "g", bad: true });
    const second = await store.recordAlertReading(source.id, { groupKey: "g", label: "g", bad: true });
    expect(second.consecutiveBadReads).toBe(2);
    expect(second.firstBadAt).toBe(first.firstBadAt);
  });

  it("a poll that reads the same sample again holds the streak at one, and the ten-minute leg still passes it (AFK-10153)", async () => {
    const { store, product } = await board();
    const source = await store.upsertAlertSource({ productId: product.id, kind: "hub_server", label: "hub" });
    const sample = { groupKey: "node-disk", label: "disk 86% full", bad: true, details: { percent: 86, readAt: "2026-11-25T04:18:43.000Z" } };
    await store.recordAlertReading(source.id, sample);
    const again = await store.recordAlertReading(source.id, sample);
    expect(again.consecutiveBadReads).toBe(1);
    expect(isPersistentBad(again, new Date(Date.parse(again.firstBadAt!) + ALERT_PERSISTENCE_MS - 1))).toBe(false);
    expect(isPersistentBad(again, new Date(Date.parse(again.firstBadAt!) + ALERT_PERSISTENCE_MS))).toBe(true);
  });

  it("an older sample than the last poll read holds the streak too (AFK-10153)", async () => {
    const { store, product } = await board();
    const source = await store.upsertAlertSource({ productId: product.id, kind: "hub_server", label: "hub" });
    const read = (readAt: string) => ({ groupKey: "node-disk", label: "disk", bad: true, details: { readAt } });
    await store.recordAlertReading(source.id, read("2026-11-25T04:24:31.000Z"));
    const older = await store.recordAlertReading(source.id, read("2026-11-25T04:18:43.000Z"));
    expect(older.consecutiveBadReads).toBe(1);
  });

  it("a newer sample advances the streak, as does a reading whose readAt is missing or unreadable on either side (AFK-10153)", async () => {
    const { store, product } = await board();
    const source = await store.upsertAlertSource({ productId: product.id, kind: "hub_server", label: "hub" });
    const read = (readAt: unknown) => ({ groupKey: "node-disk", label: "disk", bad: true, details: { readAt } });
    await store.recordAlertReading(source.id, read("2026-11-25T04:18:43.000Z"));
    expect((await store.recordAlertReading(source.id, read("2026-11-25T04:24:31.000Z"))).consecutiveBadReads).toBe(2);
    expect((await store.recordAlertReading(source.id, read(null))).consecutiveBadReads).toBe(3);
    expect((await store.recordAlertReading(source.id, read("2026-11-25T04:24:31.000Z"))).consecutiveBadReads).toBe(4);
    expect((await store.recordAlertReading(source.id, read("not a time"))).consecutiveBadReads).toBe(5);
    expect((await store.recordAlertReading(source.id, { groupKey: "node-disk", label: "disk", bad: true })).consecutiveBadReads).toBe(6);
  });

  it("a bad reading after an ok one starts a streak of one, even on the sample the ok poll read (AFK-10153)", async () => {
    const { store, product } = await board();
    const source = await store.upsertAlertSource({ productId: product.id, kind: "hub_server", label: "hub" });
    const read = (bad: boolean) => ({ groupKey: "node-disk", label: "disk", bad, details: { readAt: "2026-11-25T04:18:43.000Z" } });
    await store.recordAlertReading(source.id, read(false));
    expect((await store.recordAlertReading(source.id, read(true))).consecutiveBadReads).toBe(1);
  });

  it("an ok reading after a bad streak resets the streak and clears first_bad_at", async () => {
    const { store, product } = await board();
    const source = await store.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    await store.recordAlertReading(source.id, { groupKey: "g", label: "g", bad: true });
    await store.recordAlertReading(source.id, { groupKey: "g", label: "g", bad: true });
    const recovered = await store.recordAlertReading(source.id, { groupKey: "g", label: "g", bad: false });
    expect(recovered.state).toBe("ok");
    expect(recovered.consecutiveBadReads).toBe(0);
    expect(recovered.firstBadAt).toBeNull();
  });

  it("never touches last_woken_state — only markAlertGroupWoken does", async () => {
    const { store, product } = await board();
    const source = await store.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const row = await store.recordAlertReading(source.id, { groupKey: "g", label: "g", bad: true });
    expect(row.lastWokenState).toBeNull();
    await store.markAlertGroupWoken(row.id, "bad");
    const again = await store.recordAlertReading(source.id, { groupKey: "g", label: "g", bad: true });
    expect(again.lastWokenState).toBe("bad");
  });

  it("keeps the waking session beside the mark until read_alerts clears it, on its own product only (AFK-4468)", async () => {
    const { store, product } = await board();
    const other = await store.createProduct(`Other ${Math.random()}`);
    const source = await store.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const elsewhere = await store.upsertAlertSource({ productId: other.id, kind: "grafana", label: "Platform" });
    const row = await store.recordAlertReading(source.id, { groupKey: "g", label: "g", bad: true });
    const theirs = await store.recordAlertReading(elsewhere.id, { groupKey: "g", label: "g", bad: true });
    await store.markAlertGroupWoken(row.id, "bad", "2026-11-02T13:18:12.000Z", "s-1");
    await store.markAlertGroupWoken(theirs.id, "bad", "2026-11-02T13:18:12.000Z", "s-1");
    expect((await store.listAlertGroupStates(product.id))[0]).toMatchObject({ wokenSessionId: "s-1", lastWokenState: "bad" });

    await store.markAlertsRead(product.id, "s-2");
    expect((await store.listAlertGroupStates(product.id))[0].wokenSessionId).toBe("s-1");

    await store.markAlertsRead(product.id, "s-1");
    expect((await store.listAlertGroupStates(product.id))[0]).toMatchObject({
      wokenSessionId: null,
      lastWokenState: "bad",
      lastWokenAt: "2026-11-02T13:18:12.000Z",
    });
    expect((await store.listAlertGroupStates(other.id))[0].wokenSessionId).toBe("s-1");
  });

  it("round-trips details as JSON", async () => {
    const { store, product } = await board();
    const source = await store.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const row = await store.recordAlertReading(source.id, {
      groupKey: "g",
      label: "g",
      bad: true,
      details: { summary: "disk almost full", severity: "warning" },
    });
    expect(row.details).toEqual({ summary: "disk almost full", severity: "warning" });
  });

  it("listAlertGroupStates reads across every source on the product, not just one", async () => {
    const { store, product } = await board();
    const a = await store.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const b = await store.upsertAlertSource({ productId: product.id, kind: "healthchecks", label: "heartbeat" });
    await store.recordAlertReading(a.id, { groupKey: "g1", label: "g1", bad: false });
    await store.recordAlertReading(b.id, { groupKey: "g2", label: "g2", bad: true });
    const states = await store.listAlertGroupStates(product.id);
    expect(states.map((s) => s.groupKey).sort()).toEqual(["g1", "g2"]);
  });

  it("does not leak another product's group states", async () => {
    const { store, product } = await board();
    const other = await store.createProduct("acme-web");
    const mine = await store.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const theirs = await store.upsertAlertSource({ productId: other.id, kind: "grafana", label: "Platform" });
    await store.recordAlertReading(mine.id, { groupKey: "g", label: "g", bad: true });
    await store.recordAlertReading(theirs.id, { groupKey: "g", label: "g", bad: true });
    expect(await store.listAlertGroupStates(product.id)).toHaveLength(1);
    expect(await store.listAlertGroupStates(other.id)).toHaveLength(1);
  });
});
