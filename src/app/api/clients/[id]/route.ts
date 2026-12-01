import { NextResponse } from "next/server";
import { listCells } from "@/lib/store/bound/cells";
import { getClient, todoPrefixForClient, updateClient } from "@/lib/store/bound/clients";
import { getClientWithProducts } from "@/lib/store/bound/docs";
import { clientMoved } from "@/lib/cells/coordinator";
import type { ClientDetail } from "@/lib/domain/route-contracts";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";
import { sightFrom } from "@/lib/sight-header";
import { adminAll } from "@/lib/sight";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const client = await getClientWithProducts(id);
  if (!client) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  // The cells joined to this hub (AFK-811), for the cell picker; none on a Mac.
  // Only an Admin at All clients chooses a client's cell, so only they read
  // every cell; anyone else reads only the one serving the client (AFK-8378).
  // Whether any has joined goes to every reader, so the Cell card shows a
  // client in no cell as No cell (AFK-9316).
  const chooses = adminAll(sightFrom(req));
  const joined = await listCells();
  const cells = joined.filter((c) => chooses || c.id === client.cellId);
  const detail: ClientDetail = {
    client,
    todoPrefix: await todoPrefixForClient(client.id),
    cells: cells.map(({ id: cellId, name, provider, cluster }) => ({ id: cellId, name, provider, cluster })),
    cellsJoined: joined.length > 0,
  };
  return NextResponse.json(detail);
});

/**
 * Rename, set the
 * cell that serves the client (`cellId`, null for none; AFK-811), or set
 * the prefix this client's todos are minted under, or keep its products
 * apart (`productsApart`, AFK-993). An empty
 * `todoPrefix` clears it back to the default; a malformed one is a 400 rather
 * than a silent no-op, because the prefix has to be one the ref regex matches.
 */
export async function PATCH(req: Request, { params }: Params) {
  const { id } = await params;
  const body = await req.json();
  // A client's accounts are its pool's (`/api/pools`, AFK-2757).
  if (body.accountId !== undefined) {
    return NextResponse.json({ error: "A client's accounts are its pool: PUT /api/pools?scope=client:<id>" }, { status: 400 });
  }
  const before = await getClient(id);
  // A cell holds other clients' pods, caches and keys, so placing a client in
  // one is an installation's call, as /api/cells' gate has it (AFK-8378).
  const cellId: string | null | undefined = body.cellId === null || typeof body.cellId === "string" ? body.cellId : undefined;
  if (before && cellId !== undefined && cellId !== before.cellId && !adminAll(sightFrom(req))) {
    return NextResponse.json(
      { error: "Only an Admin at All clients can move a client to another cell." },
      { status: 403 },
    );
  }
  try {
    const client = await updateClient(id, {
      name: typeof body.name === "string" ? body.name.trim() : undefined,
      todoPrefix:
        typeof body.todoPrefix === "string" ? body.todoPrefix.trim() : undefined,
      // The cell (AFK-811): an id, or null for none.
      cellId,
      // Keep its products apart (AFK-993): each product's sessions reach only their own.
      productsApart: typeof body.productsApart === "boolean" ? body.productsApart : undefined,
    });
    if (!client) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    if (before && before.cellId !== client.cellId) {
      await clientMoved({ clientId: client.id, from: before.cellId, to: client.cellId });
    }
    // Who changed it (AFK-1036).
    await noteSettingWrite(req, `client:${client.id}`, "client.update", {
      name: typeof body.name === "string" ? body.name.trim() : undefined,
      todoPrefix: typeof body.todoPrefix === "string" ? body.todoPrefix.trim() : undefined,
      cellId,
      productsApart: typeof body.productsApart === "boolean" ? body.productsApart : undefined,
    });
    return NextResponse.json({
      client,
      todoPrefix: await todoPrefixForClient(client.id),
    });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
