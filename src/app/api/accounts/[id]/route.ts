import { NextResponse } from "next/server";
import { clearCredentialUnreadable, clearTokenRefused, getAccount, listAccounts, renameAccount, reshapeAccount, setAccountBudgets, setAccountResets, setAccountToolsByCommand } from "@/lib/store/bound/accounts";
import { readBudgets } from "@/lib/account-budget-fields";
import { readResets } from "@/lib/account-resets";
import { holdsSignIn, isPaidProvider, isScriptedProvider } from "@/lib/domain/clients";
import { readAccountSecret, readPastedSecret, replaceSecretAt, type AccountSecret } from "@/lib/account-token";
import { keylessTrustError, kiroFollowSettings, readModelMap, readProviderSettings, rolesAnywhereSettings } from "@/lib/account-fields";
import { adderOf } from "@/lib/account-holder";
import { renameSignInExpiry } from "@/lib/kiro-signin";
import { noteSettingWrite } from "@/lib/people";
import { notAPersonRefusal } from "@/lib/person-only";
import { removeAccount, withUses } from "@/lib/account-removal";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** The credential fields a provider is replaced with, as the add route reads them. */
const SECRET_FIELDS = ["token", "apiKey", "bearerToken", "accessKeyId", "secretAccessKey", "serviceAccountJson", "keyless", "rolesAnywhere"];

/**
 * Change one account (AFK-428, AFK-839): `name` renames it, its provider's
 * credential fields (`token` for a subscription, `apiKey` for an API key,
 * Bedrock's key or IAM pair) replace its credential in place,
 * and `providerSettings` with `modelMap` replace its shape, a Kiro account's `pinned` and `followed` naming the
 * aliases a person pinned or set following again (AFK-7346). `budgets` sets a paid account's daily, weekly and
 * monthly budgets in dollars, each null for none (AFK-840): the user's
 * alone, since no role reaches this route. `resets` records a Claude
 * subscription's resets in hand, `held` and the last usable day `until`
 * (AFK-10638), the same way. Which accounts a level runs on is
 * its pool's (`/api/pools`, AFK-2757), so `isDefault` is refused. A replaced credential clears a refusal, or an
 * unreadable stamp (AFK-1983), and reaches
 * the next spawn, because nothing caches it. `toolsByCommand` says whether
 * sessions that start on the account reach afk's tools as a shell command
 * (AFK-7507): a person's press alone, refused to every session, driver and
 * machine token, and read by the next session started, never one running.
 * A provider is never changed:
 * that is a different account. `{ remove: true }`, alone, removes the
 * account (AFK-8556, `removeAccount`): a person's press, refused with what
 * uses it while anything does, and once removed the account takes no other
 * change. Answers with the whole list, which is what Settings renders.
 */
