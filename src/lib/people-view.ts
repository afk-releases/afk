import type { ApproverGroup, ProviderGroupMapping, RoleOrGroup, ScopeRole } from "./domain/delivery-chains";
import type { Actor, RoleScope } from "./domain/jobs";
import { actorFrom } from "./actor";
import { APPROVER_GROUPS } from "./domain/delivery-chains";
import {
  groupsAt,
  heldBy,
  isAdminAt,
  isGuestAt,
  keptRoleWorld,
  loadRoleWorld,
  providerName,
  roleAt,
  rolesToList,
  sameScope,
  scopeKey,
  type HeldRole,
  type RoleSource,
  type RoleWorld,
} from "./roles";

/**
 * What the People, Approvers and *⟨Provider⟩ groups* cards read (AFK-1037),
 * worked out on the server from `roles.ts`, so the cards draw and nothing
 * more: who holds what at a scope, and where each came from.
 */

/** Where a role came from, as a card names it: the scope it's held at, and its source. */
export interface RoleFrom {
  /** "All clients", the client's name, or "This product" / "This client" where it's held here. */
  scope: string;
  source: RoleSource;
}

export interface PersonRowView {
  person: { id: string; name: string; email: string | null; lastSeenAt: string | null };
  /** Their role here, and where it came from; null for none (at All clients, someone with no role). */
  role: { role: ScopeRole; from: RoleFrom } | null;
  /** At All clients: every role and approver group they hold, each where it's held. */
  holds: { role: RoleOrGroup; scope: string }[];
  /** The role grant at exactly this scope, which an Admin may change or remove here. */
  grantHere: { id: string; role: RoleOrGroup } | null;
  /** A chart Admin, whom nothing in afk removes or demotes. */
  chart: boolean;
  /** A chart Admin who hasn't signed in yet: no person, named as the chart labels them. */
  pending: boolean;
  /** Proof session (AFK-9601): a fixture identity, which never signs in, whose reach afk sets and nobody changes. */
  fixture?: true;
  /**
   * Someone an Admin named before their first sign-in, to hold Guest here
   * (AFK-14304): the entry, which an Admin may take back, and the team it
   * names them for. The row's person is the name the Admin gave.
   */
  pendingGuest?: { id: string; team: string; asHolder: boolean; expiresAt: string };
}

export interface ApproverRowView {
  group: ApproverGroup;
  members: { id: string; name: string; from: RoleFrom }[];
}

export interface PeoplePayload {
  scope: string;
  hub: boolean;
  /** The identity provider's name on a hub ("Entra"); null on a Mac. */
  provider: string | null;
  /** Whether the reader is Admin here, on a hub: Add person… and the rows' ⋯. */
  canEdit: boolean;
  /** *Roles from ⟨provider⟩ only* is on (AFK-1041): afk adds no roles, and its grants don't count. */
  locked: boolean;
  people: PersonRowView[];
  approvers: ApproverRowView[];
  /** Everyone afk knows, for Add person…; only to an Admin. */
  candidates: { id: string; name: string; email: string | null }[];
  /**
   * At a product, its default owner (AFK-13838): who owns from the start
   * what agents file there, or null for nobody. Absent at a client and at
   * All clients, which name none.
   */
  defaultOwner?: Actor | null;
}

export interface GroupsPayload {
  provider: string;
  canEdit: boolean;
  mappings: (ProviderGroupMapping & { scopeLabel: string })[];
  scopes: { key: string; label: string; kind: RoleScope["kind"] }[];
}

const RANK: Record<ScopeRole, number> = { admin: 3, member: 2, viewer: 1, guest: 0 };

/** The scopes afk has, with their names: All clients, each client, each product. */
export async function scopeNames(): Promise<{ label: (scope: RoleScope) => string; all: GroupsPayload["scopes"] }> {
  const db = { ...(await import("./store/bound/clients")), ...(await import("./store/bound/people")), ...(await import("./store/bound/products")) };
  const [clients, products] = await Promise.all([db.listClients(), db.listProductNames().then((ps) => ps.filter((p) => p.status === "active"))]);
  const names = new Map<string, string>();
  for (const c of clients) names.set(`client:${c.id}`, c.name);
  for (const p of products) names.set(`product:${p.id}`, p.name);
  const label = (scope: RoleScope) => (scope.kind === "all" ? "All clients" : (names.get(scopeKey(scope)) ?? "a scope since removed"));
  return {
    label,
    all: [
      { key: "all", label: "All clients", kind: "all" },
      // Each client, then its products.
      ...clients.flatMap((c) => [
        { key: `client:${c.id}`, label: c.name, kind: "client" as const },
        ...products.filter((p) => p.clientId === c.id).map((p) => ({ key: `product:${p.id}`, label: p.name, kind: "product" as const })),
      ]),
    ],
  };
}

