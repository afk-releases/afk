import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deleteAlertSource, listAlertGroupStates, listAlertSources, markAlertGroupWoken, recordAlertReading, upsertAlertSource } from "./store/bound/alert-poll";
import { createClient } from "./store/bound/clients";
import { createProduct, listProducts, setProductRole, setProductStatus } from "./store/bound/products";
import type { AlertSourceRow } from "./store/alert-poll";
import { forgetHubWideSources, HUB_WIDE_KINDS, holdsHubWide, opsHomeFor, type HubWideKind } from "./ops-home";
import { ensureHubServerSource } from "./server-readings";
import { ensureHubPgDiskSource, HUB_PG_DISK_SOURCE_LABEL, HUB_PG_DISK_SOURCE_WAS } from "./hub-pg-disk";
import { ensureHubBackupsSource } from "./hub-backups";
import { ensureCellDiskSource } from "./cells/registry-disk";
import { ensureBuildFailuresSource } from "./cells/build-failures";
import { ensureGatewayBehindSource } from "./cells/gateway-applied";
import { ensureGatewayMemorySource } from "./cells/gateway-memory";
import { ensureAgentRestartsSource } from "./cells/agent-restarts";
import { ensureWebhookPathSource } from "./cells/webhook-path";
import { sweepAlertPoll, type AlertPollWorld } from "./alert-poll-sweep";
import { opsManagerHears } from "./node-disk";

/** Each of afk's hub-wide sources by the function that makes it (AFK-13422). */
const ENSURES: Record<HubWideKind, () => Promise<boolean>> = {
  hub_server: ensureHubServerSource,
  hub_pg_disk: ensureHubPgDiskSource,
  hub_backups: ensureHubBackupsSource,
  cell_disk: ensureCellDiskSource,
  build_failures: ensureBuildFailuresSource,
  gateway_behind: ensureGatewayBehindSource,
  gateway_memory: ensureGatewayMemorySource,
  agent_restarts: ensureAgentRestartsSource,
  webhook_path: ensureWebhookPathSource,
};

const ensureAll = async () => Object.fromEntries(await Promise.all(HUB_WIDE_KINDS.map(async (k) => [k, await ENSURES[k]()] as const)));

/** The hub-wide sources on the board, each kind by the product it stands on. */
async function placed(): Promise<Partial<Record<HubWideKind, string[]>>> {
  const out: Partial<Record<HubWideKind, string[]>> = {};
  for (const s of await listAlertSources()) {
    if ((HUB_WIDE_KINDS as readonly string[]).includes(s.kind)) (out[s.kind as HubWideKind] ??= []).push(s.productId);
  }
  for (const ids of Object.values(out)) ids.sort();
  return out;
}

const everyKindOn = (productId: string) => Object.fromEntries(HUB_WIDE_KINDS.map((k) => [k, [productId]]));

/** Each test starts from a board with no active product and no source, and a process that made none. */
beforeEach(async () => {
  for (const p of await listProducts("active")) await setProductStatus(p.id, "archived");
  for (const s of await listAlertSources()) await deleteAlertSource(s.productId, s.kind, s.label);
  forgetHubWideSources();
  delete process.env.AFK_CELL_DISK_PRODUCT;
  delete process.env.AFK_HISTORY_PLATFORM;
});
afterEach(() => {
  delete process.env.AFK_CELL_DISK_PRODUCT;
  delete process.env.AFK_HISTORY_PLATFORM;
});

let n = 0;
const client = async (name: string) => (await createClient(`${name} ${++n}`)).id;
async function product(client: string, opsManager: boolean) {
  const p = await createProduct(`Ops home ${++n}`, { clientId: client });
  if (opsManager) await setProductRole(p.id, "ops_manager", true);
  return p;
}

