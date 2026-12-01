import { NextResponse } from "next/server";
import { releaseUnclaimed } from "@/lib/cells/coordinator";
import { personOnly, refused } from "@/lib/cells/http";
import { refusal } from "@/lib/access";
import { onHub } from "@/lib/hub";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

/**
 * Drain a client a cell holds unclaimed (AFK-3154): `{ clientId }`. The
 * cell's agent removes that client's namespaces, and their volumes, at its
 * next poll. It is a person's act alone: never a session's or any machine's
 * token, only an Admin at the client's scope or All clients, and only on a
 * hub, so a Mac's board, where loopback is its user, releases nothing.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const no = personOnly(req);
  if (no) return no;
  if (!onHub()) return refused(409, "a cell's clients are released only on a hub");
  const { id } = await params;
  const body = (await req.json().catch(() => ({}))) as { clientId?: unknown };
  if (typeof body.clientId !== "string" || !body.clientId) return refused(400, "send clientId");
  const denied = refusal(req, "admin", { kind: "client", id: body.clientId }, "this client");
  if (denied) return denied;
  const done = await releaseUnclaimed(id, body.clientId);
  if (done === "no-cell") return refused(404, "no such cell");
  if (done === "serves") return refused(409, "this cell serves that client: move it on the client's Settings");
  // Who drained it (AFK-1036).
  await noteSettingWrite(req, "all", "cell.release", { id, clientId: body.clientId });
  return NextResponse.json({ ok: true });
}
