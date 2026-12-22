import { groupOfCard } from "./card-groups";
import { assignKeyOf, ownerScopeOf, type InboxAssignment, type InboxItem, type InboxItemBase, type InboxPayload, type InboxPlace, type InboxRead, type InboxTo } from "./domain/activity";
import { ROLE_OR_GROUP_LABEL, type ApproverGroup, type InboxKind } from "./domain/delivery-chains";
import { type Actor, type RoleScope } from "./domain/jobs";
import { addresseesOf, canActOn, type ActOn, type Address } from "./owners";
import { guestOnlyAt, isAdminAt, sightIn, teamGuests, type RoleWorld } from "./roles";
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
 *   answer owns it; a question that names the person it is for, that
 *   person (**named**, AFK-13842), while they steer there;
 * - a stored delivery card or a declared tool's card on prd: the scope's
 *   **Production approvers**, and a policy write's card or an Ops policy
 *   amendment its **Policy approvers**, who alone may press it (AFK-1041);
 * - a held setting: the **Guardrail approvers** at its scope but its asker;
 * - an ask, whose steps need accounts an Admin holds: its **owner** where
 *   they are an Admin at its scope (AFK-13838), and otherwise the scope's
 *   **Admins**;
 * - an alert about the machine or a product, and a held guardrail change
 *   behind a Security lead that is off: the scope's **Admins**;
 * - a ready demo, a device check, a journey, a still or a let-through:
 *   everyone who steers at its product, none of whom takes it by answering
 *   (AFK-13836);
 * - a sign-in that Identity Center ended: its account's **holder** alone
 *   (AFK-8032), who alone can sign in again.
 *
 * Each reader is then sent what is addressed to them and what waits on
 * others at the scopes they read (AFK-13843): *Yours* where it is assigned
 * to them or waits on them alone, *Unclaimed* where it waits on them among
 * others and nobody is assigned, *Others'* where it waits on someone else,
 * each row naming who. A Mac's one person is every item's only addressee,
 * so a Mac's Inbox is all Yours.
 */

/** Who an item is addressed to, by kind, and the scope it is at. */
export interface AddressFacts {
  /** The owner of the work it is about, for a question, a stuck session or an ask; undefined for other kinds. */
  owner?: Actor | null;
  /** Who holds what, which an owned ask reads for whether its owner is an Admin at its scope (AFK-13838). */
  world?: RoleWorld;
  /** The person a stored question names (AFK-13842); null or absent where it names nobody. */
  to?: Actor | null;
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
  /** A team's item (AFK-14296): every product of its client, a role at any of which reads the team (Laurence's answer 6). */
  under?: readonly string[];
  /** Those it reaches as a Guest at its client (AFK-14304), whom no role there lets read it. */
  guests?: readonly string[];
}

/** What `itemReaches` reads of a live item. */
export function reachFactsOf(item: Pick<InboxItemBase, "kind" | "product" | "client" | "to" | "team">): ReachFacts {
  return {
    kind: item.kind,
    owner: ownerScopeOf(item),
    people: item.to?.people ?? null,
    ...(item.team ? { under: item.team.under } : {}),
    ...(item.to?.guests ? { guests: item.to.guests } : {}),
  };
}

/**
 * Whether a reader reads an item's scope: its owner's, or, for a team's
 * item, any product of its client too (AFK-14296, the Security standard's
 * *Scopes*: anyone with a role at a client or at any of its products reads
 * its teams). Nothing else a client owns reaches a reader whose roles are
 * only at its products.
 */
function readsScopeOf(item: ReachFacts, sight: Sight): boolean {
  if (seesOwner(sight, item.owner)) return true;
  return item.kind === "team" && !!item.under?.some((id) => seesOwner(sight, { kind: "product", id }));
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
  // A Guest's own item (AFK-14304): it reached them as a Guest at its client, which no role of theirs reads. A History stay keeps no addressees, only them.
  if (personId && item.guests?.includes(personId) && (!item.people || addressee)) return true;
  if (item.people && !addressee) return false;
  return readsScopeOf(item, sight);
}

