import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { startVercelConnect } from "@/lib/connections/vercel-binding";
import { ConnectionRefused } from "@/lib/connections/types";
import { OpenBaoError } from "@/lib/openbao";
import { PERSON_HEADER, personIdOf } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * One press of *+ Connection › Vercel › afk's Vercel integration* on a
 * client's Connections (AFK-6275, AFK-9817): a state for this person and this client, for one use within
 * the hour, and the install page that carries it.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await getClient(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  try {
    return NextResponse.json(await startVercelConnect({ clientId: id, personId: personIdOf(req.headers.get(PERSON_HEADER)) }));
  } catch (err) {
    if (err instanceof ConnectionRefused) return NextResponse.json({ error: err.message }, { status: 409 });
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
}
