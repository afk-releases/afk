import { randomUUID } from "node:crypto";
import type { PersonGroups, ProviderGroupMapping, RoleGrant, RoleOrGroup } from "../domain/delivery-chains";
import type { Actor, RoleScope } from "../domain/jobs";
import type { PgDb } from "./connection";

export interface PersonGroupsRow {
  person_id: string;
  groups: string;
  read_at: string;
}

export interface RoleGrantRow {
  id: string;
  person_id: string;
  scope_kind: string;
  scope_id: string;
  role: string;
  granted_at: string;
  granted_by_person_id: string | null;
  granted_by_person_name: string | null;
  removed_at: string | null;
  removed_by_person_id: string | null;
  removed_by_person_name: string | null;
}

export interface MappingRow {
  id: string;
  value: string;
  scope_kind: string;
  scope_id: string;
  role: string;
  created_at: string;
  created_by_person_id: string | null;
  created_by_person_name: string | null;
}

export function scopeOf(kind: string, id: string): RoleScope {
  return kind === "client" ? { kind: "client", id } : kind === "product" ? { kind: "product", id } : { kind: "all" };
}

/** A scope as its two columns: `all` is ''. */
export function scopeColumns(scope: RoleScope): [string, string] {
  return [scope.kind, scope.kind === "all" ? "" : scope.id];
}

function actor(id: string | null, name: string | null): Actor | null {
  return id ? { id, name: name ?? "" } : null;
}

export function personGroupsOf(r: PersonGroupsRow): PersonGroups {
  let groups: string[] = [];
  try {
    const parsed = JSON.parse(r.groups) as unknown;
    if (Array.isArray(parsed)) groups = parsed.filter((g): g is string => typeof g === "string");
  } catch {
    // An unreadable row reads as no groups: a sign-in rewrites it.
  }
  return { personId: r.person_id, groups, readAt: r.read_at };
}

export function roleGrantOf(r: RoleGrantRow): RoleGrant {
  return {
    id: r.id,
    personId: r.person_id,
    scope: scopeOf(r.scope_kind, r.scope_id),
    role: r.role as RoleOrGroup,
    grantedAt: r.granted_at,
    grantedBy: actor(r.granted_by_person_id, r.granted_by_person_name),
    removedAt: r.removed_at,
    removedBy: actor(r.removed_by_person_id, r.removed_by_person_name),
  };
}

export function mappingOf(r: MappingRow): ProviderGroupMapping {
  return {
    id: r.id,
    value: r.value,
    scope: scopeOf(r.scope_kind, r.scope_id),
    role: r.role as RoleOrGroup,
    createdAt: r.created_at,
    createdBy: actor(r.created_by_person_id, r.created_by_person_name),
  };
}

/**
 * Roles at a scope (AFK-1037): a person's groups as their last sign-in read
 * them, the roles afk gives (`role_grants`), and the mapping from a
 * provider's group values to roles. Who holds what is worked out from these
 * by `../roles.ts`; nothing here decides it.
 */
