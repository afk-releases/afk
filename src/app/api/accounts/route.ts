import { NextResponse } from "next/server";
import { withUses } from "@/lib/account-removal";
import { createAccount, listAccounts } from "@/lib/store/bound/accounts";
import { discardToken, readPastedSecret, storeNewSecret } from "@/lib/account-token";
import { keylessTrustError, kiroFollowSettings, readModelMap, readProvider, readProviderSettings, rolesAnywhereSettings } from "@/lib/account-fields";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";
import { adderOf } from "@/lib/account-holder";
import { providerHasHolder } from "@/lib/domain/clients";
import { personFrom } from "@/lib/sign-in";
import { isStagingHub } from "@/lib/gateway/environment-driver";

export const dynamic = "force-dynamic";

/**
 * Claude accounts (AFK-428, AFK-839), for Settings. Each row carries its
 * name, its provider, where its credential is kept, its provider's settings
 * and model map, whether it is the default, whether its credential was last
 * refused, and the clients that name it — never the credential.
 */
export const GET = readRoute(async (req: Request) => {
  const accounts = await withUses(await listAccounts());
  // A staging hub's driver, a proof's (AFK-6794), reads no account's
  // provider settings or where its credential is kept.
  if (isStagingHub() && personFrom(req)?.startsWith("driver:")) return NextResponse.json({ accounts: accounts.map(({ providerSettings: _s, tokenPath: _p, ...a }) => a) });
  return NextResponse.json({ accounts });
});

/**
 * Add an account: a name, a provider (a subscription when none is named),
 * that provider's credential fields, settings and model map, and on Kiro the aliases a person pinned
 * (`pinned`, AFK-7346). The credential
 * goes where afk keeps its own secrets and is never sent back. If the row
 * cannot be written, the credential is removed again, so a refused add
 * leaves no orphan behind.
 */
export async function POST(req: Request) {
  const body = await req.json();
  const name = String(body.name ?? "").trim();
  if (!name) return NextResponse.json({ error: "Give the account a name." }, { status: 400 });
  if (name.length > 80) return NextResponse.json({ error: "That name is too long." }, { status: 400 });
  if ((await listAccounts()).some((a) => a.name.toLowerCase() === name.toLowerCase())) {
    return NextResponse.json({ error: `An account named "${name}" already exists.` }, { status: 409 });
  }
  const chosen = readProvider(body.provider);
  if ("error" in chosen) return NextResponse.json({ error: chosen.error }, { status: 400 });
  const { provider } = chosen;
  const settings = readProviderSettings(provider, body.providerSettings);
  if ("error" in settings) return NextResponse.json({ error: settings.error }, { status: 400 });
  const map = readModelMap(provider, body.modelMap);
  if ("error" in map) return NextResponse.json({ error: map.error }, { status: 400 });
  const pasted = readPastedSecret(provider, body);
  if ("error" in pasted) return NextResponse.json({ error: pasted.error }, { status: 400 });
  const trust = keylessTrustError(provider, pasted.secret, settings.settings);
  if (trust) return NextResponse.json({ error: trust }, { status: 400 });
  const tokenPath = await storeNewSecret(name, provider, pasted.secret);
  try {
    // A subscription is held by whoever adds it (AFK-1053).
    const holder = providerHasHolder(provider) ? await adderOf(req) : null;
    // The aliases a person pinned in Add's table, on a Kiro account (AFK-7346).
    const follow = kiroFollowSettings(provider, { providerSettings: {}, modelMap: {} }, map.modelMap, body, (await adderOf(req))?.name ?? null, new Date().toISOString());
    await createAccount(name, tokenPath, { provider, providerSettings: { ...rolesAnywhereSettings(settings.settings, pasted.secret), ...follow }, modelMap: map.modelMap, holder });
  } catch (err) {
    await discardToken(tokenPath);
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, "all", "account.add", { name, provider });
  return NextResponse.json({ accounts: await withUses(await listAccounts()) }, { status: 201 });
}