function fromOf(held: HeldRole, here: RoleScope, label: (s: RoleScope) => string): RoleFrom {
  const scope = sameScope(held.scope, here) && here.kind !== "all" ? (here.kind === "product" ? "This product" : "This client") : label(held.scope);
  return { scope, source: held.source };
}

/** A product's default owner, as People's answer carries it there (AFK-13838); nothing at a client or All clients. */
async function defaultOwnerField(scope: RoleScope): Promise<Pick<PeoplePayload, "defaultOwner">> {
  if (scope.kind !== "product") return {};
  return { defaultOwner: (await (await import("./store/bound/products")).getProduct(scope.id))?.defaultOwner ?? null };
}

/** The People and Approvers cards at a scope, as `readerId` sees them. */
export async function peopleAt(scope: RoleScope, readerId: string | null, world?: RoleWorld): Promise<PeoplePayload> {
  // A card that only shows takes the kept world (AFK-3913).
  const w = world ?? (await keptRoleWorld());
  const db = { ...(await import("./store/bound/people")) };
  const { label } = await scopeNames();
  const { PROOF_SESSION_ISSUER, PROOF_SESSION_SUBJECT } = await import("./proof-session");
  const [everyone, seen, proof, owned] = await Promise.all([
    db.listPeople(),
    db.peopleLastSeen(),
    w.hub ? db.personByIdentity(PROOF_SESSION_ISSUER, PROOF_SESSION_SUBJECT) : null,
    defaultOwnerField(scope),
  ]);
  const canEdit = w.hub && !!readerId && isAdminAt(w, readerId, scope);
  const people: PersonRowView[] = [];
  for (const p of everyone) {
    const role = roleAt(w, p.id, scope) ?? guestHere(w, p.id, scope);
    if (scope.kind !== "all" && !role) continue;
    const grant = w.grants.find((g) => g.personId === p.id && sameScope(g.scope, scope));
    people.push({
      person: { id: p.id, name: p.name, email: p.email, lastSeenAt: seen.get(p.id) ?? null },
      role: role ? { role: role.role, from: fromOf(role, scope, label) } : null,
      holds: scope.kind === "all" ? rolesToList(w, p.id).map((h) => ({ role: h.role, scope: label(h.scope) })) : [],
      grantHere: grant ? { id: grant.id, role: grant.role } : null,
      chart: heldBy(w, p.id).some((h) => h.source.kind === "chart"),
      pending: false,
      ...(p.id === proof?.id ? { fixture: true as const, person: { id: p.id, name: p.name, email: null, lastSeenAt: null } } : {}),
    });
  }
  // A chart Admin who hasn't signed in yet is still this hub's Admin.
  if (w.hub) {
    for (const a of w.chartPending) {
      people.push({
        person: { id: `chart:${a.issuer} ${a.subject}`, name: a.label, email: null, lastSeenAt: null },
        role: { role: "admin", from: { scope: "All clients", source: { kind: "chart" } } },
        holds: [{ role: "admin", scope: "All clients" }],
        grantHere: null,
        chart: true,
        pending: true,
      });
    }
  }
  // Those an Admin named before their first sign-in, at their client (AFK-14304), as Guests who haven't signed in yet.
  if (w.hub && scope.kind === "client") people.push(...(await pendingRows(scope.id)));
  if (scope.kind !== "all") {
    people.sort((a, b) => RANK[b.role!.role] - RANK[a.role!.role] || a.person.name.localeCompare(b.person.name));
  }
  const approvers: ApproverRowView[] = APPROVER_GROUPS.map((group) => ({
    group,
    members: everyone.flatMap((p) => {
      const held = groupsAt(w, p.id, scope).find((h) => h.role === group);
      return held ? [{ id: p.id, name: p.name, from: fromOf(held, scope, label) }] : [];
    }),
  }));
  return {
    scope: scopeKey(scope),
    hub: w.hub,
    provider: w.hub ? providerName() : null,
    canEdit,
    locked: !!w.providerOnly,
    people,
    approvers,
    // Add person… never offers Proof session (AFK-9601).
    candidates: canEdit ? everyone.filter((p) => p.id !== proof?.id).map((p) => ({ id: p.id, name: p.name, email: p.email })) : [],
    ...owned,
  };
}

