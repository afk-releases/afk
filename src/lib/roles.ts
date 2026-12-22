import { APPROVER_GROUPS, ROLE_OR_GROUP_LABEL, SCOPE_ROLES, type ApproverGroup, type GuestLink, type PersonGroups, type ProviderGroupMapping, type ReachRole, type RoleGrant, type RoleOrGroup, type ScopeRole } from "./domain/delivery-chains";
import { type Actor, type RoleScope } from "./domain/jobs";
import { onHub } from "./hub";
import type { Sight } from "./sight";
import { bootstrapAdmins, type BootstrapAdmin } from "./hub-admins";
import { macPerson } from "./people";
import { keptUntilWritten } from "./gate-kept";

/**
 * Roles at a scope (AFK-1037, P2 of the multi-user plan).
 *
 * A person holds **Admin, Member or Viewer** at All clients, a client or a
 * product, and may be a **Production, Policy or Guardrail approver** at one.
 * **Guest** (AFK-14304) is held only at a client and reaches nothing: every
 * reach below reads it as no role, and `guestClients` names where it is held.
 * A role held at a scope reaches everything under it, and at any scope the
 * highest role reaching it wins. A role comes from one of four places:
 *
 * - **the hub's chart** (`AFK_HUB_ADMINS`, AFK-1036): Admin at All clients,
 *   the permanent bootstrap, which nothing in afk removes;
 * - **this Mac**: a Mac's one person is Admin at All clients and in every
 *   approver group;
 * - **a provider group**: the person's groups claim, as their last sign-in
 *   read it, through the *⟨Provider⟩ groups* mapping. Worked out on every
 *   read, so a mapping's edit bites at once, and a group the provider takes
 *   away bites at the person's next sign-in;
 * - **a role grant**: given in afk by a named person, kept until removed.
 *
 * Sources only ever add: a grant or a mapping never takes a chart Admin's
 * role away. *Roles from ⟨provider⟩ only* (AFK-1041, a held setting) turns
 * role grants off: while it's on, every role comes from the chart or a
 * provider group, worked out live, so it bites at once. Only a role admits a person on a hub; an approver group alone
 * still leaves them on the no-role page.
 */

export type RoleSource =
  | { kind: "chart" }
  | { kind: "mac" }
  | { kind: "provider"; group: string; mappingId: string }
  | { kind: "grant"; grantId: string; by: Actor | null; at: string }
  /** Proof session's reach on a fixture board (AFK-9601), worked out from the board's own record: afk sets it, and no person gave it. */
  | { kind: "fixture" };

export interface HeldRole {
  role: RoleOrGroup;
  scope: RoleScope;
  source: RoleSource;
}

/** Everything who-holds-what is worked out from, read once. */
export interface RoleWorld {
  hub: boolean;
  /** The people the chart names Admin at All clients, by person id. */
  chartAdminIds: Set<string>;
  /** Chart Admins who haven't signed in yet: no person to hold it. */
  chartPending: BootstrapAdmin[];
  /** On a Mac, its one person. */
  macPersonId: string | null;
  grants: RoleGrant[];
  mappings: ProviderGroupMapping[];
  groups: Map<string, PersonGroups>;
  /** Each product's client, so a client's role reaches its products. */
  productClient: Map<string, string>;
  /** *Roles from ⟨provider⟩ only* (AFK-1041): role grants made in afk don't count while it's on. */
  providerOnly?: boolean;
  /** Which teams each Guest belongs to as one of its people (AFK-14304), read with the rest; absent on a Mac. */
  guestLinks?: GuestLink[];
  /**
   * Proof session on a fixture board (AFK-9601, `proof-session.ts`): its
   * person id and every client on the board, read afresh with the rest, so
   * a client made since boot is its at once. Absent wherever it has no reach.
   */
  fixture?: { personId: string; clientIds: string[] } | null;
}

const RANK: Record<ReachRole, number> = { admin: 3, member: 2, viewer: 1 };
const SCOPE_DEPTH: Record<RoleScope["kind"], number> = { all: 0, client: 1, product: 2 };

export function isScopeRole(r: string): r is ScopeRole {
  return (SCOPE_ROLES as readonly string[]).includes(r);
}

/** Whether a role reaches a scope: every scope role but Guest (AFK-14304). */
export function isReachRole(r: string): r is ReachRole {
  return isScopeRole(r) && r !== "guest";
}

export function isApproverGroup(r: string): r is ApproverGroup {
  return (APPROVER_GROUPS as readonly string[]).includes(r);
}

export function isRoleOrGroup(r: unknown): r is RoleOrGroup {
  return typeof r === "string" && (isScopeRole(r) || isApproverGroup(r));
}

