import type { InboxItem, InboxPush } from "./domain/activity";

/** Whether an Inbox row is unread, below `inbox.ts` and `inbox-address.ts`, so the address never loads the Inbox for it (AFK-5217). */

/** A row is unread until its item is opened, and again once it arrives anew: a new batch from its asker (Decided 10, 15). */
export function isUnread(item: Pick<InboxItem, "at">, record: Pick<InboxPush, "openedAt"> | undefined): boolean {
  const opened = record?.openedAt ?? null;
  return opened === null || Date.parse(opened) < Date.parse(item.at);
}
