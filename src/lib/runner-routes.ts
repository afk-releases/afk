import { NextResponse } from "next/server";
import { authorise, liveLink, linkFor, type RunnerLink } from "./runner-link";
import { PROTOCOL_HEADER, RUNNER_PROTOCOL, type RunnerHello } from "./runner-protocol";
import { sessionsUnwired } from "./session-factories";

/**
 * The gate every `/api/runner/<id>/…` route goes through (AFK-659): the
 * session's own token, a protocol this server speaks, and the link — adopted
 * into a live session where this server has none, from the runner's hello. A 401 is final, and sends
 * the runner away: its session was revived under another, or is over.
 *
 * A server whose session factories aren't wired (AFK-5772), a standby the
 * door reached, answers 409 before it reads or adopts anything, and the
 * runner says hello again, which reaches the leader once the door does.
 * The adopter, which turns a runner nobody here knows into a live session
 * again, is `session-manager.ts`'s, set on globalThis when `session-wire.ts`
 * loads it at boot, before it wires the factories this gate waits on
 * (AFK-8853).
 */
export async function runnerRoute(
  req: Request,
  sessionId: string,
  handle: (link: RunnerLink) => Promise<Response>,
  hello?: RunnerHello,
): Promise<Response> {
  const protocol = Number(req.headers.get(PROTOCOL_HEADER));
  if (protocol !== RUNNER_PROTOCOL) {
    return NextResponse.json({ error: `this server speaks runner protocol ${RUNNER_PROTOCOL}` }, { status: 400 });
  }
  const unwired = sessionsUnwired();
  if (unwired) return NextResponse.json({ error: `${unwired}, so say hello again` }, { status: 409 });
  const token = await authorise(req, sessionId);
  if (!token) return NextResponse.json({ error: "not this session's runner" }, { status: 401 });
  // Adopted only from a hello (AFK-658), which is the one request that says
  // whether a turn is under way. A restarted server that adopted from the
  // outbox or a call instead took a Do mid-Bash-call for idle. A 409 is a
  // server not ready yet, which the runner waits out, and the 409 makes its
  // next look, at most two seconds off, say hello (AFK-11118).
  if (!hello && !liveLink(sessionId)) {
    return NextResponse.json({ error: "say hello first: a runner is adopted from its hello" }, { status: 409 });
  }
  const link = await linkFor(sessionId, token, hello);
  if (!link) return NextResponse.json({ error: "this session cannot be adopted" }, { status: 401 });
  return handle(link);
}
