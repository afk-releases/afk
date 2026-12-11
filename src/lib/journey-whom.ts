import type { Standing } from "./domain/activity";
import type { Actor, RoleScope, Whom } from "./domain/jobs";
import type { Todo } from "./domain/todos";
import { askeesOf } from "./deferred-questions";
import { addresseesOf, canActOn, type ActOn, type Address } from "./owners";
import { isAdminAt, keptRoleWorld } from "./roles";
import { amendmentIdsFor } from "./store/bound/amendments";
import { openDeferredQuestionsFor } from "./store/bound/deferred-questions";
import { getInboxAssignment } from "./store/bound/inbox-assignments";
import { getTodo } from "./store/bound/products";
import { POLICY_APPROVERS, waitsOn } from "./waiting-on";

/** The Admins, as a hold's step names them to anyone its Inbox item isn't for (AFK-13961). */
export const ADMINS: Whom = { group: "the Admins" };

/**
 * Whom an open todo's journey waits on, where it waits on a person's act
 * (AFK-13961), as its Inbox item is addressed (`addressOf` in
 * `inbox-address.ts`): a hold's assignee where someone assigned it, else an
 * ask's owner where they are an Admin at its product, else the Admins, and
 * a trust todo's Policy approvers; a Do parked on a Security standard
 * amendment the same as that trust todo; a stored question, a sitting or a
 * card in Needs you the person `waitsOn` gives, or null. Undefined where it
 * waits on no person's act. A group carries `you` where `reader`, the person
 * reading, is among those it reaches, as the Inbox would show them the item;
 * so only a group read for a person reads who holds what. Each reader's
 * words come from `whomName`.
 */
export async function journeyWhom(todo: Todo, standing: Standing | null, reader: string | null = null): Promise<Actor | Whom | null | undefined> {
  if (todo.state !== "open") return undefined;
  if (standing?.kind === "held") return await holdWhom(todo, reader);
  const wait = todo.waitOn && !todo.waitMetAt ? todo.waitOn : null;
  if (wait?.kind === "guardrail" && wait.amendment) return await amendmentWhom(wait.amendment.ref, todo.productId, reader);
  return waitsOnAnswer(wait, standing) ? await answerWhom(todo) : undefined;
}

/** A hold's: an ask's or a trust todo's, as its Inbox item is addressed; a linked todo waits on no person here. */
async function holdWhom(todo: Todo, reader: string | null): Promise<Actor | Whom | undefined> {
  const scope: RoleScope = { kind: "product", id: todo.productId };
  if (todo.hold === "ask") return await yoursIn(await askWhom(todo, scope), { kind: "admins", scope }, reader);
  if (todo.hold !== "trust") return undefined;
  return await yoursIn(await trustWhom(todo.id, scope), { kind: "group", group: "policy", scope }, reader);
}

/** A Security standard amendment's, by its trust todo's ref: that trust todo's, at its product. */
async function amendmentWhom(ref: string, productId: string, reader: string | null): Promise<Actor | Whom> {
  const trust = await getTodo(ref);
  const scope: RoleScope = { kind: "product", id: trust?.productId ?? productId };
  return await yoursIn(trust ? await trustWhom(trust.id, scope) : POLICY_APPROVERS, { kind: "group", group: "policy", scope }, reader);
}

/** Whether it waits on an answer: a Do parked on a stored question or a sitting, or a card in Needs you. */
function waitsOnAnswer(wait: Todo["waitOn"], standing: Standing | null): boolean {
  if (wait?.kind === "card" || wait?.kind === "sitting") return true;
  return standing?.kind === "activity" && standing.column === "needs_you";
}

/** The person its oldest stored question naming anyone is for, else its owner, else nobody (`waitsOn`). */
async function answerWhom(todo: Todo): Promise<Actor | null> {
  const askee = (await askeesOf(await openDeferredQuestionsFor(todo.id), (q) => q.todoId)).get(todo.id) ?? null;
  return waitsOn({ askee, owner: todo.owner });
}

/**
 * A group, marked `you` where the reader is among the people its address
 * reaches; one nobody holds reaches its scope's Admins, as `addressed`
 * sends the Inbox item to them. Anything else as it is.
 */
async function yoursIn(whom: Actor | Whom, address: Extract<Address, { scope: RoleScope }>, reader: string | null): Promise<Actor | Whom> {
  if (!reader || !("group" in whom)) return whom;
  const world = await keptRoleWorld();
  const reached = addresseesOf(address, world);
  const people = reached.length > 0 ? reached : addresseesOf({ kind: "admins", scope: address.scope }, world);
  return people.includes(reader) ? { ...whom, you: true } : whom;
}

/** An ask's: its owner where they are an Admin at its scope (AFK-13838), else the Admins, or whom an Admin assigned it to (AFK-13841). */
async function askWhom(todo: Todo, scope: RoleScope): Promise<Actor | Whom> {
  if (todo.owner && isAdminAt(await keptRoleWorld(), todo.owner.id, scope)) return todo.owner;
  return (await assignee(`ask:${todo.id}`, { kind: "admins", scope })) ?? ADMINS;
}

/** A trust todo's: its Policy approvers, or whom its newest amendment was assigned to. */
async function trustWhom(trustId: string, scope: RoleScope): Promise<Actor | Whom> {
  const [newest] = await amendmentIdsFor(trustId);
  if (!newest) return POLICY_APPROVERS;
  return (await assignee(`amendment:${newest}`, { kind: "group", group: "policy", scope, asker: null, need: "admin" })) ?? POLICY_APPROVERS;
}

/** The person an item is assigned to, where they can still act on it (`withAssignment`): who holds what is read only where someone was. */
async function assignee(key: string, on: ActOn): Promise<Actor | null> {
  const assigned = await getInboxAssignment(key);
  return assigned && canActOn(await keptRoleWorld(), assigned.person.id, on) ? assigned.person : null;
}
