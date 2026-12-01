import { NextResponse } from "next/server";
import { createClient, listClients } from "@/lib/store/bound/clients";
import { listClientsWithProducts } from "@/lib/store/bound/docs";
import { normalizeTodoPrefix } from "@/lib/refs";
import { readRoute } from "@/lib/read-memo";
import { seesClient, seesProduct, type Sight } from "@/lib/sight";
import type { ClientWithProducts } from "@/lib/domain/clients";

export const dynamic = "force-dynamic";

export const GET = readRoute(async () => {
  return NextResponse.json({ clients: await listClientsWithProducts() });
}, { sight: clientsFor });

/**
 * The clients one person may see (AFK-1039): those they hold a role at
 * whole, and a client they reach only through some of its products as those
 * products, without the client's own documents.
 */
function clientsFor(body: { clients: ClientWithProducts[] }, sight: Sight): { clients: ClientWithProducts[] } {
  return {
    clients: body.clients.flatMap((c) => {
      if (seesClient(sight, c.id)) return [c];
      const products = c.products.filter((p) => seesProduct(sight, p.id));
      return products.length ? [{ ...c, products, docs: [] }] : [];
    }),
  };
}

/** The hand-made route; sessions create clients through create_client. */
export async function POST(req: Request) {
  const body = await req.json();
  const name = String(body.name ?? "").trim();
  if (!name) {
    return NextResponse.json({ error: "name required" }, { status: 400 });
  }
  if (name.length > 80) {
    return NextResponse.json({ error: "name too long" }, { status: 400 });
  }
  if ((await listClients()).some((c) => c.name.toLowerCase() === name.toLowerCase())) {
    return NextResponse.json(
      { error: `a client named "${name}" already exists` },
      { status: 409 },
    );
  }
  // Optional: no prefix means this client's todos are minted as TODO-n, which
  // is what every client did before prefixes were choosable.
  const raw = String(body.todoPrefix ?? "").trim();
  let todoPrefix: string | null = null;
  if (raw) {
    try {
      todoPrefix = normalizeTodoPrefix(raw);
    } catch (err) {
      return NextResponse.json({ error: (err as Error).message }, { status: 400 });
    }
  }
  const client = await createClient(name, todoPrefix);
  return NextResponse.json({ client }, { status: 201 });
}