export function makeRoles(db: PgDb) {
  const getGroups = db.prepare("SELECT * FROM person_groups WHERE person_id = ?");
  const allGroups = db.prepare("SELECT * FROM person_groups");
  // Written only where the sign-in is newer than the row, or where the same
  // token time (or none) carries other groups (AFK-9128), in the one
  // statement, so two sign-ins refreshing at once can't put the older back.
  const putGroups = db.prepare(
    `INSERT INTO person_groups (person_id, groups, read_at) VALUES (@person, @groups, COALESCE(@readAt::timestamptz, statement_timestamp()))
     ON CONFLICT (person_id) DO UPDATE SET groups = excluded.groups, read_at = excluded.read_at
     WHERE (@readAt::timestamptz IS NOT NULL AND excluded.read_at > person_groups.read_at)
        OR ((@readAt::timestamptz IS NULL OR excluded.read_at = person_groups.read_at) AND excluded.groups <> person_groups.groups)
     RETURNING *, (xmax = 0) AS first`,
  );
  const liveGrants = db.prepare("SELECT * FROM role_grants WHERE removed_at IS NULL ORDER BY granted_at, id");
  const getGrant = db.prepare("SELECT * FROM role_grants WHERE id = ?");
  const sameGrant = db.prepare(
    "SELECT * FROM role_grants WHERE removed_at IS NULL AND person_id = ? AND scope_kind = ? AND scope_id = ? AND role = ?",
  );
  const insertGrant = db.prepare(
    `INSERT INTO role_grants (id, person_id, scope_kind, scope_id, role, granted_at, granted_by_person_id, granted_by_person_name)
     VALUES (?, ?, ?, ?, ?, statement_timestamp(), ?, ?)`,
  );
  const removeGrant = db.prepare(
    `UPDATE role_grants SET removed_at = statement_timestamp(), removed_by_person_id = ?, removed_by_person_name = ?
     WHERE id = ? AND removed_at IS NULL`,
  );
  const listMappings = db.prepare("SELECT * FROM provider_group_mappings ORDER BY created_at, id");
  const getMapping = db.prepare("SELECT * FROM provider_group_mappings WHERE id = ?");
  const sameMapping = db.prepare(
    "SELECT * FROM provider_group_mappings WHERE value = ? AND scope_kind = ? AND scope_id = ? AND role = ?",
  );
  const insertMapping = db.prepare(
    `INSERT INTO provider_group_mappings (id, value, scope_kind, scope_id, role, created_at, created_by_person_id, created_by_person_name)
     VALUES (?, ?, ?, ?, ?, statement_timestamp(), ?, ?) ON CONFLICT (value, scope_kind, scope_id, role) DO NOTHING`,
  );
  const deleteMapping = db.prepare("DELETE FROM provider_group_mappings WHERE id = ?");

  /**
   * Keep the groups a person's sign-in read, stamped when they signed in, or
   * now, unless the row holds a newer sign-in's, or the same one's groups
   * (AFK-9128). `wrote` says whether it did, `first` whether the row is
   * new, and `groups` is the row as it stands after.
   */
  async function setPersonGroups(
    personId: string,
    groups: string[],
    readAt?: string | null,
  ): Promise<{ groups: PersonGroups; wrote: boolean; first: boolean }> {
    const put = (await putGroups.get({ person: personId, groups: JSON.stringify(groups), readAt: readAt ?? null })) as (PersonGroupsRow & { first: boolean }) | undefined;
    if (put) return { groups: personGroupsOf(put), wrote: true, first: put.first };
    return { groups: personGroupsOf((await getGroups.get(personId)) as PersonGroupsRow), wrote: false, first: false };
  }

  async function personGroups(personId: string): Promise<PersonGroups | null> {
    const r = (await getGroups.get(personId)) as PersonGroupsRow | undefined;
    return r ? personGroupsOf(r) : null;
  }

  async function listPersonGroups(): Promise<PersonGroups[]> {
    return ((await allGroups.all()) as PersonGroupsRow[]).map(personGroupsOf);
  }

  /** The roles afk has given and nobody has removed. */
  async function listRoleGrants(): Promise<RoleGrant[]> {
    return ((await liveGrants.all()) as RoleGrantRow[]).map(roleGrantOf);
  }

  async function getRoleGrant(id: string): Promise<RoleGrant | null> {
    const r = (await getGrant.get(id)) as RoleGrantRow | undefined;
    return r ? roleGrantOf(r) : null;
  }

  /** Give a person a role at a scope; where they already hold that one there, the grant they hold. */
  async function grantRole(args: { personId: string; scope: RoleScope; role: RoleOrGroup; by: Actor | null }): Promise<RoleGrant> {
    return db.transaction(async () => {
      const [kind, id] = scopeColumns(args.scope);
      const held = (await sameGrant.get(args.personId, kind, id, args.role)) as RoleGrantRow | undefined;
      if (held) return roleGrantOf(held);
      const grantId = randomUUID();
      await insertGrant.run(grantId, args.personId, kind, id, args.role, args.by?.id ?? null, args.by?.name ?? null);
      return roleGrantOf((await getGrant.get(grantId)) as RoleGrantRow);
    })();
  }

  /** Remove a grant, recording who did. Null where there is none, or it was already removed. */
  async function removeRoleGrant(id: string, by: Actor | null): Promise<RoleGrant | null> {
    const done = await removeGrant.run(by?.id ?? null, by?.name ?? null, id);
    return done.changes ? getRoleGrant(id) : null;
  }

  async function listGroupMappings(): Promise<ProviderGroupMapping[]> {
    return ((await listMappings.all()) as MappingRow[]).map(mappingOf);
  }

  /** Map a group value to a role at a scope; where that exact mapping exists, it. */
  async function addGroupMapping(args: {
    value: string;
    scope: RoleScope;
    role: RoleOrGroup;
    by: Actor | null;
  }): Promise<ProviderGroupMapping> {
    const [kind, id] = scopeColumns(args.scope);
    await insertMapping.run(randomUUID(), args.value, kind, id, args.role, args.by?.id ?? null, args.by?.name ?? null);
    return mappingOf((await sameMapping.get(args.value, kind, id, args.role)) as MappingRow);
  }

  /** Remove a mapping, handing back what it was; null where there was none. */
  async function removeGroupMapping(id: string): Promise<ProviderGroupMapping | null> {
    const r = (await getMapping.get(id)) as MappingRow | undefined;
    if (!r) return null;
    await deleteMapping.run(id);
    return mappingOf(r);
  }

  return {
    setPersonGroups,
    personGroups,
    listPersonGroups,
    listRoleGrants,
    getRoleGrant,
    grantRole,
    removeRoleGrant,
    listGroupMappings,
    addGroupMapping,
    removeGroupMapping,
  };
}
