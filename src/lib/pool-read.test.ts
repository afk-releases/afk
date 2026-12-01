import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./store";
import { TEST_DB } from "./store/test-store";
import { readPools } from "./pool-read";

/**
 * The one read of every pool (AFK-2754): each level resolved to the pool it
 * runs on, the move from today's model, and the hub's per-client rule.
 */
async function board() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  await conn.db.ready;
  const acme = await store.createClient(`Acme ${Math.random()}`);
  const shop = await store.createProduct(`Shop ${Math.random()}`, { clientId: acme.id });
  const blog = await store.createProduct(`Blog ${Math.random()}`, { clientId: acme.id });
  const loose = await store.createProduct(`Loose ${Math.random()}`);
  const a = await store.createAccount("A", `/tokens/a-${Math.random()}`);
  const b = await store.createAccount("B", `/tokens/b-${Math.random()}`);
  const c = await store.createAccount("C", `/tokens/c-${Math.random()}`);
  return { conn, store, acme, shop, blog, loose, a, b, c, read: (deps: Parameters<typeof readPools>[1] = {}) => readPools(Date.now(), { store, ...deps }) };
}

const ids = (members: { account: { id: string } }[]) => members.map((m) => m.account.id);
const hub = process.env.AFK_HUB;
afterEach(() => {
  if (hub === undefined) delete process.env.AFK_HUB;
  else process.env.AFK_HUB = hub;
});

describe("a level's pool (AFK-2754)", () => {
  it("uses the pool of the level above until it has its own, at all three levels", async () => {
    const { store, acme, shop, blog, loose, a, b, c, read } = await board();
    const fallback = (await store.defaultAccount()).id;
    let pools = await read();
    expect(ids(pools.poolOf({ kind: "product", id: shop.id }).members)).toEqual([fallback]);
    expect(pools.poolOf({ kind: "product", id: shop.id })).toMatchObject({ own: false, from: { kind: "all" } });

    await store.setPool({ kind: "client", id: acme.id }, [{ accountId: a.id }, { accountId: b.id, stopAt: 80 }]);
    await store.setPool({ kind: "product", id: blog.id }, [{ accountId: c.id }]);
    pools = await read();
    expect(ids(pools.poolOf({ kind: "client", id: acme.id }).members)).toEqual([a.id, b.id]);
    expect(pools.poolOf({ kind: "client", id: acme.id }).members[1].stopAt).toBe(80);
    expect(pools.poolOf({ kind: "product", id: shop.id })).toMatchObject({ own: false, from: { kind: "client", id: acme.id } });
    expect(ids(pools.poolOf({ kind: "product", id: shop.id }).members)).toEqual([a.id, b.id]);
    expect(pools.poolOf({ kind: "product", id: blog.id })).toMatchObject({ own: true, inEffect: true, from: { kind: "product", id: blog.id } });
    expect(ids(pools.poolOf({ kind: "product", id: blog.id }).members)).toEqual([c.id]);
    expect(ids(pools.poolOf({ kind: "product", id: loose.id }).members)).toEqual([fallback]);
    expect(pools.levelsHolding(c.id)).toEqual([{ kind: "product", id: blog.id }]);

    // Given up, a level is Same as the one above again.
    await store.setPool({ kind: "client", id: acme.id }, null);
    pools = await read();
    expect(pools.poolOf({ kind: "product", id: shop.id })).toMatchObject({ own: false, from: { kind: "all" } });
  });

  it("refuses an empty pool, a ceiling outside 1–100, a paid account's ceiling, and giving All clients' up", async () => {
    const { store, acme, a } = await board();
    const paid = await store.createAccount("Paid", `/tokens/paid-${Math.random()}`, { provider: "anthropic" });
    await expect(async () => await store.setPool({ kind: "client", id: acme.id }, [])).rejects.toThrow(/at least one/);
    await expect(async () => await store.setPool({ kind: "all" }, null)).rejects.toThrow(/always holds/);
    await expect(async () => await store.setPool({ kind: "client", id: acme.id }, [{ accountId: a.id, stopAt: 0 }])).rejects.toThrow(/1 to 100/);
    await expect(async () => await store.setPool({ kind: "client", id: acme.id }, [{ accountId: a.id, stopAt: 90.5 }])).rejects.toThrow(/1 to 100/);
    await expect(async () => await store.setPool({ kind: "client", id: acme.id }, [{ accountId: paid.id, stopAt: 50 }])).rejects.toThrow(/paid/);
    await expect(async () => await store.setPool({ kind: "client", id: acme.id }, [{ accountId: "nope" }])).rejects.toThrow(/no account/);
  });

  it("holds a level's work only while every account in its pool is held", async () => {
    const { store, acme, shop, a, b, read } = await board();
    await store.setPool({ kind: "client", id: acme.id }, [{ accountId: a.id }, { accountId: b.id }]);
    const level = { kind: "product" as const, id: shop.id };
    await store.markUsageLimit(a.id, new Date(Date.now() + 3_600_000).toISOString());
    expect((await read()).heldLine(level)).toBeNull();
    expect((await read()).pickAt(level).account?.id).toBe(b.id);
    const back = new Date(Date.now() + 2 * 3_600_000).toISOString();
    await store.markUsageLimit(b.id, back);
    const pools = await read();
    expect(pools.heldLine(level)).toMatch(new RegExp(`^${acme.name.replace(/[.]/g, "\\.")}'s accounts are all out of room · A back at `));
    expect(pools.backAt(level)).not.toBeNull();
  });

  it("fills the pools from today's model: All clients' is the default, and each client naming an account gets that one", async () => {
    const { conn, store, acme, a, read } = await board();
    const other = await store.createClient(`Other ${Math.random()}`);
    await conn.db.prepare("DELETE FROM account_pool_members").run();
    await conn.db.prepare("UPDATE accounts SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END").run(a.id);
    await conn.db.prepare("UPDATE clients SET account_id = ? WHERE id = ?").run(a.id, acme.id);
    const sql = readFileSync(path.join(__dirname, "store/pg-migrations/20261026202610_account-pools.sql"), "utf8");
    for (const statement of sql.split(";").map((s) => s.replace(/--.*$/gm, "").trim()).filter((s) => s.startsWith("INSERT"))) {
      await conn.db.prepare(statement).run();
    }
    const pools = await read();
    expect(ids(pools.poolOf({ kind: "all" }).members)).toEqual([a.id]);
    expect(pools.poolOf({ kind: "client", id: acme.id })).toMatchObject({ own: true });
    expect(ids(pools.poolOf({ kind: "client", id: acme.id }).members)).toEqual([a.id]);
    expect(pools.poolOf({ kind: "client", id: other.id })).toMatchObject({ own: false, from: { kind: "all" } });
    expect((await store.getClient(acme.id))!.accountId).toBe(a.id);
    expect((await store.getClient(other.id))!.accountId).toBeNull();
  });
});

