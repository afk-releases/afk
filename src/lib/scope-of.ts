import type { DeferredQuestion } from "./domain/cards";
import type { RoleScope } from "./domain/jobs";
import type { Thing } from "./route-manifest";
import { guestAt, onlyGuest, type Sight } from "./sight";

/**
 * Which scope a thing is in (AFK-1039): the product or client a todo, a
 * session, a design, a document, an epic, an asset, a question, a slide or
 * a landing belongs to, which is what a person's role is checked at. Null where the
 * thing isn't there: the gate passes that only to someone who may act at
 * All clients, whose route gives its 404, and refuses everyone else (AFK-1155).
 *
 * A product's things are at the product; a client's own (a client-wide
 * exploration, a client's documents and designs) at the client. Something
 * owned by a todo, an epic or a session is at that one's scope.
 */

const product = (id: string): RoleScope => ({ kind: "product", id });
const client = (id: string): RoleScope => ({ kind: "client", id });

async function db() {
  return { ...(await import("./store/bound/assets")), ...(await import("./store/bound/by-eye")), ...(await import("./store/bound/clients")), ...(await import("./store/bound/decks")), ...(await import("./store/bound/deferred-questions")), ...(await import("./store/bound/designs")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/epics")), ...(await import("./store/bound/inbox-assignments")), ...(await import("./store/bound/journeys")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/teams")) };
}

/** A product by id or slug. */
export async function scopeOfProduct(idOrSlug: string): Promise<RoleScope | null> {
  const products = await (await db()).listProductNames();
  const p = products.find((x) => x.id === idOrSlug) ?? products.find((x) => x.slug === idOrSlug);
  return p ? product(p.id) : null;
}

/** A client by id or slug. */
export async function scopeOfClient(idOrSlug: string): Promise<RoleScope | null> {
  const clients = await (await db()).listClients();
  const c = clients.find((x) => x.id === idOrSlug) ?? clients.find((x) => x.slug === idOrSlug);
  return c ? client(c.id) : null;
}

/** A todo by id or ref, or an exploration's ref (its session), an epic's ref or a journey's (AFK-1850). */
export async function scopeOfTodo(idOrRef: string): Promise<RoleScope | null> {
  const store = await db();
  const todo = await store.getTodo(idOrRef);
  if (todo) return product(todo.productId);
  const epic = await store.getEpic(idOrRef);
  if (epic) return product(epic.productId);
  const journey = await store.getJourney(idOrRef);
  if (journey) return product(journey.productId);
  const session = await store.getSessionByRef(idOrRef);
  return session ? scopeOfSessionRow(session) : null;
}

export async function scopeOfEpic(idOrRef: string): Promise<RoleScope | null> {
  const epic = await (await db()).getEpic(idOrRef);
  return epic ? product(epic.productId) : null;
}

type SessionRow = { altitude: string; attachId: string };

/** A product or client session's scope, which its row says with no read; null for a todo's (AFK-2365). */
export function scopeOfAttached(session: SessionRow): RoleScope | null {
  if (session.altitude === "client") return client(session.attachId);
  if (session.altitude === "product") return product(session.attachId);
  return null;
}

async function scopeOfSessionRow(session: SessionRow): Promise<RoleScope | null> {
  const attached = scopeOfAttached(session);
  if (attached) return attached;
  const todo = await (await db()).getTodo(session.attachId);
  return todo ? product(todo.productId) : null;
}

export async function scopeOfSession(id: string): Promise<RoleScope | null> {
  const session = await (await db()).getSession(id);
  return session ? scopeOfSessionRow(session) : null;
}

/**
 * Many sessions' scopes in two reads whatever their number (AFK-2033): their
 * rows, then the todos of those on a todo, as `scopeOfSession` reads one.
 * A session that isn't there is absent.
 */
export async function scopesOfSessions(ids: string[]): Promise<Map<string, RoleScope | null>> {
  const out = new Map<string, RoleScope | null>();
  if (ids.length === 0) return out;
  const store = await db();
  const sessions = await store.sessionsByIds(ids);
  const onTodos = [...sessions.values()].filter((s) => !scopeOfAttached(s)).map((s) => s.attachId);
  const todos = onTodos.length > 0 ? await store.todosByIds(onTodos) : new Map<string, { productId: string }>();
  for (const [id, s] of sessions) out.set(id, scopeOfSessionIn(s, todos));
  return out;
}

/** A session's scope from rows already read: its own, or the todo's it is on, where `todos` holds it. */
function scopeOfSessionIn(session: SessionRow, todos: Map<string, { productId: string }>): RoleScope | null {
  const todo = todos.get(session.attachId);
  return scopeOfAttached(session) ?? (todo ? product(todo.productId) : null);
}

type Owner = {
  productId: string | null;
  clientId: string | null;
  todoId: string | null;
  sessionId: string | null;
};