export async function PATCH(req: Request, { params }: Params) {
  const { id } = await params;
  const account = await getAccount(id);
  if (!account) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = await req.json();
  if (body.remove !== undefined) {
    const refused = notAPersonRefusal(req, "Removing an account");
    if (refused) return refused;
    if (body.remove !== true || Object.keys(body).length > 1) {
      return NextResponse.json({ error: "send { remove: true } alone to remove an account" }, { status: 400 });
    }
    const outcome = await removeAccount(account);
    if ("refused" in outcome) return NextResponse.json({ error: outcome.refused }, { status: outcome.status });
    // Who removed it, and when (AFK-1036): the credential is noted as gone, never what it was.
    await noteSettingWrite(req, "all", "account.remove", { id, name: account.name, provider: account.provider, credentialLeft: outcome.left ? true : undefined });
    if (outcome.left) return NextResponse.json({ error: outcome.left }, { status: 500 });
    return NextResponse.json({ accounts: await withUses(await listAccounts()) });
  }
  if (account.removedAt) return NextResponse.json({ error: `${account.name} has been removed.` }, { status: 409 });
  if (body.isDefault !== undefined) {
    return NextResponse.json({ error: "All clients' accounts are its Default pool: PUT /api/pools?scope=all" }, { status: 400 });
  }
  if (body.toolsByCommand !== undefined) {
    const refused = notAPersonRefusal(req, "Changing how sessions on an account reach afk's tools");
    if (refused) return refused;
    if (typeof body.toolsByCommand !== "boolean") {
      return NextResponse.json({ error: "send toolsByCommand: true for a shell command, false for tools" }, { status: 400 });
    }
  }

  if (typeof body.name === "string") {
    const name = body.name.trim();
    if (!name) return NextResponse.json({ error: "Give the account a name." }, { status: 400 });
    if ((await listAccounts()).some((a) => a.id !== id && a.name.toLowerCase() === name.toLowerCase())) {
      return NextResponse.json({ error: `An account named "${name}" already exists.` }, { status: 409 });
    }
    await renameAccount(id, name);
    // A sign-in's entry on the Expiry register names the account (AFK-8027).
    if (holdsSignIn(account)) await renameSignInExpiry(id);
  }
  const replacing = SECRET_FIELDS.some((k) => body[k] !== undefined);
  // A sign-in is never pasted over (AFK-8027): its holder signs in again.
  if (replacing && holdsSignIn(account)) {
    return NextResponse.json({ error: `${account.name} runs on a sign-in: ${account.holder?.name ?? "its holder"} signs in again from the ⋯ menu on ${account.name}.` }, { status: 400 });
  }
  const pasted = replacing ? readPastedSecret(account.provider, body) : null;
  if (pasted && "error" in pasted) return NextResponse.json({ error: pasted.error }, { status: 400 });
  // The credential the account will hold, whose Roles Anywhere mark its settings follow (AFK-2634).
  const holds = (): AccountSecret => {
    if (pasted) return pasted.secret;
    try {
      return readAccountSecret(account);
    } catch {
      return {};
    }
  };
  // The map before and after, for the record (AFK-6878): it decides which model each session on the account runs.
  let mapChange: { before: Record<string, string>; after: Record<string, string> } | undefined;
  if (body.providerSettings !== undefined || body.modelMap !== undefined || replacing) {
    const settings = readProviderSettings(account.provider, body.providerSettings ?? account.providerSettings);
    if ("error" in settings) return NextResponse.json({ error: settings.error }, { status: 400 });
    const map = readModelMap(account.provider, body.modelMap ?? account.modelMap);
    if ("error" in map) return NextResponse.json({ error: map.error }, { status: 400 });
    const trustSettings = account.provider === "bedrock" ? rolesAnywhereSettings(settings.settings, holds()) : settings.settings;
    if (pasted) {
      const trust = keylessTrustError(account.provider, pasted.secret, trustSettings);
      if (trust) return NextResponse.json({ error: trust }, { status: 400 });
    }
    // A Kiro account's pins and afk's moves, which no settings field carries, stand unless the body changes them
    // (AFK-7346), read from the row as the write finds it, so a move afk made since this request read it is kept.
    const by = (await adderOf(req))?.name ?? null;
    const at = new Date().toISOString();
    await reshapeAccount(id, (now) => {
      // A write that names no map keeps the map the row holds.
      const modelMap = body.modelMap !== undefined ? map.modelMap : now.modelMap;
      return { providerSettings: { ...trustSettings, ...kiroFollowSettings(account.provider, now, modelMap, body, by, at) }, modelMap };
    });
    if (body.modelMap !== undefined) mapChange = { before: account.modelMap, after: map.modelMap };
  }
  if (pasted) {
    await replaceSecretAt(account.tokenPath, account.provider, pasted.secret);
    await clearTokenRefused(id);
    await clearCredentialUnreadable(id);
  }
  if (body.budgets !== undefined) {
    if (!isPaidProvider(account.provider)) {
      const error = isScriptedProvider(account.provider)
        ? "A scripted account calls no model, so it has no budgets."
        : account.provider === "kiro"
          ? "A Kiro account has no budgets: the monthly credits on its seat stop it."
          : "A Claude subscription has no budgets: its weekly window stops it.";
      return NextResponse.json({ error }, { status: 400 });
    }
    const budgets = readBudgets(body.budgets);
    if ("error" in budgets) return NextResponse.json({ error: budgets.error }, { status: 400 });
    await setAccountBudgets(id, budgets.budgets);
  }
  if (body.resets !== undefined) {
    if (account.provider !== "subscription") {
      return NextResponse.json({ error: "Only a Claude subscription holds resets." }, { status: 400 });
    }
    const resets = readResets(body.resets);
    if ("error" in resets) return NextResponse.json({ error: resets.error }, { status: 400 });
    await setAccountResets(id, resets.held, resets.until);
  }
  if (typeof body.toolsByCommand === "boolean") await setAccountToolsByCommand(id, body.toolsByCommand);

  // Who changed it (AFK-1036).
  // A replaced credential is noted as replaced, never with what it was replaced by.
  await noteSettingWrite(req, "all", "account.update", {
    id,
    name: typeof body.name === "string" ? body.name.trim() : undefined,
    shape: body.providerSettings !== undefined || body.modelMap !== undefined || undefined,
    modelMap: mapChange,
    credentialReplaced: SECRET_FIELDS.some((k) => body[k] !== undefined) || undefined,
    budgets: body.budgets !== undefined ? body.budgets : undefined,
    resets: body.resets !== undefined ? body.resets : undefined,
    toolsByCommand: typeof body.toolsByCommand === "boolean" ? body.toolsByCommand : undefined,
  });

  return NextResponse.json({ accounts: await withUses(await listAccounts()) });
}
