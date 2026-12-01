import { NextResponse } from "next/server";
import { deletePushDevice, listPushDevices, savePushDevice } from "@/lib/store/bound/push";
import { pushEndpointAllowed, sendTestNotification, vapidPublicKey } from "@/lib/push";
import { readRoute } from "@/lib/read-memo";
import { actorFrom } from "@/lib/actor";
import { personFrom, personIdOf } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

/**
 * The devices told about blocked sessions, and the key needed to become one.
 *
 * `devices` is a count, not a list: endpoints are opaque routing URLs the
 * browser mints, and there is nothing in one worth showing a human.
 */
export const GET = readRoute(async () => {
  return NextResponse.json({
    publicKey: await vapidPublicKey(),
    devices: (await listPushDevices()).length,
  });
});

/** A string field of the posted body, or null. */
function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

type Subscription = { endpoint: string; p256dh: string; auth: string };
type Posted = { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;

/**
 * The subscription a POST names, or the 400 that refuses it: all three
 * fields, and an endpoint on a browser push service's own host, since the
 * server POSTs to it (AFK-11908).
 */
function subscriptionOf(body: Posted): Subscription | NextResponse {
  const fields = { endpoint: text(body?.endpoint), p256dh: text(body?.keys?.p256dh), auth: text(body?.keys?.auth) };
  if (Object.values(fields).some((v) => !v)) {
    return NextResponse.json(
      { error: "endpoint and keys.p256dh / keys.auth are required" },
      { status: 400 },
    );
  }
  const sub = fields as Subscription;
  if (!pushEndpointAllowed(sub.endpoint)) {
    return NextResponse.json({ error: "endpoint is not a browser push service's" }, { status: 400 });
  }
  return sub;
}

/**
 * Register (or refresh) this browser's subscription.
 *
 * The body is a `PushSubscription` serialised by the browser — endpoint plus
 * the two keys the payload is encrypted against. Upsert on endpoint, so a
 * browser re-subscribing after a key rotation updates in place.
 */
export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  const sub = subscriptionOf(body);
  if (sub instanceof NextResponse) return sub;
  const { endpoint, p256dh, auth } = sub;

  // Whose device it is (AFK-1040): a push reaches only its addressees' devices.
  await savePushDevice(endpoint, p256dh, auth, req.headers.get("user-agent") ?? "", personIdOf(personFrom(req)) ?? (await actorFrom(req))?.id ?? null);

  // Prove the round trip immediately: subscribing and then hearing nothing
  // for hours tells you nothing about whether it worked.
  if (body?.test !== false) await sendTestNotification(endpoint);

  return NextResponse.json({ devices: (await listPushDevices()).length });
}

/** Stop telling this browser. The browser drops its own subscription too. */
export async function DELETE(req: Request) {
  const body = await req.json().catch(() => null);
  if (typeof body?.endpoint !== "string") {
    return NextResponse.json({ error: "endpoint is required" }, { status: 400 });
  }
  await deletePushDevice(body.endpoint);
  return NextResponse.json({ devices: (await listPushDevices()).length });
}
