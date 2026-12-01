import { NextResponse } from "next/server";
import { mintTicket } from "@/lib/pty-server";
import { listeningPort } from "@/lib/pty-state";
import { hasOwnSight, sightFrom } from "@/lib/access";
import { personFrom } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

/**
 * How long a ticket waits for the listener (AFK-8254): a new hub leader's
 * door reaches it about a second before its boot binds the side port.
 */
const LISTEN_WAIT_MS = 10_000;

/**
 * One ticket for one websocket connection, and the port to spend it on.
 *
 * This is half of what stops any page open in a browser on this Mac from
 * reaching the loopback websocket and getting a shell — websockets are not
 * subject to CORS, so the side port cannot defend itself with headers. A
 * foreign page can send this POST, but the same-origin policy stops it
 * *reading* the reply, so it never holds a ticket. **This route must
 * therefore never grow CORS headers**, and there is no OPTIONS handler here
 * for exactly that reason.
 *
 * The other half is on the upgrade: `pty-server.ts` requires its `Origin` to
 * equal the one recorded here.
 *
 * `Origin` is what browsers put on a cross-origin-capable request, and a
 * same-origin POST from `fetch` carries it too. A request with none at all is
 * not a browser and is refused rather than guessed at.
 */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (!origin) {
    return NextResponse.json({ error: "no Origin on the request" }, { status: 403 });
  }
  if ((await listeningPort(LISTEN_WAIT_MS)) === null) {
    return NextResponse.json(
      { error: "the terminal's websocket server is not listening — check the server log" },
      { status: 503 },
    );
  }
  // The ticket carries who minted it (AFK-1039): the upgrade opens a shell
  // only for an Admin at All clients, and a session's screen only for a reader of it.
  // On a hub it names the person too (AFK-1124): the upgrade must come from
  // them, and their shells are their own pod's.
  const { ticket, port } = mintTicket(origin, hasOwnSight(req) ? sightFrom(req) : undefined, personFrom(req));
  return NextResponse.json({ ticket, port });
}
