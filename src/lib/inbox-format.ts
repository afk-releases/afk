import { format } from "date-fns/format";
import { isToday } from "date-fns/isToday";
import { isYesterday } from "date-fns/isYesterday";
import { type InboxItem, type InboxItemBase, type InboxSettled } from "./domain/activity";
import { ROLE_TAB } from "./domain/sessions";
import { roleHref } from "./scope";

/**
 * An Inbox row's time (AFK-760, Decided 2): a clock time today, then
 * "Yesterday", then the day and month, as a mail client reads it.
 */
export function inboxTime(iso: string): string {
  const at = new Date(iso);
  if (isToday(at)) return format(at, "HH:mm");
  if (isYesterday(at)) return "Yesterday";
  return format(at, "d MMM");
}

/**
 * How a settled row says it was settled: "Answered by Sam Okafor at 13:19
 * (Sitting limit)", and "by you" to the reader who did it (AFK-1040).
 */
export function settledLine(settled: InboxSettled, youId: string | null = null): string {
  const by = settled.by ? ` by ${settled.by.id === youId ? "you" : settled.by.name}` : "";
  return `${settled.how}${by}${settled.at ? ` at ${format(new Date(settled.at), "HH:mm")}` : ""}${settled.then}`;
}

/** Who an item is from, as its row reads it: "ACME-170 acme-web Do", "afk ops manager". A single push's title. */
export function fromLine(item: Pick<InboxItem, "from">): string {
  return item.from.trail ? `${item.from.lead} ${item.from.trail}` : item.from.lead;
}

/**
 * The page an Inbox row is a link to (AFK-835): its source's own, so ⌘-click
 * opens that alone in a tab while a plain click opens the item in place. A
 * question is its asker's session; a stuck item the session, or its todo
 * where a parked Do has none on record; an ask its todo; an amendment the
 * trust todo that proposed it; a demo the product manager, whose page holds
 * the stage. A product's page is by its slug, which `slugOf` reads from the
 * chrome's own status; an archived product has none there, and its old link
 * redirects.
 */
export function inboxItemHref(item: InboxItemBase, slugOf: (productId: string) => string | undefined): string | null {
  const session = (id: string) => `/sessions/${encodeURIComponent(id)}`;
  const todo = (ref: string) => `/todos/${encodeURIComponent(ref)}`;
  const role = (job: "product_manager" | "ops_manager") => {
    if (!item.product) return null;
    const slug = slugOf(item.product.id);
    return slug
      ? roleHref(slug, job)
      : `/products/${encodeURIComponent(item.product.id)}?tab=${ROLE_TAB[job]}`;
  };
  switch (item.kind) {
    case "question": {
      const id = item.question?.sessionId ?? item.session?.id;
      return id ? session(id) : item.ref ? todo(item.ref) : null;
    }
    case "stuck": {
      const id = item.stuck?.sessionId ?? item.session?.id;
      return id ? session(id) : item.ref ? todo(item.ref) : null;
    }
    case "ask":
      return item.ref ? todo(item.ref) : null;
    case "amendment":
      return item.ref ? todo(item.ref) : role("ops_manager");
    case "demo":
      return role("product_manager");
    default:
      return null;
  }
}

/** How long an open item has waited, as its row says it (AFK-13843): "40 min", "2 h", "1 d". */
export function waitedFor(iso: string, now: number = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / (24 * 60))} d`;
}

/**
 * Who of those it waits on has opened a shared item, as its row says it
 * (AFK-13843): "seen by Sam Okafor", "seen by you, Jo Bell", "nobody has
 * opened it". Null where nobody shares it, or someone is assigned it.
 */
export function seenLine(item: Pick<InboxItem, "to">, youId: string | null): string | null {
  const seen = item.to?.seenBy;
  if (!seen) return null;
  if (seen.length === 0) return "nobody has opened it";
  const mine = seen.some((p) => p.id === youId);
  return `seen by ${[...(mine ? ["you"] : []), ...seen.filter((p) => p.id !== youId).map((p) => p.name)].join(", ")}`;
}