/** Why a role can't be held at a scope, or null where it can: Guest only at a client (AFK-14304, the Security standard's *Who is let in*). */
export function roleScopeRefusal(role: RoleOrGroup, scope: RoleScope): string | null {
  return role === "guest" && scope.kind !== "client" ? "Guest is held only at a client, never at All clients or at a product" : null;
}

export function sameScope(a: RoleScope, b: RoleScope): boolean {
  return a.kind === b.kind && (a.kind === "all" || a.id === (b as { id: string }).id);
}

/** `all`, `client:<id>` or `product:<id>`, as settings writes name a scope. */
export function scopeKey(scope: RoleScope): "all" | `client:${string}` | `product:${string}` {
  return scope.kind === "all" ? "all" : `${scope.kind}:${scope.id}`;
}

/** A scope from its key; null for anything else. */
export function parseScopeKey(key: unknown): RoleScope | null {
  if (key === "all") return { kind: "all" };
  if (typeof key !== "string") return null;
  const m = /^(client|product):(.+)$/.exec(key);
  return m ? { kind: m[1] as "client" | "product", id: m[2] } : null;
}

/** Whether a role held at `held` reaches `at`: All clients reaches everything, a client its products. */
export function reaches(held: RoleScope, at: RoleScope, productClient: Map<string, string>): boolean {
  if (held.kind === "all") return true;
  if (at.kind === "all") return false;
  if (held.kind === "client") {
    if (at.kind === "client") return at.id === held.id;
    return productClient.get(at.id) === held.id;
  }
  return at.kind === "product" && at.id === held.id;
}

/** Every role and approver group a person holds, wherever, from every source. */
export function heldBy(world: RoleWorld, personId: string): HeldRole[] {
  const all: RoleScope = { kind: "all" };
  if (!world.hub) {
    if (personId !== world.macPersonId) return [];
    return [{ role: "admin", scope: all, source: { kind: "mac" } }, ...APPROVER_GROUPS.map((g) => ({ role: g, scope: all, source: { kind: "mac" } as const }))];
  }
  // Proof session (AFK-9601): Admin and a Policy approver at each client on the board, never at All clients, and nothing else.
  if (world.fixture?.personId === personId) {
    return world.fixture.clientIds.flatMap((id) => (["admin", "policy"] as const).map((role) => ({ role, scope: { kind: "client" as const, id }, source: { kind: "fixture" as const } })));
  }
  const held: HeldRole[] = [];
  if (world.chartAdminIds.has(personId)) held.push({ role: "admin", scope: all, source: { kind: "chart" } });
  const groups = new Set(world.groups.get(personId)?.groups ?? []);
  for (const m of world.mappings) {
    if (groups.has(m.value)) held.push({ role: m.role, scope: m.scope, source: { kind: "provider", group: m.value, mappingId: m.id } });
  }
  for (const g of world.providerOnly ? [] : world.grants) {
    if (g.personId === personId) {
      held.push({ role: g.role, scope: g.scope, source: { kind: "grant", grantId: g.id, by: g.grantedBy, at: g.grantedAt } });
    }
  }
  return held;
}

/** Narrowest scope first; at one scope, a grant (which can be removed here) before what can't. */
function nearer(a: HeldRole, b: HeldRole): number {
  const depth = SCOPE_DEPTH[b.scope.kind] - SCOPE_DEPTH[a.scope.kind];
  if (depth) return depth;
  return (a.source.kind === "grant" ? 0 : 1) - (b.source.kind === "grant" ? 0 : 1);
}

/** The role a person has at a scope: the highest reaching it, and where it came from; null for none, a Guest's included (AFK-14304). */
export function roleAt(world: RoleWorld, personId: string, at: RoleScope): (HeldRole & { role: ReachRole }) | null {
  const reaching = heldBy(world, personId).filter(
    (h): h is HeldRole & { role: ReachRole } => isReachRole(h.role) && reaches(h.scope, at, world.productClient),
  );
  if (!reaching.length) return null;
  return reaching.sort((a, b) => RANK[b.role] - RANK[a.role] || nearer(a, b))[0];
}

/**
 * Whether a reader may see who accepted a delivery (AFK-9669): only where
 * that person holds a role reaching the delivery's product, as its People
 * card would show them. History, the Record of changes and Releases'
 * Rollbacks read it (AFK-12432).
 */
export function accepterShown(world: RoleWorld, d: { acceptedBy: Actor | null; productId: string }): boolean {
  return !!d.acceptedBy && !!roleAt(world, d.acceptedBy.id, { kind: "product", id: d.productId });
}

