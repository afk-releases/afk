import type { ReachRole } from "./domain/delivery-chains";
import type { RoleScope } from "./domain/jobs";

/**
 * What a person can reach (AFK-1039, P3 of the multi-user plan), as one small
 * value the server works out from their roles and the chrome reads too: the
 * role they have at All clients, at each client and at each product they
 * reach. Pure, so the server's check and the sidebar read one spelling.
 *
 * A person's reach, never a session's: what a session may read is
 * `reach.ts`'s (AFK-993), and nothing here changes it.
 *
 * - **Viewer** reads.
 * - **Member** also steers: messages a session, answers its cards, starts
 *   and ends sessions, Starts, files and edits todos, shares a design.
 * - **Admin** also changes the scope's Settings, people, owners and runs.
 * - **Admin at All clients** also opens the Terminal, Installs, sets the
 *   local cell's ceiling, and everything that belongs to no product (Claude
 *   accounts, Macs, cells, the git of record).
 */
export interface Sight {
  /** The role at All clients, which reaches everything; null for none. */
  all: ReachRole | null;
  /** The role reaching each client, by id, where one does. */
  clients: Record<string, ReachRole>;
  /** The role reaching each product, by id, where one does. */
  products: Record<string, ReachRole>;
  /**
   * The clients where the person holds Guest and no role that reaches the
   * client (AFK-14304), by id. It reaches nothing: no check above reads it,
   * so a Guest reads as holding no role. Only what is addressed to them
   * (the gate's `addressed`, the Inbox's cut) and the chrome read it.
   */
  guest?: string[];
}

/** What a route or a control needs of the person at its scope. */
export type Need = "read" | "steer" | "admin" | "adminAll";

/** A Mac's one person, and anyone who isn't a person: everything (the Mac stays one person). */
export const EVERYTHING: Sight = { all: "admin", clients: {}, products: {} };

const RANK: Record<ReachRole, number> = { admin: 3, member: 2, viewer: 1 };

function higher(a: ReachRole | null | undefined, b: ReachRole | null | undefined): ReachRole | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

/** The role reaching a scope. A product's own entry already counts its client's and All's; All's is the floor. */
export function roleIn(sight: Sight, scope: RoleScope): ReachRole | null {
  if (scope.kind === "all") return sight.all;
  if (scope.kind === "client") return higher(sight.clients[scope.id], sight.all);
  return higher(sight.products[scope.id], sight.all);
}

/** Whether a role meets a need. `adminAll` is met only at All clients. */
export function meets(role: ReachRole | null, need: Need): boolean {
  if (!role) return false;
  if (need === "read") return true;
  if (need === "steer") return role === "member" || role === "admin";
  return role === "admin";
}

/** Whether the person may do what `need` names at `scope`. */
export function may(sight: Sight, need: Need, scope: RoleScope): boolean {
  if (need === "adminAll") return sight.all === "admin";
  return meets(roleIn(sight, scope), need);
}

/** Whether the person reads everything: a role at All clients. */
export function seesAll(sight: Sight): boolean {
  return sight.all !== null;
}

/** Whether the person may read a product's things. */
export function seesProduct(sight: Sight, productId: string): boolean {
  return roleIn(sight, { kind: "product", id: productId }) !== null;
}

/**
 * Whether something owned by a scope, or by nothing (an install, a Claude
 * account, a Mac), shows to the person (AFK-2033): a product's or a client's
 * if they hold a role there, nothing's only to those who read All clients,
 * since what nobody owns is All clients'. The one spelling every cut reads.
 */
export function seesOwner(sight: Sight, owner: RoleScope | null | undefined): boolean {
  if (!owner) return seesAll(sight);
  return roleIn(sight, owner) !== null;
}

/** A product's id, or nothing, as the owner `seesOwner` reads. */
export function productOwner(productId: string | null | undefined): RoleScope | null {
  return productId ? { kind: "product", id: productId } : null;
}

/** Whether the person may read a client's own things (its Overview, Docs, Settings): a role at the client or above. */
export function seesClient(sight: Sight, clientId: string): boolean {
  return roleIn(sight, { kind: "client", id: clientId }) !== null;
}

/**
 * Whether the person reaches a client only through its products
 * (AFK-14294, the Security standard's *Scopes*): no role at the client or
 * above, and one at any of `products`, the client's. Such a person reads the
 * client's teams and opens its Inbox, and nothing else the client owns.
 */
export function onlyAtProducts(sight: Sight, clientId: string, products: Iterable<string>): boolean {
  if (seesClient(sight, clientId)) return false;
  for (const id of products) if (sight.products[id]) return true;
  return false;
}

/** Whether the person reads a client's teams: a role at the client, or at any of `products`, the client's (AFK-14294). */
export function readsUnder(sight: Sight, clientId: string, products: Iterable<string>): boolean {
  return seesClient(sight, clientId) || onlyAtProducts(sight, clientId, products);
}

/** Whether the person is Admin at All clients: the Terminal, Install now, the cells' room, the account meters. */
export function adminAll(sight: Sight): boolean {
  return sight.all === "admin";
}

/** Whether the person holds a role that reaches some scope: what a `cut` or `body` route needs (AFK-14304). */
export function reachesAny(sight: Sight): boolean {
  return sight.all !== null || Object.keys(sight.clients).length > 0 || Object.keys(sight.products).length > 0;
}

/** The clients where the person is a Guest and reaches nothing else there (AFK-14304); empty for anyone else. */
export function guestAt(sight: Sight): string[] {
  return sight.guest ?? [];
}

/**
 * Whether the person is a Guest and nothing more anywhere (AFK-14304): no
 * role that reaches any scope, and Guest at some client. Such a person's
 * chrome holds their Inbox alone.
 */
export function onlyGuest(sight: Sight): boolean {
  return guestAt(sight).length > 0 && !reachesAny(sight);
}

/** What a role is called on the Viewer's line and the read-only Settings line. */
export const ROLE_NAME: Record<ReachRole, string> = { admin: "Admin", member: "Member", viewer: "Viewer" };
