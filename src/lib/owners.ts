import { ROLE_OR_GROUP_LABEL, type ApproverGroup } from "./domain/delivery-chains";
import { type Actor, type OwnerIf, type RoleScope } from "./domain/jobs";
import { type HarnessSession } from "./domain/sessions";
import { byPersonIf } from "./domain/todos";
import { groupsAt, guestOnlyAt, isFixtureIdentity, roleAt, type RoleWorld } from "./roles";
import { meets } from "./sight";
import type { OwnerChange } from "./owners-types";
import { noteOwner } from "./session-events";
import { isProofSessionPerson } from "./proof-session";
export type { OwnerChange } from "./owners-types";

/**
 * Owners of work, and who each thing waiting on a person is addressed to
 * (AFK-1040, P5 of the multi-user plan).
 *
 * A todo and an exploration each have an owner, the person accountable for
 * it: whoever filed the todo by hand, or whose session filed it, and whoever
 * started the exploration. A Do's owner is its todo's. Work an agent filed
 * with no person behind it, a role's own finding, an ops manager's ask, a
 * role's own session, is its product's default owner's from the start where
 * the product names one (AFK-13838), and otherwise **unowned**, waiting for
 * everyone who can steer at its scope: the first of them to answer owns it.
 *
 * What waits on a person is addressed one of these ways, and each resolves
 * to the people it reaches at a scope:
 *
 * - **owner**: the work's owner, and nobody else;
 * - **steer**: unowned work, every Member and Admin of the scope;
 * - **admins**: an act only an Admin may do (an ask's steps), every Admin,
 *   though an ask whose owner is an Admin there is the owner's alone;
 * - **group**: an approval, every member of its approver group;
 * - **holder**: an act only an account's holder may do (AFK-8032: signing in
 *   again), that one person;
 * - **named**: a stored question that names the person it is for
 *   (AFK-13842), that person, who may answer it beside its work's owner.
 *
 * An item whose only addressee is the reader, or assigned to them, is in
 * their *Yours*; any other they're among is in *Unclaimed* until someone is
 * assigned it, and anything else at a scope they read in *Others'*
 * (AFK-13843, `placeOf` in `inbox-address.ts`). On a Mac the one person is
 * every item's only addressee, so everything is in Yours.
 */

export type Address =
  | { kind: "owner"; owner: Actor }
  | { kind: "steer"; scope: RoleScope }
  | { kind: "admins"; scope: RoleScope }
  | { kind: "group"; group: ApproverGroup; scope: RoleScope }
  | { kind: "holder"; holder: Actor; account: string }
  | { kind: "named"; to: Actor; owner: Actor | null; scope: RoleScope };

/**
 * Every person the role world knows of: whoever holds anything anywhere, or
 * signed in with groups, and Proof session where it has reach on a fixture
 * board (AFK-9601), so what it may answer is addressed to it too.
 */
export function peopleOf(world: RoleWorld): string[] {
  const ids = new Set<string>();
  if (world.macPersonId) ids.add(world.macPersonId);
  if (world.fixture) ids.add(world.fixture.personId);
  for (const id of world.chartAdminIds) ids.add(id);
  for (const id of world.groups.keys()) ids.add(id);
  for (const g of world.grants) ids.add(g.personId);
  return [...ids];
}

/** The people an address reaches, by id, in a stable order. */
export function addresseesOf(address: Address, world: RoleWorld): string[] {
  if (address.kind === "owner") return [address.owner.id];
  if (address.kind === "holder") return [address.holder.id];
  if (address.kind === "named") return [address.to.id];
  const people = peopleOf(world).sort();
  if (address.kind === "group") {
    return people.filter((id) => groupsAt(world, id, address.scope).some((g) => g.role === address.group));
  }
  const need = address.kind === "admins" ? "admin" : "steer";
  return people.filter((id) => meets(roleAt(world, id, address.scope)?.role ?? null, need));
}

async function db() {
  return {
    ...(await import("./store/bound/people")),
    ...(await import("./store/bound/products")),
    ...(await import("./store/bound/sessions")),
    ...(await import("./store/bound/default-owners")),
  };
}

