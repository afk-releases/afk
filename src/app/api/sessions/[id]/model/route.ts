import { NextResponse } from "next/server";
import { isEffortLevel } from "@/lib/domain/effort";
import { isLiveStatus } from "@/lib/domain/sessions";
import { isNotRunningYet } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { readRoute } from "@/lib/read-memo";

type Params = { params: Promise<{ id: string }> };

export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  // An ended session can still be in the live map for a moment, and its
  // process (its runner) is gone: asking it answered a refused connection
  // as a 500 (AFK-654).
  const live = liveSessions.get(id);
  if (!live || !isLiveStatus(live.status)) {
    return NextResponse.json(
      { error: "session is not live (server restarted?)" },
      { status: 410 },
    );
  }
  // `current` is what the platform spawned this CLI with (or last switched
  // it to) — the only answer available before the first turn, since the
  // CLI's own `init` waits for one. It lets the picker name its model, and
  // tick the right row, on a session nobody has spoken to yet.
  //
  // `effort` is that answer for the other dial, and it is the *only* one:
  // `init` never reports an effort, so nothing later corrects this (AFK-116).
  const models = await live.supportedModels();
  return NextResponse.json({ models, current: live.model, effort: live.effort });
});

/**
 * Move one of the picker's two dials on a live conversation. Presence says
 * which — exactly one of `model` and `effort`, matching the settings
 * endpoint. `effort: null` hands the decision back to the CLI.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  // An ended session can still be in the live map for a moment, and its
  // process (its runner) is gone: asking it answered a refused connection
  // as a 500 (AFK-654).
  const live = liveSessions.get(id);
  if (!live || !isLiveStatus(live.status)) {
    return NextResponse.json(
      { error: "session is not live (server restarted?)" },
      { status: 410 },
    );
  }
  const body = await req.json();

  if ("effort" in body) {
    if (body.effort !== null && !isEffortLevel(body.effort)) {
      return NextResponse.json(
        { error: "effort must be an effort level or null" },
        { status: 400 },
      );
    }
    return picked(() => live.setEffort(body.effort));
  }

  if (!body.model || typeof body.model !== "string") {
    return NextResponse.json({ error: "model required" }, { status: 400 });
  }
  return picked(() => live.setModel(body.model));
}

/**
 * A pick in the seconds a session reads `starting` has no runner to reach
 * yet: refused 409 in words the picker shows, rather than thrown as a 500
 * (AFK-10827).
 */
async function picked(pick: () => Promise<void>) {
  try {
    await pick();
  } catch (e) {
    if (isNotRunningYet(e)) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }
  return NextResponse.json({ ok: true });
}
