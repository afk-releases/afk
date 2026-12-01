import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { getSiem, postSiem } from "@/lib/siem-route";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** A client's SIEM export sink (AFK-1061): see `siem-route.ts`. */
export async function GET(req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await getClient(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  return getSiem(req, { kind: "client", id });
}

export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await getClient(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  return postSiem(req, { kind: "client", id });
}
