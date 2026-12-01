import { NextResponse } from "next/server";
import { readHistory, readHistoryStay } from "@/lib/inbox-history";
import { sightFrom } from "@/lib/access";
import { personFrom, personIdOf } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

/**
 * The Inbox's *History* (AFK-790): a page of the stays that left *Needs
 * you*, newest first. `?before=` is the `next` of the page before, and
 * `?product=` the scope's products (AFK-829), with `?client=` the client
 * where the scope is one, so a client's own stay shows there (AFK-2031). Read
 * when the tab is opened or scrolled, never on a nudge. `?stay=` reads the
 * one row a link names, wherever it sits (AFK-3452), in the same scope and
 * the same shape: one item, or none. Each reader is sent what the live
 * Inbox sent them (`itemReaches`, AFK-2031): a stay at a scope they read, or
 * a held setting where they are its addressee.
 */
export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const before = params.get("before");
  // The scope's products (AFK-829): present, even empty, means scoped.
  const product = params.get("product");
  const products = product === null ? null : new Set(product.split(",").filter(Boolean));
  const client = params.get("client");
  const reader = { sight: sightFrom(req), personId: personIdOf(personFrom(req)) };
  const stay = params.get("stay");
  if (stay !== null) {
    const item = stay.length <= 200 ? await readHistoryStay(stay, products, reader, client) : null;
    return NextResponse.json({ items: item ? [item] : [], next: null });
  }
  return NextResponse.json(await readHistory(before && before.length <= 200 ? before : null, undefined, products, reader, client));
}
