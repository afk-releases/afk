import { NextResponse } from "next/server";
import { getPendingGuest, removePendingGuest } from "@/lib/store/bound/roles";
import { adminOf } from "@/lib/people-view";
import { recordEntry } from "@/lib/guests";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Take back a Guest seat an Admin named before its first sign-in (AFK-14304):
 * the entry goes, so a sign-in with its address grants nothing. Only an
 * Admin of its client, recorded on Audit.
 */
export async function DELETE(req: Request, { params }: Params) {
  const { id } = await params;
  const entry = await getPendingGuest(id);
  if (!entry) return NextResponse.json({ error: "not found" }, { status: 404 });
  const admin = await adminOf(req, { kind: "client", id: entry.clientId });
  if (!admin.ok) return NextResponse.json({ error: admin.error }, { status: admin.status });
  const removed = await removePendingGuest(id);
  if (!removed) return NextResponse.json({ error: "not found" }, { status: 404 });
  await recordEntry(admin.actor, removed, "removed");
  return NextResponse.json({ removed: removed.id });
}
