import { groupOfCard } from "./card-groups";
import { ownerScopeOf, type InboxItem, type InboxItemBase, type InboxPayload, type InboxRead, type InboxTo } from "./domain/activity";
import { ROLE_OR_GROUP_LABEL, type ApproverGroup, type InboxKind } from "./domain/delivery-chains";
import { type Actor, type RoleScope } from "./domain/jobs";
import { addresseesOf, type Address } from "./owners";
import { sightIn, type RoleWorld } from "./roles";
import { isUnread } from "./inbox-unread";
import { seesAll, seesOwner, type Sight } from "./sight";

/**
 * Who each Inbox item waits on (AFK-1040, P5 of the multi-user plan), and
 * how one reader's Inbox is cut from the shared one.
 *
 * The Inbox is read once for everyone (`sharedInbox`), and this pass names
 * on each item who it is addressed to and the people that reaches:
 *
 * - a question or a stuck session: its work's **owner**, or everyone who
 *   **steers** at its scope while the work is unowned, the first of whom to
 *   answer owns it;
 * - a stored delivery card or a declared tool's card on prd: the scope's
 *   **Production approvers**, and a policy write's card or an Ops policy
 *   amendment its **Policy approvers**, who alone may press it (AFK-1041);
 * - a held setting: the **Guardrail approvers** at its scope but its asker;
 * - an ask, whose steps need accounts an Admin holds, an alert about the
 *   machine or a product, and a held guardrail change behind a Security lead
 *   that is off: the scope's **Admins**;
 * - a ready demo, a device check, a journey, a still or a let-through:
 *   everyone who steers at its product, none of whom takes it by answering
 *   (AFK-13836);
 * - a sign-in that Identity Center ended: its account's **holder** alone
 *   (AFK-8032), who alone can sign in again.
 *
 * Each reader is then sent only the items addressed to them: *For you*
 * where they are its only addressee, *Your groups* where others are too,
 * each with the reason why. A Mac's one person is every item's only
 * addressee, so a Mac's Inbox is all For you, as it was.
 */

/** Who an item is addressed to, by kind, and the scope it is at. */
export interface AddressFacts {
  /** The owner of the work it is about, for a question or a stuck session; undefined for other kinds. */
  owner?: Actor | null;
}

/** An item's scope: its product's, its client's where a client owns it, or All clients where nothing does. */
function scopeOf(item: InboxItemBase): RoleScope {
  return ownerScopeOf(item) ?? { kind: "all" };
}

/**
 * What `itemReaches` reads of an item: its kind, whose it is (`ownerScopeOf`),
 * and the people it is addressed to, where it is addressed. A History stay
 * keeps people only for a held setting, so every other stay is read as
 * addressed to nobody in particular.
 */
export interface ReachFacts {
  kind: InboxKind;
  owner: RoleScope | null;
  /** Its addressees; null or absent where it is addressed to nobody in particular. */
  people?: readonly string[] | null;
}

/** What `itemReaches` reads of a live item. */
export function reachFactsOf(item: Pick<InboxItemBase, "kind" | "product" | "client" | "to">): ReachFacts {
  return { kind: item.kind, owner: ownerScopeOf(item), people: item.to?.people ?? null };
}

/**
 * Whether an Inbox item is this person's to see (AFK-2031): the one rule the
 * list, the badge, Overview's Needs you, the pushes and History each read,
 * named apart from `roles.ts`'s `reaches`, which is a role's. Four cases:
 *
 * - a held setting with its addressees: them alone, whatever role they hold
 *   at its scope, since its Guardrail approvers are what it waits on
 *   (AFK-1041, ADR 0079);
 * - a held setting without them, as History's stays from before AFK-2032
 *   keep it: only a reader at All clients;
 * - any other item with its addressees: those of them who read its scope;
 * - any other item without them, as History's other stays keep it: whoever
 *   reads its scope.
 */
export function itemReaches(item: ReachFacts, personId: string | null, sight: Sight): boolean {
  const addressee = !!personId && !!item.people?.includes(personId);
  if (item.kind === "held") return item.people ? addressee : seesAll(sight);
  if (item.people && !addressee) return false;
  return seesOwner(sight, item.owner);
}

