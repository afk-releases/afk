import { NextResponse } from "next/server";
import { onHub } from "@/lib/hub";
import { closeTerminal } from "@/lib/shell-pods/shells";
import { shellImage } from "@/lib/shell-pods/pods";
import { closeSessionShell, isSessionShell } from "@/lib/session-shells";
import { personFrom, personIdOf } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Close a shell: the tab's ✕. The scrollback goes with it: nothing about a
 * shell outlives the tab it was closed from. It is one of the person's own,
 * in their shell pod (AFK-1124), or one opened in a cell session's pod
 * (AFK-964). Off a hub there are no shells (AFK-2282), and on a hub with no
 * image for terminals none of the person's own, so an id that isn't a
 * session's shell is not found without asking the cluster (AFK-8592).
 */
export async function DELETE(req: Request, { params }: Params) {
  const arrived = Date.now();
  const { id } = await params;
  if (!onHub()) return NextResponse.json({ error: "a terminal needs a hub" }, { status: 409 });
  const personId = personIdOf(personFrom(req));
  if (!personId) return NextResponse.json({ error: "a hub's terminal is a person's own" }, { status: 403 });
  let closed: boolean;
  try {
    // A close in the person's pod answers inside the door's cut, or refuses in words (AFK-5442).
    closed = isSessionShell(personId, id)
      ? await closeSessionShell(personId, id)
      : shellImage()
        ? await closeTerminal(personId, id, arrived)
        : false;
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 503 });
  }
  if (!closed) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ closed: true });
}
