import { randomUUID } from "node:crypto";
import type { GuestLink, PendingGuest, PersonGroups, ProviderGroupMapping, RoleGrant, RoleOrGroup } from "../domain/delivery-chains";
import type { Actor, RoleScope } from "../domain/jobs";
import type { PgDb } from "./connection";
import { lockTeamIn } from "./team-lock";
import { HolderMoved, holderKey, type HolderNow } from "../domain/team-holder";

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

export interface PendingGuestRow {
  id: string;
  client_id: string;
  team_id: string;
  as_holder: boolean;
  row_name: string | null;
  name: string;
  email: string;
  created_at: string | Date;
  created_by_person_id: string | null;
  created_by_name: string | null;
  expires_at: string | Date;
}

const isoOf = (v: string | Date): string => (v instanceof Date ? v : new Date(v)).toISOString();

export function pendingGuestOf(r: PendingGuestRow): PendingGuest {
  return {
    id: r.id,
    clientId: r.client_id,
    teamId: r.team_id,
    asHolder: r.as_holder,
    rowName: r.row_name,
    name: r.name,
    email: r.email,
    createdAt: isoOf(r.created_at),
    createdBy: actor(r.created_by_person_id, r.created_by_name),
    expiresAt: isoOf(r.expires_at),
  };
}

