import { NextResponse } from "next/server";
import { personFrom, personIdOf } from "@/lib/sign-in";
import { markOpened } from "@/lib/inbox-push";
import { markNoticeOpened } from "@/lib/store/bound/amendments";
import { markAmendmentItemOpened } from "@/lib/amendment-set-answers";
import { sightFrom } from "@/lib/sight-header";

export const dynamic = "force-dynamic";

/**
 * The user opened this Inbox item (AFK-760): its row reads, not bold, until
 * a new appearance of it arrives, and it is seen, so it does not push.
 * Distinct from `seen`, which only says it was listed on screen. A notice's
 * key (`notice:<id>`, AFK-7227) stamps the notice read for everyone, since
 * it never needed anyone and has no push to silence. An amendment's key
 * (`amendment:<id>`, AFK-14600) also stamps its waiting set opened by the
 * person, where they may answer it, after the read mark.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { key?: unknown } | null;
  const key = typeof body?.key === "string" && body.key.length <= 200 ? body.key : null;
  if (!key) return NextResponse.json({ error: "key must be an Inbox item's key" }, { status: 400 });
  // A notice is read once anyone opens it (AFK-7227): History's "N new" counts it until then.
  if (key.startsWith("notice:")) return NextResponse.json({ ok: true, opened: await markNoticeOpened(key.slice("notice:".length)) });
  // Opened by this person, and read by nobody else (AFK-1040).
  const personId = personIdOf(personFrom(req));
  await markOpened(key, new Date(), personId);
  // The first open of a waiting amendment by one who may answer it (AFK-14600), for an Accept's record.
  if (key.startsWith("amendment:")) await markAmendmentItemOpened(key.slice("amendment:".length), sightFrom(req), personId);
  return NextResponse.json({ ok: true });
}
