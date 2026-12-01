import { NextResponse } from "next/server";
import { jsonOrRefusal, MACHINE_BODY_MAX } from "@/lib/capped-body";
import { evalSpendFigures, type EvalSpendPost, recordEvalSpend } from "@/lib/eval-spend";

export const dynamic = "force-dynamic";

/**
 * Where an eval run reports what it cost (AFK-320).
 *
 * `claude plugin eval` spawns CLI processes of its own, so not a cent of an
 * eval reaches any session's `total_cost_usd` — not even the Do session that
 * ran `npm run eval` from Bash. Its report lands in a gitignored `results/`
 * inside whatever worktree ran it and dies with the worktree. AFK-302's full
 * sweep cost $23.66 and seven pilots $19.17 between them, all of it invisible
 * to the ledger. `scripts/eval.ts` reads the report the CLI leaves behind and
 * posts here.
 *
 * **The wrapper sends facts; afk decides attribution.** It knows the dollars,
 * when they started being spent, what shape the run was and which session (if
 * any) it was started by. Which todo and which product that session's work
 * belongs to is the platform's answer and not a script's, so it is worked out
 * here. That is also why this is eval-shaped rather than a general
 * "write me a ledger row" endpoint: this port is loopback but it is not
 * private, and a ledger whose shares are only as good as its rows should not
 * take an arbitrary `source` from anyone who can reach it.
 *
 * **`source: 'eval'` is what makes the row *other*, never `session_id`.** An
 * eval a todo's session started names that session and carries its todo, so
 * it counts in that todo's total on the todo pane (AFK-318) while sitting in
 * the Other column on the Spend screen (AFK-317). Kind and todo are two cuts
 * of the same row.
 *
 * With no session — a shell from the terminal drawer, which is given
 * `AFK_URL` and no `AFK_SESSION_ID` — the cwd is the only fact there is about
 * whose money it was, so the row is attributed to whichever product's
 * workspace it was run in, and to no todo. Outside the products root it is
 * recorded against no product at all rather than a guessed one.
 *
 * **No page may call this.** Every route here trusts what runs on this Mac as
 * you, and this one is no different — but a *browser* is not that. Any page
 * open anywhere can `fetch` a loopback port, and a same-origin policy that
 * stops it reading the answer does not stop the write; a body sent as
 * `text/plain` is a simple request with no preflight to refuse it, and
 * the JSON reader never looked at the header anyway. What a forged call buys is
 * a fabricated dollar figure in a ledger whose only job is to be believed.
 * `Origin` is what separates the two callers and it cannot be forged from a
 * page: a browser always sends it cross-origin, and neither Node's `fetch`
 * (which is what `scripts/eval.ts` uses) nor curl sends one at all. So any
 * `Origin` at all is refused, including afk's own — nothing in the app calls
 * this, and the day something wants to, it gets a refusal that says why
 * rather than a hole that says nothing. The same reasoning as ADR 0031's
 * `Origin` check on the terminal's websocket, which needs a ticket as well
 * because a shell is the whole machine and this is one number.
 */
const ORIGIN_REFUSAL =
  "this is for a script on this machine, not a page — see the route's own note";

export async function POST(req: Request) {
  if (req.headers.get("origin") !== null) {
    return NextResponse.json({ error: ORIGIN_REFUSAL }, { status: 403 });
  }

  const read = await jsonOrRefusal(req, MACHINE_BODY_MAX);
  if (read instanceof NextResponse) return read;
  const body = read.json as EvalSpendPost | null;
  const figures = evalSpendFigures(body);
  if ("error" in figures) return NextResponse.json({ error: figures.error }, { status: 400 });
  const sessionId = typeof body?.sessionId === "string" && body.sessionId ? body.sessionId : null;
  const written = await recordEvalSpend(
    figures,
    sessionId ? { sessionId } : { sessionId: null, cwd: typeof body?.cwd === "string" ? body.cwd : null },
  );
  if ("error" in written) return NextResponse.json({ error: written.error }, { status: 404 });
  return NextResponse.json({ spend: written.spend });
}
