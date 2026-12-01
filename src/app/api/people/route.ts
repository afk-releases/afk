import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { peopleAt } from "@/lib/people-view";
import { parseScopeKey } from "@/lib/roles";

export const dynamic = "force-dynamic";

/**
 * The People and Approvers cards at a scope (AFK-1037): `?scope=all`,
 * `client:<id>` or `product:<id>`. Who holds what there and where it came
 * from, and whether the reader may change it.
 */
export async function GET(req: Request) {
  const scope = parseScopeKey(new URL(req.url).searchParams.get("scope") ?? "all");
  if (!scope) return NextResponse.json({ error: "name a scope: all, client:<id> or product:<id>" }, { status: 400 });
  const reader = await actorFrom(req);
  return NextResponse.json(await peopleAt(scope, reader?.id ?? null));
}
