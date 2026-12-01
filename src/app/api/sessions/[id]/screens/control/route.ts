import { NextResponse } from "next/server";
import { liveSessions } from "@/lib/live-sessions";
import { livePresence } from "@/lib/live-presence";
import { actorFrom } from "@/lib/actor";
import { controlRefusal, syncWithhold, withholdForControl } from "@/lib/click-op-driver";

type Params = { params: Promise<{ id: string }> };

/**
 * Take control of a session's browser, or hand it back (AFK-613):
 * `{ "control": true }` holds the session's browser calls, and
 * `{ "control": false }` is Hand back, the only thing that lets them go
 * (Decided 9).
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as { control?: unknown } | null;
  if (typeof body?.control !== "boolean") {
    return NextResponse.json({ error: "say control: true or false" }, { status: 400 });
  }
  const live = liveSessions.get(id);
  if (!live) return NextResponse.json({ error: "session not live" }, { status: 410 });
  const person = await actorFrom(req);
  // A click op's sign-in is its approver's alone (AFK-10220, the Security standard's *Click ops › Sign-in*).
  if (body.control) {
    const refused = await controlRefusal(id, person);
    if (refused) return NextResponse.json({ error: refused }, { status: 403 });
    // A driver's browser answers are held back before the person has its screen, a call in flight included (AFK-10221).
    if (!(await withholdForControl(id))) {
      return NextResponse.json({ error: "afk couldn't hold back this browser's answers to its session, so it can't give you control yet" }, { status: 503 });
    }
  }
  await livePresence.userJoined(id, person?.id ?? null);
  const ok = body.control ? await live.takeScreenControl() : await live.handScreenBack();
  // Taken or not, the mark follows the run: off again once nobody holds it and no sign-in is pending.
  if (!ok || !body.control) await syncWithhold(id);
  if (!ok && body.control) {
    return NextResponse.json({ error: "this session has no screen to take" }, { status: 409 });
  }
  return NextResponse.json({ ok: true });
}
