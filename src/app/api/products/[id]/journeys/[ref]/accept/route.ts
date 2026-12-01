import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { acceptAsPerson } from "@/lib/journey-answer";
import { notAPersonRefusal } from "@/lib/person-only";
import { personFrom } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; ref: string }> };

/**
 * Accept on a changed journey (AFK-1862): POST `{ recording }`, the recording
 * the person watched, recorded with its commit as the version they saw. A
 * person's press alone: refused to a session's token, a driver and a machine.
 * 409 where a newer recording has arrived, or this one is already accepted.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Accepting a journey");
  if (refused) return refused;
  const { id, ref } = await params;
  const body = await req.json().catch(() => ({}));
  const recording = typeof body.recording === "string" ? body.recording : "";
  if (!recording) return NextResponse.json({ error: "name the recording you watched" }, { status: 400 });
  const result = await acceptAsPerson(id, ref, recording, { by: await actorFrom(req), as: personFrom(req) ?? "person" });
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true, ref: result.ref });
}
