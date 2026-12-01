import { NextResponse } from "next/server";
import { getAccount, listAccountShares, setAccountShare } from "@/lib/store/bound/accounts";
import { getClient, listClients } from "@/lib/store/bound/clients";
import { readPools } from "@/lib/pool-read";
import { nudgeTick } from "@/lib/ready-sweep";

export const dynamic = "force-dynamic";

/**
 * Clients' weights over each Claude account (AFK-1187, item 25 of
 * AFK-1179's plan), which the Shares card at All clients sets beside the
 * cells'. The sweep reads them in money: the client that has spent least
 * today on its account, for its weight, goes first.
 *
 * GET lists every account with the clients whose pool holds it (AFK-2754),
 * own or used, and each one's weight, 1 where none was set, then the clients
 * only a share of 1 or more ties to it (AFK-7488): a grant to run on it
 * through Runs on, which puts it in no pool, and `products` names the
 * products whose own pool holds it. `clients` names every client,
 * for the card's Share with a client. PUT `{ accountId, clientId, weight }`
 * sets one, a whole number from 0 to 10.
 */
export async function GET() {
  const [pools, shares, clients] = await Promise.all([readPools(), listAccountShares(), listClients()]);
  const weight = new Map(shares.map((s) => [`${s.accountId} ${s.clientId}`, s.weight]));
  const byId = new Map(clients.map((c) => [c.id, c]));
  return NextResponse.json({
    accounts: [...pools.accounts.values()].map((a) => {
      const holding = pools.clientsHolding(a.id).map((c) => ({ id: c.id, name: c.name, slug: c.slug, weight: weight.get(`${a.id} ${c.id}`) ?? 1, pool: true }));
      const shared = shares
        .filter((s) => s.accountId === a.id && s.weight >= 1 && !holding.some((c) => c.id === s.clientId))
        .flatMap((s) => {
          const c = byId.get(s.clientId);
          return c ? [{ id: c.id, name: c.name, slug: c.slug, weight: s.weight, pool: false }] : [];
        });
      return { id: a.id, name: a.name, provider: a.provider, clients: [...holding, ...shared], products: pools.productsPlacing(a.id) };
    }),
    clients: clients.map((c) => ({ id: c.id, name: c.name, slug: c.slug })),
  });
}

export async function PUT(req: Request) {
  const body = await req.json().catch(() => ({}));
  const { accountId, clientId, weight } = body as { accountId?: unknown; clientId?: unknown; weight?: unknown };
  if (typeof accountId !== "string" || typeof clientId !== "string") {
    return NextResponse.json({ error: "name the accountId and the clientId" }, { status: 400 });
  }
  if (!(typeof weight === "number" && Number.isInteger(weight) && weight >= 0 && weight <= 10)) {
    return NextResponse.json({ error: "weight is a whole number from 0 to 10" }, { status: 400 });
  }
  const account = await getAccount(accountId);
  // A removed account (AFK-8556) is shared with nobody.
  if (!account || account.removedAt || !(await getClient(clientId))) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  await setAccountShare(accountId, clientId, weight);
  nudgeTick();
  return NextResponse.json({ accountId, clientId, weight });
}
