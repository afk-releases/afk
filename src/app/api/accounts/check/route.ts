import { NextResponse } from "next/server";
import { readPastedSecret } from "@/lib/account-token";
import { keylessTrustError, readModelMap, readProvider, readProviderSettings } from "@/lib/account-fields";
import { afkModels, checkDraft } from "@/lib/account-check";
import { draftCheck, startDraftCheck } from "@/lib/account-checks";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

/** The id Add account mints for each press of Check (AFK-7878): a random UUID, and nothing else. */
const CHECK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * afk's models and who runs on each, as Add account lists them for a model
 * map, the classifiers' rows among them on every provider: afk's own calls
 * run on a Kiro account too (AFK-7009).
 *
 * With `?check=<id>`, the draft's check that id started instead (AFK-7878):
 * under way, how it ended, handed over once and dropped, or null.
 */
export const GET = readRoute(async (req: Request) => {
  const id = new URL(req.url).searchParams.get("check");
  if (id === null) return NextResponse.json({ models: await afkModels() });
  if (!CHECK_ID.test(id)) return NextResponse.json({ error: "check must be a UUID" }, { status: 400 });
  return NextResponse.json({ check: draftCheck(id) });
});

/**
 * Check an account Add account has not stored yet (AFK-839): the same body
 * the add route takes, checked before Add is pressed, so a key that won't
 * sign in or a model that won't run is found while the dialog is open.
 * Nothing is stored; the credential is in a scratch file only while Check
 * runs.
 *
 * **Answering at once** (AFK-7878), as a stored account's Check does
 * (AFK-4711): with `background: true` and `checkId`, a UUID the dialog mints
 * for the press, the check starts outside the request and the POST answers
 * `202 { check }`; GET with `?check=` reads how it ends. Without the flag it
 * waits for the report and answers `{ report }`, as a page from before this did.
 */
export async function POST(req: Request) {
  const body = await req.json();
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
  const draft = {
    name: String(body.name ?? "").trim(),
    provider,
    secret: pasted.secret,
    providerSettings: settings.settings,
    modelMap: map.modelMap,
  };
  if (body.background === true) {
    const id = body.checkId;
    if (typeof id !== "string" || !CHECK_ID.test(id)) return NextResponse.json({ error: "checkId must be a UUID" }, { status: 400 });
    void startDraftCheck(id, draft);
    // Still under way as it starts, so this read hands nothing over.
    return NextResponse.json({ check: draftCheck(id) }, { status: 202 });
  }
  return NextResponse.json({ report: await checkDraft(draft) });
}