describe("afk's hub-wide alert sources with no afk product (AFK-13422)", () => {
  it("land on the oldest product with its ops manager on, where every product is one client's", async () => {
    const acme = await client("Acme");
    await product(acme, false);
    const first = await product(acme, true);
    await product(acme, true);
    expect(await ensureAll()).toEqual(Object.fromEntries(HUB_WIDE_KINDS.map((k) => [k, true])));
    expect(await placed()).toEqual(everyKindOn(first.id));
  });

  it("land nowhere while no product has its ops manager on, and on one once it does", async () => {
    const acme = await client("Acme");
    const p = await product(acme, false);
    expect(Object.values(await ensureAll()).every((ok) => ok === false)).toBe(true);
    expect(await placed()).toEqual({});
    // A none is never kept: the next tick tries again.
    await setProductRole(p.id, "ops_manager", true);
    await ensureAll();
    expect(await placed()).toEqual(everyKindOn(p.id));
  });

  it("land nowhere where several clients' products share the board", async () => {
    await product(await client("Acme"), true);
    await product(await client("Globex"), true);
    expect(Object.values(await ensureAll()).every((ok) => ok === false)).toBe(true);
    expect(await placed()).toEqual({});
  });

  it("land on afk's own product where the board has one, whoever else is on it", async () => {
    const afk = await product(await client("Platform"), false);
    process.env.AFK_HISTORY_PLATFORM = afk.slug;
    await product(await client("Acme"), true);
    await ensureAll();
    expect(await placed()).toEqual(everyKindOn(afk.id));
  });

  /** One `hub_pg_disk` source under an earlier label, with a group read, then ensured: renamed in place, so one line under the new label (AFK-14175). */
  async function renamedFrom(productId: string, was: string, enabled: boolean) {
    const old = await upsertAlertSource({ productId, kind: "hub_pg_disk", label: was, enabled, place: "hub" });
    const group = await recordAlertReading(old.id, { groupKey: "hub-pg-disk:stream", label: "afk-pg's replicas stream", bad: true });
    await ensureHubPgDiskSource();
    const sources = (await listAlertSources(productId)).filter((s) => s.kind === "hub_pg_disk");
    expect(sources).toEqual([expect.objectContaining({ id: old.id, label: HUB_PG_DISK_SOURCE_LABEL, enabled, place: "hub" })]);
    expect((await listAlertGroupStates(productId)).filter((g) => g.sourceId === old.id)).toEqual([group]);
  }

  it("name all three things the afk-pg disks' source reads", () => {
    expect(HUB_PG_DISK_SOURCE_LABEL).toBe("The hub's afk-pg and OpenBao disks, and afk-pg's replicas");
  });

  for (const was of HUB_PG_DISK_SOURCE_WAS) {
    it(`rename the afk-pg disks' source under "${was}" in place on the product that holds them, rather than make a second`, async () => {
      const afk = await product(await client("Platform"), true);
      process.env.AFK_HISTORY_PLATFORM = afk.slug;
      await renamedFrom(afk.id, was, true);
    });

    it(`rename a disabled source under "${was}" where one client's fallback leaves it standing, and leave it disabled`, async () => {
      const acme = await client("Acme");
      const p = await product(acme, true);
      await renamedFrom(p.id, was, false);
    });
  }

  it("land only on the product the setting names, and nowhere where it names no active product", async () => {
    const acme = await client("Acme");
    await product(acme, true);
    const named = await product(acme, false);
    process.env.AFK_CELL_DISK_PRODUCT = "no-such-product";
    expect(Object.values(await ensureAll()).every((ok) => ok === false)).toBe(true);
    expect(await placed()).toEqual({});
    process.env.AFK_CELL_DISK_PRODUCT = named.slug;
    await ensureAll();
    expect(await placed()).toEqual(everyKindOn(named.id));
  });

  it("make no second source where one already stands, and leave a disabled one disabled", async () => {
    const acme = await client("Acme");
    const older = await product(acme, false);
    const standing = await product(acme, false);
    await upsertAlertSource({ productId: standing.id, kind: "hub_pg_disk", label: HUB_PG_DISK_SOURCE_LABEL, enabled: false });
    // Turned on later on an older product, as after a restart, the fallback's pick is now `older`.
    await setProductRole(older.id, "ops_manager", true);
    await ensureAll();
    const now = await placed();
    expect(now.hub_pg_disk).toEqual([standing.id]);
    expect(now.cell_disk).toEqual([older.id]);
    expect((await listAlertSources(standing.id)).find((s) => s.kind === "hub_pg_disk")!.enabled).toBe(false);
  });

  it("make a second where the one standing is enabled on a product whose ops manager was turned off", async () => {
    const acme = await client("Acme");
    const first = await product(acme, true);
    await ensureAll();
    await setProductRole(first.id, "ops_manager", false);
    const second = await product(acme, true);
    forgetHubWideSources();
    await ensureAll();
    expect(await placed()).toEqual(Object.fromEntries(HUB_WIDE_KINDS.map((k) => [k, [first.id, second.id].sort()])));
  });

  it("stop reaching the ops manager they were placed for once a second client's product is active", async () => {
    const acme = await client("Acme");
    const home = await product(acme, true);
    await ensureAll();
    expect(await placed()).toEqual(everyKindOn(home.id));

    const polled: string[] = [];
    const world: AlertPollWorld = {
      listActiveProducts: async () => await listProducts("active"),
      listAlertSources,
      listAlertGroupStates,
      recordAlertReading,
      markAlertGroupWoken,
      collect: async (source: AlertSourceRow) => {
        polled.push(source.kind);
        return [];
      },
      tell: async () => ({ told: false, refused: "no session in a test" }) as never,
    };
    const own = await upsertAlertSource({ productId: home.id, kind: "place_down", label: "Places" });
    await sweepAlertPoll(new Date(), world);
    expect(polled.sort()).toEqual([...HUB_WIDE_KINDS, own.kind].sort());
    expect(await opsManagerHears()).toBe(true);

    await product(await client("Globex"), false);
    polled.length = 0;
    await sweepAlertPoll(new Date(), world);
    // The product's own source is still read; the hub-wide ones, which name every client's cells, are not.
    expect(polled).toEqual(["place_down"]);
    // Nor does the Admins' item read the hub_server source as heard.
    expect(await opsManagerHears()).toBe(false);
  });
});

