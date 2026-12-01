import { describe, expect, it } from "vitest";
import { afkModels } from "./account-check";
import { resolveModel } from "./model-dials";
import { createAccount } from "./store/bound/accounts";
import { createClient } from "./store/bound/clients";
import { setPool } from "./store/bound/pools";
import { createProduct } from "./store/bound/products";
import { readPools } from "./pool-read";

/*
 * A standing role's default over a stored pool (AFK-7050): read over every
 * member of the scope's pool, as the pick reads them, and shown in the
 * account dialog's table of afk's models for a Kiro seat.
 */
const KIRO_MAP = { "claude-opus-5-5": "claude-opus-5.5", "claude-sonnet-5-5": "claude-sonnet-5.5", "claude-haiku-5-5": "claude-haiku-5.5" };

async function productOn(...accounts: { id: string }[]) {
  const n = Math.random().toString(36).slice(2);
  const client = await createClient(`Role default ${n}`);
  const product = await createProduct(`role-default-${n}`, { clientId: client.id });
  await setPool({ kind: "product", id: product.id }, accounts.map((a) => ({ accountId: a.id })));
  return product;
}

const kiroSeat = () => {
  const n = Math.random();
  return createAccount(`Kiro ${n}`, `/tokens/kiro-${n}.token`, { provider: "kiro", providerSettings: { region: "eu-central-1" }, modelMap: KIRO_MAP });
};

describe("a standing role's default over its pool", () => {
  it("is the strongest model a Kiro-only pool serves, and the account dialog's role row says so", async () => {
    const seat = await kiroSeat();
    const product = await productOn(seat);
    expect(await resolveModel("product_manager", { productId: product.id })).toBe("opus");
    const rows = await afkModels(seat);
    expect(rows.find((r) => r.usedBy.some((u) => u.startsWith("Product manager")))?.model).toBe("opus");
  });

  it("stays Fable where a Claude member serves it behind a Kiro seat", async () => {
    const seat = await kiroSeat();
    const n = Math.random();
    const subscription = await createAccount(`Max ${n}`, `/tokens/max-${n}.token`);
    const product = await productOn(seat, subscription);
    expect(await resolveModel("tech_lead", { productId: product.id })).toMatch(/fable/i);
  });

  it("is the strongest model a Kiro seat serves where it alone is All clients' pool, read at All clients (AFK-8555)", async () => {
    const before = (await readPools()).poolOf({ kind: "all" }).members.map((m) => ({ accountId: m.account.id }));
    const seat = await kiroSeat();
    await setPool({ kind: "all" }, [{ accountId: seat.id }]);
    try {
      expect(await resolveModel("tech_lead")).toBe("opus");
    } finally {
      await setPool({ kind: "all" }, before);
    }
  });
});
