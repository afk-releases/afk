import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { clientConnectionViews, connectClient, readReachInput } from "@/lib/connections/connect";
import { identityLine } from "@/lib/connections/check";
import { githubInstalls } from "@/lib/connections/check";
import { startHostMove } from "@/lib/connections/host-move";
import { startAppMove } from "@/lib/connections/app-move";
import { landablesByConnection } from "@/lib/connections/app-claims";
import { checksInstalls, heldInstallations, readAppReady } from "@/lib/git-of-record";
import { hostKeyRecord } from "@/lib/connections/deploy-key";
import { ConnectionRefused } from "@/lib/connections/types";
import { OpenBaoError } from "@/lib/openbao";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";
import { PERSON_HEADER, personIdOf } from "@/lib/sign-in";
import { adminAll } from "@/lib/sight";
import { sightFrom } from "@/lib/sight-header";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A client's connections (AFK-9810), for its Settings › Connections: each
 * with how afk signs in, whose credential it is, when it lapses, and what
 * its products use it for. Never a credential, nor where one is kept.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  if (!(await getClient(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  // Another host's entries show as the client's connections once moved (AFK-9811). The look never waits on the move: it starts it off the request, and reads what is stored.
  startHostMove();
  // So do the installations of afk's GitHub App (AFK-9812), moved the same way.
  startAppMove();
  return NextResponse.json({ connections: await withLandables(id, await clientConnectionViews(id)), githubInstall: githubInstalls(), githubApp: await appMode() });
}, { memo: true });

/**
 * How a client's Admin adds afk's GitHub App (AFK-9812): `checked`, through
 * GitHub's checked flow; `give`, where the App can't run it and an Admin at
 * All clients gives each installation; null where afk has no App.
 */
async function appMode(): Promise<"checked" | "give" | null> {
  const app = await readAppReady().catch(() => null);
  return app ? (checksInstalls(app) ? "checked" : "give") : null;
}

/** Each installation of afk's GitHub App with the repos *Land through it* lists under it, from the reading the server holds: the look never waits on GitHub. */
async function withLandables(clientId: string, views: Awaited<ReturnType<typeof clientConnectionViews>>) {
  if (!views.some((v) => v.tool === "github-app")) return views;
  const landables = await landablesByConnection(clientId, await heldInstallations());
  return views.map((v) => (v.tool === "github-app" ? { ...v, landable: landables.get(v.id) ?? [] } : v));
}

/**
 * *+ Connection*: checked again here, whatever the dialog's Check showed,
 * then the credential written where only afk's server reads it. The scope
 * is the client in the path, never the body (AFK-9808).
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await getClient(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  let made;
  try {
    // Plain HTTP to this machine, for a fixture, is an Admin at All clients' to name (AFK-9786, AFK-9808).
    made = await connectClient(id, readReachInput(await req.json().catch(() => ({}))), { personId: personIdOf(req.headers.get(PERSON_HEADER)), fixtures: adminAll(sightFrom(req)) });
  } catch (err) {
    if (err instanceof ConnectionRefused) return NextResponse.json({ error: err.message }, { status: 409 });
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
  // Who connected what (AFK-1036, AFK-9808): the tool, where it reaches and whose the credential is, never the credential.
  await noteSettingWrite(req, `client:${id}`, "client.connection.connect", {
    connection: made.id,
    after: { tool: made.tool, reach: made.reach, identity: identityLine(made.identity), lapsesAt: made.lapsesAt, hostKey: hostKeyRecord(made) },
    // The connection to the same installation it was written into, and the repos the union added (AFK-11556).
    ...(made.folded ? { folded: made.folded } : {}),
  });
  return NextResponse.json({ connection: made.id, connections: await withLandables(id, await clientConnectionViews(id)) }, { status: 201 });
}
