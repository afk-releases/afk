import { NextResponse } from "next/server";
import { getAccount } from "@/lib/store/bound/accounts";
import { adderOf } from "@/lib/account-holder";
import { holdsSignIn } from "@/lib/domain/clients";
import { startSignIn } from "@/lib/kiro-signin";
import { notAPersonRefusal } from "@/lib/person-only";
import { sightFrom } from "@/lib/access";
import { may } from "@/lib/sight";

export const dynamic = "force-dynamic";

/**
 * Start a Kiro sign-in (AFK-8027): `{ idcRegion, startUrl }` on Add account,
 * or `{ accountId }` for *Sign in again* on an account that runs on one.
 * Answers `202 { signIn }` at once, its state `starting`, and the device
 * flow runs on in the hub; the dialog reads it back by its id from
 * `/api/accounts/sign-in/<id>`. A person's press alone, since a sign-in is
 * the holder's own, made in their own browser (the Security lead's term
 * 4.5): on Add an Admin at All clients, who will hold the account; again,
 * the account's holder alone. So the manifest lets anyone with a role reach
 * this, and the check is here.
 */
export async function POST(req: Request) {
  const refused = notAPersonRefusal(req, "Signing in to Kiro");
  if (refused) return refused;
  const person = await adderOf(req);
  if (!person) return NextResponse.json({ error: "Only a person signs in to Kiro, as themselves." }, { status: 403 });
  const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  let start: { idcRegion: string; startUrl: string; accountId: string | null };
  if (typeof body.accountId === "string") {
    const account = await getAccount(body.accountId);
    if (!account) return NextResponse.json({ error: "not found" }, { status: 404 });
    const mark = account.providerSettings.signIn;
    if (!holdsSignIn(account) || !mark) return NextResponse.json({ error: `${account.name} runs on a key, not a sign-in.` }, { status: 400 });
    if (account.holder?.id !== person.id) {
      return NextResponse.json({ error: `afk refused this request: only ${account.holder?.name ?? "its holder"} signs in to ${account.name}, as themselves.` }, { status: 403 });
    }
    start = { idcRegion: mark.idcRegion, startUrl: mark.startUrl, accountId: account.id };
  } else {
    if (!may(sightFrom(req), "adminAll", { kind: "all" })) {
      return NextResponse.json({ error: "afk refused this request: only an Admin at All clients adds an account." }, { status: 403 });
    }
    start = { idcRegion: String(body.idcRegion ?? "").trim(), startUrl: String(body.startUrl ?? "").trim(), accountId: null };
  }
  try {
    return NextResponse.json({ signIn: startSignIn({ person, ...start }) }, { status: 202 });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
}
