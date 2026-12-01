import { NextResponse } from "next/server";
import { ensureIssuerKey, issuerDiscovery, issuerJwks, issuerUrl } from "@/lib/account-issuer";
import { afkOwnReady } from "@/lib/openbao";

export const dynamic = "force-dynamic";

/**
 * This instance's issuer (AFK-1073): its URL, its discovery document and its
 * JWKS, all public. The hub's door publishes static copies of these where
 * AWS can fetch them (`deploy/hub/chart`, `issuer.documents`), and a Google
 * Workload Identity provider takes the JWKS uploaded. Nothing secret: the
 * private key never leaves the server.
 */
export async function GET() {
  if (!issuerUrl()) return NextResponse.json({ error: "this afk issues no tokens (AFK_ISSUER is unset)" }, { status: 404 });
  await afkOwnReady();
  await ensureIssuerKey();
  return NextResponse.json({ issuer: issuerUrl(), discovery: issuerDiscovery(), jwks: issuerJwks() });
}
