import { ROLE_OR_GROUP_LABEL } from "./domain/delivery-chains";
import type { Actor, OwnerIf, RoleScope } from "./domain/jobs";
import { assignRefusal, ownerFromBody, whoCanActOn, type ActOn } from "./owners";
import { groupsAt, guestOnlyAt, heldBy, keptRoleWorld, roleAt, type HeldRole, type RoleWorld } from "./roles";
import { scopeNames } from "./people-view";

/**
 * What Assign…'s menu reads (AFK-13841), worked out on the server so the
 * menu only draws: who can act on the item, each with the role that lets
 * them, the one it is with now, and, where moving the work would hold its
 * session for an account (AFK-1053), the line that says so. The routes'
 * refusal and this list take who can act from one rule, `assignRefusal`.
 */

/** One person the menu offers. */
export interface AssignPerson {
  id: string;
  name: string;
  /** What lets them act, where: "Admin at Acme Ltd", "Policy approver at acme-shop". */
  role: string;
  /** Where assigning them would hold the session for an account (AFK-1053): what the menu says beside them. */
  holds?: string;
}

/** What a GET on an assign route answers: the menu, as its press draws it. */
export interface AssignMenu {
  /** The owner of the work, or whom the approval or ask is assigned to; null for nobody. */
  current: Actor | null;
  /** The list's heading, saying what its people can do. */
  heading: string;
  /** Everyone who can act on it, by name. */
  people: AssignPerson[];
  /** Whether the reader may name someone not in afk yet, as a team's holder (AFK-14974). */
  pending?: boolean;
}

const HEADING: Record<ActOn["kind"], string> = {
  steer: "People who can answer it",
  group: "People who can approve it",
  admins: "Admins who can do it",
};

/** A scope's name, as the refusal line says it. */
export async function scopeLabel(scope: RoleScope): Promise<string> {
  return (await scopeNames()).label(scope);
}

/**
 * The menu for an item. Its people are those who can act at the item's
 * scope, so a reader who steers there reads nobody they couldn't already
 * read on its People card, and each role names a scope at or above it.
 * `holds` says, for a person, what assigning them would hold.
 */
export async function assignMenu(
  on: ActOn,
  current: Actor | null,
  holds?: (person: Actor) => Promise<string | null>,
  world?: RoleWorld,
): Promise<AssignMenu> {
  const w = world ?? (await keptRoleWorld());
  const { label } = await scopeNames();
  const { listPeople } = await import("./store/bound/people");
  // Every name in one read, however many people can act (2.7).
  const named = new Map((await listPeople()).map((p) => [p.id, p]));
  const people: AssignPerson[] = [];
  for (const id of whoCanActOn(w, on)) {
    const person = named.get(id);
    if (!person) continue;
    const held = on.kind === "group" ? groupsAt(w, id, on.scope).find((g) => g.role === on.group) : (roleAt(w, id, on.scope) ?? guestHeld(w, id, on));
    if (!held) continue;
    const role = `${ROLE_OR_GROUP_LABEL[held.role]} at ${label(held.scope)}`;
    const hold = holds ? await holds({ id, name: person.name }) : null;
    people.push({ id, name: person.name, role, ...(hold ? { holds: hold } : {}) });
  }
  people.sort((a, b) => a.name.localeCompare(b.name));
  return { current, heading: HEADING[on.kind], people };
}

/** Guest at the client of an Ask's scope, where Assign… may name a Guest (AFK-14304): held there, as the menu names it. */
function guestHeld(w: RoleWorld, personId: string, on: ActOn): HeldRole | null {
  if (on.kind !== "admins" || !on.guests || !guestOnlyAt(w, personId, on.scope)) return null;
  return heldBy(w, personId).find((h) => h.role === "guest" && h.scope.kind === "client") ?? null;
}

/** Why the route refuses this person, in afk's words, or null where they can act on it. */
export async function refusalFor(person: Actor, on: ActOn, world?: RoleWorld): Promise<string | null> {
  const { loadRoleWorld } = await import("./roles");
  return assignRefusal(world ?? (await loadRoleWorld()), person, on, await scopeLabel(on.scope));
}

/** What a hold reads beside a person: the account's own words, less the rule's name and whose work it is. */
function holdLine(why: string | null): string | null {
  if (!why) return null;
  const said = why.replace(/^[^:]*: /, "").replace(/, and .*$/, "");
  return `Its session would wait: ${said}`;
}

