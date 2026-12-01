import { getClient, listClients } from "./store/bound/clients";
import { getProduct, getTodo, listProductNames, todosByIds } from "./store/bound/products";
import { isRoleJob } from "./domain/sessions";
import { roleHref } from "./scope";
import type { HarnessSession, SessionAltitude, SessionWhere } from "./domain/sessions";

export { roleHref };

/**
 * Resolve a session's attachment to a name and a page.
 *
 * Deliberately keyed off the same altitude enum the session rows carry, so a
 * new altitude fails to compile here rather than quietly rendering "unknown"
 * in the bell. Every altitude has a place on a page that reads `?session=`,
 * which is what makes a session link resolve on arrival.
 *
 * Lives here rather than in /api/sessions because two things need it now: the
 * bell, and the push notification that says which session wants you. A
 * notification that named a different thing to the bell would be worse than
 * no notification.
 */
/**
 * Where an exploration renders (AFK-323): Explorations, at its owner's scope
 * (AFK-829), so opening one moves the switcher to the client or product it
 * runs on.
 */
const explorationsAt = (kind: "c" | "p", slug: string) => `/${kind}/${encodeURIComponent(slug)}/explorations`;

const RESOLVERS: Record<SessionAltitude, (id: string) => Promise<SessionWhere | null>> = {
  // A client or product session is an exploration (AFK-148), and every
  // exploration renders on the one global screen (AFK-323) — so both rungs
  // resolve to the same page, and the id in the query is all that says which
  // conversation. It used to be the Explorations tab on each one's own page;
  // those are gone, and a link that still named them would 404 into a tab
  // that no longer exists. The name stays the attachment's, because "which
  // session is this" is still answered by where it belongs.
  client: async (id) => {
    const c = await getClient(id);
    return c && { ref: null, title: c.name, href: explorationsAt("c", c.slug) };
  },
  product: async (id) => {
    const p = await getProduct(id);
    return p && { ref: null, title: p.name, href: explorationsAt("p", p.slug) };
  },
  // A todo session belongs to its todo, which has a page of its own
  // (AFK-833); the session itself opens on its own page (AFK-831).
  todo: async (id) => {
    const t = await getTodo(id);
    if (!t) return null;
    const p = await getProduct(t.productId);
    return {
      ref: t.ref,
      title: t.title,
      href: p ? todoHref(t.ref) : null,
    };
  },
};

/**
 * Where a link to a todo goes: the todo on its own page (AFK-833), with the
 * sidebar on its product and "Show in Todos" a press away. Spelled once, for
 * the session link above and for anything else that opens a todo — an
 * exploration's yield on Activity, a Spend row, a push.
 */
export function todoHref(ref: string): string {
  return `/todos/${encodeURIComponent(ref)}`;
}

/**
 * Where a link to an epic goes (AFK-205): `/todos/<ref>`, the epic's own page
 * (AFK-3453), so a link needs only the ref.
 */
export function epicHref(ref: string): string {
  return `/todos/${encodeURIComponent(ref)}`;
}

/** A session on its own page (AFK-831), whatever it is: a Do, an exploration or a role's. */
export function sessionPageHref(id: string): string {
  return `/sessions/${encodeURIComponent(id)}`;
}

/** Where a session lives; a deleted or unresolvable attachment reads "unknown". */
export async function whereFor(session: HarnessSession): Promise<SessionWhere> {
  return (
    (await RESOLVERS[session.altitude]?.(session.attachId)) ?? {
      ref: null,
      title: "unknown",
      href: null,
    }
  );
}

/**
 * The link that lands you *in* the session: a todo's session on its own page
 * (AFK-831); an exploration or a role's session on its attachment's page,
 * with the session id in the query so the page opens that one on arrival.
 * Relative on purpose — the browser and the service worker both resolve it
 * against whichever origin they were reached at (TODO-58's rule).
 */
export async function hrefForSession(session: HarnessSession): Promise<string | null> {
  // A standing role's session is not an exploration (AFK-372, AFK-701): it
  // opens in place on its role's tab — the product manager's on the stage
  // (AFK-381), every other role's as its transcript and details.
  if (session.altitude === "product" && isRoleJob(session.job)) {
    const p = await getProduct(session.attachId);
    return p ? `${roleHref(p.slug, session.job)}?session=${encodeURIComponent(session.id)}` : null;
  }
  const where = await whereFor(session);
  if (!where.href) return null;
  // A todo's session is a page of its own (AFK-831): the pane beside its todo
  // goes with AFK-833, so the link opens the session alone, scoped to its
  // product, and a ⌘-click gives it a tab of its own.
  if (session.altitude === "todo") return sessionPageHref(session.id);
  // Every page href carries a query of its own now, so the separator is
  // decided by what is there — a second "?" would swallow the selection whole.
  const sep = where.href.includes("?") ? "&" : "?";
  return `${where.href}${sep}session=${encodeURIComponent(session.id)}`;
}

