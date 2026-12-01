import { NextResponse } from "next/server";
import { body, refused, sessionOfRequest } from "@/lib/mac-service/http";
import { installBuild } from "@/lib/mac-service/session-jobs";
import { heldOverHttp } from "@/lib/mac-service/held-acts";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Install a finished build's app on one of the session's leases (AFK-695),
 * as `install_app` does, for a script: `{"build": <job>}` onto the lease in
 * the path, whichever Mac built it. Answers once it is installed, with its
 * bundle id, held as an act past `HTTP_HOLD_MS` (AFK-8135, `held-acts.ts`).
 */
export async function POST(req: Request, { params }: Params) {
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "send the session's runner token as the bearer");
  const { id } = await params;
  const b = await body(req);
  if (b instanceof NextResponse) return b;
  if (typeof b.build !== "string" || !b.build) return refused(400, "name the build to install: {\"build\": <job>}");
  const build = b.build;
  return heldOverHttp(req, sessionId, `the install of ${build} on ${id}`, () => installBuild(sessionId, build, id));
}
