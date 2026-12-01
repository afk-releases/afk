import { NextResponse } from "next/server";
import { takeUnownedTodo } from "@/lib/owners";
import { PasteRefused, pasteKey } from "@/lib/ask-paste";
import { actorFrom } from "@/lib/actor";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Save the key an ask's paste step takes (AFK-684): `{ value }`, written to
 * the Credentials card the step names and never sent back. The answer says
 * whether the ask closed, or what its check found where it did not.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  try {
    // The first Admin to act on an unowned ask owns it (AFK-1040).
    await takeUnownedTodo(id, await actorFrom(req));
    const result = await pasteKey(id, body.value, { person: await actorFrom(req) });
    if (!result.closed) {
      return NextResponse.json({ saved: true, closed: false, ask: { outcome: result.outcome, message: result.message } });
    }
    return NextResponse.json({ saved: true, closed: true, todo: result.todo });
  } catch (err) {
    if (err instanceof PasteRefused) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