/**
 * What assigning a session's work to each person would hold (AFK-1053): a
 * Do's is its todo's, judged as the ready sweep judges a start; anything
 * else's its own pool, as its spawn judges it. Read once for the menu.
 */
export async function sessionHolds(sessionId: string): Promise<(person: Actor) => Promise<string | null>> {
  const { getSession } = await import("./store/bound/sessions");
  const session = await getSession(sessionId);
  if (session?.altitude === "todo") return await todoHolds(session.attachId);
  const { readSpawnWorld } = await import("./session-pick");
  const { sessionAccountHold } = await import("./account-holds");
  const spawn = await readSpawnWorld(sessionId);
  return async (person) => holdLine(await sessionAccountHold(sessionId, { ...spawn, owner: person }));
}

/** As `sessionHolds`, for a todo's Do. */
export async function todoHolds(todoId: string): Promise<(person: Actor) => Promise<string | null>> {
  const { getTodo } = await import("./store/bound/products");
  const todo = await getTodo(todoId);
  if (!todo) return async () => null;
  const { readPools } = await import("./pool-read");
  const { rolesOnce } = await import("./session-pick");
  const { todoAccountHold } = await import("./account-holds");
  const pools = await readPools();
  const roles = rolesOnce();
  return async (person) => holdLine(await todoAccountHold({ ...todo, owner: person }, roles, pools));
}

/**
 * What a press made on a stale read hears (AFK-13841): who has it now, and
 * who made the last change where the record holds it, never a guess.
 */
export function assignConflict(now: Actor | null, by: Actor | null): string {
  if (!by) return now ? `It's with ${now.name} now.` : "It's with nobody now.";
  if (!now) return `${by.name} has just assigned it to nobody.`;
  return by.id === now.id ? `${now.name} has just taken it.` : `${by.name} has just assigned it to ${now.name}.`;
}

/** An id or nobody, as an assign's body names a person. */
const isId = (v: unknown): v is string | null => v === null || typeof v === "string";

/**
 * Whom an assign's press saw it with, `from` in its body (AFK-13841): an id,
 * or null for nobody, so the write holds only while that still stands, or
 * nothing where a client before AFK-13841 sent none. An error where it is
 * anything else.
 */
export function fromIn(body: unknown): { from?: string | null } | { error: string } {
  const from = (body as { from?: unknown } | null)?.from;
  if (from === undefined) return {};
  return isId(from) ? { from } : { error: "say from as an id, or null for nobody" };
}

/**
 * A PATCH of a piece of work's owner (AFK-13841): the person it names, who
 * must steer at its scope, written only while `from` still stands, or a 409
 * naming who has it now and who changed it. `write` makes the change, and
 * `changedBy` reads who made the last one.
 */
export async function ownerPatch(
  req: Request,
  scope: RoleScope,
  write: (owner: Actor | null, by: Actor | null, onlyIf: OwnerIf) => Promise<{ owner: Actor | null }>,
  changedBy: () => Promise<Actor | null>,
): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  const from = fromIn(body);
  const owner = await ownerFromBody(body, scope, await scopeLabel(scope));
  const refused = "error" in from ? from : "error" in owner ? owner : null;
  if (refused) return Response.json({ error: refused.error }, { status: 400 });
  const wanted = (owner as { owner: Actor | null }).owner;
  const { actorFrom } = await import("./actor");
  const { owner: now } = await write(wanted, await actorFrom(req), "from" in from ? { from: from.from! } : false);
  if ((now?.id ?? null) === (wanted?.id ?? null)) return Response.json({ owner: now });
  return Response.json({ error: assignConflict(now, await changedBy()), owner: now }, { status: 409 });
}

/** Who last changed a todo's owner, where its history names a person (AFK-3142). */
export async function todoOwnerChangedBy(todoId: string): Promise<Actor | null> {
  const { todoHistoryPage } = await import("./store/bound/todo-history");
  const { entries } = await todoHistoryPage(todoId, 1, 20);
  const by = entries.find((e) => e.field === "owner")?.by;
  return by?.kind === "person" ? { id: by.id, name: by.name ?? "" } : null;
}

/** Who last changed a session's work's owner: its todo's history for a Do, else its newest `owner_changed`. */
export async function sessionOwnerChangedBy(sessionId: string): Promise<Actor | null> {
  const { getSession, lastOwnerChangedBy } = await import("./store/bound/sessions");
  const session = await getSession(sessionId);
  if (session?.altitude === "todo") return await todoOwnerChangedBy(session.attachId);
  return await lastOwnerChangedBy(sessionId);
}
