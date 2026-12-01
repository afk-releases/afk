import { NextResponse } from "next/server";
import { joinCell } from "@/lib/cells/coordinator";
import { body, refused } from "@/lib/cells/http";
import { CELL_JOIN } from "@/lib/cells/requests";
import { readFields } from "@/lib/wire-read";
import { JOIN_BODY_MAX } from "@/lib/capped-body";

export const dynamic = "force-dynamic";

/**
 * A new cell trades its one-time join token for its first client certificate
 * and its token (AFK-811). The token is the credential: on a hub this is the
 * one route the door's join hostname reaches.
 */
export async function POST(req: Request) {
  const read = await body(req, JOIN_BODY_MAX);
  if (read instanceof NextResponse) return read;
  const { token, csr, name } = readFields(CELL_JOIN, read);
  if (!token) return refused(400, "a join token is needed");
  if (!csr) return refused(400, "a certificate request is needed");
  try {
    return NextResponse.json(await joinCell(token, csr, name));
  } catch (e) {
    return refused(403, (e as Error).message);
  }
}