/** The approver groups a person is in at a scope, each once, from its nearest source. */
export function groupsAt(world: RoleWorld, personId: string, at: RoleScope): (HeldRole & { role: ApproverGroup })[] {
  const reaching = heldBy(world, personId)
    .filter((h): h is HeldRole & { role: ApproverGroup } => isApproverGroup(h.role) && reaches(h.scope, at, world.productClient))
    .sort(nearer);
  return APPROVER_GROUPS.flatMap((g) => reaching.find((h) => h.role === g) ?? []);
}

/** A person's sight (AFK-1039): the role they have at All clients, and at each client and product where it's higher. */
export function sightIn(world: RoleWorld, personId: string): Sight {
  const all = roleAt(world, personId, { kind: "all" })?.role ?? null;
  const clients: Record<string, ReachRole> = {};
  const products: Record<string, ReachRole> = {};
  // Only what is higher than All's: All's is the floor every lookup takes.
  const above = (role: ReachRole | undefined) => role && (all === null || RANK[role] > RANK[all]);
  // A client the person holds a role at counts with no product yet (AFK-3184).
  const held = heldBy(world, personId).flatMap((h) => (h.scope.kind === "client" ? [h.scope.id] : []));
  for (const clientId of new Set([...world.productClient.values(), ...held])) {
    const role = roleAt(world, personId, { kind: "client", id: clientId })?.role;
    if (above(role)) clients[clientId] = role!;
  }
  for (const productId of world.productClient.keys()) {
    const role = roleAt(world, personId, { kind: "product", id: productId })?.role;
    if (above(role)) products[productId] = role!;
  }
  // Guest where no role reaches the client (AFK-14304): never a reach, only what the Inbox and the chrome cut to.
  const guest = guestClients(world, personId).filter((id) => !roleAt(world, personId, { kind: "client", id }));
  return { all, clients, products, ...(guest.length ? { guest } : {}) };
}

/**
 * The clients where a person holds Guest (AFK-14304), from a grant or a
 * provider group, each once. Guest is held only at a client, so one held
 * anywhere else, which nothing in afk makes, counts nowhere.
 */
export function guestClients(world: RoleWorld, personId: string): string[] {
  if (!world.hub || isFixtureIdentity(world, personId)) return [];
  const ids = heldBy(world, personId).flatMap((h) => (h.role === "guest" && h.scope.kind === "client" ? [h.scope.id] : []));
  return [...new Set(ids)];
}

/** Whether a person holds Guest at a client (AFK-14304), whatever else they hold. */
export function isGuestAt(world: RoleWorld, personId: string, clientId: string): boolean {
  return guestClients(world, personId).includes(clientId);
}

/**
 * Whether a person reaches a scope only as a Guest (AFK-14304): Guest at
 * the client it is under, and no role there. At a client that means none
 * at the client or at any of its products, since a product role reads the
 * client's teams; at a product, none at the product. There a Guest acts
 * only on their own items, and only as the Security standard's *Routes*
 * lets a Guest.
 */
export function guestOnlyAt(world: RoleWorld, personId: string, scope: RoleScope): boolean {
  if (scope.kind === "all") return false;
  const clientId = scope.kind === "client" ? scope.id : world.productClient.get(scope.id);
  if (!clientId || !isGuestAt(world, personId, clientId)) return false;
  if (scope.kind === "product") return !roleAt(world, personId, scope);
  if (roleAt(world, personId, scope)) return false;
  for (const [productId, client] of world.productClient) if (client === clientId && roleAt(world, personId, { kind: "product", id: productId })) return false;
  return true;
}

/**
 * Whether a person holds any role under a client (AFK-14780): at it or
 * above, at one of its products, or Guest there. What a team's holder must
 * hold for `addressed` to admit them, as the gate reads it from their
 * sight, and what a team's record reads to say they hold none.
 */
export function holdsUnder(world: RoleWorld, personId: string, clientId: string): boolean {
  if (roleAt(world, personId, { kind: "client", id: clientId }) || isGuestAt(world, personId, clientId)) return true;
  for (const [productId, client] of world.productClient) if (client === clientId && roleAt(world, personId, { kind: "product", id: productId })) return true;
  return false;
}

/** Whether a person is one of a team's people as a Guest: linked to it, and Guest at its client (AFK-14304). */
export function belongsAsGuest(world: RoleWorld, personId: string, team: { id: string; clientId: string }): boolean {
  if (!isGuestAt(world, personId, team.clientId)) return false;
  return (world.guestLinks ?? []).some((l) => l.teamId === team.id && l.personId === personId);
}

