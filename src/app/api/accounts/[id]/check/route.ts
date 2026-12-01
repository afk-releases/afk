import { NextResponse } from "next/server";
import { getAccount } from "@/lib/store/bound/accounts";
import { accountCheck, startAccountCheck } from "@/lib/account-checks";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The account's check (AFK-4711): the one under way, or the last one, kept
 * ten minutes after it ends (`account-checks.ts`), or null. The dialog reads
 * it back from here while a check runs, so a reload or a second tab shows the
 * same. Memoised: a check moves only by `nudge()`, at its start and its
 * end, which bumps the memory version every memo holds (ADR 0062), so a
 * kept answer never outlives the check it read.
 */
export const GET = readRoute(
  async (_req: Request, { params }: Params) => {
    const { id } = await params;
    if (!(await getAccount(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
    return NextResponse.json({ check: accountCheck(id) });
  },
  { memo: true },
);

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
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const account = await getAccount(id);
  // A removed account (AFK-8556) holds no credential to check.
  if (!account || account.removedAt) return NextResponse.json({ error: "not found" }, { status: 404 });
  const ended = startAccountCheck(account);
  if (body?.background === true) return NextResponse.json({ check: accountCheck(id) }, { status: 202 });
  const check = await ended;
  if (check.state === "failed") return NextResponse.json({ error: check.error }, { status: 500 });
  return NextResponse.json({ report: check.state === "done" ? check.report : null });
}
