import { getInboxStay, listInboxHistory } from "./store/bound/inbox-pushes";
import { ownerScopeOf, type InboxItem, type InboxStay } from "./domain/activity";
import { inboxItemAt } from "./scope";
import { seesOwner, type Sight } from "./sight";
import { settleNoticeRows } from "./notices";
import { itemReaches } from "./inbox-address";
import { guestCut } from "./guest-inbox";
import { rulesNow } from "./redaction-rules";

/**
 * The Inbox's *History* (AFK-790, Decided 22): every stay an item made in
 * *Needs you*, newest first by when it left, a page at a time. Each row is
 * the one written onto its stay as it left, so this reads one table and
 * nothing else: it is fetched when the tab is opened or scrolled, never on a
 * change to the board, and it grows for good without costing *Needs you*'s
 * live read anything.
 */
export const HISTORY_PAGE = 50;

/**
 * One page of History, and the cursor for the next, or null at its end.
 * `products` is the scope's (AFK-829), and `client` the client it is, where
 * it is one: only the stays `inboxItemAt` places there are listed (AFK-2031), read on through the table until a page is full, so a
 * scope's pages are never short for what other products filled them with.
 * `reader` is a hub person's (AFK-2032), cut as the live Inbox cuts them;
 * null reads every stay, as a Mac's one person does.
 */
export async function readHistory(
  cursor: string | null,
  limit = HISTORY_PAGE,
  products: Set<string> | null = null,
  reader: HistoryReader | null = null,
  client: string | null = null,
): Promise<{ items: InboxItem[]; next: string | null }> {
  let before = parseCursor(cursor);
  const items: InboxItem[] = [];
  for (;;) {
    const stays = await listInboxHistory(before, limit + 1);
    const page = stays.slice(0, limit);
    for (const stay of page) {
      const item = historyItem(stay);
      if (!item || !listedAt(stay, item, products, client, reader) || !seenBy(stay, reader)) continue;
      items.push(asReaderReads(stay, item, reader));
      if (items.length === limit) {
        const more = stay !== page.at(-1) || stays.length > limit;
        await settleNoticeRows(items);
        return { items, next: more && stay.goneAt ? `${stay.goneAt}~${stay.id}` : null };
      }
    }
    const last = page.at(-1);
    if (stays.length <= limit || !last?.goneAt) {
      await settleNoticeRows(items);
      return { items, next: null };
    }
    before = { goneAt: last.goneAt, id: last.id };
  }
}

/**
 * One History row by its stay (AFK-3452), wherever it sits in History's
 * pages: what a link to `?tab=history&item=stay:<id>` opens. Null where the
 * stay has not left, or is out of the scope's products, as `readHistory`
 * would never list it.
 */
export async function readHistoryStay(id: string, products: Set<string> | null = null, reader: HistoryReader | null = null, client: string | null = null): Promise<InboxItem | null> {
  const stay = await getInboxStay(id);
  const item = stay ? historyItem(stay) : null;
  if (!item || !listedAt(stay!, item, products, client, reader) || !seenBy(stay!, reader)) return null;
  // A notice's row reads as it stands now (AFK-7227): Written · Undo available, Written, or Undone.
  await settleNoticeRows([item]);
  return asReaderReads(stay!, item, reader);
}

/** A stay as its reader reads it: cut as the live Inbox cut it for a Guest it reached (AFK-14304), as it is for anyone else. */
function asReaderReads(stay: InboxStay, item: InboxItem, reader: HistoryReader | null): InboxItem {
  return reader?.personId && stay.row?.guests?.includes(reader.personId) ? guestCut(item, rulesNow(), reader.personId) : item;
}

/**
 * Whether a stay lists at the scope: where `inboxItemAt` places it, or, for
 * the Guest it reached, at the client they reached it at (AFK-14304), since
 * no product of it is theirs.
 */
function listedAt(stay: InboxStay, item: InboxItem, products: Set<string> | null, client: string | null, reader: HistoryReader | null): boolean {
  const row = stay.row;
  if (reader?.personId && row?.guests?.includes(reader.personId) && row.guestClient) return products === null || row.guestClient === client;
  return inboxItemAt(item.product?.id ?? null, item.client?.id ?? null, products, client, row?.places);
}

/** Who reads History on a hub (AFK-2032): their sight, and their person id where they have one. */
export interface HistoryReader {
  sight: Sight;
  personId: string | null;
}

/**
 * Whether a reader sees a stay, by the rule the live Inbox reads (`itemReaches`,
 * AFK-2031), from what the stay keeps: its owner, its product's or else its
 * client's (AFK-8606), and All clients where it has neither; and a held
 * setting's addressees, which alone see it. Only a held setting's stay keeps
 * its addressees, so any other is seen by whoever reads its scope. A held
 * setting's stay from before its addressees were kept (AFK-2032) is read so
 * too.
 */
function seenBy(stay: InboxStay, reader: HistoryReader | null): boolean {
  if (!reader) return true;
  const row = stay.row;
  if (!row) return seesOwner(reader.sight, null);
  return itemReaches(
    { kind: row.kind, owner: ownerScopeOf(row), people: row.kind === "held" ? (row.toPeople ?? null) : null, ...(row.under ? { under: row.under } : {}), ...(row.guests ? { guests: row.guests } : {}) },
    reader.personId,
    reader.sight,
  );
}

function parseCursor(cursor: string | null): { goneAt: string; id: string } | null {
  const cut = cursor?.lastIndexOf("~") ?? -1;
  if (!cursor || cut <= 0) return null;
  return { goneAt: cursor.slice(0, cut), id: cursor.slice(cut + 1) };
}

/**
 * A stay as a History row: its own key (`stay:<id>`, since an asker can have
 * many), dated by when it left, read, and saying how it settled — or only
 * that it left, where its source could not say how.
 */
export function historyItem(stay: InboxStay): InboxItem | null {
  if (!stay.row || !stay.goneAt) return null;
  // Its addressees are for the cut alone (AFK-2032).
  const { toPeople: _toPeople, places: _places, under: _under, guests: _guests, guestClient: _guestClient, ...row } = stay.row;
  return {
    ...row,
    client: row.client ?? null,
    key: `stay:${stay.id}`,
    at: stay.goneAt,
    due: null,
    unblocks: [],
    behind: 0,
    unread: false,
    settled: stay.row.settled ?? { how: "No longer needs you", at: null, then: "" },
  };
}