/** The owner of a session's work: its todo's for a Do, else its own. */
export async function ownerOfSession(session: HarnessSession): Promise<Actor | null> {
  if (session.altitude !== "todo") return session.owner;
  return (await (await db()).getTodo(session.attachId))?.owner ?? null;
}

/** As `ownerOfSession`, by id; null for a session that isn't there. */
export async function ownerOfSessionId(sessionId: string): Promise<Actor | null> {
  return await (await db()).ownerOfSessionWork(sessionId);
}

/** The people an address reaches now, from a fresh read of who holds what. */
export async function addressees(address: Address): Promise<string[]> {
  const { loadRoleWorld } = await import("./roles");
  return addresseesOf(address, await loadRoleWorld());
}

/**
 * Who a session's own pushes and cards wait on, by id: its work's owner, or
 * everyone who steers at its scope while it is unowned.
 */
export async function addresseesOfSession(sessionId: string, world?: RoleWorld): Promise<string[]> {
  const owner = await ownerOfSessionId(sessionId);
  if (owner) return [owner.id];
  const { scopeOfSession } = await import("./scope-of");
  const scope = (await scopeOfSession(sessionId)) ?? { kind: "all" as const };
  const { loadRoleWorld } = await import("./roles");
  return addresseesOf({ kind: "steer", scope }, world ?? (await loadRoleWorld()));
}

/**
 * Make a person the owner of a session's work, or nobody: a Do's todo, or
 * the session itself. With `onlyIf` true it writes only where nobody owns
 * it yet, which is how the first answer takes unowned work, and with
 * `{ from }` only where the owner is still the one an assign's press saw
 * (AFK-13841). The owner after, and whether this changed it.
 */
export async function setOwnerOfSession(
  sessionId: string,
  owner: Actor | null,
  change: OwnerChange,
  onlyIf: OwnerIf = false,
): Promise<{ owner: Actor | null; changed: boolean }> {
  const store = await db();
  const session = await store.getSession(sessionId);
  if (!session) return { owner: null, changed: false };
  if (session.altitude === "todo") return await setOwnerOfTodo(session.attachId, owner, change, onlyIf);
  const before = session.owner;
  const after = (await store.setSessionOwner(sessionId, owner, onlyIf))?.owner ?? null;
  const changed = (before?.id ?? null) !== (after?.id ?? null);
  if (changed) await told([sessionId], after, change);
  return { owner: after, changed };
}

/** As `setOwnerOfSession`, for a todo, whose sessions all read its owner. */
export async function setOwnerOfTodo(
  todoId: string,
  owner: Actor | null,
  change: OwnerChange,
  onlyIf: OwnerIf = false,
): Promise<{ owner: Actor | null; changed: boolean }> {
  const store = await db();
  const todo = await store.getTodo(todoId);
  if (!todo) return { owner: null, changed: false };
  const before = todo.owner;
  // Who made the change (AFK-3142): the reassigning person, or the one whose first answer took it.
  const by = byPersonIf(change.how === "reassigned" ? change.by : owner);
  const after = (await store.setTodoOwner(by, todo.id, owner, onlyIf))?.owner ?? null;
  const changed = (before?.id ?? null) !== (after?.id ?? null);
  if (changed) {
    const sessions = await store.listSessionsFor("todo", todo.id);
    await told(sessions.map((s) => s.id), after, change);
  }
  return { owner: after, changed };
}

/**
 * The first answer to unowned work takes it: the answerer becomes its owner,
 * and its later questions go to them alone. A no-op where somebody already
 * owns it, or nobody answered as a person.
 */
export async function takeUnowned(sessionId: string, person: Actor | null): Promise<void> {
  // Proof session never owns work (AFK-9601, the plan's Decided 12): its answer leaves the work unowned.
  if (!person || (await isProofSessionPerson(person.id))) return;
  // Nor does a Guest, whose answer never makes them the owner (AFK-14304).
  const { scopeOfSession } = await import("./scope-of");
  if (await actsAsGuest(person.id, await scopeOfSession(sessionId))) return;
  await setOwnerOfSession(sessionId, person, { how: "answered" }, true);
}