describe("holdsHubWide and opsHomeFor (AFK-13422)", () => {
  const p = (id: string, clientId: string, rolesOn: string[] = [], createdAt = "2026-12-01T00:00:00.000Z") => ({ id, slug: id, clientId, rolesOn: rolesOn as never, createdAt });

  it("reads the setting alone where it is set", () => {
    const a = p("a", "c1", ["ops_manager"]);
    expect(holdsHubWide(a, [a], "b")).toBe(false);
    expect(opsHomeFor("cell_disk", [a], [], "b")).toEqual({ none: true });
    expect(holdsHubWide(a, [a, p("x", "c2")], "a")).toBe(true);
  });

  it("orders the fallback by when each product was made, then by id", () => {
    const later = p("a", "c1", ["ops_manager"], "2026-12-02T00:00:00.000Z");
    const earlier = p("b", "c1", ["ops_manager"], "2026-12-01T00:00:00.000Z");
    expect(opsHomeFor("cell_disk", [later, earlier], [], null)).toEqual({ place: earlier });
  });

  it("counts a source only where it stands on an active product", () => {
    const a = p("a", "c1", ["ops_manager"]);
    expect(opsHomeFor("cell_disk", [a], [{ productId: "archived", kind: "cell_disk", enabled: true }], null)).toEqual({ place: a });
    expect(opsHomeFor("cell_disk", [a], [{ productId: "a", kind: "cell_disk", enabled: true }], null)).toEqual({ stands: true });
  });

  it("holds nothing on an empty board", () => {
    expect(opsHomeFor("cell_disk", [], [], null)).toEqual({ none: true });
  });
});