/** How an item is addressed, from its kind and its work's owner. */
export function addressOf(item: InboxItem, facts: AddressFacts): Address {
  const scope = scopeOf(item);
  const group = (g: ApproverGroup): Address => ({ kind: "group", group: g, scope });
  switch (item.kind) {
    case "alert":
      // An ended sign-in is its holder's alone to mend (AFK-8032): nobody else can sign in as them.
      if (item.credential?.why === "signedOut" && item.credential.holder) return { kind: "holder", holder: item.credential.holder, account: item.credential.accountName };
      return { kind: "admins", scope };
    // A reset is pressed on claude.ai as the account (AFK-10638): its holder's alone, or the Admins' where nobody holds it.
    case "reset":
      if (item.reset?.holder) return { kind: "holder", holder: item.reset.holder, account: item.reset.accountName };
      return { kind: "admins", scope };
    case "ask":
    // Only an Admin at All clients may add or switch an account (AFK-1040).
    case "limit":
    // A held change behind a Security lead that is off (AFK-2863): only an Admin of the product switches it on.
    case "guardrail":
      return { kind: "admins", scope };
    case "amendment":
      return group("policy");
    case "held":
      return group("guardrail");
    case "demo":
    // A proposal is the product's to steer (AFK-1951): its routes need steer.
    case "proposal":
    // So is What to place next (AFK-1952).
    case "place_next":
      return { kind: "steer", scope };
    case "question": {
      const card = item.question?.card;
      const g = card ? groupOfCard(card.tool, card.proposal) : null;
      if (g) return group(g);
      break;
    }
  }
  return facts.owner ? { kind: "owner", owner: facts.owner } : { kind: "steer", scope };
}

/**
 * An item's `to`: its address as the client reads it, and the people it
 * reaches. One addressed to a group nobody at its scope holds reaches the
 * scope's Admins instead (AFK-2912), so it never waits unseen; the gate still
 * takes an answer only from the group. So does one whose owner holds no role
 * at its scope (AFK-2031), whom no reader of the Inbox would show it.
 */
export function addressed(item: InboxItem, address: Address, world: RoleWorld): InboxTo {
  // A held setting is never its asker's to approve (AFK-1041).
  const reached = (a: Address) => addresseesOf(a, world).filter((id) => id !== item.held?.askedBy?.id);
  let people = reached(address);
  const unheld = address.kind === "group" && people.length === 0;
  if (unheld) people = reached({ kind: "admins", scope: address.scope });
  // An owner who holds no role at the item's scope any more can't read it there (AFK-2031): its scope's Admins can, and reassign it.
  const scope = scopeOf(item);
  const ownerAway = address.kind === "owner" && world.hub && !seesOwner(sightIn(world, address.owner.id), scope);
  if (ownerAway) people = reached({ kind: "admins", scope });
  // A Mac's one person holds every account there (AFK-8032), whoever its record names.
  if (address.kind === "holder" && !world.hub) people = reached({ kind: "admins", scope });
  return {
    kind: address.kind,
    ...(address.kind === "holder" ? { account: address.account } : {}),
    owner: address.kind === "owner" ? address.owner : null,
    group: address.kind === "group" ? address.group : null,
    scope: item.product?.name ?? item.client?.name ?? "All clients",
    // Only a question or a stuck session is taken by its first answer: a device check, a journey, a still or a let-through takes nothing (AFK-13836).
    unowned: address.kind === "steer" && (item.kind === "question" || item.kind === "stuck"),
    people,
    ...(unheld ? { unheld: true } : {}),
    ...(ownerAway ? { ownerAway: true } : {}),
  };
}

/** Whether a group-addressed item's group is held by nobody at its scope, read as `addressed` reads it. */
export function nobodyHolds(group: ApproverGroup, scope: RoleScope, world: RoleWorld): boolean {
  return addresseesOf({ kind: "group", group, scope }, world).length === 0;
}

/**
 * What the storing call says where a card's approver group has nobody in it
 * at its product (AFK-2912): that nobody can answer it yet, and where it
 * shows meanwhile. Null where the card has no group, a member holds it, or
 * on a Mac, whose one person holds every group.
 */
