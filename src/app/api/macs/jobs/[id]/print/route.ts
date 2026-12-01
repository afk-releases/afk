import { NextResponse } from "next/server";
import { heldOverHttp } from "@/lib/mac-service/held-acts";
import { body, refused, sessionOfRequest } from "@/lib/mac-service/http";
import { PRINT_MAX_BYTES, printOn } from "@/lib/mac-service/printers";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Print on one of the session's leased printers (AFK-644), as `print_on`
 * does, for a script: `text`, or the bytes as `base64`, with `raw: true` to
 * send them to the printer's socket rather than through CUPS. Held as an act
 * past `HTTP_HOLD_MS` (AFK-8135, `held-acts.ts`).
 */
export async function POST(req: Request, { params }: Params) {
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "send the session's runner token as the bearer");
  const { id } = await params;
  const b = await body(req);
  if (b instanceof NextResponse) return b;
  const data = typeof b.base64 === "string" ? Buffer.from(b.base64, "base64") : undefined;
  if (data && data.length > PRINT_MAX_BYTES) return refused(413, `a print carries at most ${PRINT_MAX_BYTES} bytes`);
  const r = {
    lease: id,
    text: typeof b.text === "string" ? b.text : undefined,
    data,
    raw: b.raw === true,
    title: typeof b.title === "string" ? b.title : undefined,
    copies: typeof b.copies === "number" ? b.copies : undefined,
  };
  return heldOverHttp(req, sessionId, `the print on ${id}`, () => printOn(sessionId, r));
}
