import { heldOverHttp } from "@/lib/mac-service/held-acts";
import { refused, sessionOfRequest } from "@/lib/mac-service/http";
import { startRecording } from "@/lib/mac-service/recordings";
import { sessionJob } from "@/lib/mac-service/session-jobs";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Start recording one of the session's leases on its own Mac (AFK-695), as
 * `simrec.mjs` does for a rehearsal. Answers once the recording has started,
 * which is the clip's t = 0, with the recording to stop:
 * `POST /api/macs/jobs/<lease>/recordings/<recording>/stop`. Held as an act
 * past `HTTP_HOLD_MS` (AFK-8135, `held-acts.ts`).
 */
export async function POST(req: Request, { params }: Params) {
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "send the session's runner token as the bearer");
  const { id } = await params;
  return heldOverHttp(req, sessionId, `the recording of ${id}`, async () => startRecording(await sessionJob(sessionId, id)));
}