/** A team's people who hold Guest at its client (AFK-14304): those its item also reaches, who record answers typed in afk. */
export function teamGuests(world: RoleWorld, team: { id: string; clientId: string }): string[] {
  return (world.guestLinks ?? []).filter((l) => l.teamId === team.id && isGuestAt(world, l.personId, team.clientId)).map((l) => l.personId);
}

/** Whether a person holds Admin, Member, Viewer or Guest anywhere: what lets them past a hub's no-role page. A Guest gets past it to their Inbox alone (AFK-14304). */
export function holdsAnyRole(world: RoleWorld, personId: string): boolean {
  return heldBy(world, personId).some((h) => isReachRole(h.role)) || guestClients(world, personId).length > 0;
}

/** Whether a person is Admin at this scope (or above it). */
export function isAdminAt(world: RoleWorld, personId: string, at: RoleScope): boolean {
  return roleAt(world, personId, at)?.role === "admin";
}

/**
 * A person's roles as the user menu lists them: each role or group once, at
 * the broadest scope it's held, Admin, Member and Viewer before approvers.
 */
export function rolesToList(world: RoleWorld, personId: string): HeldRole[] {
  const held = heldBy(world, personId);
  const order = [...SCOPE_ROLES, ...APPROVER_GROUPS] as RoleOrGroup[];
  const out: HeldRole[] = [];
  for (const h of [...held].sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role) || SCOPE_DEPTH[a.scope.kind] - SCOPE_DEPTH[b.scope.kind])) {
    // A role at a scope another of the same role already reaches adds nothing to read.
    if (out.some((o) => o.role === h.role && reaches(o.scope, h.scope, world.productClient))) continue;
    out.push(h);
  }
  return out;
}

export function roleLabel(role: RoleOrGroup): string {
  return ROLE_OR_GROUP_LABEL[role];
}

/**
 * What the AFK's identity provider is called on its cards: `AFK_OIDC_PROVIDER_NAME`
 * where the chart names one, else read from the issuer, else "Provider".
 */
export function providerName(env: Record<string, string | undefined> = process.env): string {
  const named = env.AFK_OIDC_PROVIDER_NAME?.trim();
  if (named) return named;
  const issuer = (env.AFK_OIDC_ISSUER ?? "").toLowerCase();
  if (issuer.includes("login.microsoftonline.com") || issuer.includes("sts.windows.net")) return "Entra";
  if (issuer.includes("cognito-idp.")) return "Cognito";
  if (issuer.includes("okta")) return "Okta";
  if (issuer.includes("accounts.google.com")) return "Google";
  if (issuer.includes("auth0.com")) return "Auth0";
  return "Provider";
}

/* ---------------------------------------------------------------------------
 * Reading the world from the store.
 * ------------------------------------------------------------------------- */

/**
 * Everything who-holds-what is worked out from, as the store has it now,
 * read afresh: what an act that decides on it reads, such as an approval's
 * answer, a held setting's change, a grant or the kill switch's flip
 * (Verification standard 2.16).
 */
export async function loadRoleWorld(
  hub = onHub(),
  env: Record<string, string | undefined> = process.env,
): Promise<RoleWorld> {
  return readRoleWorld(hub, env, productClientsNow);
}

/**
 * The same world, kept until a table it read is written (AFK-3913,
 * `gate-kept.ts`): what a look reads. The hub's gate reads it on every
 * request, the root layout on every full page load, and a GET that only
 * shows reads it again for the same look, so none of them reads the store
 * while nothing it read has moved. A write in this process drops it before
 * it answers, so a person's own act shows on their next request.
 */
export async function keptRoleWorld(
  hub = onHub(),
  env: Record<string, string | undefined> = process.env,
): Promise<RoleWorld> {
  if (!hub) return readRoleWorld(hub, env, productClientsKept);
  return keptUntilWritten(`role world ${JSON.stringify(bootstrapAdmins(env))}`, () => readRoleWorld(hub, env, productClientsKept));
}

