import { NextResponse } from "next/server";
import { jsonOrRefusal, RUNNER_EVENTS_MAX } from "./capped-body";
import { liveSessions } from "./live-sessions";
import type { EventsBatch, EventsReply } from "./runner-protocol";
import { runnerRoute } from "./runner-routes";
import { researchRoute } from "./research/routes";
import { threadPart } from "./thread-part";
import { noteRunnerPost } from "./thread-share";

/**
 * A batch of a runner's outbox (AFK-659). Answered once the session has taken
 * all of it, with the highest sequence number applied, so a batch sent again
 * after a gap is applied once, and whether a browser has the session on
 * screen, so the runner knows how long to gather what only streams
 * (AFK-13190). Both the route and the board's server before Next
 * (`runner-events-before-next.ts`) answer through this.
 */
export async function answerEvents(req: Request, id: string): Promise<Response> {
  // A research pod's (AFK-1007), which speaks its own shape here.
  const research = await researchRoute(req, id, "events");
  if (research) return research;
  noteRunnerPost();
  const read = await threadPart("body", () => jsonOrRefusal(req, RUNNER_EVENTS_MAX));
  if (read instanceof NextResponse) return read;
  const batch = read.json as EventsBatch | null;
  if (!batch || !Array.isArray(batch.events)) return NextResponse.json({ error: "expected events" }, { status: 400 });
  // Each part of the post timed apart while the thread's shares are read (AFK-13770).
  return await threadPart("runner", () =>
    runnerRoute(req, id, async (link) => {
      const acked = await threadPart("deliver", () => link.deliver(batch.events));
      const reply: EventsReply = { acked, watched: liveSessions.get(id)?.watched ?? false };
      return NextResponse.json(reply);
    }),
  );
}