/** As `takeUnowned`, for a todo: the first Admin to act on an unowned ask owns it, and a Guest never does (AFK-14304). */
export async function takeUnownedTodo(todoId: string, person: Actor | null): Promise<void> {
  if (!person || (await isProofSessionPerson(person.id))) return;
  const todo = await (await db()).getTodo(todoId);
  if (todo && (await actsAsGuest(person.id, { kind: "product", id: todo.productId }))) return;
  await setOwnerOfTodo(todoId, person, { how: "answered" }, true);
}

/** Whether a person acts at a scope only as a Guest (AFK-14304), read afresh. */
async function actsAsGuest(personId: string, scope: RoleScope | null): Promise<boolean> {
  if (!scope) return false;
  const { loadRoleWorld, guestOnlyAt } = await import("./roles");
  return guestOnlyAt(await loadRoleWorld(), personId, scope);
}

/**
 * What setting a product's default owner would move: its open todos and
 * live sessions nobody owns, counted, and the live Dos on those todos, which
 * move with them.
 */
export async function unownedAt(productId: string): Promise<{ todos: number; sessions: number; dos: number }> {
  return await (await db()).unownedCounts(productId);
}

/**
 * Name a product's default owner, or nobody (AFK-13838), as an Admin of the
 * product does on Settings › People. Naming a person also moves to them the
 * open work there that nobody owns, each todo's history recording the
 * Admin's reassign and each live session told as a reassign tells it; a
 * todo or session someone took meanwhile is left with them. Naming nobody
 * moves nothing back. What moved, counted; null where there is no such
 * product.
 */
export async function setDefaultOwner(
  productId: string,
  owner: Actor | null,
  by: Actor | null,
): Promise<{ owner: Actor | null; moved: { todos: number; sessions: number } } | null> {
  const store = await db();
  if (!(await store.writeDefaultOwner(productId, owner))) return null;
  if (!owner) return { owner, moved: { todos: 0, sessions: 0 } };
  const { todos, sessions, tell } = await store.moveUnowned(byPersonIf(by), productId, owner);
  await told(tell, owner, { how: "reassigned", by });
  return { owner, moved: { todos, sessions } };
}

/**
 * Record the change on each session and tell the live ones (AFK-1040): a
 * reassignment reaches a running session as a platform line on its next
 * turn, and the live session's own idea of who to wait for moves now.
 */
async function told(sessionIds: string[], owner: Actor | null, change: OwnerChange): Promise<void> {
  for (const id of sessionIds) await noteOwner(id, owner, change);
}

/**
 * Whom a question asks, beside its work's owner (AFK-13842, the Security
 * standard's limit on answers): `to`, the person it names, and for a
 * question asked live and naming nobody, whether the person pressing is in
 * the session's turn. A stored question names nobody in the turn.
 */
export interface AskedOf {
  to: Actor | null;
  live: boolean;
  inTurn: boolean;
}

/** A question naming nobody, stored: its owner answers, as before AFK-13842. */
export const ASKED_OF_OWNER: AskedOf = { to: null, live: false, inTurn: false };

/**
 * Whether this person may answer what a session asks by the owner's rule
 * (ADR 0005, amended by AFK-1040): its owner, or anyone who steers while it's
 * unowned. Null where they may, else the reason, naming who may.
 */
export function answerRefusal(owner: Actor | null, person: Actor | null, ref: string | null, fixture = false): string | null {
  // Proof session answers owned work on a fixture board too (AFK-9601, Laurence's 1d): the first press wins, and the owner stays.
  if (!owner || !person || owner.id === person.id || fixture) return null;
  return `Only ${owner.name}, who owns ${ref ?? "this work"}, can answer it.`;
}

/**
 * Whether a press the owner's rule refuses is still allowed by whom the
 * question asks (AFK-13842, the Security standard's limit on answers): the
 * person it names, or, for a question asked live that names nobody, anyone
 * in the session's turn. Neither makes them the owner. That each steers at
 * the scope is the answer routes' (`steer` in `route-manifest.ts`), and only
 * a person is in a turn or named. Null where they may, else the reason,
 * naming who may.
 */