async function readRoleWorld(
  hub: boolean,
  env: Record<string, string | undefined>,
  productClients: () => Promise<Map<string, string>>,
): Promise<RoleWorld> {
  if (!hub) {
    // The Mac's person is held a minute where it is read (`people.ts`).
    const [productClient, me] = await Promise.all([productClients(), macPerson()]);
    return {
      hub,
      chartAdminIds: new Set(),
      chartPending: [],
      macPersonId: me.id,
      grants: [],
      mappings: [],
      groups: new Map(),
      productClient,
    };
  }
  const db = { ...(await import("./store/bound/people")), ...(await import("./store/bound/products")), ...(await import("./store/bound/roles")), ...(await import("./store/bound/settings")) };
  const admins = bootstrapAdmins(env);
  const chartAdminIds = new Set<string>();
  const chartPending: BootstrapAdmin[] = [];
  const [people, productClient, grants, mappings, groups, lock, fixture, guestLinks] = await Promise.all([
    Promise.all(admins.map((a) => db.personByIdentity(a.issuer, a.subject))),
    productClients(),
    db.listRoleGrants(),
    db.listGroupMappings(),
    db.listPersonGroups(),
    db.getSetting(PROVIDER_ONLY_KEY),
    proofSessionReach(env),
    db.listGuestLinks(),
  ]);
  admins.forEach((a, i) => {
    const person = people[i];
    if (person) chartAdminIds.add(person.id);
    else chartPending.push(a);
  });
  return {
    hub,
    chartAdminIds,
    chartPending,
    macPersonId: null,
    grants,
    mappings,
    groups: new Map(groups.map((g) => [g.personId, g])),
    productClient,
    providerOnly: lock === "on",
    fixture,
    guestLinks,
  };
}

/**
 * Proof session's reach (AFK-9601), from the board's own record: only where
 * the deploy names it (`proofSessionOn`), the store holds the fixture seed's
 * stamp, and its person is on the board; then every client there. Null
 * anywhere else, so it holds nothing.
 */
async function proofSessionReach(env: Record<string, string | undefined>): Promise<RoleWorld["fixture"]> {
  const { proofSessionOn, PROOF_SESSION_ISSUER, PROOF_SESSION_SUBJECT } = await import("./proof-session");
  if (!proofSessionOn(env)) return null;
  const db = { ...(await import("./store/bound/people")), ...(await import("./store/bound/settings")), ...(await import("./store/bound/clients")) };
  const { SEED_STAMP_KEY } = await import("./hub-seed-keep");
  const [stamp, person] = await Promise.all([db.getSetting(SEED_STAMP_KEY), db.personByIdentity(PROOF_SESSION_ISSUER, PROOF_SESSION_SUBJECT)]);
  if (!stamp || !person) return null;
  return { personId: person.id, clientIds: (await db.listClients()).map((c) => c.id) };
}

/** Whether a person is Proof session (AFK-9601), a fixture identity with reach on this board: never a person, so readers of who is a colleague leave it out. */
export function isFixtureIdentity(world: RoleWorld, personId: string): boolean {
  return world.fixture?.personId === personId;
}

/** Each product's client, archived products' too: all the world reads of the products. */
async function productClientsNow(): Promise<Map<string, string>> {
  const db = { ...(await import("./store/bound/people")), ...(await import("./store/bound/products")) };
  return new Map((await db.listProductNames()).map((p) => [p.id, p.clientId] as const));
}

function productClientsKept(): Promise<Map<string, string>> {
  return keptUntilWritten("product clients", productClientsNow);
}

/**
 * What a pinned copy's driver reaches on its board (AFK-4347): Admin of
 * every client and product there, and a Member at All clients, so never an
 * installation's own Settings. Only the gate reads it, and only where the
 * deploy says the board is a copy (`driverIsCopyAdmin`).
 */
export function copyDriverSight(world: RoleWorld, clientIds: Iterable<string>): Sight {
  const clients: Record<string, ReachRole> = {};
  const products: Record<string, ReachRole> = {};
  for (const id of [...clientIds, ...world.productClient.values()]) clients[id] = "admin";
  for (const id of world.productClient.keys()) products[id] = "admin";
  return { all: "member", clients, products };
}

/** Every client's id, kept until a client is written (AFK-3913): so one a copy's driver just made is its own. */
export function keptClientIds(): Promise<string[]> {
  return keptUntilWritten("client ids", async () => (await (await import("./store/bound/clients")).listClients()).map((c) => c.id));
}

/** The settings key *Roles from ⟨provider⟩ only* is kept under (AFK-1041): "on", or absent. */
export const PROVIDER_ONLY_KEY = "roles-provider-only";

/**
 * The Admins a person with no role is told to ask: everyone who is Admin at
 * All clients by name, and the chart's Admins who haven't signed in yet as
 * the chart labels them.
 */
export async function adminsToAsk(): Promise<string[]> {
  const world = await loadRoleWorld();
  const db = { ...(await import("./store/bound/people")) };
  const names: string[] = [];
  for (const p of await db.listPeople()) {
    if (isAdminAt(world, p.id, { kind: "all" })) names.push(p.name);
  }
  return [...names, ...world.chartPending.map((a) => a.label)];
}
