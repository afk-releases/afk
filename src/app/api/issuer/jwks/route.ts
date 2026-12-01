import { NextResponse } from "next/server";
import { ensureIssuerKey, issuerJwks, issuerUrl } from "@/lib/account-issuer";
import { afkOwnReady } from "@/lib/openbao";

export const dynamic = "force-dynamic";

/**
 * This instance's JWKS (AFK-2146), as a cloud fetches it at `<issuer>/jwks`,
 * the discovery document's `jwks_uri`: a hub's door rewrites that path on
 * its issuer hostname to this one, with no sign-in (`issuer.own`). The
 * signing key's public half; the private key never leaves the server.
 */
export async function GET() {
  if (!issuerUrl()) return NextResponse.json({ error: "this afk issues no tokens (AFK_ISSUER is unset)" }, { status: 404 });
  await afkOwnReady();
  await ensureIssuerKey();
  return NextResponse.json(issuerJwks());
}
