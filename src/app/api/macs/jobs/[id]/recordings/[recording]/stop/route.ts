import { refused, sessionOfRequest } from "@/lib/mac-service/http";
import { StopAgain, stopRecording } from "@/lib/mac-service/recordings";
import { HTTP_HOLD_MS } from "@/lib/mac-service/session-jobs";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; recording: string }> };

/**
 * Stop a lease's recording (AFK-695) and answer with the clip, an .mp4,
 * streamed as the lease's Mac sends it. A send that breaks off errors the
 * stream, so a clip never reads short as whole. `x-afk-turns` carries the
 * screen's turns while it recorded (AFK-677), JSON, for simrec to hand on.
 * `x-afk-refetched: 1` says afk had lost the recording, restarting, and
 * fetched it from the lease's Mac again (AFK-928).
 *
 * Before the clip's first byte it waits `HTTP_HOLD_MS` from the request's
 * arrival at most (AFK-8181), under every hop's cut: past it, while the Mac
 * keeps the take, it answers 503 with `retry-after`, and simrec sends the
 * stop again. Once the clip begins, the hub's door holds it 10 minutes.
 */
export async function POST(req: Request, { params }: Params) {
  const by = Date.now() + HTTP_HOLD_MS;
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "send the session's runner token as the bearer");
  const { id, recording } = await params;
  try {
    const { turns, clip, refetched } = await stopRecording(sessionId, id, recording, by);
    // The screen's turns (AFK-677) arrive before the clip's first byte, so they can go in a header.
    const header = JSON.stringify(turns);
    return new Response(clip, { headers: { "content-type": "video/mp4", "x-afk-turns": header, ...(refetched ? { "x-afk-refetched": "1" } : {}) } });
  } catch (e) {
    if (e instanceof StopAgain) {
      const again = refused(503, e.message);
      again.headers.set("retry-after", "3");
      return again;
    }
    return refused(409, (e as Error).message);
  }
}
