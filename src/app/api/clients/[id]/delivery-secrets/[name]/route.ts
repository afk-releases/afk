import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { deliverySecretExists, deliverySecretRef, removeDeliverySecret } from "@/lib/delivery/secrets";
import { bornInStore, deliverySecretHolders, deliverySecretViews } from "@/lib/delivery/client-secrets";
import { OpenBaoError } from "@/lib/openbao";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";
import { notAPersonRefusal } from "@/lib/person-only";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; name: string }> };

/** The secret the path names, its reference, or the answer that refuses it. */
async function named(id: string, name: string): Promise<{ ref: string } | NextResponse> {
  if (!await getClient(id)) return NextResponse.json({ error: "not found" }, { status: 404 });
  let ref: string;
  try {
    ref = deliverySecretRef(id, name);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
  if (!await deliverySecretExists(id, name)) return NextResponse.json({ error: `no delivery secret is named ${name}` }, { status: 404 });
  return { ref };
}

/**
 * What the Remove dialog says before the press (AFK-8310): what still names
 * the secret, which refuses the remove, and whether afk made the key it
 * holds in its own store, which nothing can make again. Never what it holds.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id, name } = await params;
  try {
    const found = await named(id, name);
    if (found instanceof NextResponse) return found;
    return NextResponse.json({ name, ref: found.ref, holders: await deliverySecretHolders(id, name), born: await bornInStore(id, name) });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
});

/**
 * Remove one (AFK-8310): a signed-in person's press alone, never a
 * session's or a driver's, refused while a delivery target, a declared tool
 * or a Vercel installation still names it, so a remove never breaks a
 * delivery. Every version goes, and afk can't put it back.
 */
export async function DELETE(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Removing a delivery secret");
  if (refused) return refused;
  const { id, name } = await params;
  let ref: string;
  try {
    const found = await named(id, name);
    if (found instanceof NextResponse) return found;
    ref = found.ref;
    const holders = await deliverySecretHolders(id, name);
    if (holders.length) {
      return NextResponse.json({ error: `${name} is still named by ${holders.join(", ")}: change or remove ${holders.length === 1 ? "it" : "them"} first`, holders }, { status: 409 });
    }
    await removeDeliverySecret(id, name);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
  // Who removed it (AFK-1036): its name, never what it held.
  await noteSettingWrite(req, `client:${id}`, "client.delivery-secret.remove", { name, ref });
  return NextResponse.json({ secrets: await deliverySecretViews(id) });
}
