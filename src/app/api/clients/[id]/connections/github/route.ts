import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { githubInstalls } from "@/lib/connections/check";
import { startFromRequest } from "@/lib/connections/github-install";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** Whether New product's GitHub rows connect by installing afk's reader App (AFK-2650), or, with no App on a tier, with the stand-in's key. */
export async function GET(_req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await getClient(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ githubInstall: githubInstalls() });
}

/**
 * One press of *Install afk's reader App* on a row of New product's *Where
 * it lives* (AFK-2650): a pending binding for this person, this client and
 * the place's owner, and the GitHub pages that carry its state.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await getClient(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  return startFromRequest(req, id);
}