export async function nobodyToAnswer(productId: string, tool: string, proposal: unknown): Promise<string | null> {
  const group = groupOfCard(tool, proposal);
  if (!group) return null;
  const { loadRoleWorld } = await import("./roles");
  const world = await loadRoleWorld();
  if (!world.hub) return null;
  if (!nobodyHolds(group, { kind: "product", id: productId }, world)) return null;
  const name = (await (await import("./store/bound/products")).getProduct(productId))?.name ?? "this product";
  const label = ROLE_OR_GROUP_LABEL[group];
  return `Nobody holds ${label} at ${name}, so nobody can answer this card yet. It shows in the Inbox of ${name}'s Admins, flagged so, until somebody is made ${label} on People. Say so to whoever is waiting on it, rather than waiting unseen.`;
}

/** Where an item sits for one reader, and why it is theirs; null where it isn't addressed to them. */
export function placeFor(item: InboxItemBase, personId: string): { tab: "you" | "groups"; why: string } | null {
  const to = item.to;
  if (!to) return { tab: "you", why: "" };
  if (!to.people.includes(personId)) return null;
  const alone = to.people.length === 1;
  const ref = item.ref ?? "it";
  const group = to.group ? ROLE_OR_GROUP_LABEL[to.group] : "";
  if (to.kind === "owner" && to.ownerAway) {
    const owner = to.owner?.name ?? "Its owner";
    return alone
      ? { tab: "you", why: `For you · ${owner} owns ${ref} but holds no role at ${to.scope}` }
      : { tab: "groups", why: `Waiting on Admins of ${to.scope} · ${owner} owns ${ref} but holds no role there` };
  }
  if (to.kind === "owner") return { tab: "you", why: `For you · you own ${ref}` };
  if (to.kind === "holder") return { tab: "you", why: `For you · you hold ${to.account ?? "it"}` };
  if (to.kind === "admins") {
    return alone
      ? { tab: "you", why: `For you · only an Admin of ${to.scope} can do it` }
      : { tab: "groups", why: `Waiting on Admins of ${to.scope}` };
  }
  if (to.kind === "group" && to.unheld) {
    const but = item.held ? ` but ${item.held.askedByName}, who asked` : "";
    const why = `No ${group} at ${to.scope}${but} · add one on People`;
    return { tab: alone ? "you" : "groups", why };
  }
  if (to.kind === "group" && item.held) {
    return alone
      ? { tab: "you", why: `For you · the only Guardrail approver but ${item.held.askedByName}, who asked` }
      : { tab: "groups", why: `Waiting on Guardrail approvers but ${item.held.askedByName} · ${to.scope}` };
  }
  if (to.kind === "group") {
    return alone
      ? { tab: "you", why: `For you · you are ${to.scope}'s only ${group}` }
      : { tab: "groups", why: `Waiting on ${group}s · ${to.scope}` };
  }
  if (!to.unowned) {
    return alone ? { tab: "you", why: `For you · only you steer ${to.scope}` } : { tab: "groups", why: `Waiting on anyone who steers ${to.scope}` };
  }
  return alone
    ? { tab: "you", why: "For you · unowned, and you are the only one who can answer" }
    : { tab: "groups", why: "Unowned · the first to answer owns it" };
}

/**
 * One reader's Inbox from the shared one (AFK-1040): only the items
 * addressed to them, each placed in For you or Your groups with its reason,
 * and read or unread as they have opened it.
 */
export function inboxFor<T extends InboxItemBase>(inbox: { items: T[] }, personId: string, reads: Map<string, InboxRead>): { items: T[] } {
  const items: T[] = [];
  for (const item of inbox.items) {
    const place = placeFor(item, personId);
    if (!place) continue;
    items.push({ ...item, tab: place.tab, why: place.why, unread: isUnread(item, reads.get(item.key)) });
  }
  return { ...inbox, items };
}

/** The keys of the items in one reader's For you, which the badge, the tab's title and the phone's bubble count. */
export function forYouKeys(inbox: InboxPayload): string[] {
  return inbox.items.filter((i) => (i.tab ?? "you") === "you").map((i) => i.key);
}
