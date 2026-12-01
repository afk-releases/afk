import { NextResponse } from "next/server";
import { installationCaCertificate } from "@/lib/gateway/roles-anywhere-pki";

export const dynamic = "force-dynamic";

/**
 * This installation's CA certificate (AFK-2634), PEM, as OpenBao's PKI mount
 * `pki-gateway/` holds it: what a Bedrock account's IAM Roles Anywhere trust
 * anchor names. Public, as any CA's certificate is; its key never leaves
 * OpenBao. 404 where this installation has no such CA: off a hub, or before
 * `deploy/hub/openbao/cells.py` has made it.
 */
export async function GET() {
  const pem = await installationCaCertificate().catch(() => null);
  if (!pem) {
    return NextResponse.json({ error: "this installation has no CA for IAM Roles Anywhere yet: deploy/hub/openbao/cells.py makes it" }, { status: 404 });
  }
  return new NextResponse(pem, {
    headers: {
      "content-type": "application/x-pem-file",
      "content-disposition": 'attachment; filename="afk-installation-ca.pem"',
      "cache-control": "no-store",
    },
  });
}
