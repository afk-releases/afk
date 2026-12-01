import { NextResponse } from "next/server";
import { giveGrant } from "@/lib/store/bound/reach";
import type { GrantWidth } from "@/lib/domain/clients";
import { actorFrom } from "@/lib/actor";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const WIDTHS: GrantWidth[] = ["document", "route", "product"];

/**
 * Give a grant on this client's work (AFK-993): the person signed in gives it,
 * and is recorded as giving it. A session holds no route here — its runner's
 * token reaches only its own runner paths and git.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const body = await req.json();
  const width = body.width as GrantWidth;
  if (!WIDTHS.includes(width) || typeof body.readerProductId !== "string") {
    return NextResponse.json({ error: "name the reading product and a width: document, route or product" }, { status: 400 });
  }
  // The person giving it (AFK-1036): their name, as the grant has always
  // recorded it, and their id beside it.
  const you = await actorFrom(req);
  try {
    const grant = await giveGrant({
      readerProductId: body.readerProductId,
      ownerClientId: id,
      width,
      productId: typeof body.productId === "string" ? body.productId : null,
      documentId: typeof body.documentId === "string" ? body.documentId : null,
      route: typeof body.route === "string" ? body.route : null,
      edit: body.edit === true,
      givenBy: you?.name ?? "Signed in",
      givenByPersonId: you?.id ?? null,
    });
    return NextResponse.json(grant);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