/**
 * An ask's address: its steps need accounts an Admin holds (ADR 0078), so
 * it is its owner's alone where they are an Admin at its scope (AFK-13838),
 * and otherwise the scope's Admins'.
 */
function askAddress(facts: AddressFacts, scope: RoleScope): Address {
  const owner = facts.owner;
  if (!owner || !facts.world) return { kind: "admins", scope };
  return isAdminAt(facts.world, owner.id, scope) ? { kind: "owner", owner } : { kind: "admins", scope };
}

/** What a team's holder holds, as "you hold …" and "holds …" say it (AFK-14296). */
export const TEAM_HELD = "this relationship";

/** How a team's item with no holder says so, ahead of who it waits on meanwhile (AFK-14296). */
export const NO_HOLDER = "No holder in afk yet";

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
      return askAddress(facts, scope);
    // A proposed team waits on the asking session's owner where they steer at its client, or else on the client's Admins, as an ask does (AFK-14771).
    case "new_team":
      return facts.owner && facts.world && canActOn(facts.world, facts.owner.id, { kind: "steer", scope }) ? { kind: "owner", owner: facts.owner } : { kind: "admins", scope };
    // A team's item waits on whoever holds the relationship, or on its client's Admins while nobody does (AFK-14296).
    case "team":
      return item.team?.holder ? { kind: "holder", holder: item.team.holder, account: TEAM_HELD } : { kind: "admins", scope };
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
      const asked = questionAddress(item, facts, scope);
      if (asked) return asked;
      break;
    }
  }
  return facts.owner ? { kind: "owner", owner: facts.owner } : { kind: "steer", scope };
}

/**
 * A question's own address where it has one: an approval card's group, or
 * the person a named question is for (AFK-13842). Null for one its work's
 * owner, or everyone who steers while it is unowned, answers.
 */
function questionAddress(item: InboxItem, facts: AddressFacts, scope: RoleScope): Address | null {
  const card = item.question?.card;
  const g = card ? groupOfCard(card.tool, card.proposal) : null;
  if (g) return { kind: "group", group: g, scope };
  return facts.to ? { kind: "named", to: facts.to, owner: facts.owner ?? null, scope } : null;
}

/**
 * An item's `to`: its address as the client reads it, and the people it
 * reaches. One addressed to a group nobody at its scope holds reaches the
 * scope's Admins instead (AFK-2912), so it never waits unseen; the gate still
 * takes an answer only from the group. So does one whose owner holds no role
 * at its scope (AFK-2031), whom no reader of the Inbox would show it.
 */
export function addressed(item: InboxItem, asAddressed: Address, world: RoleWorld): InboxTo {
  const address = stillAsked(asAddressed, world);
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
    ...whoseWork(address),
    group: address.kind === "group" ? address.group : null,
    scope: item.product?.name ?? item.client?.name ?? "All clients",
    // Only a question or a stuck session is taken by its first answer: a device check, a journey, a still or a let-through takes nothing (AFK-13836).
    unowned: address.kind === "steer" && (item.kind === "question" || item.kind === "stuck"),
    people,
    ...(unheld ? { unheld: true } : {}),
    ...(ownerAway ? { ownerAway: true } : {}),
  };
}

/**
 * A named question's address where its person still steers at its scope
 * (AFK-13842); one who no longer does can't answer it, so it waits on its
 * work's owner, as one naming nobody does. Any other address as it is.
 */
function stillAsked(address: Address, world: RoleWorld): Address {
  if (address.kind !== "named" || canActOn(world, address.to.id, { kind: "steer", scope: address.scope })) return address;
  // A Guest at the question's client may be asked too (AFK-14304), and answers it as theirs.
  if (guestOnlyAt(world, address.to.id, address.scope)) return address;
  return address.owner ? { kind: "owner", owner: address.owner } : { kind: "steer", scope: address.scope };
}

