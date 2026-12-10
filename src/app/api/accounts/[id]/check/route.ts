import { NextResponse } from "next/server";
import { getAccount } from "@/lib/store/bound/accounts";
import { accountCheck, startAccountCheck } from "@/lib/account-checks";
import { readRoute } from "@/lib/read-memo";
import { sightFrom } from "@/lib/access";
import { may } from "@/lib/sight";
import { pressedByFrom } from "@/lib/proof-session";
import { readPools } from "@/lib/pool-read";
import { listAccountShares } from "@/lib/store/bound/accounts";
import { mayRunOn } from "@/lib/todo-account";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Whether Proof session, a proof's steps on staging's fixture board, may
 * check this account (AFK-13307, the Security standard's amendment
 * AFK-13643): one that a client it is Admin of may run on, by the board's
 * own record of pools and shares (`mayRunOn`). Its sight is Admin of the
 * board's fixture clients alone, never All clients.
 */
async function fixtureMayCheck(req: Request, accountId: string): Promise<boolean> {
  const sight = sightFrom(req);
  const [world, shares] = await Promise.all([readPools(), listAccountShares()]);
  return Object.keys(sight.clients).some((clientId) => may(sight, "admin", { kind: "client", id: clientId }) && mayRunOn(accountId, clientId, world, shares));
}

/**
 * The read behind {@link GET}: the account's check (AFK-4711), the one under
 * way or the last one, kept ten minutes after it ends (`account-checks.ts`),
 * or null. The dialog reads it back while a check runs, so a reload or a
 * second tab shows the same. Memoised: a check moves only by `nudge()`, at its start and its
 * end, which bumps the memory version every memo holds (ADR 0062), so a
 * kept answer never outlives the check it read.
 */
const read = readRoute(
  async (_req: Request, { params }: Params) => {
    const { id } = await params;
    if (!(await getAccount(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
    return NextResponse.json({ check: accountCheck(id) });
  },
  { memo: true },
);

/**
 * {@link read}, where Proof session, a proof's steps on staging's fixture
 * board, reads only the check of an account it may check (`fixtureMayCheck`,
 * AFK-13737). The hold runs ahead of the memo, which is kept by URL alone,
 * so an answer a person's read left there never reaches it, and a person's
 * read takes no more than it did.
 */
export async function GET(req: Request, ctx: Params) {
  if (pressedByFrom(req) && !(await fixtureMayCheck(req, (await ctx.params).id))) {
    return NextResponse.json({ error: "afk refused this request: Proof session reads only the check of an account a fixture client may run on." }, { status: 403 });
  }
  return read(req, ctx);
}

/**
 * Check a stored account (AFK-839): its catalogue, a one-turn sign-in, and a
 * row for each of afk's models. A refusal stamps the account, as a session's
 * would, and a sign-in clears every stamp a spawn's success would (AFK-1983).
 *
 * **Answering at once** (AFK-4711): the sign-in can outlast the door's cut,
 * so a POST with `background: true` answers `202 { check }` as soon as the
 * check has started, or joined the one under way, and GET reads how it ends.
 * A POST without the flag waits for the report and answers `{ report }`, as a
 * page from before this did.
 *
 * The manifest asks for Admin at All clients, and Proof session, a proof's
 * steps on staging's fixture board, is held here instead to an account a
 * client of its sight may run on (`fixtureMayCheck`, AFK-13307).
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const account = await getAccount(id);
  // A removed account (AFK-8556) holds no credential to check.
  if (!account || account.removedAt) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (pressedByFrom(req) && !(await fixtureMayCheck(req, id))) {
    return NextResponse.json({ error: "afk refused this request: Proof session checks only an account a fixture client may run on." }, { status: 403 });
  }
  const ended = startAccountCheck(account);
  if (body?.background === true) return NextResponse.json({ check: accountCheck(id) }, { status: 202 });
  const check = await ended;
  if (check.state === "failed") return NextResponse.json({ error: check.error }, { status: 500 });
  return NextResponse.json({ report: check.state === "done" ? check.report : null });
}
