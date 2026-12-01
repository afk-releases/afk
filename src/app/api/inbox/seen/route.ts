import { NextResponse } from "next/server";
import { personFrom, personIdOf } from "@/lib/sign-in";
import { markSeen } from "@/lib/inbox-push";

export const dynamic = "force-dynamic";

/**
 * The Inbox items a browser has on screen (AFK-686): opened, or listed on an
 * Inbox page that is visible. None of them pushes from now on. It records
 * only the sight, and reads no Inbox (AFK-2806).
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { keys?: unknown } | null;
  const keys = Array.isArray(body?.keys) ? body.keys.filter((k): k is string => typeof k === "string").slice(0, 500) : null;
  if (!keys) return NextResponse.json({ error: "keys must be a list of Inbox item keys" }, { status: 400 });
  // Seen by this person (AFK-1040).
  await markSeen(keys, new Date(), personIdOf(personFrom(req)));
  return NextResponse.json({ ok: true });
}
