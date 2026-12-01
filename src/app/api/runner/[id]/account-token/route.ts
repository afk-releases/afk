import { NextResponse } from "next/server";
import { ensureIssuerKey, mintAccountToken } from "@/lib/account-issuer";
import { isKeyless, keylessAudience } from "@/lib/account-token";
import { getAccount } from "@/lib/store/bound/accounts";
import { sessionSpawnAccount } from "@/lib/store/bound/sessions";
import { afkOwnReady } from "@/lib/openbao";
import { runnerRoute } from "@/lib/runner-routes";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A keyless account's identity token (AFK-1073), for the session's CLI to
 * trade with its cloud: `runner/account-token.mjs` asks, with the session's
 * own runner token. Minted only for the account this session's process was
 * spawned on (AFK-1133), never its client's current one, so a client moved
 * to another account mid-session can't have its old session sign in as the
 * new one. Ten minutes long, and the account is its subject.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  return await runnerRoute(req, id, async () => {
    const accountId = await sessionSpawnAccount(id);
    const account = accountId ? await getAccount(accountId) : null;
    if (!account) return NextResponse.json({ error: "this session names no spawn account" }, { status: 404 });
    try {
      await afkOwnReady();
      if (!isKeyless(account)) return NextResponse.json({ error: `${account.name} doesn't sign in keyless` }, { status: 400 });
      await ensureIssuerKey();
      return NextResponse.json(mintAccountToken(account.id, keylessAudience(account)));
    } catch (e) {
      return NextResponse.json({ error: (e as Error).message }, { status: 503 });
    }
  });
}
