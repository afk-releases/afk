import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { deliverySecretExists, deliverySecretRef, writeDeliverySecret } from "@/lib/delivery/secrets";
import { deliverySecretViews as views } from "@/lib/delivery/client-secrets";
import { OpenBaoError } from "@/lib/openbao";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** A pasted delivery secret's ceiling: a kubeconfig is a few KiB. */
const MAX_BYTES = 64 * 1024;

/**
 * This client's delivery secrets (AFK-1932), for its Credentials card: the
 * secrets a delivery target names as its credential, such as a hub
 * deliverer's kubeconfig, read only by afk's delivery code. Names and
 * references only. A Vercel team is the client's connection now
 * (AFK-9817), and shows in its Connections.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  if (!await getClient(id)) return NextResponse.json({ error: "not found" }, { status: 404 });
  try {
    return NextResponse.json({ secrets: await views(id) });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
});

/**
 * Write one, pasted by a signed-in person (AFK-1932): the value goes from
 * the browser to the store and through no session, which is what keeps a
 * deliverer's kubeconfig out of every pod. One already there is written over
 * only with `replace`. The value is its one field, `value`, which a target's
 * kubeconfig or token is read from.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  if (!await getClient(id)) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { name?: unknown; content?: unknown; replace?: unknown };
  const name = typeof body.name === "string" ? body.name.trim() : "";
  let ref: string;
  try {
    ref = deliverySecretRef(id, name);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
  const content = typeof body.content === "string" ? body.content.trim() : "";
  if (!content) return NextResponse.json({ error: "paste what the secret holds" }, { status: 400 });
  if (Buffer.byteLength(content) > MAX_BYTES) return NextResponse.json({ error: `a delivery secret holds at most ${MAX_BYTES / 1024} KiB` }, { status: 400 });
  try {
    if (body.replace !== true && (await deliverySecretExists(id, name))) {
      return NextResponse.json({ error: `${name} holds something already: replace it to write over it`, exists: true }, { status: 409 });
    }
    await writeDeliverySecret(id, name, { value: content });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
  // Who changed it (AFK-1036): its name, never what it holds.
  await noteSettingWrite(req, `client:${id}`, "client.delivery-secret.write", { name, ref, replaced: body.replace === true });
  return NextResponse.json({ secrets: await views(id) }, { status: 201 });
}