describe("on a hub, one pick per client (AFK-2754, until AFK-2758)", () => {
  it("stores a product's own pool but runs its client's, and says why", async () => {
    process.env.AFK_HUB = "1";
    const { store, acme, shop, a, c, read } = await board();
    await store.setPool({ kind: "client", id: acme.id }, [{ accountId: a.id }]);
    await store.setPool({ kind: "product", id: shop.id }, [{ accountId: c.id }]);
    const pool = (await read({ slots: async () => new Map() })).poolOf({ kind: "product", id: shop.id });
    expect(pool).toMatchObject({ own: true, inEffect: false, from: { kind: "client", id: acme.id } });
    expect(pool.whyNot).toMatch(/one account/);
    expect(ids(pool.members)).toEqual([a.id]);
  });

  it("keeps a client's pick on its slot's account while that has room, and moves only once it's held or gone", async () => {
    process.env.AFK_HUB = "1";
    const { store, acme, shop, a, b, read } = await board();
    // A's week resets soonest, so off a hub it would be picked; the slot holds B.
    await store.recordLimitReading({ accountId: a.id, window: "seven_day", resetsAt: new Date(Date.now() + 3_600_000).toISOString(), utilization: 0.2 });
    await store.recordLimitReading({ accountId: b.id, window: "seven_day", resetsAt: new Date(Date.now() + 90 * 3_600_000).toISOString(), utilization: 0.2 });
    await store.setPool({ kind: "client", id: acme.id }, [{ accountId: a.id }, { accountId: b.id }]);
    const slots = async () => new Map([[acme.id, b.id]]);
    expect((await read({ slots })).pickAt({ kind: "product", id: shop.id }).account?.id).toBe(b.id);
    await store.markUsageLimit(b.id, new Date(Date.now() + 3_600_000).toISOString());
    expect((await read({ slots })).pickAt({ kind: "product", id: shop.id }).account?.id).toBe(a.id);
    await store.clearUsageLimit(b.id);
    await store.setPool({ kind: "client", id: acme.id }, [{ accountId: a.id }]);
    expect((await read({ slots })).pickAt({ kind: "product", id: shop.id }).account?.id).toBe(a.id);
    delete process.env.AFK_HUB;
    await store.setPool({ kind: "client", id: acme.id }, [{ accountId: a.id }, { accountId: b.id }]);
    expect((await read({ slots })).pickAt({ kind: "product", id: shop.id }).account?.id).toBe(a.id);
  });

  it("lifts for a client whose cell routes by account (AFK-2758): its sessions are picked one by one, and a product's own pool runs", async () => {
    process.env.AFK_HUB = "1";
    const { store, acme, shop, a, b, c, read } = await board();
    const cell = await store.addCell(`cell-${Math.random().toString(36).slice(2, 8)}`, "Cell");
    await store.updateClient(acme.id, { cellId: cell.id });
    await store.recordLimitReading({ accountId: a.id, window: "seven_day", resetsAt: new Date(Date.now() + 3_600_000).toISOString(), utilization: 0.2 });
    await store.recordLimitReading({ accountId: b.id, window: "seven_day", resetsAt: new Date(Date.now() + 90 * 3_600_000).toISOString(), utilization: 0.2 });
    await store.setPool({ kind: "client", id: acme.id }, [{ accountId: a.id }, { accountId: b.id }]);
    await store.setPool({ kind: "product", id: shop.id }, [{ accountId: c.id }]);
    const slots = async () => new Map([[acme.id, b.id]]);
    const before = await read({ slots, accountSlotCells: async () => new Set() });
    expect(before.perClient(acme.id)).toBe(true);
    expect(before.pickAt({ kind: "client", id: acme.id }).account?.id).toBe(b.id);
    const after = await read({ slots, accountSlotCells: async () => new Set([cell.id]) });
    expect(after.perClient(acme.id)).toBe(false);
    // The slot no longer holds the pick: the rule orders it, soonest reset first.
    expect(after.pickAt({ kind: "client", id: acme.id }).account?.id).toBe(a.id);
    expect(after.poolOf({ kind: "product", id: shop.id })).toMatchObject({ own: true, inEffect: true, whyNot: null });
    expect(after.pickAt({ kind: "product", id: shop.id }).account?.id).toBe(c.id);
  });
});

