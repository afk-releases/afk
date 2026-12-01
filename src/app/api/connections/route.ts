import { NextResponse } from "next/server";
import { listAllConnections, listUses } from "@/lib/store/bound/connections";
import { listClients } from "@/lib/store/bound/clients";
import { listAllDeliveryTargets } from "@/lib/store/bound/deliveries";
import { listProducts } from "@/lib/store/bound/products";
import { unclaimedViews, viewsOf } from "@/lib/connections/connect";
import { startHostMove } from "@/lib/connections/host-move";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

/**
 * All clients › Connections (AFK-9810): every client's connections,
 * grouped by client, read-only, for an Admin at All clients, and those of
 * no client's under *No client's yet* (AFK-9811), with the clients to give
 * one to. Never a credential, nor where one is kept.
 */
export const GET = readRoute(async () => {
  // Another host's entries show as connections once moved (AFK-9811). The look never waits on the move: it starts it off the request, and reads what is stored.
  startHostMove();
  const [rows, uses, products, clients, unclaimed, targets] = await Promise.all([listAllConnections(), listUses(null), listProducts(), listClients(), unclaimedViews(), listAllDeliveryTargets()]);
  const views = viewsOf(rows, uses, products, { targets });
  const groups = clients
    .map((c) => ({ clientId: c.id, clientName: c.name, clientSlug: c.slug, connections: views.filter((v) => v.clientId === c.id) }))
    .filter((g) => g.connections.length > 0);
  // The clients to give one to, sent only while one waits.
  return NextResponse.json({ clients: groups, unclaimed, ...(unclaimed.length > 0 ? { choices: clients.map((c) => ({ id: c.id, name: c.name })) } : {}) });
}, { memo: true });
