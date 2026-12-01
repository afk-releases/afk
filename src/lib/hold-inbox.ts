import { amendmentIdsFor, getAmendment } from "./store/bound/amendments";
import { newestInboxStayOf } from "./store/bound/inbox-pushes";
import type { HoldInbox } from "./domain/route-contracts";
import type { Todo } from "./domain/todos";

/**
 * Where an ask or a trust todo stands in the Inbox (AFK-3452, Decided 7 of
 * AFK-3411's plan): its newest stay over every key it has had (an ask's one,
 * a trust todo's one per amendment), and on a trust todo the amendment that
 * stay names. Null on any other todo. Read for its own page and pane alone,
 * never for a list.
 */
export async function holdInboxOf(todo: Pick<Todo, "id" | "hold">): Promise<HoldInbox | null> {
  if (todo.hold === "ask") return { stay: stayOf(await newestInboxStayOf([`ask:${todo.id}`])), amendment: null };
  if (todo.hold !== "trust") return null;
  const ids = await amendmentIdsFor(todo.id);
  const stay = stayOf(await newestInboxStayOf(ids.map((id) => `amendment:${id}`)));
  // The amendment its newest stay names, or its newest where none has reached the Inbox yet.
  const id = stay ? stay.key.slice("amendment:".length) : ids[0];
  const amendment = id ? await getAmendment(id) : null;
  return { stay, amendment: amendment ? { id: amendment.id, pending: amendment.outcome === null } : null };
}

function stayOf(stay: Awaited<ReturnType<typeof newestInboxStayOf>>): HoldInbox["stay"] {
  if (!stay) return null;
  const open = stay.goneAt === null;
  return {
    id: stay.id,
    key: stay.key,
    arrivedAt: stay.arrivedAt,
    open,
    // With what followed, so a trust todo's page says why an amendment wasn't written (AFK-10265).
    settled: open ? null : stay.row?.settled ? `${stay.row.settled.how}${stay.row.settled.then ?? ""}` : "No longer needs you",
  };
}

/**
 * Where a hold's page goes back to when it was arrived at cold (Decided 7):
 * the Inbox at its product, on its item while that waits on you, on its
 * History row once it has settled, and on the list where it has no stay.
 */
export function holdBackHref(productSlug: string, hold: HoldInbox | null): string {
  const inbox = `/p/${encodeURIComponent(productSlug)}/inbox`;
  const stay = hold?.stay;
  if (!stay) return inbox;
  if (stay.open) return `${inbox}?item=${encodeURIComponent(stay.key)}`;
  return `${inbox}?tab=history&item=${encodeURIComponent(`stay:${stay.id}`)}`;
}