export function askedRefusal(owner: Actor, person: Actor, ref: string | null, asked: AskedOf): string | null {
  const work = ref ?? "this work";
  if (asked.to) return asked.to.id === person.id ? null : `Only ${asked.to.name}, whom it asks, or ${owner.name}, who owns ${work}, can answer it.`;
  if (asked.live) return asked.inTurn ? null : `Only ${owner.name}, who owns ${work}, or someone in its turn, can answer it.`;
  return `Only ${owner.name}, who owns ${work}, can answer it.`;
}

/**
 * Who a session's work is waiting on to answer, and whether this person may
 * (ADR 0005, amended by AFK-1040 and AFK-13842): the first press by someone
 * allowed to answer wins, and a press by anyone else is refused with who
 * may. Its owner answers; while it is unowned anyone who steers may, and
 * that answer takes it; the person a question names, and anyone in the turn
 * of a live question naming nobody, answer it as `answerRefusal` says. An
 * approval card is its group's, and who may press it stays as it was until
 * P6 (AFK-1041).
 */
export async function answerGate(
  sessionId: string,
  person: Actor | null,
  asked: AskedOf = ASKED_OF_OWNER,
): Promise<{ refusal: string | null; owner: Actor | null }> {
  const store = await db();
  const session = await store.getSession(sessionId);
  if (!session) return { refusal: null, owner: null };
  const todo = session.altitude === "todo" ? await store.getTodo(session.attachId) : null;
  const owner = todo ? todo.owner : session.owner;
  const ref = todo?.ref ?? session.ref;
  const byOwner = answerRefusal(owner, person, ref, await isProofSessionPerson(person?.id));
  return { refusal: byOwner && owner && person ? askedRefusal(owner, person, ref, asked) : byOwner, owner };
}

/** The person a batch asks by name (AFK-13842), or null where it names nobody: one batch names one person or none (`validateAskQuestions`). */
export function askeeOf(questions: readonly { toPerson?: Actor }[]): Actor | null {
  return questions.find((q) => q.toPerson)?.toPerson ?? null;
}

/**
 * The person `ask_questions`' `to` names (AFK-13842): by their id or, as the
 * briefing's Who's who gives it, their name, matched whole and without case,
 * among the people who steer at the session's scope. An error the agent
 * reads where it names nobody there, someone who can't steer there, or two
 * people of one name.
 */
export async function personNamed(name: string, scope: RoleScope): Promise<{ person: Actor } | { error: string }> {
  const { loadRoleWorld } = await import("./roles");
  const world = await loadRoleWorld();
  const people = await (await db()).listPeople();
  const want = name.trim().toLowerCase();
  const matching = people.filter((p) => p.id === name.trim() || p.name.trim().toLowerCase() === want);
  // A Guest at the scope's client may be asked too (AFK-14304), about their own team or Ask, as Who's who tells a session.
  const steering = matching.filter((p) => canActOn(world, p.id, { kind: "steer", scope }) || guestOnlyAt(world, p.id, scope));
  if (steering.length === 1) return { person: { id: steering[0].id, name: steering[0].name } };
  if (steering.length > 1) {
    return { error: `${steering.length} people who steer here are called ${name.trim()}, so \`to\` can't tell them apart: leave it out to ask your work's owner, and name the person you mean in the question.` };
  }
  const steerers = people.filter((p) => canActOn(world, p.id, { kind: "steer", scope })).map((p) => p.name).sort();
  const who = steerers.length ? `The people who steer here are ${steerers.join(", ")}.` : "Nobody steers here yet.";
  if (matching.length > 0) {
    return { error: `${matching[0].name} doesn't steer here, so couldn't answer it. ${who} Name one of them in \`to\`, or leave it out to ask your work's owner.` };
  }
  return { error: `Nobody called ${name.trim()} is known here. ${who} Name one of them in \`to\`, as the briefing's Who's who gives them, or leave it out to ask your work's owner.` };
}

/**
 * What an assign is about (AFK-13841), and so who can act on it: a piece of
 * work's questions, which anyone who steers at its scope may answer; an
 * approval, its approver group's but whoever asked for it, and only those
 * of them holding the role its route needs (`need`: an amendment's Accept
 * an Admin's, a card's answer a Member's); or an ask, its scope's Admins'.
 */
