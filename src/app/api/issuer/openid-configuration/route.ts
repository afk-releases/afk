import { NextResponse } from "next/server";
import { issuerDiscovery, issuerUrl } from "@/lib/account-issuer";

export const dynamic = "force-dynamic";

/**
 * This instance's OIDC discovery document (AFK-2146), as a cloud fetches it
 * at `<issuer>/.well-known/openid-configuration`: a hub's door rewrites that
 * path on its issuer hostname to this one, with no sign-in (`issuer.own`).
 * It names the JWKS beside it. Nothing secret.
 */
export async function GET() {
  if (!issuerUrl()) return NextResponse.json({ error: "this afk issues no tokens (AFK_ISSUER is unset)" }, { status: 404 });
  return NextResponse.json(issuerDiscovery());
}
