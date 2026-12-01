import { NextResponse } from "next/server";
import { getByEyeCheck } from "@/lib/store/bound/by-eye";
import { byEyeItemOf } from "@/lib/by-eye";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A by-eye check's pane (AFK-1953), read as it opens: the check, when its
 * environment last received something, and what earlier answers on its
 * item found. The Inbox's own read carries only what the row draws.
 */
export async function GET(_req: Request, { params }: Params) {
  const { id } = await params;
  const check = await getByEyeCheck(id);
  if (!check) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(await byEyeItemOf(check));
}
