import { NextResponse } from "next/server";
import { getConnection } from "@/lib/store/bound/connections";
import { clientConnectionViews, confirmHostKey } from "@/lib/connections/connect";
import { hostKeyRecord } from "@/lib/connections/deploy-key";
import { ConnectionRefused } from "@/lib/connections/types";
import { OpenBaoError } from "@/lib/openbao";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; connectionId: string }> };

/**
 * *Confirm this key* on a deploy key's row (AFK-9811): `{ line }`, the key
 * the client's Admin compared with what the host's administrator
 * publishes, pinned only where a fresh scan of the host still shows it.
 * The client comes from the path, and a connection that isn't its own is
 * refused without naming whose it is (AFK-9808's term 1).
 */
export async function POST(req: Request, { params }: Params) {
  const { id, connectionId } = await params;
  const before = await getConnection(connectionId);
  if (!before || before.clientId !== id) return NextResponse.json({ error: "no such connection" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { line?: unknown };
  if (typeof body.line !== "string" || !body.line.trim()) return NextResponse.json({ error: "Name the key to confirm." }, { status: 400 });
  let after;
  try {
    after = await confirmHostKey(id, connectionId, body.line);
  } catch (err) {
    if (err instanceof ConnectionRefused) return NextResponse.json({ error: err.message }, { status: 409 });
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
  // Who confirmed which key (AFK-9808's term 6): the fingerprints before and after, never the deploy key.
  await noteSettingWrite(req, `client:${id}`, "client.connection.change", {
    connection: connectionId,
    before: { reach: before.reach, hostKey: hostKeyRecord(before) },
    after: { reach: after.reach, hostKey: hostKeyRecord(after) },
  });
  return NextResponse.json({ connection: after.id, connections: await clientConnectionViews(id) });
}
