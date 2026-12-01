import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { checkClientConnection, checkView } from "@/lib/connections/check";
import { checkClientUse, readReachInput, readUseInput } from "@/lib/connections/connect";
import { ConnectionRefused } from "@/lib/connections/types";
import { VercelTeamsToChoose } from "@/lib/connections/vercel";
import { OpenBaoError } from "@/lib/openbao";
import { PERSON_HEADER, personIdOf } from "@/lib/sign-in";
import { adminAll } from "@/lib/sight";
import { sightFrom } from "@/lib/sight-header";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A check that stores nothing (AFK-9810). With `connectionId`, one row of
 * New product's *Where it lives*: the place a product would use, inside the
 * connection's reach and outside the fence, read with its credential.
 * Otherwise *+ Connection*'s Check: whose the credential is at the reach,
 * and for a classic GitHub token, the line holding it to its owner; for a
 * Vercel token reaching several teams, which teams, so the dialog asks.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await getClient(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  const fixtures = adminAll(sightFrom(req));
  try {
    if (typeof (body as { connectionId?: unknown }).connectionId === "string") {
      const { connectionId, use } = readUseInput(body);
      const found = await checkClientUse(id, connectionId, use, fixtures);
      return NextResponse.json({ place: found.place, public: found.public, line: found.line });
    }
    // A GitHub connection's pending binding is only read here: Connect takes it (AFK-2650).
    const connecting = { clientId: id, personId: personIdOf(req.headers.get(PERSON_HEADER)), consume: false, fixtures };
    const input = readReachInput(body);
    return NextResponse.json(checkView(await checkClientConnection(input, connecting), input.tool));
  } catch (err) {
    // A Vercel token reaching several teams: the dialog asks which (AFK-9817).
    if (err instanceof VercelTeamsToChoose) return NextResponse.json({ error: err.message, teams: err.teams }, { status: 409 });
    if (err instanceof ConnectionRefused) return NextResponse.json({ error: err.message }, { status: 409 });
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
}