/**
 * `hrefForSession` for many sessions at once, keyed by session id (AFK-721):
 * the places they are attached to read in one statement per kind — products
 * by name, clients, and todos by id — where each session read its own.
 */
export async function hrefsForSessions(sessions: HarnessSession[], known: KnownPlaces = {}): Promise<Map<string, string | null>> {
  const roles = sessions.some((s) => s.altitude === "product" && isRoleJob(s.job));
  const [wheres, slugs] = await Promise.all([
    wheresFor(sessions, known),
    roles ? productNames(known).then((ps) => new Map(ps.map((p) => [p.id, p.slug]))) : new Map<string, string>(),
  ]);
  const out = new Map<string, string | null>();
  for (const session of sessions) {
    if (session.altitude === "product" && isRoleJob(session.job)) {
      const slug = slugs.get(session.attachId);
      out.set(session.id, slug ? `${roleHref(slug, session.job)}?session=${encodeURIComponent(session.id)}` : null);
      continue;
    }
    const href = wheres.get(session.id)?.href ?? null;
    if (session.altitude === "todo") {
      out.set(session.id, href ? sessionPageHref(session.id) : null);
      continue;
    }
    out.set(session.id, href ? `${href}${href.includes("?") ? "&" : "?"}session=${encodeURIComponent(session.id)}` : null);
  }
  return out;
}

/**
 * The places a caller has read already (AFK-2177), so `wheresFor` and
 * `hrefsForSessions` read none of them again: every product, every client,
 * and the todos it holds, beside which only the todos missing are read.
 */
export interface KnownPlaces {
  products?: readonly { id: string; name: string; slug: string }[];
  clients?: readonly { id: string; name: string; slug: string }[];
  todos?: ReadonlyMap<string, { ref: string; title: string; productId: string }>;
}

/** `whereFor` for many sessions at once, keyed by session id, in a read per kind of place. */
export async function wheresFor(sessions: HarnessSession[], known: KnownPlaces = {}): Promise<Map<string, SessionWhere>> {
  const out = new Map<string, SessionWhere>();
  if (sessions.length === 0) return out;
  const on = (altitude: SessionAltitude) => sessions.filter((s) => s.altitude === altitude).map((s) => s.attachId);
  const held = known.todos ?? new Map<string, { ref: string; title: string; productId: string }>();
  const [products, clients, read] = await Promise.all([
    productNames(known),
    known.clients ?? clientsIf(on("client").length > 0),
    todosByIds(on("todo").filter((id) => !held.has(id))),
  ]);
  const todos = (id: string) => held.get(id) ?? read.get(id);
  const productName = new Map(products.map((p) => [p.id, p.name]));
  const productSlug = new Map(products.map((p) => [p.id, p.slug]));
  const clientName = new Map(clients.map((c) => [c.id, c.name]));
  const clientSlug = new Map(clients.map((c) => [c.id, c.slug]));
  const unknown: SessionWhere = { ref: null, title: "unknown", href: null };
  for (const s of sessions) {
    if (s.altitude === "client") {
      const name = clientName.get(s.attachId);
      out.set(s.id, name !== undefined ? { ref: null, title: name, href: explorationsAt("c", clientSlug.get(s.attachId)!) } : unknown);
    } else if (s.altitude === "product") {
      const name = productName.get(s.attachId);
      out.set(s.id, name !== undefined ? { ref: null, title: name, href: explorationsAt("p", productSlug.get(s.attachId)!) } : unknown);
    } else {
      const t = todos(s.attachId);
      out.set(
        s.id,
        t ? { ref: t.ref, title: t.title, href: productName.has(t.productId) ? todoHref(t.ref) : null } : unknown,
      );
    }
  }
  return out;
}

/** Every product, as the caller holds them or read now. */
async function productNames(known: KnownPlaces): Promise<readonly { id: string; name: string; slug: string }[]> {
  return known.products ?? (await listProductNames());
}

/** Every client, where a session on one needs naming; none read otherwise. */
async function clientsIf(wanted: boolean): Promise<{ id: string; name: string; slug: string }[]> {
  return wanted ? await listClients() : [];
}