/** Guest held at exactly this client, where no role reaches it (AFK-14304): what People lists them by there. */
function guestHere(w: RoleWorld, personId: string, scope: RoleScope): (HeldRole & { role: ScopeRole }) | null {
  if (scope.kind !== "client" || !isGuestAt(w, personId, scope.id)) return null;
  const held = heldBy(w, personId).find((h) => h.role === "guest" && sameScope(h.scope, scope));
  return held ? { ...held, role: "guest" } : null;
}

/** Each entry for a person not in afk yet, at a client, as a row: Guest, hasn't signed in yet (AFK-14304). */
async function pendingRows(clientId: string): Promise<PersonRowView[]> {
  const [{ listPendingGuests }, { teamsByIds }] = await Promise.all([import("./store/bound/roles"), import("./store/bound/teams")]);
  const pending = (await listPendingGuests()).filter((e) => e.clientId === clientId);
  if (pending.length === 0) return [];
  const teams = new Map((await teamsByIds([...new Set(pending.map((e) => e.teamId))])).map((t) => [t.id, t.name]));
  return pending.map((e) => ({
    person: { id: `pending:${e.id}`, name: e.name, email: e.email, lastSeenAt: null },
    role: { role: "guest" as const, from: { scope: "This client", source: { kind: "grant" as const, grantId: "", by: e.createdBy, at: e.createdAt } } },
    holds: [],
    grantHere: null,
    chart: false,
    pending: true,
    pendingGuest: { id: e.id, team: teams.get(e.teamId) ?? "a team since removed", asHolder: e.asHolder, expiresAt: e.expiresAt },
  }));
}

/** The *⟨Provider⟩ groups* card at All clients. */
export async function providerGroups(readerId: string | null, world?: RoleWorld): Promise<GroupsPayload> {
  const w = world ?? (await keptRoleWorld());
  const { label, all } = await scopeNames();
  return {
    provider: providerName(),
    canEdit: w.hub && !!readerId && isAdminAt(w, readerId, { kind: "all" }),
    mappings: w.mappings.map((m) => ({ ...m, scopeLabel: label(m.scope) })),
    scopes: all,
  };
}

/** The user menu's roles: each once, with where it's held, and when the provider last said. */
export interface YourRoles {
  roles: { role: RoleOrGroup; scope: string }[];
  /** Where they came from, for the caption: a provider group wins over the chart, the chart over afk's own grants. */
  from: "mac" | "provider" | "chart" | "afk";
  provider: string | null;
  /** When the provider last read their groups: their latest sign-in. */
  readAt: string | null;
}

export async function yourRoles(personId: string, world?: RoleWorld): Promise<YourRoles> {
  const w = world ?? (await keptRoleWorld());
  const { label } = await scopeNames();
  const held = rolesToList(w, personId);
  return {
    roles: held.map((h) => ({ role: h.role, scope: label(h.scope) })),
    from: !w.hub
      ? "mac"
      : held.some((h) => h.source.kind === "provider")
        ? "provider"
        : held.some((h) => h.source.kind === "chart")
          ? "chart"
          : "afk",
    provider: w.hub ? providerName() : null,
    readAt: w.groups.get(personId)?.readAt ?? null,
  };
}

/**
 * Who may change roles at a scope: a person who is Admin there, on a hub. A
 * Mac has one person and nobody to add; a runner, an agent or a test calling
 * the route is no person, and refused.
 */
export async function adminOf(
  req: Request,
  scope: RoleScope,
): Promise<{ ok: true; actor: Actor; world: RoleWorld } | { ok: false; status: number; error: string }> {
  const world = await loadRoleWorld();
  if (!world.hub) return { ok: false, status: 409, error: "a Mac has one person, who holds every role: there is nobody to add" };
  const actor = await actorFrom(req);
  if (!actor) return { ok: false, status: 403, error: "only a person may change who holds a role" };
  if (!isAdminAt(world, actor.id, scope)) return { ok: false, status: 403, error: `${actor.name} is not an Admin here` };
  return { ok: true, actor, world };
}
