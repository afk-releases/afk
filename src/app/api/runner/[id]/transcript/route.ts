import { NextResponse } from "next/server";
import { readCappedBytes } from "@/lib/capped-body";
import { KEPT_CLI_SESSION, readTranscript, saveTranscript, TRANSCRIPT_MAX_BYTES } from "@/lib/cells/transcripts";
import { redactJsonl } from "@/lib/redaction";
import { currentRules } from "@/lib/redaction-rules";
import { runnerRoute } from "@/lib/runner-routes";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A pod session's CLI transcript, kept on the hub (AFK-639): put by its
 * runner at each end, and got by the next runner where its pod's disk has
 * none, which is a revive in another cell. The body is the transcript's
 * JSONL, which the runner has already redacted with its own rules. It is
 * redacted again with the server's as it is kept, and again with the rules
 * as they are now each time it is got (AFK-1064), as history is. A Kiro
 * session's store is kept the same way, under Kiro's `sess_` id, one line a
 * file (AFK-6741, `kiro-store.ts`).
 */
export async function PUT(req: Request, { params }: Params) {
  const { id } = await params;
  const cli = new URL(req.url).searchParams.get("cli") ?? "";
  if (!KEPT_CLI_SESSION.test(cli)) return NextResponse.json({ error: "name the CLI session as ?cli=" }, { status: 400 });
  return await runnerRoute(req, id, async () => {
    const read = await readCappedBytes(req, TRANSCRIPT_MAX_BYTES);
    if ("tooLarge" in read) return NextResponse.json({ error: `a transcript here is at most ${TRANSCRIPT_MAX_BYTES} bytes`, most: TRANSCRIPT_MAX_BYTES }, { status: 413 });
    const body = Buffer.from(read.bytes);
    await saveTranscript(id, cli, Buffer.from(redactJsonl(body.toString("utf8"), await currentRules()).text));
    return NextResponse.json({ ok: true, bytes: body.length });
  });
}

export async function GET(req: Request, { params }: Params) {
  const { id } = await params;
  const cli = new URL(req.url).searchParams.get("cli") ?? "";
  if (!KEPT_CLI_SESSION.test(cli)) return NextResponse.json({ error: "name the CLI session as ?cli=" }, { status: 400 });
  return await runnerRoute(req, id, async () => {
    const kept = await readTranscript(id, cli);
    if (!kept) return NextResponse.json({ error: "no transcript is kept for that" }, { status: 404 });
    const redacted = redactJsonl(kept.toString("utf8"), await currentRules()).text;
    return new NextResponse(redacted, { headers: { "content-type": "application/x-ndjson" } });
  });
}
