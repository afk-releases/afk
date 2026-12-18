import { groupOfCard } from "./card-groups";
import { AMENDMENT_SUBJECT } from "./domain/amendments";
import { MARKED_KINDS, ownerScopeOf, type InboxItem } from "./domain/activity";
import type { Actor, RoleScope } from "./domain/jobs";
import type { ActOn } from "./owners";

/**
 * What an assign key names (AFK-13841): the approval or the ask behind it,
 * read from its own row rather than the whole Inbox, so a press costs the
 * same however busy the board is. The rule for who can act is the one the
 * Inbox addresses the item by (`addressOf`), narrowed to those its route
 * lets press: an amendment its Policy approvers who are Admins there, a
 * held setting its Guardrail approvers but its asker, an approval card its
 * tool's group who steer there, and an ask its scope's Admins. Any other
 * kind an assign only marks (`MARKED_KINDS`, AFK-13843) is read from the
 * shared Inbox's kept read, and only someone it already reaches may take it.
 */
export interface Assignable {
  /** Its assign key, as `assignOf` gives it. */
  key: string;
  /** The Inbox item it stands in, whose row a push opens. */
  itemKey: string;
  scope: RoleScope;
  on: ActOn;
  /** What the assignee's push names it as. */
  title: string;
  /** Who it reaches (AFK-13843), where only one of them may be assigned it: a kind an assign only marks. */
  reaches?: string[];
}

/** The open approval or ask a key names, or null where it names none, or one since settled. */
export async function assignableOf(key: string): Promise<Assignable | null> {
  const at = key.indexOf(":");
  const read = READERS[key.slice(0, at)];
  return (read ? await read(key, key.slice(at + 1)) : null) ?? (await markedOf(key));
}

/**
 * An open item of a kind an assign only marks (AFK-13843), by its Inbox key:
 * found in the shared Inbox's last read, which every look reads, so a press
 * reads no more however many kinds there are. None where it has left, is of
 * another kind, or waits on its account's holder alone.
 */
async function markedOf(key: string): Promise<Assignable | null> {
  const [{ sharedInbox }, { assignOfAddressed }] = await Promise.all([import("./inbox"), import("./inbox-address")]);
  const item = (await sharedInbox({ lastRead: true })).items.find((i) => i.key === key && i.settled === null);
  if (!item || !MARKED_KINDS.has(item.kind)) return null;
  const assign = assignOfAddressed(item);
  if (assign?.key !== key) return null;
  return { key, itemKey: key, scope: ownerScopeOf(item) ?? { kind: "all" }, on: assign.on, title: item.subject, reaches: item.to?.people ?? [] };
}

/** Each kind's reader, by the prefix of its assign key. */
const READERS: Record<string, (key: string, id: string) => Promise<Assignable | null>> = {
  ask: async (key, id) => {
    const { getTodo } = await import("./store/bound/products");
    const todo = await getTodo(id);
    if (todo?.hold !== "ask") return null;
    if (todo.state !== "open") return null;
    const scope: RoleScope = { kind: "product", id: todo.productId };
    // Decided from its own address (AFK-13843): one addressed to its owner takes no assign, and its Assign… changes the owner (AFK-13838).
    const [{ addressOf }, { keptRoleWorld }] = await Promise.all([import("./inbox-address"), import("./roles")]);
    const address = addressOf({ kind: "ask", key, product: { id: todo.productId, name: "" }, client: null } as InboxItem, { owner: todo.owner, world: await keptRoleWorld() });
    if (address.kind !== "admins") return null;
    return { key, itemKey: key, scope, on: { kind: "admins", scope, guests: true }, title: todo.title };
  },
  amendment: async (key, id) => {
    const { getAmendment } = await import("./store/bound/amendments");
    const a = await getAmendment(id);
    if (!a || a.outcome !== null) return null;
    const scope: RoleScope = { kind: "product", id: a.productId };
    return { key, itemKey: key, scope, on: { kind: "group", group: "policy", scope, need: "admin" }, title: AMENDMENT_SUBJECT[a.document] };
  },
  held: async (key, id) => {
    const { getHeldSetting } = await import("./store/bound/audit");
    const h = await getHeldSetting(id);
    if (!h || h.settledAt !== null) return null;
    return { key, itemKey: key, scope: h.scope, on: { kind: "group", group: "guardrail", scope: h.scope, asker: h.askedBy?.id ?? null }, title: "a held setting" };
  },
  card: async (key, id) => {
    const { getDeferredQuestion } = await import("./store/bound/deferred-questions");
    const { askerKey } = await import("./store/inbox-cutover");
    const q = await getDeferredQuestion(id);
    const group = q?.answeredAt === null && q.card ? groupOfCard(q.card.tool, q.card.proposal) : null;
    if (!group) return null;
    const scope = questionScope(q!);
    return { key, itemKey: askerKey(q!), scope, on: { kind: "group", group, scope, need: "steer" }, title: q!.question };
  },
};

/** A stored question's scope: its product's, else its client's. */
function questionScope(q: { productId: string | null; clientId: string | null }): RoleScope {
  if (q.productId) return { kind: "product", id: q.productId };
  return q.clientId ? { kind: "client", id: q.clientId } : { kind: "all" };
}

/**
 * Push an approval or an ask to the person it was just assigned to: at
 * once and alone, whatever they have seen of it, since someone pressed to
 * draw their attention. It opens the item's row, and closes as the item
 * leaves the Inbox, as the item's own push does. Never throws.
 */
export async function pushAssigned(item: Assignable, to: string, by: Actor | null): Promise<void> {
  const { notifyInbox } = await import("./push");
  const title = by ? `${by.name} assigned you this` : "Assigned to you";
  const url = `/inbox?item=${encodeURIComponent(item.itemKey)}`;
  await notifyInbox({ title, body: item.title.length > 140 ? `${item.title.slice(0, 139)}…` : item.title, url, tag: `inbox:${item.itemKey}`, keys: [item.itemKey] }, [to]);
}
