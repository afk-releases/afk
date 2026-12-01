import { NextResponse } from "next/server";
import { readCappedJson } from "@/lib/capped-body";
import { evalSpendFigures, type EvalSpendPost, recordEvalSpend } from "@/lib/eval-spend";
import { authorise } from "@/lib/runner-auth";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** A post is a few hundred bytes: its cost, start and label. */
export const EVAL_SPEND_MAX_BYTES = 16 * 1024;

/**
 * What an eval run started from a cell pod cost (AFK-4069). In a pod
 * `AFK_URL` is the cell agent's runner forwarder, which passes a session's
 * own routes and nothing else, so `scripts/eval.ts` posts here rather than to
 * `/api/spend/eval`.
 *
 * The bearer is the session's own runner token, which the wrapper reads from
 * the git config afk writes for the session, as afk's plugin does for a grant.
 * The session is the one in the path that token is held to: the todo,
 * product and account come from its row, and the body carries only the
 * figures. It needs no live link, since a spend row is the store's, not the
 * runner's. Its body is read under a cap (`capped-body.ts`), since a pod's
 * code is untrusted.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await authorise(req, id))) return NextResponse.json({ error: "not this session's token" }, { status: 401 });
  const body = await readCappedJson(req, EVAL_SPEND_MAX_BYTES);
  if ("tooLarge" in body) return NextResponse.json({ error: `an eval's cost is under ${EVAL_SPEND_MAX_BYTES} bytes` }, { status: 413 });
  const figures = evalSpendFigures(body.json as EvalSpendPost | null);
  if ("error" in figures) return NextResponse.json({ error: figures.error }, { status: 400 });
  const written = await recordEvalSpend(figures, { sessionId: id });
  if ("error" in written) return NextResponse.json({ error: written.error }, { status: 404 });
  return NextResponse.json({ spend: written.spend });
}
