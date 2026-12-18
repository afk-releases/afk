import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import type { Product } from "@/lib/domain/products";
import { getClient } from "@/lib/store/bound/clients";
import { connectionChoices, connectionViews, readLandInput, readPublishInput, readUseInput, useConnection, useForLanding, useForPublishing } from "@/lib/connections/connect";
import { ConnectionRefused } from "@/lib/connections/types";
import { OpenBaoError } from "@/lib/openbao";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";
import { adminAll, may } from "@/lib/sight";
import { sightFrom } from "@/lib/sight-header";
import { stepsUse, withStepsAddedBy } from "@/lib/steps-connections";
import { pressedByFrom } from "@/lib/proof-session";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The read behind {@link GET}: a product's uses of its client's
 * connections (AFK-2649, AFK-9810), for Settings › Connections: each,
 * where it reaches and the connection it goes through, and, to an Admin of
 * the product, the client's connections to pick from. Never a credential.
 */
const read = readRoute(
  async (_req: Request, { params }: Params) => {
    const { id } = await params;
    const product = await getProduct(id);
    if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
    const client = await getClient(product.clientId);
    return NextResponse.json({
      connections: await connectionViews(id),
      // A managed product picks a git connection to land or import through (AFK-9811), or a Confluence one to publish its artefacts through (AFK-14487); an unmanaged one its code, tracker and wiki.
      choices: (await connectionChoices(product.clientId)).filter((c) => product.managed === false || c.lands || c.tool === "confluence"),
      client: client ? { id: client.id, name: client.name, slug: client.slug } : null,
    });
  },
  // The client's connections are the client's own Settings: only a reader who may use one here, an Admin of the product, is sent them to pick from.
  { memo: true, sight: (body: Read, sight, req) => (may(sight, "admin", { kind: "product", id: productIdOf(req) }) ? body : { ...body, choices: [] }) },
);

/**
 * {@link read}, where a proof's steps carrying their session's ref are sent
 * `addedBy` on the uses that ref added (`withStepsAddedBy`, AFK-13874). They
 * read past the memo's 304, since the tag it keeps is of the answer without it.
 */
export async function GET(req: Request, ctx: Params) {
  const ref = pressedByFrom(req);
  if (!ref) return read(req, ctx);
  const headers = new Headers(req.headers);
  headers.delete("if-none-match");
  return withStepsAddedBy(await read(new Request(req, { headers }), ctx), (await ctx.params).id, ref);
}

type Read = { connections: unknown[]; choices: unknown[]; client: unknown };

/** The product a request to this route names, from its path: `/api/products/<id>/connections`. */
function productIdOf(req: Request): string {
  return new URL(req.url).pathname.split("/")[3] ?? "";
}

/**
 * *+ Use a connection*: one of the client's connections for the product's
 * code host, tracker or wiki, replacing the use of that kind it has. The
 * place is checked inside the connection's reach and outside the fence,
 * then read with its credential (409 with the refusal). On a managed
 * product, `{ purpose: "land" | "import", repos }` lands or imports some of
 * its repos through one of the client's git connections (AFK-9811). A
 * proof's steps take `stepsUse` alone (AFK-13709, AFK-14488).
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  // A proof's steps on staging's fixture board: a use of the client's connection, never a landing or import (AFK-13709), and on a managed fixture product its publish use alone (AFK-14488).
  const steps = (await stepsUse(req, product, body)) ?? (await publishUse(req, product, body));
  if (steps) return steps;
  let made;
  try {
    const landing = readLandInput(body);
    if (landing) made = await useForLanding(product, landing.connectionId, landing.purpose, landing.repos, adminAll(sightFrom(req)));
    else {
      const { connectionId, use } = readUseInput(body);
      made = await useConnection(product, connectionId, use, undefined, adminAll(sightFrom(req)));
    }
  } catch (err) {
    if (err instanceof ConnectionRefused) return NextResponse.json({ error: err.message }, { status: 409 });
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
  // Who used what (AFK-1036): the connection, what for and where, never a key.
  await noteSettingWrite(req, `product:${id}`, "product.connection.use", { use: made.id, connection: made.connectionId, kind: made.kind, purpose: made.purpose, place: made.place });
  return NextResponse.json({ connection: made, connections: await connectionViews(id) }, { status: 201 });
}

/**
 * *Publishes artefacts* (AFK-14487, the Security standard's *Routes*, an
 * artefact's publishing), where the body asks for it, else null: only the
 * client's Admin or an Admin at All clients sets or changes it, beyond the
 * route's need, an Admin of the product. The record holds the use before
 * and after.
 */
async function publishUse(req: Request, product: Product, body: unknown): Promise<NextResponse | null> {
  const publishing = readPublishInput(body);
  if (!publishing) return null;
  const sight = sightFrom(req);
  if (!may(sight, "admin", { kind: "client", id: product.clientId })) {
    return NextResponse.json({ error: "Only an Admin of the client, or an Admin at All clients, sets where a product publishes its artefacts." }, { status: 403 });
  }
  let made;
  try {
    made = await useForPublishing(product, publishing.connectionId);
  } catch (err) {
    if (err instanceof ConnectionRefused) return NextResponse.json({ error: err.message }, { status: 409 });
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
  const { view, replaced } = made;
  await noteSettingWrite(req, `product:${product.id}`, "product.connection.use", {
    use: view.id,
    connection: view.connectionId,
    purpose: "publish",
    before: replaced ? { use: replaced.id, connection: replaced.connectionId, place: replaced.scope } : null,
    after: { use: view.id, connection: view.connectionId, place: view.place },
  });
  return NextResponse.json({ connection: view, connections: await connectionViews(product.id) }, { status: 201 });
}
