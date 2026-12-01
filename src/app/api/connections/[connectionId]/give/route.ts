import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { giveToClient } from "@/lib/connections/connect";
import { hostKeyRecord } from "@/lib/connections/deploy-key";
import { identityLine } from "@/lib/connections/check";
import { ConnectionRefused } from "@/lib/connections/types";
import { OpenBaoError } from "@/lib/openbao";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ connectionId: string }> };

/**
 * *Give to a client…* under All clients › Connections › *No client's yet*
 * (AFK-9811): a connection Another host's move found no client for becomes
 * `{ clientId }`'s, with its key and its uses. An Admin at All clients' act
 * alone (AFK-9808's term 2).
 */
export async function POST(req: Request, { params }: Params) {
  const { connectionId } = await params;
  const body = (await req.json().catch(() => ({}))) as { clientId?: unknown };
  const clientId = typeof body.clientId === "string" ? body.clientId : "";
  if (!clientId || !(await getClient(clientId))) return NextResponse.json({ error: "Choose a client." }, { status: 400 });
  let given;
  try {
    given = await giveToClient(connectionId, clientId);
  } catch (err) {
    if (err instanceof ConnectionRefused) return NextResponse.json({ error: err.message }, { status: 409 });
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
  // Who gave what to whom (AFK-9808's term 6), never the credential.
  await noteSettingWrite(req, `client:${clientId}`, "client.connection.give", {
    connection: connectionId,
    after: { tool: given.tool, reach: given.reach, identity: identityLine(given.identity), hostKey: hostKeyRecord(given) },
  });
  return NextResponse.json({ connection: given.id });
}