/**
 * Whatever owns a design or a document, as `scopeOfOwner` says, from rows
 * already read (AFK-2242), so a list of owners costs no read each: `todos`
 * holds the todos they and their sessions are on, and `sessions` their
 * sessions. One missing from them is not there.
 */
export function scopeOfOwnerIn(
  owner: Owner,
  rows: { todos: Map<string, { productId: string }>; sessions: Map<string, SessionRow> },
): RoleScope | null {
  if (owner.productId) return product(owner.productId);
  if (owner.clientId) return client(owner.clientId);
  if (owner.todoId) {
    const todo = rows.todos.get(owner.todoId);
    return todo ? product(todo.productId) : null;
  }
  if (owner.sessionId) {
    const session = rows.sessions.get(owner.sessionId);
    return session ? scopeOfSessionIn(session, rows.todos) : null;
  }
  return null;
}

/** Whatever owns a design or a document: a product, a client, a todo or a session. */
export async function scopeOfOwner(owner: Owner): Promise<RoleScope | null> {
  if (owner.productId) return product(owner.productId);
  if (owner.clientId) return client(owner.clientId);
  if (owner.todoId) return scopeOfTodo(owner.todoId);
  if (owner.sessionId) return scopeOfSession(owner.sessionId);
  return null;
}

export async function scopeOfDesign(id: string): Promise<RoleScope | null> {
  const design = await (await db()).getDesign(id);
  return design ? scopeOfOwner(design) : null;
}

export async function scopeOfDoc(id: string): Promise<RoleScope | null> {
  const doc = await (await db()).getDoc(id);
  return doc ? scopeOfOwner(doc) : null;
}

/** The scope a stored question sits at (AFK-8606): its product's, or, for a client session's, its client's. */
export function questionScope(q: Pick<DeferredQuestion, "productId" | "clientId">): RoleScope {
  return q.productId ? product(q.productId) : client(q.clientId ?? "");
}

/** A stored question (the Inbox's) is its session's: its product's, or a client session's client's (AFK-8606). */
export async function scopeOfQuestion(id: string): Promise<RoleScope | null> {
  const q = await (await db()).getDeferredQuestion(id);
  return q ? questionScope(q) : null;
}

/** A by-eye check (AFK-1953) is its product's. */
export async function scopeOfByEye(id: string): Promise<RoleScope | null> {
  const check = await (await db()).getByEyeCheck(id);
  return check ? product(check.productId) : null;
}

/** A landing (AFK-4951) is its product's, by its row: one that isn't there has none. */
export async function scopeOfLanding(id: string): Promise<RoleScope | null> {
  const landing = await (await db()).getLanding(id);
  return landing ? product(landing.productId) : null;
}

export async function scopeOfSlide(id: string): Promise<RoleScope | null> {
  const store = await db();
  const slide = await store.getSlide(id);
  const deck = slide ? await store.getDeck(slide.deckId) : null;
  return deck ? product(deck.productId) : null;
}

export async function scopeOfAsset(id: string): Promise<RoleScope | null> {
  const owner = await (await db()).assetOwner(id);
  if (!owner) return null;
  if ("todoId" in owner) return scopeOfTodo(owner.todoId);
  if ("docId" in owner) return scopeOfDoc(owner.docId);
  return scopeOfSlide(owner.slideId);
}

/** A team (AFK-14294) is its client's, by its row: one that isn't there has none. */
export async function scopeOfTeam(id: string): Promise<RoleScope | null> {
  const team = await (await db()).teamAt(id);
  return team ? client(team.clientId) : null;
}

/** Whether a person holds a team, read from its row at each call (`addressed`, AFK-14291): never anyone for a team that isn't there. */
export async function holdsTeam(teamId: string, personId: string): Promise<boolean> {
  if (!teamId) return false;
  return (await (await db()).teamAt(teamId))?.holderId === personId;
}

/**
 * Whether a thing is a Guest's own item (AFK-14304, the Security standard's
 * *Scopes*), decided from the store by its id alone and read afresh at each
 * call, never kept: a team of a client they reach only as a Guest that
 * they hold or belong to, an open Ask on a product they reach only as a
 * Guest that Assign… gave them, or a stored question on such a product
 * that names them. Where they hold another role at that scope, that role
 * alone decides (the Security standard's *Who is let in*). Nothing else,
 * and nothing whose client the store can't decide.
 */
export async function guestOwns(kind: Thing, key: string, personId: string): Promise<boolean> {
  const owns = GUEST_OWNS[kind];
  return !!key && !!owns && owns(key, personId);
}

/**
 * Whether a person reaches a scope only as a Guest, read afresh: the test
 * the handlers hold a Guest's presses by (`guest-acts.ts`), so a person who
 * holds another role there is decided by that role alone, as `addressed` or
 * its need says, never as a Guest.
 */
