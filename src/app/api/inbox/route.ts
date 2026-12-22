import { NextResponse } from "next/server";
import { INBOX_SETTLE_MS, sharedInbox } from "@/lib/inbox";
import { readRoute } from "@/lib/read-memo";
import { may, productOwner, seesOwner, seesProduct, type Sight } from "@/lib/sight";
import { inboxItemsFor } from "@/lib/ref-sight";
import { leanInboxItem, type InboxItem, type InboxPayload, type InboxRead, type LeanInboxPayload } from "@/lib/domain/activity";
import { inboxFor, itemReaches, itemShows, reachFactsOf } from "@/lib/inbox-address";
import { isUnread } from "@/lib/inbox-unread";
import { inboxReadsOfKeys } from "@/lib/store/bound/inbox-pushes";
import { personFrom, personIdOf } from "@/lib/sign-in";
import { guestCut, reachesAsGuest } from "@/lib/guest-inbox";
import { rulesNow } from "@/lib/redaction-rules";

export const dynamic = "force-dynamic";

/**
 * The Inbox (AFK-685): everything that waits on a person, across every live
 * product, each reader sent what is addressed to them (AFK-1040) and what
 * waits on others at the scopes they read (AFK-13843), for the two pages that show it — the Inbox and Activity's Needs
 * you cards. The rail's and the phone tab's count ride `/api/status` as the
 * items' keys (AFK-723). One read shared with them and the push tick
 * (`sharedInbox`); the server's nudges are what refresh it, and an
 * unchanged one is answered from the read memo, 304 where the tab holds it
 * (ADR 0062).
 *
 * With `items=lean`, as the page asks, each item carries what its row and
 * pane head draw (AFK-2116): an amendment its id and document, an ask when
 * it was raised, and each pane reads the rest as it opens. A tab still on the
 * release before asks without it, and reads every field.
 *
 * Its answer settles for `INBOX_SETTLE_MS` while only the line moves, and
 * a person's press breaks that (AFK-9105), as the shared read's does.
 */
export const GET = readRoute(async (req?: Request) => {
  // The last read where only its time has run out (AFK-3914): a look need not wait for a fresh one.
  const inbox = await sharedInbox({ lastRead: true });
  if (!req || new URL(req.url).searchParams.get("items") !== LEAN) return NextResponse.json(inbox);
  return NextResponse.json({ ...inbox, items: inbox.items.map(leanInboxItem) } satisfies LeanInboxPayload);
}, { memo: true, sight: inboxOf, settleMs: INBOX_SETTLE_MS });

/** The `items=` that asks for each item without what only its pane draws (AFK-2116). */
const LEAN = "lean";

/**
 * One hub person's Inbox (AFK-1040, AFK-13843): the items addressed to them,
 * in Yours or Unclaimed, and those at the scopes they read that wait on
 * someone else, in Others', each with why, read or unread as they opened
 * it, as `itemShows` decides for every reader of the Inbox (AFK-2031). A
 * shared item nobody is assigned says who of those it waits on has opened
 * it. A Mac's one person has it whole, all Yours.
 */
async function inboxOf<P extends InboxPayload | LeanInboxPayload>(inbox: P, sight: Sight, req: Request): Promise<P> {
  const me = personIdOf(personFrom(req));
  const items: P["items"][number][] = inbox.items.filter((i) => itemShows(reachFactsOf(i), me, sight));
  // A notice is its product's (AFK-7227): counted only for someone who sees that product.
  const notices = inbox.notices?.filter((n) => seesOwner(sight, productOwner(n.productId)));
  if (!me) return { ...inbox, items: [], notices: [] };
  // Everyone's reads of what is listed, in one read: the reader's own, and who else opened each.
  const reads = await inboxReadsOfKeys(items.map((i) => i.key));
  const mine = new Map([...reads].flatMap(([key, by]) => (by.has(me) ? [[key, by.get(me)!] as const] : [])));
  const placed = inboxFor({ items: items.map((i) => withSeenBy(i, reads.get(i.key))) }, me, mine, (i) => !itemReaches(reachFactsOf(i), me, sight));
  // What each item unblocks, and an ask's wait, names no other product's work (AFK-1131); a question a Guest reads is its words alone (AFK-14304).
  const rules = rulesNow();
  const cut = (await inboxItemsFor(placed.items, sight)).map((i) => newTeamCut(teamCut(i, sight), sight)).map((i) => (reachesAsGuest(i, me) ? guestCut(i, rules, me) : i));
  return { ...inbox, items: cut, ...(notices ? { notices } : {}) };
}

/**
 * A team's item as one reader is sent it (AFK-14296): the products of its
 * client that decide who reads it stay on the server, and where it lists is
 * cut to the products the reader sees.
 */
function teamCut<T extends Pick<InboxItem, "team">>(item: T, sight: Sight): T {
  if (!item.team) return item;
  return { ...item, team: { ...item.team, under: [], places: item.team.places.filter((p) => seesProduct(sight, p)) } };
}

/**
 * A proposed team as one reader is sent it (AFK-14771): the document it was
 * read in is a link only for a reader who reads that document's owner, and
 * its title alone for anyone else; and whether the reader steers at its
 * client, which decides whether its pane presses or only reads.
 */
function newTeamCut<T extends Pick<InboxItem, "newTeam" | "client">>(item: T, sight: Sight): T {
  if (!item.newTeam || !item.client) return item;
  const doc = item.newTeam.draft.source.doc;
  const source = { ...item.newTeam.draft.source, doc: doc && seesOwner(sight, doc.owner) ? doc : null };
  const shown = item.newTeam.doc ? { id: item.newTeam.doc.owner && seesOwner(sight, item.newTeam.doc.owner) ? item.newTeam.doc.id : null, title: item.newTeam.doc.title } : null;
  const steers = may(sight, "steer", { kind: "client", id: item.client.id });
  return { ...item, newTeam: { ...item.newTeam, draft: { ...item.newTeam.draft, source }, doc: shown, steers } };
}

/** A shared item nobody is assigned, with who of those it waits on has opened it since it arrived (AFK-13843); any other as it is. */
function withSeenBy<T extends Pick<InboxItem, "to" | "at">>(item: T, reads: Map<string, InboxRead> | undefined): T {
  const to = item.to;
  if (!to?.who || to.people.length < 2 || to.assigned) return item;
  const seenBy = to.who.filter((p) => {
    const read = reads?.get(p.id);
    return !!read && !isUnread(item, read);
  });
  return { ...item, to: { ...to, seenBy } };
}
