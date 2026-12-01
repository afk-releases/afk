import { NextResponse } from "next/server";
import { body, personOnly, refused } from "@/lib/cells/http";
import { nameWildcardDomain } from "@/lib/cells/coordinator";
import { readWildcardDomain } from "@/lib/cells/wildcard-domain";
import { mintJoinToken } from "@/lib/cells/tokens";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

/**
 * *Add a cell…* (AFK-811): a one-time join token, good for an hour, and the
 * Helm values that join a cell with it. The token goes into the install, and
 * the cell's agent trades it once for its certificate and its own token.
 * `{ wildcardDomain }`, where sent (AFK-7716), names the domain the hub's
 * wildcard for that cell is for, which a chart entry naming only that domain
 * hands to it.
 */
export async function POST(req: Request) {
  const no = personOnly(req);
  if (no) return no;
  const sent = await body(req);
  if (sent instanceof NextResponse) return sent;
  const raw = sent.wildcardDomain;
  const none = raw == null || (typeof raw === "string" && raw.trim() === "");
  const wildcardDomain = none ? null : readWildcardDomain(typeof raw === "string" ? raw.trim() : raw);
  if (!none && !wildcardDomain) return refused(400, "the wildcard domain must be a domain in lower case, such as cell.afk.example.com");
  const { token, cellId, expiresAt } = mintJoinToken();
  if (wildcardDomain) {
    try {
      await nameWildcardDomain(cellId, wildcardDomain);
    } catch (e) {
      return refused(409, (e as Error).message);
    }
  }
  // Who minted it (AFK-1036): never the token itself.
  await noteSettingWrite(req, "all", "cell.join-token", { expiresAt, ...(wildcardDomain ? { wildcardDomain } : {}) });
  return NextResponse.json({
    token,
    expiresAt,
    command: `deploy/cell/install.sh <cell directory> ${token}`,
  });
}