export type ActOn =
  | { kind: "steer"; scope: RoleScope }
  | { kind: "group"; group: ApproverGroup; scope: RoleScope; asker?: string | null; need?: "steer" | "admin" }
  /** `guests` on an Ask (AFK-14304): Assign… may also name a person who holds Guest at its client, which makes it their own item. */
  | { kind: "admins"; scope: RoleScope; guests?: true };

/**
 * Whether a person can act on what an assign is about, the one rule the
 * assign routes refuse by and their menus list by. Never Proof session
 * (AFK-9601): work handed to it would wait on a proof Do nobody is starting.
 */
export function canActOn(world: RoleWorld, personId: string, on: ActOn): boolean {
  return assignRefusal(world, { id: personId, name: "" }, on, "") === null;
}

/** Everyone who can act on it, by id, in a stable order. */
export function whoCanActOn(world: RoleWorld, on: ActOn): string[] {
  return peopleOf(world).sort().filter((id) => canActOn(world, id, on));
}

/**
 * Why a person can't be assigned it, in afk's words for the press's
 * refusal line, or null where they can. `scope` is the scope's name.
 */
export function assignRefusal(world: RoleWorld, person: Actor, on: ActOn, scope: string): string | null {
  if (isFixtureIdentity(world, person.id)) return `${person.name} is a fixture identity, and owns no work`;
  return on.kind === "group" ? groupRefusal(world, person, on, scope) : roleRefusal(world, person, on, scope);
}

/** An approval's: its group's members but whoever asked for it, holding the role its route needs. */
function groupRefusal(world: RoleWorld, person: Actor, on: Extract<ActOn, { kind: "group" }>, scope: string): string | null {
  if (person.id === on.asker) return `${person.name} asked for it, so can't approve it`;
  const label = ROLE_OR_GROUP_LABEL[on.group];
  if (!groupsAt(world, person.id, on.scope).some((g) => g.role === on.group)) return `${person.name} isn't a ${label} at ${scope}`;
  if (!on.need) return null;
  return roleRefusal(world, person, { kind: on.need === "admin" ? "admins" : "steer", scope: on.scope }, scope);
}

/** Work's or an ask's: whoever steers at its scope, or its Admins. */
function roleRefusal(world: RoleWorld, person: Actor, on: Exclude<ActOn, { kind: "group" }>, scope: string): string | null {
  const role = roleAt(world, person.id, on.scope)?.role ?? null;
  if (meets(role, on.kind === "admins" ? "admin" : "steer")) return null;
  // An Ask may be assigned to a Guest at its client (AFK-14304, the Security standard's *Assigning work*).
  if (on.kind === "admins" && on.guests && guestOnlyAt(world, person.id, on.scope)) return null;
  if (on.kind === "admins") return `${person.name} isn't an Admin of ${scope}`;
  return role ? `${person.name} can only read ${scope}` : `${person.name} holds no role at ${scope}`;
}

/**
 * The owner a reassignment names (AFK-1040): `{ personId }`, a person who
 * steers at the scope, or `{ personId: null }` for nobody. An error to send
 * back where it names no one who could answer the work's questions, in
 * words that say why (AFK-13841); `scopeName` is how they name the scope.
 */
export async function ownerFromBody(body: unknown, scope: RoleScope, scopeName = "this scope"): Promise<{ owner: Actor | null } | { error: string }> {
  const personId = (body as { personId?: unknown } | null)?.personId;
  if (personId === null) return { owner: null };
  if (typeof personId !== "string") return { error: "say personId, or null for nobody" };
  const store = await db();
  const person = await store.getPerson(personId);
  if (!person) return { error: "no such person" };
  // Never Proof session (AFK-9601): work handed to it would wait on a proof Do nobody is starting.
  if (await isProofSessionPerson(person.id)) return { error: `${person.name} is a fixture identity, and owns no work` };
  const { loadRoleWorld } = await import("./roles");
  const refused = assignRefusal(await loadRoleWorld(), { id: person.id, name: person.name }, { kind: "steer", scope }, scopeName);
  if (refused) return { error: refused };
  return { owner: { id: person.id, name: person.name } };
}