/**
 * An item's `to` with who it reaches as a Guest at its client (AFK-14304):
 * a team's item also reaches its people who hold Guest there, each in
 * Yours, and its holder where they hold Guest; a named question its person
 * where they hold Guest. An Ask assigned to a Guest says so as it is
 * assigned (`withAssignment`). Any other item as it is.
 */
export function withGuests(item: Pick<InboxItemBase, "kind" | "product" | "client" | "team">, to: InboxTo, world: RoleWorld): InboxTo {
  if (item.kind === "team" && item.team && item.client) {
    const scope: RoleScope = { kind: "client", id: item.client.id };
    const members = teamGuests(world, { id: item.team.id, clientId: item.client.id }).filter((id) => !to.people.includes(id));
    const people = [...to.people, ...members];
    const guests = people.filter((id) => guestOnlyAt(world, id, scope));
    return guests.length ? { ...to, people, guests, guestClient: item.client.id, ...(members.length ? { members } : {}) } : to;
  }
  const scope = ownerScopeOf(item) ?? { kind: "all" as const };
  if (item.kind === "question" && to.kind === "named" && to.to && guestOnlyAt(world, to.to.id, scope)) {
    return { ...to, guests: [to.to.id], ...guestClientOf(world, scope) };
  }
  return to;
}

/** The client a Guest reaches a product's or a client's item at (AFK-14304). */
function guestClientOf(world: RoleWorld, scope: RoleScope): Pick<InboxTo, "guestClient"> {
  const id = scope.kind === "client" ? scope.id : scope.kind === "product" ? world.productClient.get(scope.id) : undefined;
  return id ? { guestClient: id } : {};
}

