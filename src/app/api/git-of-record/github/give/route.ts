import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { giveInstallation } from "@/lib/connections/app-claims";
import { identityLine } from "@/lib/connections/check";
import { ConnectionRefused } from "@/lib/connections/types";
import { OpenBaoError } from "@/lib/openbao";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

/**
 * *Give to a client…* on an installation of afk's GitHub App no client
 * holds, under All clients › Apps and integrations (AFK-9812):
 * `{ installationId, clientId }`, an Admin at All clients' act alone
 * (AFK-9808's term 2). The client's connection is written with no uses, so
 * nothing lands through it until its Admin presses *Land through it*.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { installationId?: unknown; clientId?: unknown };
  const installationId = Number(body.installationId);
  const clientId = typeof body.clientId === "string" ? body.clientId : "";
  if (!Number.isInteger(installationId) || installationId <= 0) return NextResponse.json({ error: "Name the installation." }, { status: 400 });
  if (!clientId || !(await getClient(clientId))) return NextResponse.json({ error: "Choose a client." }, { status: 400 });
  let given;
  try {
    given = await giveInstallation(installationId, clientId);
  } catch (err) {
    if (err instanceof ConnectionRefused) return NextResponse.json({ error: err.message }, { status: 409 });
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
  // Who gave which installation to whom (AFK-9808's term 6).
  await noteSettingWrite(req, `client:${clientId}`, "client.connection.give", {
    connection: given.id,
    after: { tool: given.tool, reach: given.reach, identity: identityLine(given.identity), installationId },
  });
  return NextResponse.json({ connection: given.id });
}
