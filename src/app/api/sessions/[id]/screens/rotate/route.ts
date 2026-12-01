import { NextResponse } from "next/server";
import { rotateSimulator } from "@/lib/simulators";

type Params = { params: Promise<{ id: string }> };

/**
 * Rotate a session's simulator a quarter turn (AFK-611): the picture, for
 * every viewer, never the device, which no tool can turn headless and a
 * watcher should not. Watching is enough; it changes nothing the session sees.
 * `{ screen }` names which of its simulators (AFK-646); without it, the newest.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as { screen?: unknown } | null;
  const screen = typeof body?.screen === "string" ? body.screen : undefined;
  if (!rotateSimulator(id, screen)) return NextResponse.json({ error: "this session has no simulator" }, { status: 409 });
  return NextResponse.json({ ok: true });
}
