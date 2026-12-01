import { NextResponse } from "next/server";
import { withUses } from "@/lib/account-removal";
import { clearCredentialUnreadable, clearTokenRefused, createAccount, getAccount, listAccounts, reshapeAccount } from "@/lib/store/bound/accounts";
import { discardToken, replaceSecretAt, storeNewSecret } from "@/lib/account-token";
import { kiroFollowSettings, readModelMap, readProviderSettings } from "@/lib/account-fields";
import { adderOf } from "@/lib/account-holder";
import { fileSignInExpiry, holdAccessToken, signInAccountOf, signInView, takeSignIn } from "@/lib/kiro-signin";
import { noteSettingWrite } from "@/lib/people";
import { notAPersonRefusal } from "@/lib/person-only";
import { readRoute } from "@/lib/read-memo";
import { sightFrom } from "@/lib/access";
import { may } from "@/lib/sight";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const gone = () => NextResponse.json({ error: "afk no longer holds this sign-in. Start again." }, { status: 404 });

/**
 * A Kiro sign-in as its person reads it back (AFK-8027): starting, the user
 * code and Identity Center's link, the profiles, or how it ended. Never the
 * device code, the client or a token, and only to the person who started it.
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const person = await adderOf(req);
  const view = person ? signInView(id, person.id) : null;
  return view ? NextResponse.json({ signIn: view }) : gone();
});

/**
 * Finish a sign-in at its profiles (AFK-8027): `{ profileArn }`, and on Add
 * the account's `name`, `providerSettings.creditPrice`, `modelMap` and
 * `pinned`, as Add with a key sends them. afk checks again that the person
 * is still the holder (the Security lead's term 4.6): on Add, still an Admin
 * at All clients, who becomes it (the plan's decision 6); again, still the
 * account's holder. Where they aren't, the sign-in ends unkept. The secret
 * goes where a key does, the hour's token into hub memory, and the sign-in's
 * entry onto the Expiry register. Answers with the whole list.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Signing in to Kiro");
  if (refused) return refused;
  const { id } = await params;
  const person = await adderOf(req);
  const accountId = person ? signInAccountOf(id, person.id) : undefined;
  if (!person || accountId === undefined) return gone();
  const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const profileArn = typeof body.profileArn === "string" ? body.profileArn : "";

  if (accountId) {
    const account = await getAccount(accountId);
    if (!account || account.removedAt) return gone();
    const taken = takeSignIn(id, person, profileArn, account.holder?.id === person.id);
    if (!taken) return NextResponse.json({ error: "Pick one of the profiles this sign-in reaches." }, { status: 400 });
    if ("ending" in taken) return NextResponse.json({ signIn: signInView(id, person.id) }, { status: 409 });
    const earlier = account.providerSettings.signIn?.expiry ?? null;
    await replaceSecretAt(account.tokenPath, "kiro", taken.secret);
    await reshapeAccount(account.id, (now) => ({ providerSettings: { ...now.providerSettings, region: taken.region, signIn: taken.mark }, modelMap: now.modelMap }));
    holdAccessToken(account.id, taken.accessToken, taken.accessExpiresAt);
    await clearTokenRefused(account.id);
    await clearCredentialUnreadable(account.id);
    await fileSignInExpiry(account.id, person.name, taken.lapsesAt, earlier);
    await noteSettingWrite(req, "all", "account.signIn", { id: account.id });
    return NextResponse.json({ accounts: await withUses(await listAccounts()) });
  }

  const name = String(body.name ?? "").trim();
  if (!name) return NextResponse.json({ error: "Give the account a name." }, { status: 400 });
  if (name.length > 80) return NextResponse.json({ error: "That name is too long." }, { status: 400 });
  if ((await listAccounts()).some((a) => a.name.toLowerCase() === name.toLowerCase())) {
    return NextResponse.json({ error: `An account named "${name}" already exists.` }, { status: 409 });
  }
  const map = readModelMap("kiro", body.modelMap);
  if ("error" in map) return NextResponse.json({ error: map.error }, { status: 400 });
  const asked = body.providerSettings && typeof body.providerSettings === "object" ? (body.providerSettings as Record<string, unknown>) : {};
  const taken = takeSignIn(id, person, profileArn, may(sightFrom(req), "adminAll", { kind: "all" }));
  if (!taken) return NextResponse.json({ error: "Pick one of the profiles this sign-in reaches." }, { status: 400 });
  if ("ending" in taken) return NextResponse.json({ signIn: signInView(id, person.id) }, { status: 409 });
  // Kiro's Region is the profile's, never asked (the plan's *Screens*).
  const settings = readProviderSettings("kiro", { region: taken.region, creditPrice: asked.creditPrice });
  if ("error" in settings) return NextResponse.json({ error: settings.error }, { status: 400 });
  const tokenPath = await storeNewSecret(name, "kiro", taken.secret);
  let added: string;
  try {
    const follow = kiroFollowSettings("kiro", { providerSettings: {}, modelMap: {} }, map.modelMap, body, person.name, new Date().toISOString());
    // The person who signs in is the holder (the plan's decision 6).
    const account = await createAccount(name, tokenPath, {
      provider: "kiro",
      providerSettings: { ...settings.settings, ...follow, signIn: taken.mark },
      modelMap: map.modelMap,
      holder: person,
    });
    holdAccessToken(account.id, taken.accessToken, taken.accessExpiresAt);
    added = account.id;
  } catch (err) {
    await discardToken(tokenPath);
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
  await fileSignInExpiry(added, person.name, taken.lapsesAt);
  await noteSettingWrite(req, "all", "account.add", { name, provider: "kiro", signIn: true });
  return NextResponse.json({ accounts: await withUses(await listAccounts()) }, { status: 201 });
}
