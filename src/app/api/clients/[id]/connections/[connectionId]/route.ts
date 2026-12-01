import { NextResponse } from "next/server";
import { getConnection } from "@/lib/store/bound/connections";
import { changeClientConnection, clientConnectionViews, disconnectClient, hostKeyCheck, readPastedKey, renameClientConnection } from "@/lib/connections/connect";
import type { HostKey } from "@/lib/git-hosts";
import { hostKeyRecord } from "@/lib/connections/deploy-key";
import { identityLine } from "@/lib/connections/check";
import { setReadUse, stopReadUse } from "@/lib/connections/read-uses";
import { ConnectionRefused } from "@/lib/connections/types";
import type { ClientConnectionRow } from "@/lib/store/connections";
import { OpenBaoError } from "@/lib/openbao";
import { noteSettingWrite } from "@/lib/people";
import { PERSON_HEADER, personIdOf } from "@/lib/sign-in";
import { adminAll } from "@/lib/sight";
import { sightFrom } from "@/lib/sight-header";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; connectionId: string }> };

function failed(err: unknown) {
  if (err instanceof ConnectionRefused) return NextResponse.json({ error: err.message }, { status: 409 });
  return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
}

/** What the record keeps of a connection, before and after a write: never its credential (AFK-9808's term 6). */
function recorded(row: ClientConnectionRow) {
  return { tool: row.tool, reach: row.reach, name: row.name, identity: identityLine(row.identity), lapsesAt: row.lapsesAt, hostKey: hostKeyRecord(row) };
}

/**
 * Change a client's connection (AFK-9810): `{ read }` sets or stops what
 * every session of the client reads through it (AFK-9816); `{ name }` renames it; otherwise
 * its credential, its lapse date, or nothing, which is *Check*, the
 * credential afk holds asked again. Checked again whatever changed, and a
 * refused credential leaves the connection as it was. A connection that
 * isn't this client's is refused without naming whose it is (AFK-9808).
 * A deploy key's answer carries the keys its host shows now, against the
 * one pinned (AFK-9811), for its Admin to compare and confirm.
 */
export async function PATCH(req: Request, { params }: Params) {
  const { id, connectionId } = await params;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const before = await getConnection(connectionId);
  if (!before || before.clientId !== id) return NextResponse.json({ error: "no such connection" }, { status: 404 });
  // *Read by every session…* (AFK-9816): what every session of the client reads through it, or nothing with null.
  if ("read" in body) {
    const read = body.read && typeof body.read === "object" ? (body.read as Record<string, unknown>) : null;
    let set;
    try {
      set = read === null ? { use: null, replaced: await stopReadUse(id, connectionId) } : await setReadUse(id, connectionId, read);
    } catch (err) {
      return failed(err);
    }
    await noteSettingWrite(req, `client:${id}`, set.use ? "client.connection.read" : "client.connection.read.stop", {
      connection: connectionId,
      before: set.replaced ? { scope: set.replaced.scope } : null,
      after: set.use ? { scope: set.use.scope } : null,
    });
    return NextResponse.json({ connection: connectionId, connections: await clientConnectionViews(id) });
  }
  let after: ClientConnectionRow & { hostKeys?: HostKey[] };
  let what: string;
  try {
    if (typeof body.name === "string") {
      after = await renameClientConnection(id, connectionId, body.name);
      what = "client.connection.change";
    } else {
      const credential = readPastedKey(body.credential);
      after = await changeClientConnection(
        id,
        connectionId,
        {
          credential: Object.keys(credential).length > 0 ? credential : null,
          lapsesAt: typeof body.lapsesAt === "string" ? body.lapsesAt || null : body.lapsesAt === null ? null : undefined,
        },
        { personId: personIdOf(req.headers.get(PERSON_HEADER)), fixtures: adminAll(sightFrom(req)) },
      );
      what = "client.connection.change";
    }
  } catch (err) {
    return failed(err);
  }
  await noteSettingWrite(req, `client:${id}`, what, {
    connection: connectionId,
    before: recorded(before),
    after: recorded(after),
    keyReplaced: typeof body.credential === "string" && body.credential.trim() !== "",
  });
  return NextResponse.json({ connection: after.id, connections: await clientConnectionViews(id), ...(after.hostKeys ? { hostKey: hostKeyCheck(after, after.hostKeys) } : {}) });
}

/** *Disconnect…*: only while nothing uses it, else refused with what uses it. The connection, its key and its expiry entries go. */
export async function DELETE(req: Request, { params }: Params) {
  const { id, connectionId } = await params;
  const before = await getConnection(connectionId);
  if (!before || before.clientId !== id) return NextResponse.json({ error: "no such connection" }, { status: 404 });
  try {
    if (!(await disconnectClient(id, connectionId))) return NextResponse.json({ error: "no such connection" }, { status: 404 });
  } catch (err) {
    return failed(err);
  }
  await noteSettingWrite(req, `client:${id}`, "client.connection.disconnect", { connection: connectionId, before: recorded(before) });
  return NextResponse.json({ connections: await clientConnectionViews(id) });
}
