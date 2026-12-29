import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, Client } from "../domain/clients";
import type { PoolReads } from "../pool-read";
import type { GatewayTrade } from "./types";
import { forgetGatewayTrades, tradeFaultIn, tradeFaultOf, tradesHoldingIn, tradesReported } from "./gateway-trades";

/**
 * A Roles Anywhere trade a cell's gateway can't make (AFK-15210): kept from
 * its agent's report, a credential stop on the account in that cell once no
 * live hour serves, and lifted once a trade there works.
 */

const SINCE = "2026-12-24T11:04:00.000Z";
const failing = (over: Partial<GatewayTrade> = {}): GatewayTrade => ({ credential: "c1-claude-a1-crt", account: "a1", why: "getaddrinfo EAI_AGAIN rolesanywhere.eu-west-2.amazonaws.com", since: SINCE, live: false, ...over });

afterEach(() => forgetGatewayTrades());

describe("the trades a cell's gateway can't make (AFK-15210)", () => {
  it("holds an account once no live hour serves it, in that cell alone", () => {
    tradesReported("cell-1", { name: "Fixture cell" }, [failing({ live: true })]);
    expect(tradeFaultIn("cell-1", "a1")).toBeNull();
    tradesReported("cell-1", { name: "Fixture cell" }, [failing()]);
    expect(tradeFaultIn("cell-1", "a1")).toEqual({ cell: "Fixture cell", since: SINCE, why: failing().why });
    expect(tradeFaultIn("cell-2", "a1")).toBeNull();
    expect(tradeFaultIn("cell-1", "a2")).toBeNull();
    expect(tradesHoldingIn("cell-1")).toEqual([{ account: "a1", since: SINCE, why: failing().why }]);
  });

  it("lifts the hold once the agent stops telling of the trade, and holds nothing for an agent that says nothing of trades", () => {
    tradesReported("cell-1", { name: "Fixture cell" }, [failing()]);
    tradesReported("cell-1", { name: "Fixture cell" }, []);
    expect(tradeFaultIn("cell-1", "a1")).toBeNull();
    tradesReported("cell-1", { name: "Fixture cell" }, [failing()]);
    tradesReported("cell-1", { name: "Fixture cell" }, undefined);
    expect(tradeFaultIn("cell-1", "a1")).toBeNull();
  });

  it("holds nothing for a failure naming no account, and says the account's earliest cell where several fail", () => {
    tradesReported("cell-1", { name: "Fixture cell" }, [failing({ account: undefined })]);
    expect(tradesHoldingIn("cell-1")).toEqual([]);
    tradesReported("cell-1", { name: "Fixture cell" }, [failing({ since: "2026-12-25T09:00:00.000Z" })]);
    tradesReported("cell-2", { name: "Second cell" }, [failing()]);
    expect(tradeFaultOf("a1")?.cell).toBe("Second cell");
    expect(tradeFaultOf("a2")).toBeNull();
  });

  it("keeps one record whichever copy of the module wrote it", async () => {
    vi.resetModules();
    const other = await import("./gateway-trades");
    other.tradesReported("cell-1", { name: "Fixture cell" }, [failing()]);
    expect(tradeFaultIn("cell-1", "a1")?.cell).toBe("Fixture cell");
  });
});

describe("the pick holds a failing trade's account for the clients its cell serves (AFK-15210)", () => {
  const account = (id: string, over: Partial<Account> = {}): Account => ({
    id,
    name: id.toUpperCase(),
    provider: "subscription",
    tokenPath: `/tokens/${id}`,
    providerSettings: {},
    modelMap: {},
    isDefault: id === "a1",
    tokenRefusedAt: null,
    holder: null,
    budgets: { daily: null, weekly: null, monthly: null },
    providerStop: null,
    usageLimit: null,
    credentialUnreadable: null,
    toolsByCommand: false,
    createdAt: SINCE,
    ...over,
  });
  const client = (id: string, cellId: string) => ({ id, name: id, slug: id, cellId }) as unknown as Client;
  const reads = (accounts: Account[]): PoolReads => ({
    listPoolMembers: async () => accounts.map((a) => ({ level: { kind: "all" as const }, accountId: a.id, stopAt: null, addedAt: SINCE, week: null, fiveHour: null })),
    listAccounts: async () => accounts.map((a) => ({ ...a, clients: [], products: [], inheriting: [] })),
    listClients: async () => [client("acme", "cell-1"), client("globex", "cell-2")],
    listProductNames: async () => [
      { id: "shop", name: "Shop", slug: "shop", clientId: "acme", status: "active" as const },
      { id: "blog", name: "Blog", slug: "blog", clientId: "globex", status: "active" as const },
    ],
  });
  const read = async (accounts: Account[]) => {
    const { readPools } = await import("../pool-read");
    return readPools(Date.parse(SINCE), { store: reads(accounts), slots: async () => new Map(), accountSlotCells: async () => new Set(["cell-1", "cell-2"]) });
  };
  const hub = process.env.AFK_HUB;
  afterEach(() => {
    if (hub === undefined) delete process.env.AFK_HUB;
    else process.env.AFK_HUB = hub;
  });

  it("holds one pool's work in the failing cell and lets it start in another, and starts it by itself once a trade works", async () => {
    process.env.AFK_HUB = "1";
    const shop = { kind: "product" as const, id: "shop" };
    const blog = { kind: "product" as const, id: "blog" };
    tradesReported("cell-1", { name: "Fixture cell" }, [failing()]);
    let pools = await read([account("a1")]);
    expect(pools.heldLine(shop)).toBe("A1 waits on the gateway in Fixture cell, which can't get AWS credentials for it");
    expect(pools.pickAt(shop).passed).toMatchObject([{ accountId: "a1", kind: "credential" }]);
    expect(pools.heldLine(blog)).toBeNull();
    expect(pools.pickAt(blog).account?.id).toBe("a1");
    // A second account in the pool takes the work while the first is held.
    pools = await read([account("a1"), account("a2")]);
    expect(pools.pickAt(shop).account?.id).toBe("a2");
    // The trade works: the agent stops telling of it, and the next read holds nothing.
    tradesReported("cell-1", { name: "Fixture cell" }, []);
    pools = await read([account("a1")]);
    expect(pools.heldLine(shop)).toBeNull();
    expect(pools.pickAt(shop).account?.id).toBe("a1");
  });

  it("says a renewal's defect over the failing trade, and the trade over a refusal", async () => {
    process.env.AFK_HUB = "1";
    const shop = { kind: "product" as const, id: "shop" };
    tradesReported("cell-1", { name: "Fixture cell" }, [failing()]);
    const refused = await read([account("a1", { tokenRefusedAt: SINCE })]);
    expect(refused.heldLine(shop)).toBe("A1 waits on the gateway in Fixture cell, which can't get AWS credentials for it");
    const renewal = account("a1", { provider: "kiro", providerSettings: { signIn: { startUrl: "u", idcRegion: "eu-west-2", profileName: "p", by: "p1", at: SINCE, fault: { at: SINCE, why: "Identity Center answered http_503" } } } });
    expect((await read([renewal])).heldLine(shop)).toBe("A1's sign-in couldn't be renewed: Identity Center answered http_503");
  });
});
