import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { landThrough } from "@/lib/connections/app-claims";
import { clientConnectionViews } from "@/lib/connections/connect";
import { ConnectionRefused } from "@/lib/connections/types";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; connectionId: string }> };

/**
 * *Land through it* on a client's installation of afk's GitHub App
 * (AFK-9812): `{ productId, repo }`, a land use of the connection for one
 * repo of the client's product, so its next landing pushes main as the App.
 * The client is the path's, never the body's (AFK-9808's term 1), and
 * `landThrough` holds the repo to the client's own products and the fence.
 */
export async function POST(req: Request, { params }: Params) {
  const { id, connectionId } = await params;
  if (!(await getClient(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { productId?: unknown; repo?: unknown };
  const productId = typeof body.productId === "string" ? body.productId : "";
  const repo = typeof body.repo === "string" ? body.repo : "";
  if (!productId || !repo) return NextResponse.json({ error: "Name the product and its repo." }, { status: 400 });
  let use;
  try {
    use = await landThrough(id, connectionId, productId, repo);
  } catch (err) {
    if (err instanceof ConnectionRefused) return NextResponse.json({ error: err.message }, { status: 409 });
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
  // Which repo lands through which installation, and who said so (AFK-9808's term 6).
  await noteSettingWrite(req, `client:${id}`, "client.connection.land", { connection: connectionId, after: { product: productId, scope: use.scope } });
  return NextResponse.json({ use: use.id, connections: await clientConnectionViews(id) }, { status: 201 });
}
