import { NextResponse } from "next/server";
import { withUses } from "@/lib/account-removal";
import { getAccount, listAccounts, setAccountHolder } from "@/lib/store/bound/accounts";
import { getPerson } from "@/lib/store/bound/people";
import { sightFrom } from "@/lib/access";
import { onHub } from "@/lib/hub";
import { holdsSignIn, providerHasHolder } from "@/lib/domain/clients";
import { noteSettingWrite } from "@/lib/people";
import { actorFrom } from "@/lib/actor";
import { may } from "@/lib/sight";
import { isAdminAt, loadRoleWorld } from "@/lib/roles";
import { dropAccountSignIn } from "@/lib/kiro-signin";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Name a subscription's or a Kiro seat's holder (AFK-1053): `{ personId }`, or
 * `{ personId: null }` for nobody, which leaves its work waiting. Only the
 * holder or an Admin at All clients may, so the manifest lets anyone with a
 * role reach this and the check is here. A paid account has no holder. On a
 * Mac the holder is its one person, so there is nothing to change. On a
 * Kiro account that runs on a sign-in (AFK-8027) the new holder must be an
 * Admin at All clients, and the old holder's sign-in is deleted before the
 * holder changes, so the new one signs in afresh. Answers
 * with the whole list, as the account routes do.
 */
export async function PUT(req: Request, { params }: Params) {
  const { id } = await params;
  const account = await getAccount(id);
  if (!account || account.removedAt) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (!providerHasHolder(account.provider)) {
    return NextResponse.json({ error: "Only a subscription has a holder: a paid account serves anyone." }, { status: 400 });
  }
  if (!onHub()) {
    return NextResponse.json({ error: "On a Mac its one person holds every subscription." }, { status: 409 });
  }
  const person = await actorFrom(req);
  const isHolder = Boolean(person && account.holder?.id === person.id);
  if (!isHolder && !may(sightFrom(req), "adminAll", { kind: "all" })) {
    return NextResponse.json(
      { error: "afk refused this request: only its holder or an Admin at All clients may name a subscription's holder." },
      { status: 403 },
    );
  }
  const body = (await req.json().catch(() => null)) as { personId?: unknown } | null;
  const personId = body?.personId;
  let holder = null;
  if (typeof personId === "string") {
    const named = await getPerson(personId);
    if (!named) return NextResponse.json({ error: "no such person" }, { status: 400 });
    holder = { id: named.id, name: named.name };
  } else if (personId !== null) {
    return NextResponse.json({ error: "say personId, or null for nobody" }, { status: 400 });
  }
  // A sign-in is its holder's own (AFK-8027): only someone who can sign in there may hold it, an Admin at All
  // clients (the plan's decision 6), and a change of holder ends the sign-in at once (the Security lead's term 4.7).
  const signIn = holdsSignIn(account);
  if (signIn && holder && !isAdminAt(await loadRoleWorld(), holder.id, { kind: "all" })) {
    return NextResponse.json({ error: `${holder.name} can't sign in to ${account.name}: only an Admin at All clients can hold a sign-in account.` }, { status: 400 });
  }
  if (signIn && holder?.id !== account.holder?.id) await dropAccountSignIn(account);
  await setAccountHolder(id, holder);
  await noteSettingWrite(req, "all", "account.holder", { id, holder: holder?.id ?? null });
  // A new holder can free held work at once.
  const { nudgeTick } = await import("@/lib/ready-sweep");
  const accounts = await withUses(await listAccounts());
  nudgeTick();
  return NextResponse.json({ accounts });
}

