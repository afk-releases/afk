import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import type { Product } from "@/lib/domain/products";
import { getUse } from "@/lib/store/bound/connections";
import { changeUse, connectionViews, stopUse } from "@/lib/connections/connect";
import { ConnectionRefused } from "@/lib/connections/types";
import { OpenBaoError } from "@/lib/openbao";
import { noteSettingWrite } from "@/lib/people";
import { adminAll, may } from "@/lib/sight";
import { sightFrom } from "@/lib/sight-header";
import { stepsChange, stepsStop } from "@/lib/steps-connections";

export const dynamic = "force-dynamic";

/** `connectionId` is the use's id: a product changes and stops its uses, and its client its connections (AFK-9810). */
type Params = { params: Promise<{ id: string; connectionId: string }> };

function failed(err: unknown) {
  if (err instanceof ConnectionRefused) return NextResponse.json({ error: err.message }, { status: 409 });
  return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
}

/**
 * Change a use (AFK-9810): its place, or whether its tracker is public,
 * through the connection it has. Checked again, so a place outside the
 * connection's reach, or behind the fence, is refused and the use keeps
 * what it had.
 */
export async function PATCH(req: Request, { params }: Params) {
  const { id, connectionId } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  // A proof's steps change only a use they added (AFK-13709).
  return (await stepsChange(req, product, connectionId, body)) ?? (await changeAsPerson(req, product, connectionId, body));
}

/** A person's Change of a use, checked again through the connection it has. */
async function changeAsPerson(req: Request, product: Product, connectionId: string, body: Record<string, unknown>) {
  const id = product.id;
  const before = await getUse(connectionId);
  let changed;
  try {
    changed = await changeUse(
      product,
      connectionId,
      { place: typeof body.place === "string" ? body.place : undefined, public: typeof body.public === "boolean" ? body.public : undefined },
      adminAll(sightFrom(req)),
    );
  } catch (err) {
    return failed(err);
  }
  await noteSettingWrite(req, `product:${id}`, "product.connection.use", {
    use: changed.id,
    connection: changed.connectionId,
    kind: changed.kind,
    before: before ? { place: before.scope, public: before.public } : null,
    after: { place: changed.place, public: changed.public },
  });
  return NextResponse.json({ connection: changed, connections: await connectionViews(id) });
}

/** *Stop using*: the use goes, and the connection stays the client's. */
export async function DELETE(req: Request, { params }: Params) {
  const { id, connectionId } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  // A proof's steps stop only a use they added (AFK-13709).
  const steps = (await stepsStop(req, product, connectionId)) ?? (await publishStopRefusal(req, product, connectionId));
  if (steps) return steps;
  let gone;
  try {
    gone = await stopUse(product, connectionId);
  } catch (err) {
    return failed(err);
  }
  if (!gone) return NextResponse.json({ error: "no such use" }, { status: 404 });
  await noteSettingWrite(req, `product:${id}`, "product.connection.stop", { use: gone.id, connection: gone.connectionId, before: { purpose: gone.purpose, place: gone.scope } });
  return NextResponse.json({ connections: await connectionViews(id) });
}

/** Where a product publishes its artefacts is the client's Admin's to stop, as to set (AFK-14487): anyone else's stop of that use is refused. */
async function publishStopRefusal(req: Request, product: Product, useId: string): Promise<NextResponse | null> {
  const use = await getUse(useId);
  if (use?.purpose !== "publish" || may(sightFrom(req), "admin", { kind: "client", id: product.clientId })) return null;
  return NextResponse.json({ error: "Only an Admin of the client, or an Admin at All clients, stops where a product publishes its artefacts." }, { status: 403 });
}