async function guestOnlyHere(personId: string, scope: RoleScope | null): Promise<boolean> {
  if (!scope) return false;
  const { loadRoleWorld, guestOnlyAt } = await import("./roles");
  return guestOnlyAt(await loadRoleWorld(), personId, scope);
}

/** A team of a client they reach only as a Guest, that they hold or belong to. */
async function guestOwnsTeam(key: string, personId: string): Promise<boolean> {
  const team = await (await db()).teamAt(key);
  if (!team || !(await guestOnlyHere(personId, { kind: "client", id: team.clientId }))) return false;
  const { loadRoleWorld, belongsAsGuest } = await import("./roles");
  return team.holderId === personId || belongsAsGuest(await loadRoleWorld(), personId, { id: key, clientId: team.clientId });
}

/** An open Ask that Assign… gave them, on a product they reach only as a Guest. */
async function guestOwnsAsk(key: string, personId: string): Promise<boolean> {
  const store = await db();
  const todo = await store.getTodo(key);
  if (todo?.hold !== "ask" || todo.state !== "open") return false;
  if ((await store.getInboxAssignment(`ask:${todo.id}`))?.person.id !== personId) return false;
  return guestOnlyHere(personId, { kind: "product", id: todo.productId });
}

/** A stored question that names them, on a product they reach only as a Guest. */
async function guestOwnsQuestion(key: string, personId: string): Promise<boolean> {
  const q = await (await db()).getDeferredQuestion(key);
  if (q?.toPerson?.id !== personId) return false;
  // Never a Command, an approval or another card's proposal, nor an act handed over: a question's words and options alone (the Security standard's *Card answers*).
  if (q.command || q.card || q.hand) return false;
  return guestOnlyHere(personId, q.productId ? { kind: "product", id: q.productId } : null);
}

/** The kinds of thing a Guest may own, one reader to a kind; any other is never theirs. */
const GUEST_OWNS: Partial<Record<Thing, (key: string, personId: string) => Promise<boolean>>> = {
  team: guestOwnsTeam,
  todo: guestOwnsAsk,
  question: guestOwnsQuestion,
};

/** The route manifest's lookups (`route-manifest.ts`): a thing's scope, by what its route names. */
export async function scopeOfThing(kind: Thing, key: string): Promise<RoleScope | null> {
  return key ? SCOPE_OF[kind](key) : null;
}

/** Each thing's scope by its key, one reader to a kind. */
const SCOPE_OF: Record<Thing, (key: string) => Promise<RoleScope | null>> = {
  product: scopeOfProduct,
  client: scopeOfClient,
  todo: scopeOfTodo,
  session: scopeOfSession,
  design: scopeOfDesign,
  epic: scopeOfEpic,
  asset: scopeOfAsset,
  question: scopeOfQuestion,
  slide: scopeOfSlide,
  doc: scopeOfDoc,
  byEye: scopeOfByEye,
  landing: scopeOfLanding,
  team: scopeOfTeam,
};

/**
 * Where a person with no role at All clients lands when they open a page at
 * All: their first client's path where they hold one, else their first
 * product's, by name, else, for a Guest, their first Guest client's. Null
 * for someone who holds nothing.
 */
export async function homeOf(sight: Sight): Promise<string | null> {
  const store = await db();
  const clients = (await store.listClients()).filter((c) => sight.clients[c.id]).sort((a, b) => a.name.localeCompare(b.name));
  if (clients.length) return `/c/${encodeURIComponent(clients[0].slug)}`;
  // A Guest and nothing more (AFK-14304): their first Guest client, where only the Inbox opens.
  if (onlyGuest(sight)) {
    const guest = (await store.listClients()).filter((c) => guestAt(sight).includes(c.id)).sort((a, b) => a.name.localeCompare(b.name));
    return guest.length ? `/c/${encodeURIComponent(guest[0].slug)}` : null;
  }
  const products = (await store.listProductNames())
    .filter((p) => p.status === "active" && sight.products[p.id])
    .sort((a, b) => a.name.localeCompare(b.name));
  return products.length ? `/p/${encodeURIComponent(products[0].slug)}` : null;
}

/**
 * The client a session works for: the client a client-wide session is on,
 * else its product's, directly or through its todo or epic; null where none
 * reads. The one decider both fences read: the cell a session's pod may
 * speak from (AFK-639) and the tills and printers it may lease (AFK-4143).
 */
export async function clientOfSession(sessionId: string | null): Promise<string | null> {
  if (!sessionId) return null;
  const scope = await scopeOfSession(sessionId);
  if (scope?.kind === "client") return scope.id;
  return scope?.kind === "product" ? await clientOfProduct(scope.id) : null;
}

/** A product's client, by id. */
export async function clientOfProduct(productId: string): Promise<string | null> {
  return (await (await db()).listProductNames()).find((p) => p.id === productId)?.clientId ?? null;
}
