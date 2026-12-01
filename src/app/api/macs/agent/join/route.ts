import { NextResponse } from "next/server";
import { join } from "@/lib/mac-service/joining";
import { body, refused } from "@/lib/mac-service/http";
import { MAC_JOIN } from "@/lib/mac-service/requests";
import { readFields } from "@/lib/wire-read";
import { JOIN_BODY_MAX } from "@/lib/capped-body";

export const dynamic = "force-dynamic";

/**
 * A new Mac trades its one-time join code for its token (AFK-646). The code is
 * the credential. On a hub it is reached on the door's join hostname, and a
 * certificate request beside it buys the Mac's first client certificate for
 * the machines hostname (AFK-1931).
 */
export async function POST(req: Request) {
  const read = await body(req, JOIN_BODY_MAX);
  if (read instanceof NextResponse) return read;
  const { code, csr } = readFields(MAC_JOIN, read);
  if (!code) return refused(400, "a join code is needed");
  if (csr === null) return refused(400, "a certificate request must be a PEM string");
  try {
    return NextResponse.json(await join(code, csr ?? null));
  } catch (e) {
    return refused(403, (e as Error).message);
  }
}