/** The owner an item's `to` names, and the person a named question is for (AFK-13842). */
function whoseWork(address: Address): Pick<InboxTo, "owner" | "to"> {
  if (address.kind === "named") return { owner: address.owner, to: address.to };
  return { owner: address.kind === "owner" ? address.owner : null };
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

/**
 * What assigning an item records, where it is an approval or an ask
 * (AFK-13841): the key its assignment is kept under, and who can act on it.
 * Null for any other item, whose Assign… changes its work's owner, or none.
 * A stored question's key is its card's, so the next card its asker sends
 * starts unassigned.
 */
export function assignOf(item: Pick<InboxItemBase, "kind" | "key" | "question" | "held">, address: Address): { key: string; on: ActOn } | null {
  const key = assignKeyOf(item, address.kind);
  if (!key) return null;
  // An ask addressed to its owner takes no key (AFK-13838): its Assign… changes the owner, as any todo's does.
  // An ask waits on the Admins; a kind only marked, on them or on anyone who steers (AFK-13843).
  // An Ask may also go to a Guest at its client (AFK-14304).
  if (address.kind === "admins" && item.kind === "ask") return { key, on: { kind: "admins", scope: address.scope, guests: true } };
  if (address.kind === "steer" || address.kind === "admins") return { key, on: { kind: address.kind, scope: address.scope } };
  if (address.kind !== "group") return null;
  return { key, on: { kind: "group", group: address.group, scope: address.scope, asker: item.held?.askedBy?.id ?? null, need: GROUP_NEED[item.kind] } };
}

/**
 * `assignOf` for an item already addressed (`to` set): an ask addressed to
 * its owner takes no key (AFK-13838), whatever the bare address reads, and
 * every other item as its kind addresses it. Approvals and asks read no
 * owner but that one.
 */
export function assignOfAddressed(item: Pick<InboxItem, "kind" | "key" | "question" | "held" | "to" | "product" | "client">): { key: string; on: ActOn } | null {
  if (item.kind === "ask" && item.to?.kind === "owner") return null;
  return assignOf(item, addressOf(item as InboxItem, {}));
}

/** The role an approval's route needs beside its group (`route-manifest.ts`): an amendment's Accept an Admin's, a card's answer a Member's, a held setting's nothing more. */
const GROUP_NEED: Partial<Record<InboxKind, "steer" | "admin">> = { amendment: "admin", question: "steer" };

/**
 * Name on an approval or an ask whom it is assigned to (AFK-13841), where
 * that person can still act on it: one who has since lost the role is
 * passed over, and it waits on the group again.
 */
export function withAssignment(to: InboxTo, assigned: InboxAssignment | undefined, on: ActOn, world: RoleWorld): InboxTo {
  if (!assigned) return to;
  // An Ask assigned to a Guest at its client (AFK-14304): their own item, which reaches them beside its Admins.
  if (on.kind === "admins" && on.guests && guestOnlyAt(world, assigned.person.id, on.scope)) {
    const people = to.people.includes(assigned.person.id) ? to.people : [...to.people, assigned.person.id];
    return { ...to, people, assigned: { person: assigned.person, by: assigned.by, at: assigned.at }, guests: [assigned.person.id], ...guestClientOf(world, on.scope) };
  }
  if (!to.people.includes(assigned.person.id)) return to;
  if (!canActOn(world, assigned.person.id, on)) return to;
  return { ...to, assigned: { person: assigned.person, by: assigned.by, at: assigned.at } };
}

/** Where an item sits for one reader (AFK-13843): its tab, the tab a release before reads, and why, naming who it waits on. */
export interface Placed {
  place: InboxPlace;
  tab: "you" | "groups";
  why: string;
  /** Not addressed to the reader, who reads it in Others' (AFK-13843). */
  onlyReads?: true;
}

/**
 * Where an item sits for one reader, and why (AFK-13843): Yours where it is
 * assigned to them or theirs alone, Unclaimed where they share it with
 * others and nobody is assigned, Others' where it waits on someone else,
 * whether or not they could also act on it. Null where it is neither
 * addressed to them nor read at a scope they read (`seen` false), which
 * `itemShows` decides.
 */
export function placeOf(item: InboxItemBase, personId: string, seen = false): Placed | null {
  const to = item.to;
  if (!to) return { place: "yours", tab: "you", why: "" };
  const addressee = to.people.includes(personId);
  if (!addressee && !seen) return null;
  const assigned = ownPlace(item, personId);
  if (assigned) return addressee ? assigned : { ...assigned, onlyReads: true };
  if (!addressee) return { place: "others", tab: "groups", why: othersWhy(item, personId), onlyReads: true };
  // A team's own people who hold Guest read its item in Yours (AFK-14304, Laurence's answer 3); its holder stays who it waits on.
  if (to.members?.includes(personId)) return { place: "yours", tab: "you", why: `One of ${item.title}'s people · it waits on ${holderName(to)}` };
  const sole = to.people.filter((id) => !besideIt(to, id));
  return sole.length === 1 ? { place: "yours", tab: "you", why: yoursWhy(item) } : { place: "unclaimed", tab: "groups", why: waitingOn(item, personId) };
}

/** A place an item has for one reader whoever else it reaches: blocked on them (AFK-14300), else assigned to someone (AFK-13841). */
function ownPlace(item: InboxItemBase, personId: string): Placed | null {
  return blockedPlace(item, personId) ?? assignedPlace(item, personId);
}

/** The person an Ask is blocked on reads it in Yours, as blocked on them (AFK-14300), whoever it is assigned to; null for anyone else. */
function blockedPlace(item: InboxItemBase, personId: string): Placed | null {
  const blocked = item.to?.blockedOn;
  return blocked?.id === personId ? { place: "yours", tab: "you", why: `Blocked on you · ${blocked.by}'s Ask` } : null;
}

/** Whether someone an item reaches reads it beside whom it waits on: one of a team's people (AFK-14304), or the person an Ask is blocked on (AFK-14300). */
function besideIt(to: InboxTo, personId: string): boolean {
  return to.members?.includes(personId) === true || to.blockedOn?.id === personId;
}

/** An assigned item's place (AFK-13841): the assignee's own, and Others' to everyone else who reads it; null where it is unassigned. */
function assignedPlace(item: InboxItemBase, personId: string): Placed | null {
  const assigned = item.to?.assigned;
  if (!assigned) return null;
  const { person, by } = assigned;
  if (person.id === personId) return { place: "yours", tab: "you", why: by && by.id !== personId ? `Assigned to you by ${by.name}` : "Assigned to you" };
  const from = by ? ` by ${by.id === personId ? "you" : by.name}` : "";
  return { place: "others", tab: "groups", why: `Assigned to ${person.name}${from}` };
}

/** Who a team's item waits on, for one of its people (AFK-14304): its holder, or its client's Admins while it has none. */
function holderName(to: InboxTo): string {
  if (to.kind !== "holder") return `the Admins of ${to.scope}`;
  const holder = to.who?.find((p) => !to.members?.includes(p.id));
  return holder?.name ?? "its holder";
}

/** Why an item waiting on the reader alone is theirs: "Waiting on you · you own AFK-12". */
function yoursWhy(item: InboxItemBase): string {
  const to = item.to!;
  const ref = item.ref ?? "it";
  const group = to.group ? ROLE_OR_GROUP_LABEL[to.group] : "";
  if (to.kind === "owner" && to.ownerAway) return `Waiting on you · ${to.owner?.name ?? "Its owner"} owns ${ref} but holds no role at ${to.scope}`;
  if (to.kind === "owner") return `Waiting on you · you own ${ref}`;
  // A question that names its person (AFK-13842).
  if (to.kind === "named") return to.owner ? `Waiting on you · from ${to.owner.name}'s ${ref}` : `Waiting on you · ${ref} asks you`;
  if (to.kind === "holder") return `Waiting on you · you hold ${to.account ?? "it"}`;
  if (to.kind === "admins" && item.kind === "team") return `${NO_HOLDER} · waiting on you, an Admin of ${to.scope}`;
  if (to.kind === "admins") return `Waiting on you · only an Admin of ${to.scope} can do it`;
  if (to.kind === "group" && to.unheld) return `No ${group} at ${to.scope}${item.held ? ` but ${item.held.askedByName}, who asked` : ""} · add one on People`;
  if (to.kind === "group" && item.held) return `Waiting on you · the only Guardrail approver but ${item.held.askedByName}, who asked`;
  if (to.kind === "group") return `Waiting on you · you are ${to.scope}'s only ${group}`;
  if (!to.unowned) return `Waiting on you · only you steer ${to.scope}`;
  return "Waiting on you · unowned, and you are the only one who can answer";
}

/** Why an item waiting on someone else, and not on the reader, is in their Others': "Waiting on Sam Okafor · owns ACME-118". */
function othersWhy(item: InboxItemBase, personId: string): string {
  const to = item.to!;
  if (to.kind === "owner" && !to.ownerAway) return `Waiting on ${to.owner?.name ?? "its owner"} · owns ${item.ref ?? "it"}`;
  if (to.kind === "named") return `Asked of ${namesOf(to, personId) || "someone"}${to.owner ? ` · ${to.owner.name} owns ${item.ref ?? "it"}` : ""}`;
  if (to.kind === "holder") return `Waiting on ${namesOf(to, personId) || "its holder"} · holds ${to.account ?? "it"}`;
  return waitingOn(item, personId);
}

/**
 * Who a shared item waits on, by name (AFK-13843): "Waiting on Policy
 * approvers: you, Jo Bell", "Waiting on anyone who steers afk: you, Sam
 * Okafor · the first to answer owns it".
 */
function waitingOn(item: InboxItemBase, personId: string): string {
  const to = item.to!;
  const names = namesOf(to, personId);
  const listed = names ? `: ${names}` : "";
  const group = to.group ? ROLE_OR_GROUP_LABEL[to.group] : "";
  if (to.kind === "owner" && to.ownerAway) return `Waiting on Admins of ${to.scope}${listed} · ${to.owner?.name ?? "Its owner"} owns ${item.ref ?? "it"} but holds no role there`;
  if (to.kind === "admins" && item.kind === "team") return `${NO_HOLDER} · waiting on Admins of ${to.scope}${listed}`;
  if (to.kind === "admins" || to.kind === "owner" || to.kind === "holder" || to.kind === "named") return `Waiting on Admins of ${to.scope}${listed}`;
  if (to.kind === "group" && to.unheld) return `No ${group} at ${to.scope}${item.held ? ` but ${item.held.askedByName}, who asked` : ""} · add one on People${names ? ` · ${names}` : ""}`;
  if (to.kind === "group" && item.held) return `Waiting on Guardrail approvers but ${item.held.askedByName}${listed}`;
  if (to.kind === "group") return `Waiting on ${group}s${listed}`;
  if (to.unowned) return `Waiting on anyone who steers ${to.scope}${listed} · the first to answer owns it`;
  return `Waiting on anyone who steers ${to.scope}${listed}`;
}

/** How many people a row names before "and N more" (AFK-13843). */
const NAMED_AT_MOST = 4;

/** The people an item waits on by name, the reader first as "you", then the rest by name: empty where nothing names them. */
function namesOf(to: InboxTo, personId: string): string {
  const who = to.who ?? [];
  const others = who.filter((p) => p.id !== personId).map((p) => p.name).sort((a, b) => a.localeCompare(b));
  const names = who.length > others.length ? ["you", ...others] : others;
  if (names.length <= NAMED_AT_MOST) return names.join(", ");
  return `${names.slice(0, NAMED_AT_MOST - 1).join(", ")} and ${names.length - NAMED_AT_MOST + 1} more`;
}

/**
 * Whether an open item counts for a reader (AFK-13843): in their Yours or
 * Unclaimed, so addressed to them and assigned to nobody else. The one rule
 * the badge, the tab's title, the phone's bubble, the switcher, Overview's
 * Needs you and the Clients' counts read, beside `itemReaches`.
 */
export function countsFor(people: readonly string[], assignee: string | null, personId: string): boolean {
  return people.includes(personId) && (assignee === null || assignee === personId);
}

/**
 * Whether a reader is shown an open item at all (AFK-13843): addressed to
 * them, as `itemReaches` decides, or at a scope they read, which puts it in
 * their Others'. A held setting without its addressees, as History keeps
 * one from before AFK-2032, still shows only at All clients.
 */
export function itemShows(item: ReachFacts, personId: string | null, sight: Sight): boolean {
  if (itemReaches(item, personId, sight)) return true;
  if (!personId || !item.people) return false;
  return readsScopeOf(item, sight);
}

/**
 * One reader's Inbox from the shared one (AFK-1040, AFK-13843): the items
 * `itemShows` gives them, each placed in Yours, Unclaimed or Others' with
 * its reason, and read or unread as they have opened it. `seen` says which
 * of them the reader reads only at their scope rather than as an addressee.
 */
export function inboxFor<T extends InboxItemBase>(inbox: { items: T[] }, personId: string, reads: Map<string, InboxRead>, seen: (item: T) => boolean = () => false): { items: T[] } {
  const items: T[] = [];
  for (const item of inbox.items) {
    const place = placeOf(item, personId, seen(item));
    if (!place) continue;
    items.push({ ...item, ...place, unread: isUnread(item, reads.get(item.key)) });
  }
  return { ...inbox, items };
}

/** The keys of the items in one reader's Yours and Unclaimed, which the badge, the tab's title and the phone's bubble count (AFK-13843). */
export function countedKeys(inbox: InboxPayload): string[] {
  return inbox.items.filter((i) => (i.place ?? "yours") !== "others").map((i) => i.key);
}