describe("a Bedrock account on IAM Roles Anywhere in a pool (AFK-2634)", () => {
  it("is picked only for a client a hosted cell serves on a hub, and passed over for the next account elsewhere", async () => {
    const { store, acme, shop, read } = await board();
    const trust = {
      region: "eu-west-2",
      trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:trust-anchor/0f7c0b1e-1111-4222-8333-444455556666",
      profileArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/1f7c0b1e-1111-4222-8333-444455556666",
      roleArn: "arn:aws:iam::123456789012:role/afk-bedrock",
    };
    // Both paid and unspent: the pick takes them by name, so the Roles Anywhere account comes first where it may.
    const ra = await store.createAccount(`A Roles Anywhere ${Math.random()}`, `/tokens/ra-${Math.random()}`, { provider: "bedrock", providerSettings: trust });
    const key = await store.createAccount(`B Bedrock key ${Math.random()}`, `/tokens/key-${Math.random()}`, { provider: "bedrock", providerSettings: { region: "eu-west-2" } });
    await store.setPool({ kind: "client", id: acme.id }, [{ accountId: ra.id }, { accountId: key.id }]);
    const pick = async () => (await read({ slots: async () => new Map(), accountSlotCells: async () => new Set() })).pickAt({ kind: "product", id: shop.id });

    // Off a hub every session is a Mac process.
    delete process.env.AFK_HUB;
    let p = await pick();
    expect(p.account?.id).toBe(key.id);
    expect(p.passed).toContainEqual(expect.objectContaining({ accountId: ra.id, why: expect.stringMatching(/serves only sessions in a cell/) }));

    // On a hub, a client in no cell is passed over too.
    process.env.AFK_HUB = "1";
    expect((await pick()).account?.id).toBe(key.id);

    // A client a hosted cell serves takes it.
    const cell = await store.addCell(`cell-${Math.random().toString(36).slice(2, 8)}`, "Cell");
    await store.updateClient(acme.id, { cellId: cell.id });
    p = await pick();
    expect(p.account?.id).toBe(ra.id);
  });
});

describe("a member's five hours (AFK-12487)", () => {
  it("carries them while the newest reading's five hours run, and not once they have reset or where none was read", async () => {
    const { store, acme, a, b, c } = await board();
    const H = 3_600_000;
    const now = Date.now();
    const iso = (ms: number) => new Date(now + ms).toISOString();
    await store.recordLimitReadings([
      { accountId: a.id, at: iso(-H), window: "five_hour", resetsAt: iso(4 * H), utilization: 0.35 },
      { accountId: b.id, at: iso(-6 * H), window: "five_hour", resetsAt: iso(-2 * H), utilization: 0.9 },
    ]);
    await store.setPool({ kind: "client", id: acme.id }, [{ accountId: a.id }, { accountId: b.id }, { accountId: c.id }]);
    const members = (await readPools(now, { store })).poolOf({ kind: "client", id: acme.id }).members;
    expect(members.map((m) => [m.account.id, m.fiveHour])).toEqual([
      [a.id, { utilization: 0.35, resetsAt: iso(4 * H) }],
      [b.id, undefined],
      [c.id, undefined],
    ]);
  });
});
