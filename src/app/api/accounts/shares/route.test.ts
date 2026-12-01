import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createAccount, listAccountShares } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { setPool } from "@/lib/store/bound/pools";
import { createProduct } from "@/lib/store/bound/products";

// The sweep a write nudges is the sweep's own test's business.
vi.mock("@/lib/ready-sweep", () => ({ tick: async () => {}, nudgeTick: () => {} }));

const { GET, PUT } = await import("./route");

/*
 * AFK-7488: the Shares card's account half lists every account, each with
 * the clients a pool or a share ties to it, so an account no pool at a
 * client holds can still be shared with it, and the share shows.
 */

const tag = () => randomBytes(5).toString("hex");
type Listed = { accounts: { id: string; provider: string; clients: { id: string; weight: number; pool: boolean }[]; products: string[] }[]; clients: { id: string }[] };
const listed = async () => (await (await GET()).json()) as Listed;
const put = (body: unknown) => PUT(new Request("http://x/api/accounts/shares", { method: "PUT", body: JSON.stringify(body) }));

describe("GET and PUT /api/accounts/shares (AFK-7488)", () => {
  it("lists an account in a product pool of one client, and once shared with another, that client at weight 1, holding no pool", async () => {
    const n = tag();
    const seat = await createAccount(`Seat ${n}`, `/tokens/seat-${n}`, { provider: "kiro", providerSettings: { region: "eu-central-1" } });
    const holder = await createClient(`Holder ${n}`);
    const other = await createClient(`Other ${n}`);
    const product = await createProduct(`Holder ${n}`, { clientId: holder.id });
    await setPool({ kind: "product", id: product.id }, [{ accountId: seat.id }]);

    const before = (await listed()).accounts.find((a) => a.id === seat.id)!;
    expect(before).toMatchObject({ provider: "kiro", clients: [], products: [product.name] });
    expect((await listed()).clients.map((c) => c.id)).toEqual(expect.arrayContaining([holder.id, other.id]));

    const res = await put({ accountId: seat.id, clientId: other.id, weight: 1 });
    expect(res.status).toBe(200);
    expect((await listAccountShares()).filter((s) => s.accountId === seat.id)).toEqual([{ accountId: seat.id, clientId: other.id, weight: 1 }]);
    expect((await listed()).accounts.find((a) => a.id === seat.id)!.clients).toEqual([{ id: other.id, name: other.name, slug: other.slug, weight: 1, pool: false }]);

    // Withdrawn to 0, the share grants nothing and leaves the list.
    await put({ accountId: seat.id, clientId: other.id, weight: 0 });
    expect((await listed()).accounts.find((a) => a.id === seat.id)!.clients).toEqual([]);
  });

  it("lists a client whose pool holds the account as a pool holder, whatever its share", async () => {
    const n = tag();
    const seat = await createAccount(`Pooled ${n}`, `/tokens/pooled-${n}`);
    const client = await createClient(`Pooled ${n}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: seat.id }]);
    await put({ accountId: seat.id, clientId: client.id, weight: 3 });
    expect((await listed()).accounts.find((a) => a.id === seat.id)!.clients).toEqual([{ id: client.id, name: client.name, slug: client.slug, weight: 3, pool: true }]);
  });
});
