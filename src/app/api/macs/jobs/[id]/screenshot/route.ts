import { macJobsOfSession } from "@/lib/store/bound/macs";
import { heldOverHttp } from "@/lib/mac-service/held-acts";
import { refused, sessionOfRequest } from "@/lib/mac-service/http";
import { simScreenshot } from "@/lib/mac-service/sim-ops";
import { tillLeaseOf, tillStill } from "@/lib/mac-service/tills";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * One of the session's leased tills' screen now, as a PNG (AFK-645), or a
 * leased simulator's, by lease or udid (AFK-996): taken through its Mac, for a script.
 */
export async function GET(req: Request, { params }: Params) {
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "send the session's runner token as the bearer");
  const { id } = await params;
  // Held as an act (AFK-8135): a waiter on one that outlives the hold reads the PNG as base64.
  return heldOverHttp(
    req,
    sessionId,
    `the screenshot of ${id}`,
    async () => {
      const isTill = (await macJobsOfSession(sessionId)).some((j) => j.id === id && j.kind === "till");
      return isTill ? await tillStill(await tillLeaseOf(sessionId, id)) : await simScreenshot(sessionId, id);
    },
    {
      answer: (still) => new Response(new Uint8Array(still.png), { headers: { "content-type": "image/png", "cache-control": "no-store", "x-afk-taken": still.taken } }),
      report: (still) => ({ png: still.png.toString("base64"), taken: still.taken }),
    },
  );
}