type LinkRow = { team_id: string; person_id: string; row_name: string | null };
const linkOf = (r: LinkRow): GuestLink => ({ teamId: r.team_id, personId: r.person_id, rowName: r.row_name });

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

  const pendingRows = db.prepare("SELECT * FROM pending_guests ORDER BY created_at, id");
  const pendingOfTeams = db.prepare("SELECT * FROM pending_guests WHERE team_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) ORDER BY created_at, id");
  const insertPending = db.prepare(
    `INSERT INTO pending_guests (id, client_id, team_id, as_holder, row_name, name, email, created_by_person_id, created_by_name, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
  );
  const linkRows = db.prepare("SELECT team_id, person_id, row_name FROM guest_team_links ORDER BY linked_at, team_id, person_id");

  /** Everyone named before their first sign-in and not yet bound or lapsed (AFK-14304). */
  async function listPendingGuests(): Promise<PendingGuest[]> {
    return ((await pendingRows.all()) as PendingGuestRow[]).map(pendingGuestOf);
  }

  /** Those named for these teams, oldest first. */
  async function pendingGuestsOfTeams(teamIds: string[]): Promise<PendingGuest[]> {
    if (teamIds.length === 0) return [];
    return ((await pendingOfTeams.all(JSON.stringify(teamIds))) as PendingGuestRow[]).map(pendingGuestOf);
  }

  /**
   * Name someone before their first sign-in (AFK-14304). As a team's
   * holder, it takes the place of the team's holder and of any holder named
   * before, in one transaction, so the team has no holder until they sign
   * in; as one of its people, it takes the place of one named for the same
   * row. Grants nothing: only `bindPendingGuests` does. The team is locked
   * first (`lockTeamIn`), and null, nothing written, where it has been
   * removed (AFK-14467).
   */
  async function namePendingGuest(args: {
    clientId: string;
    teamId: string;
    asHolder: boolean;
    rowName: string | null;
    name: string;
    email: string;
    by: Actor | null;
    expiresAt: string;
    /** As the holder: whom the press saw the team with (`holderKey`), where it said; `HolderMoved` where that no longer stands. */
    from?: string | null;
  }): Promise<PendingGuest | null> {
    return db.transaction(async () => {
      // As the holder, whom the team is with is read held for update, so a press made on an older read is refused (AFK-14974).
      if (args.asHolder ? !(await heldFrom(args.teamId, args.from)) : !(await lockTeamIn(db, args.teamId))) return null;
      if (args.asHolder) {
        await db.prepare("UPDATE teams SET holder_person_id = NULL WHERE id = ?").run(args.teamId);
        await db.prepare("DELETE FROM pending_guests WHERE team_id = ? AND as_holder").run(args.teamId);
      } else {
        await db.prepare("DELETE FROM pending_guests WHERE team_id = ? AND NOT as_holder AND (lower(row_name) = lower(?) OR lower(email) = lower(?))").run(args.teamId, args.rowName ?? "", args.email);
      }
      const row = (await insertPending.get(
        randomUUID(),
        args.clientId,
        args.teamId,
        args.asHolder,
        args.rowName,
        args.name,
        args.email,
        args.by?.id ?? null,
        args.by?.name ?? null,
        args.expiresAt,
      )) as PendingGuestRow;
      return pendingGuestOf(row);
    })();
  }

  /** One named before sign-in, by its id; null where there is none. */
  async function getPendingGuest(id: string): Promise<PendingGuest | null> {
    const r = (await db.prepare("SELECT * FROM pending_guests WHERE id = ?").get(id)) as PendingGuestRow | undefined;
    return r ? pendingGuestOf(r) : null;
  }

  /** Take back one named before sign-in, handing back what it was; null where there was none. */
  async function removePendingGuest(id: string): Promise<PendingGuest | null> {
    const r = (await db.prepare("DELETE FROM pending_guests WHERE id = ? RETURNING *").get(id)) as PendingGuestRow | undefined;
    return r ? pendingGuestOf(r) : null;
  }

  /**
   * Whom a team is with now (AFK-14974), its row held FOR UPDATE to the end
   * of the caller's transaction, so two presses on one read take turns: its
   * holder, or a holder named before sign-in as `pending:<id>`, or null for
   * nobody; undefined where the team is gone.
   */
  async function holderNowIn(teamId: string): Promise<HolderNow | undefined> {
    const team = (await db.prepare("SELECT t.holder_person_id AS id, p.name FROM teams t LEFT JOIN people p ON p.id = t.holder_person_id WHERE t.id = ? FOR UPDATE OF t").get(teamId)) as { id: string | null; name: string | null } | undefined;
    if (!team) return undefined;
    if (team.id) return { id: team.id, name: team.name ?? "Someone" };
    const pending = (await db.prepare("SELECT id, name FROM pending_guests WHERE team_id = ? AND as_holder").get(teamId)) as { id: string; name: string } | undefined;
    return pending ? { id: holderKey({ pendingId: pending.id }), name: pending.name } : null;
  }

  /** Whether the team is there, held for update, with `from` still standing where it is given; `HolderMoved` where it doesn't. */
  async function heldFrom(teamId: string, from: string | null | undefined): Promise<boolean> {
    const now = await holderNowIn(teamId);
    if (now === undefined) return false;
    if (from !== undefined && (now?.id ?? null) !== from) throw new HolderMoved(now);
    return true;
  }

  /**
   * Name a team's holder, or nobody (AFK-14974): only while `from`, whom the
   * press saw it with, still stands, where it is given, else `HolderMoved`
   * naming whom it is with now. A holder named before sign-in is taken back
   * in the same transaction, and handed back as `removed`. Null where the
   * team is gone.
   */
  async function setHolderFrom(teamId: string, personId: string | null, from: string | null | undefined): Promise<{ removed: PendingGuest | null } | null> {
    return db.transaction(async () => {
      if (!(await heldFrom(teamId, from))) return null;
      await db.prepare("UPDATE teams SET holder_person_id = ? WHERE id = ?").run(personId, teamId);
      return { removed: await removePendingHolder(teamId) };
    })();
  }

  /** Take back a team's holder named before sign-in, as naming another holder does; what it was, or null. */
  async function removePendingHolder(teamId: string): Promise<PendingGuest | null> {
    const r = (await db.prepare("DELETE FROM pending_guests WHERE team_id = ? AND as_holder RETURNING *").get(teamId)) as PendingGuestRow | undefined;
    return r ? pendingGuestOf(r) : null;
  }

  /**
   * Bind every live entry naming this email to the person signing in with
   * it verified (AFK-14304): in one transaction, each grants Guest at its
   * client (as the Admin who named them), makes them the team's holder
   * where the team still has none, or one of its people, and is deleted, so
   * it is used once. A lapsed entry binds nothing. The caller checks the
   * claim is verified and from the installation's own issuer; this matches
   * the address whole, without case.
   */
  async function bindPendingGuests(personId: string, email: string): Promise<PendingGuest[]> {
    return db.transaction(async () => {
      const rows = (await db
        .prepare("SELECT * FROM pending_guests WHERE lower(email) = lower(?) AND expires_at > statement_timestamp() ORDER BY created_at, id FOR UPDATE")
        .all(email)) as PendingGuestRow[];
      const bound: PendingGuest[] = [];
      for (const r of rows) {
        const entry = pendingGuestOf(r);
        const held = await sameGrant.get(personId, "client", entry.clientId, "guest");
        if (!held) await insertGrant.run(randomUUID(), personId, "client", entry.clientId, "guest", r.created_by_person_id, r.created_by_name);
        if (entry.asHolder) {
          await db.prepare("UPDATE teams SET holder_person_id = ? WHERE id = ? AND holder_person_id IS NULL").run(personId, entry.teamId);
        } else {
          await db
            .prepare(
              `INSERT INTO guest_team_links (team_id, person_id, row_name, linked_by_person_id, linked_by_name) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (team_id, person_id) DO NOTHING`,
            )
            .run(entry.teamId, personId, entry.rowName, r.created_by_person_id, r.created_by_name);
        }
        await db.prepare("DELETE FROM pending_guests WHERE id = ?").run(entry.id);
        bound.push(entry);
      }
      return bound;
    })();
  }

  /** Delete every entry past its 14 days, handing back each, for Audit (AFK-14304). */
  async function lapsePendingGuests(): Promise<PendingGuest[]> {
    return ((await db.prepare("DELETE FROM pending_guests WHERE expires_at <= statement_timestamp() RETURNING *").all()) as PendingGuestRow[]).map(pendingGuestOf);
  }

  /** Every Guest's links to the teams they belong to (AFK-14304). */
  async function listGuestLinks(): Promise<GuestLink[]> {
    return ((await linkRows.all()) as LinkRow[]).map(linkOf);
  }

  /**
   * Make a person one of a team's people as a Guest; where they already are, keeps the row it names.
   * Behind the team's lock (`lockTeamIn`): false, nothing written, where the team has been removed (AFK-14467).
   */
  async function linkGuest(args: { teamId: string; personId: string; rowName: string | null; by: Actor | null }): Promise<boolean> {
    return db.transaction(async () => {
      if (!(await lockTeamIn(db, args.teamId))) return false;
      await db
        .prepare(
          `INSERT INTO guest_team_links (team_id, person_id, row_name, linked_by_person_id, linked_by_name) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (team_id, person_id) DO UPDATE SET row_name = excluded.row_name`,
        )
        .run(args.teamId, args.personId, args.rowName, args.by?.id ?? null, args.by?.name ?? null);
      return true;
    })();
  }

  /** Take a Guest off a team's people; whether they were on it. */
  async function unlinkGuest(teamId: string, personId: string): Promise<boolean> {
    return (await db.prepare("DELETE FROM guest_team_links WHERE team_id = ? AND person_id = ?").run(teamId, personId)).changes > 0;
  }

  return {
    listPendingGuests,
    pendingGuestsOfTeams,
    getPendingGuest,
    namePendingGuest,
    removePendingGuest,
    removePendingHolder,
    setHolderFrom,
    bindPendingGuests,
    lapsePendingGuests,
    listGuestLinks,
    linkGuest,
    unlinkGuest,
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
