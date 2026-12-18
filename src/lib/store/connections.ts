import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";

/**
 * A client's connections and the uses its products make of them (AFK-2649,
 * AFK-9810). A connection is one credential at one place the client owns,
 * written only after its identity check passed; a use is what one product,
 * or every product of the client, does through it, and where. The row
 * never holds the credential, only `credentialRef`, which names where afk's
 * server keeps it (`connections/credential.ts`).
 */
export interface ClientConnectionRow {
  id: string;
  clientId: string;
  tool: ConnectionTool;
  /** The place it reaches: a GitHub owner, an Atlassian site, a git host's origin, or on GitHub an owner's URL. */
  reach: string;
  /** What a person renamed it to, or null where it reads as its place and tool. */
  name: string | null;
  identity: Identity;
  credentialRef: string;
  lapsesAt: string | null;
  /** True where `lapsesAt` is a date a person typed, kept as midnight UTC of that date, rather than a provider's instant (AFK-10616). */
  lapseTyped?: boolean;
  /** The installation of afk's reader App this connection is bound to (AFK-2650), else null. */
  installationId: number | null;
  /** A deploy key's host key, as the one known_hosts line an Admin confirmed (AFK-9811), else null. */
  hostKey: string | null;
  /** A connection to this machine's loopback, which only an Admin at All clients makes (AFK-9808's term 4): its git calls alone skip the host check. */
  fixture: boolean;
  checkedAt: string;
  createdAt: string;
}

/**
 * A connection Another host's move found no client for (AFK-9811): it
 * waits at All clients under *No client's yet* until an Admin there gives
 * it to one.
 */
export type UnclaimedConnectionRow = Omit<ClientConnectionRow, "clientId"> & { clientId: null };

/** What a use is for, as the plan names them (AFK-9778): `mirror`, `tracker`, `wiki` and `deliver` (AFK-9817) a product writes, `land` and `import` a managed product and Another host's move (AFK-9811), and `publish` a managed product's artefacts to Confluence (AFK-14487). */
export type UsePurpose = "import" | "land" | "mirror" | "tracker" | "wiki" | "deliver" | "read" | "publish";

export interface UseRow {
  id: string;
  connectionId: string;
  /** The product it serves, or null for every product of the client. */
  productId: string | null;
  purpose: UsePurpose;
  /** Where inside the connection's reach: repos, a project, a space, or a Vercel target's name. */
  scope: string;
  public: boolean;
  /** When the issue sweep last looked at a tracker use (AFK-2656), or null before its first look. */
  issuesSeenAt: string | null;
  createdAt: string;
}

/**
 * One of a product's code host, tracker and wiki, as what reads it takes it:
 * the use (`id`, its scope as `place`) with the connection it goes through.
 */
export interface ConnectionRow {
  id: string;
  connectionId: string;
  clientId: string;
  productId: string;
  kind: ConnectionKind;
  tool: ConnectionTool;
  place: string;
  reach: string;
  public: boolean;
  identity: Identity;
  credentialRef: string;
  lapsesAt: string | null;
  /** True where `lapsesAt` is a date a person typed (AFK-10616). */
  lapseTyped?: boolean;
  /** The reader App's installation a GitHub connection is bound to (AFK-2650), else null. */
  installationId: number | null;
  /** A deploy key's pinned host key (AFK-9811), which its mirror's every fetch holds the host to (AFK-10066), else null. */
  hostKey: string | null;
  /** A loopback fixture only an Admin at All clients makes: its git calls alone skip the host check. */
  fixture: boolean;
  checkedAt: string;
  createdAt: string;
  issuesSeenAt: string | null;
}

/** A Vercel team another connection already reaches, which `putConnection` refuses (AFK-9817): the team, and the client whose connection it is. */
export class VercelTeamHeld extends Error {
  constructor(
    readonly team: string,
    readonly clientId: string,
  ) {
    super(`Vercel team ${team} already has a connection`);
    this.name = "VercelTeamHeld";
  }
}

/** What `putConnection` writes: a new connection, or one that replaces the connection it was read from. */
export type ConnectionWrite = Omit<ClientConnectionRow, "checkedAt" | "createdAt" | "installationId" | "name" | "hostKey" | "fixture"> & {
  /** Only where an Admin at All clients names this machine's loopback; absent on a replacement keeps the one it replaces. */
  fixture?: boolean;
  installationId?: number | null;
  name?: string | null;
  /** A deploy key's confirmed host key; absent on a replacement keeps the one it replaces, since the host's key is the host's, not the credential's. */
  hostKey?: string | null;
  /** When its identity was last checked, where the write is a fold that checked nothing (AFK-11556); absent stamps it checked now. */
  checkedAt?: string;
};

/**
 * One land or import use with the git connection it goes through
 * (AFK-9811): what a repo's route is read from.
 */
export interface LandUseRow {
  useId: string;
  purpose: "land" | "import";
  /** The product it serves, or null for every product of the client. */
  productId: string | null;
  scope: string;
  connection: ClientConnectionRow;
}

/** A connection and its uses as Another host's move writes them (AFK-9811), and the move of afk's App's installations (AFK-9812): its client may be none. */
export interface MovedConnection {
  connection: Omit<ConnectionWrite, "clientId"> & { clientId: string | null; hostKey: string | null; fixture: boolean };
  uses: Pick<UseRow, "id" | "productId" | "purpose" | "scope">[];
}

/** What `putUse` writes: `addedBy` where a proof's steps add it (AFK-13709), absent for a person's. */
export type UseWrite = Pick<UseRow, "id" | "connectionId" | "productId" | "purpose" | "scope" | "public"> & { addedBy?: string };

/** The use `own` keeps a write off (AFK-13709): the one it would replace, where its `added_by` doesn't start with `own`, a person's among them; else null. */
function keptFrom(before: RawUse | undefined, own: string | undefined): RawUse | null {
  if (!before || own === undefined) return null;
  return before.added_by?.startsWith(own) ? null : before;
}

/** What `putUse` wrote, and the use it replaced. */
export type UsePut = { row: UseRow; replaced: UseRow | null };

type Raw = {
  id: string;
  client_id: string;
  tool: ConnectionTool;
  reach: string | null;
  place: string;
  name: string | null;
  identity_kind: Identity["kind"];
  identity_name: string;
  credential_ref: string;
  lapses_at: string | Date | null;
  lapse_typed?: boolean | null;
  installation_id: string | number | null;
  host_key?: string | null;
  fixture?: boolean | null;
  checked_at: string | Date;
  created_at: string | Date;
};

type RawUse = {
  id: string;
  connection_id: string;
  product_id: string | null;
  purpose: UsePurpose;
  scope: string;
  public: boolean;
  issues_seen_at: string | Date | null;
  created_at: string | Date;
  added_by?: string | null;
};

const iso = (v: string | Date): string => (v instanceof Date ? v : new Date(v)).toISOString();
const isoOrNull = (v: string | Date | null | undefined): string | null => (v ? iso(v) : null);

function toConnection(r: Raw): ClientConnectionRow {
  return {
    id: r.id,
    clientId: r.client_id,
    tool: r.tool,
    reach: r.reach ?? r.place,
    name: r.name ?? null,
    identity: { kind: r.identity_kind, name: r.identity_name },
    credentialRef: r.credential_ref,
    lapsesAt: isoOrNull(r.lapses_at),
    lapseTyped: r.lapse_typed === true && r.lapses_at !== null,
    installationId: r.installation_id === null || r.installation_id === undefined ? null : Number(r.installation_id),
    hostKey: r.host_key ?? null,
    fixture: r.fixture === true,
    checkedAt: iso(r.checked_at),
    createdAt: iso(r.created_at),
  };
}

function toUse(r: RawUse): UseRow {
  return {
    id: r.id,
    connectionId: r.connection_id,
    productId: r.product_id,
    purpose: r.purpose,
    scope: r.scope,
    public: r.public === true,
    issuesSeenAt: isoOrNull(r.issues_seen_at),
    createdAt: iso(r.created_at),
  };
}

/** The kind of a product's use, and the use of a kind. */
export const KIND_OF_PURPOSE: Partial<Record<UsePurpose, ConnectionKind>> = { mirror: "code", tracker: "tracker", wiki: "wiki" };
export const PURPOSE_OF_KIND: Record<ConnectionKind, UsePurpose> = { code: "mirror", tracker: "tracker", wiki: "wiki", deliver: "deliver" };

/** A purpose a product has at most one use of: a code host, a tracker and a wiki, and the use that publishes its artefacts (AFK-14487). */
const oneToAProduct = (purpose: UsePurpose): boolean => purpose === "publish" || !!KIND_OF_PURPOSE[purpose];

const CONNECTION_COLUMNS = `c.id, c.client_id, c.tool, c.reach, c.place, c.name, c.identity_kind, c.identity_name, c.credential_ref, c.lapses_at, c.lapse_typed, c.installation_id, c.host_key, c.fixture, c.checked_at, c.created_at`;
const PURPOSE_ORDER = "CASE u.purpose WHEN 'mirror' THEN 0 WHEN 'tracker' THEN 1 WHEN 'wiki' THEN 2 ELSE 3 END";

export function makeConnections(db: PgDb) {
  /** A client's connections, oldest first. */
  async function listClientConnections(clientId: string): Promise<ClientConnectionRow[]> {
    const rows = (await db.prepare(`SELECT ${CONNECTION_COLUMNS} FROM connections c WHERE c.client_id = ? ORDER BY c.created_at, c.id`).all(clientId)) as Raw[];
    return rows.map(toConnection);
  }

  /** Every client's connections, for All clients › Connections. */
  async function listAllConnections(): Promise<ClientConnectionRow[]> {
    const rows = (await db.prepare(`SELECT ${CONNECTION_COLUMNS} FROM connections c WHERE c.client_id IS NOT NULL ORDER BY c.created_at, c.id`).all()) as Raw[];
    return rows.map(toConnection);
  }

  async function getConnection(id: string): Promise<ClientConnectionRow | null> {
    const row = (await db.prepare(`SELECT ${CONNECTION_COLUMNS} FROM connections c WHERE c.id = ? AND c.client_id IS NOT NULL`).get(id)) as Raw | undefined;
    return row ? toConnection(row) : null;
  }

  /** The uses of a client's connections, or of every connection where `clientId` is null. */
  async function listUses(clientId: string | null): Promise<UseRow[]> {
    const rows = (await db
      .prepare(
        `SELECT u.* FROM connection_uses u JOIN connections c ON c.id = u.connection_id
          WHERE (?::text IS NULL OR c.client_id = ?) ORDER BY ${PURPOSE_ORDER}, u.created_at, u.id`,
      )
      .all(clientId, clientId)) as RawUse[];
    return rows.map(toUse);
  }

  /**
   * The `read` uses of a client's connections, or of every client's where
   * `clientId` is null, each with the connection it goes through, in one
   * read (AFK-9816): what every session of the client reads.
   */
  async function listReadUses(clientId: string | null): Promise<{ use: UseRow; connection: ClientConnectionRow }[]> {
    const rows = (await db
      .prepare(
        `SELECT ${CONNECTION_COLUMNS}, u.id AS use_id, u.connection_id, u.product_id, u.purpose, u.scope, u.public AS use_public, u.issues_seen_at, u.created_at AS use_created
           FROM connection_uses u JOIN connections c ON c.id = u.connection_id
          WHERE u.purpose = 'read' AND u.product_id IS NULL AND c.client_id IS NOT NULL AND (?::text IS NULL OR c.client_id = ?)
          ORDER BY c.created_at, c.id`,
      )
      .all(clientId, clientId)) as (Raw & Omit<RawUse, "id" | "public" | "created_at"> & { use_id: string; use_public: boolean; use_created: string | Date })[];
    return rows.map((r) => ({
      connection: toConnection(r),
      use: toUse({ id: r.use_id, connection_id: r.connection_id, product_id: r.product_id, purpose: r.purpose, scope: r.scope, public: r.use_public, issues_seen_at: r.issues_seen_at, created_at: r.use_created }),
    }));
  }

  /** A product's code host, tracker and wiki, in that order: each use with the connection it goes through. */
  async function listConnections(productId: string): Promise<ConnectionRow[]> {
    const rows = (await db
      .prepare(
        `SELECT ${CONNECTION_COLUMNS}, u.id AS use_id, u.product_id AS use_product, u.purpose, u.scope, u.public AS use_public, u.issues_seen_at AS use_seen, u.created_at AS use_created
           FROM connection_uses u JOIN connections c ON c.id = u.connection_id
          WHERE u.product_id = ? AND u.purpose IN ('mirror', 'tracker', 'wiki') ORDER BY ${PURPOSE_ORDER}`,
      )
      .all(productId)) as (Raw & { use_id: string; use_product: string; purpose: UsePurpose; scope: string; use_public: boolean; use_seen: string | Date | null; use_created: string | Date })[];
    return rows.map((r) => {
      const c = toConnection(r);
      return {
        id: r.use_id,
        connectionId: c.id,
        clientId: c.clientId,
        productId: r.use_product,
        kind: KIND_OF_PURPOSE[r.purpose]!,
        // afk's reader App keeps issues as GitHub Issues and reads code as GitHub, one connection either way (AFK-9810).
        tool: c.tool === "github" && r.purpose === "tracker" ? "github-issues" : c.tool === "github-issues" && r.purpose === "mirror" ? "github" : c.tool,
        place: r.scope,
        reach: c.reach,
        public: r.use_public === true,
        identity: c.identity,
        credentialRef: c.credentialRef,
        lapsesAt: c.lapsesAt,
        lapseTyped: c.lapseTyped,
        installationId: c.installationId,
        hostKey: c.hostKey,
        fixture: c.fixture,
        checkedAt: c.checkedAt,
        createdAt: iso(r.use_created),
        issuesSeenAt: isoOrNull(r.use_seen),
      };
    });
  }

  /**
   * Write a connection that passed its identity check, stamped as checked
   * now. With `replacing` (a Change, or Check again), the write is made only
   * while that connection still stands, in one transaction that locks it,
   * moves its uses to the new row and deletes it, so a Disconnect in
   * between wins: null then, and the caller drops exactly the key the
   * replaced row hands back. Its kind and place are written for the release
   * before, which reads neither from a row with no product. `absorbing`
   * names more of the client's connections to the same installation, which
   * the write folds in the same way (AFK-11556), handed back as `absorbed`.
   */
  async function putConnection(
    write: ConnectionWrite,
    replacing?: string,
    absorbing: string[] = [],
  ): Promise<{ row: ClientConnectionRow; replaced: ClientConnectionRow | null; absorbed: ClientConnectionRow[] } | null> {
    const checkedAt = write.checkedAt ?? null;
    return db.transaction(async () => {
      let before: Raw | undefined;
      if (replacing !== undefined) {
        before = (await db.prepare(`SELECT ${CONNECTION_COLUMNS} FROM connections c WHERE c.id = ? AND c.client_id = ? FOR UPDATE`).get(replacing, write.clientId)) as Raw | undefined;
        if (!before) return null;
      }
      if (write.tool === "vercel") {
        // One connection to a Vercel team, of one client (AFK-9817): the team's lock taken first, so two writes for one team can't both pass the check.
        await db.prepare(`SELECT pg_advisory_xact_lock(hashtext(?))`).get(`afk:vercel-team:${write.reach}`);
        const held = (await db
          .prepare(`SELECT client_id FROM connections WHERE tool = 'vercel' AND reach = ? AND id <> ? LIMIT 1`)
          .get(write.reach, replacing ?? "")) as { client_id: string } | undefined;
        if (held) throw new VercelTeamHeld(write.reach, held.client_id);
      }
      const row = (await db
        .prepare(
          `INSERT INTO connections (id, client_id, product_id, kind, tool, place, reach, name, public, identity_kind, identity_name, credential_ref, lapses_at, lapse_typed, installation_id, host_key, fixture, checked_at)
           VALUES (@id, @clientId, NULL, @kind, @tool, @reach, @reach, @name, false, @identityKind, @identityName, @credentialRef, @lapsesAt, @lapseTyped, @installationId, @hostKey, @fixture, COALESCE(CAST(@checkedAt AS timestamptz(3)), statement_timestamp()))
           RETURNING id, client_id, tool, reach, place, name, identity_kind, identity_name, credential_ref, lapses_at, lapse_typed, installation_id, host_key, fixture, checked_at, created_at`,
        )
        .get({
          id: write.id,
          clientId: write.clientId,
          kind: KIND_OF_TOOL[write.tool],
          tool: write.tool,
          reach: write.reach,
          name: write.name ?? before?.name ?? null,
          identityKind: write.identity.kind,
          identityName: write.identity.name,
          credentialRef: write.credentialRef,
          lapsesAt: write.lapsesAt,
          lapseTyped: write.lapseTyped === true && write.lapsesAt !== null,
          installationId: write.installationId ?? null,
          hostKey: write.hostKey !== undefined ? write.hostKey : before && before.reach === write.reach ? (before.host_key ?? null) : null,
          fixture: write.fixture !== undefined ? write.fixture : before && before.reach === write.reach ? before.fixture === true : false,
          checkedAt,
        })) as Raw;
      if (before) {
        await db.prepare(`UPDATE connection_uses SET connection_id = ? WHERE connection_id = ?`).run(write.id, before.id);
        await db.prepare(`DELETE FROM connections WHERE id = ?`).run(before.id);
      }
      const absorbed = await absorbInto(write, absorbing);
      return { row: toConnection(row), replaced: before ? toConnection(before) : null, absorbed };
    })();
  }

  /**
   * Inside `putConnection`'s transaction: each of `ids` that still stands
   * as the same client's connection to the written row's installation has
   * its uses moved to that row and is deleted, as it stood (AFK-11556).
   */
  async function absorbInto(write: ConnectionWrite, ids: string[]): Promise<ClientConnectionRow[]> {
    if (!ids.length || write.installationId == null) return [];
    const rows = (await db
      .prepare(
        `SELECT ${CONNECTION_COLUMNS} FROM connections c
          WHERE c.id = ANY(ARRAY(SELECT json_array_elements_text(?::json))) AND c.client_id = ? AND c.installation_id = ? AND c.id <> ? FOR UPDATE`,
      )
      .all(JSON.stringify(ids), write.clientId, write.installationId, write.id)) as Raw[];
    for (const r of rows) {
      await db.prepare(`UPDATE connection_uses SET connection_id = ? WHERE connection_id = ?`).run(write.id, r.id);
      await db.prepare(`DELETE FROM connections WHERE id = ?`).run(r.id);
    }
    return rows.map(toConnection);
  }

  /** Rename a connection, or put its name back to its place and tool with null. */
  async function renameConnection(id: string, name: string | null): Promise<ClientConnectionRow | null> {
    await db.prepare(`UPDATE connections SET name = ? WHERE id = ? AND client_id IS NOT NULL`).run(name, id);
    return getConnection(id);
  }

  /**
   * Remove a connection at Disconnect, only while nothing uses it: the row
   * as it stood, `used` where a use stands, or null where there was none. A
   * land or import use serving every product goes with it (AFK-9811).
   */
  async function deleteConnection(id: string): Promise<ClientConnectionRow | "used" | null> {
    return db.transaction(async () => {
      const row = (await db.prepare(`SELECT ${CONNECTION_COLUMNS} FROM connections c WHERE c.id = ? AND c.client_id IS NOT NULL FOR UPDATE`).get(id)) as Raw | undefined;
      if (!row) return null;
      // A land or import use serving every product of the client is the connection's own (AFK-9811), and goes with it; any other use holds it.
      const used = await db.prepare(`SELECT 1 FROM connection_uses WHERE connection_id = ? AND (product_id IS NOT NULL OR purpose NOT IN ('land', 'import')) LIMIT 1`).get(id);
      if (used) return "used" as const;
      await db.prepare(`DELETE FROM connections WHERE id = ?`).run(id);
      return toConnection(row);
    })();
  }

  /**
   * Write a use, replacing the product's use of the same purpose where it
   * has one (a product reads one code host, tracker and wiki), or the use
   * `replacing` names (a Change), which must still stand: null then. The
   * connection must still stand too. A tracker use pointed at another place
   * leaves each of its linked todos at the place it leaves, that has no
   * `seenAt`, the use's seen time from before, so the sweep reads that place
   * from where it last looked (AFK-13015); one kept at its place keeps its
   * seen time, whichever connection it moves to (`seenKept`, AFK-13039), and
   * one pointed back at a place it left starts where that place's was
   * (AFK-13038).
   *
   * `own` (AFK-13709) replaces only a use whose `added_by` starts with it, a
   * proof's steps' own, read in the same transaction: any other stands, and
   * the write answers `kept` with it.
   */
  function putUse(write: UseWrite, replacing?: string): Promise<UsePut | null>;
  function putUse(write: UseWrite, replacing: string | undefined, own: string): Promise<UsePut | { kept: UseRow } | null>;
  async function putUse(write: UseWrite, replacing?: string, own?: string): Promise<UsePut | { kept: UseRow } | null> {
    return db.transaction(async () => {
      const conn = (await db.prepare(`SELECT id, tool FROM connections WHERE id = ? FOR SHARE`).get(write.connectionId)) as { tool: string } | undefined;
      if (!conn) return null;
      await takeTurn(write);
      const before = await replacedBy(write, replacing);
      if (before === null) return null;
      const kept = keptFrom(before, own);
      if (kept) return { kept: toUse(kept) };
      if (before) {
        await db.prepare(`DELETE FROM connection_uses WHERE id = ?`).run(before.id);
        await keepOldPlaceSeen(before, write);
      }
      const row = (await db
        .prepare(
          `INSERT INTO connection_uses (id, connection_id, product_id, purpose, scope, public, issues_seen_at, added_by)
           VALUES (@id, @connectionId, @productId, @purpose, @scope, @public, @seen, @addedBy) RETURNING *`,
        )
        .get({ ...write, addedBy: write.addedBy ?? null, seen: await seenKept(before, write, conn.tool) })) as RawUse;
      return { row: toUse(row), replaced: before ? toUse(before) : null };
    })();
  }

  /** A product's one publish use (AFK-14487) has no unique key, so two writes of it take turns on the product's row. */
  async function takeTurn(write: UseWrite): Promise<void> {
    if (write.purpose !== "publish") return;
    await db.prepare(`SELECT id FROM products WHERE id = ? FOR UPDATE`).get(write.productId);
  }

  /** The use a write replaces, locked: the one `replacing` names, null where it no longer stands on the product, or else the product's use of the same purpose. */
  async function replacedBy(write: UseWrite, replacing: string | undefined): Promise<RawUse | undefined | null> {
    if (replacing === undefined) {
      if (write.productId === null || !oneToAProduct(write.purpose)) return undefined;
      return (await db.prepare(`SELECT * FROM connection_uses WHERE product_id = ? AND purpose = ? FOR UPDATE`).get(write.productId, write.purpose)) as RawUse | undefined;
    }
    const before = (await db.prepare(`SELECT * FROM connection_uses WHERE id = ? FOR UPDATE`).get(replacing)) as RawUse | undefined;
    return before && before.product_id === write.productId ? before : null;
  }

  /**
   * The seen time a use written in place of `before` starts from: a
   * tracker's look carries over a write that keeps its place, whichever of
   * the client's connections it moves to, since what moved there since the
   * look is still unread (AFK-13039). The place is the tool and the scope, as
   * `linkedTodosAt` matches it: a connection of another tool at the same scope
   * is another tracker, and one pointed at another place starts from its own
   * todos' look there (`takePlaceSeen`), or afresh where it has none there,
   * its todos at the place it left keeping the look (`keepOldPlaceSeen`).
   */
  async function seenKept(before: RawUse | undefined, write: UseWrite, tool: string): Promise<string | Date | null> {
    if (!before) return null;
    if (before.scope !== write.scope) return await takePlaceSeen(before, write);
    if (before.connection_id === write.connectionId) return before.issues_seen_at;
    const was = (await db.prepare(`SELECT tool FROM connections WHERE id = ?`).get(before.connection_id)) as { tool: string } | undefined;
    return was?.tool === tool ? before.issues_seen_at : null;
  }

  /**
   * A tracker use a Change points at another place gives each of its linked
   * todos at the place it leaves, that has no `seenAt`, the use's seen time,
   * or its own row's time where it was never swept (AFK-13015).
   */
  async function keepOldPlaceSeen(before: RawUse, write: UseWrite): Promise<void> {
    if (before.purpose !== "tracker" || before.scope === write.scope) return;
    await db
      .prepare(
        `UPDATE todos SET issue = issue || jsonb_build_object('seenAt', ?::text)
          WHERE product_id = ? AND hold = 'issue' AND issue->>'connectionId' = ? AND issue->>'place' = ? AND issue->>'seenAt' IS NULL`,
      )
      .run(isoOrNull(before.issues_seen_at) ?? iso(before.created_at), write.productId, before.id, before.scope);
  }

  /**
   * A tracker use a Change points at another place where its own linked
   * todos are, not gone, starts its seen time at the earliest of theirs, as
   * the sweep read that place, one with no `seenAt` counting as the use's
   * seen time from before; their `seenAt` then goes, since the use's own
   * time covers its place. Null where it has none there (AFK-13038).
   */
  async function takePlaceSeen(before: RawUse, write: UseWrite): Promise<string | Date | null> {
    if (before.purpose !== "tracker" || before.scope === write.scope) return null;
    const at = `product_id = ? AND hold = 'issue' AND issue->>'connectionId' = ? AND issue->>'place' = ? AND issue->'gone' IS NULL`;
    const row = (await db
      .prepare(`SELECT MIN(COALESCE((issue->>'seenAt')::timestamptz, ?::timestamptz)) AS seen FROM todos WHERE ${at}`)
      .get(isoOrNull(before.issues_seen_at) ?? iso(before.created_at), write.productId, before.id, write.scope)) as { seen: string | Date | null } | undefined;
    await db.prepare(`UPDATE todos SET issue = issue - 'seenAt' WHERE ${at} AND issue->>'seenAt' IS NOT NULL`).run(write.productId, before.id, write.scope);
    return row?.seen ?? null;
  }

  /** A connection and one use of it, as a seed writes them where no adapter runs: the use's id is what a linked issue names. */
  async function seedConnection(write: ConnectionWrite, use: Omit<UseWrite, "connectionId">): Promise<{ connection: ClientConnectionRow; use: UseRow }> {
    const made = await putConnection(write);
    const used = await putUse({ ...use, connectionId: write.id });
    return { connection: made!.row, use: used!.row };
  }

  async function getUse(id: string): Promise<UseRow | null> {
    const row = (await db.prepare(`SELECT * FROM connection_uses WHERE id = ?`).get(id)) as RawUse | undefined;
    return row ? toUse(row) : null;
  }

  /** The ids of a product's uses that `addedBy` added (AFK-13874), matched whole, so one session's steps never read another's. */
  async function listUseIdsAddedBy(productId: string, addedBy: string): Promise<string[]> {
    const rows = (await db.prepare(`SELECT id FROM connection_uses WHERE product_id = ? AND added_by = ?`).all(productId, addedBy)) as { id: string }[];
    return rows.map((r) => r.id);
  }

  /** Stop a use: the row as it stood, or null where there was none. */
  async function deleteUse(id: string): Promise<UseRow | null> {
    const row = (await db.prepare(`DELETE FROM connection_uses WHERE id = ? RETURNING *`).get(id)) as RawUse | undefined;
    return row ? toUse(row) : null;
  }

  /** Delete a use only where its `added_by` starts with `own`, a proof's steps' own (AFK-13709), in the delete itself; null where it doesn't. */
  async function deleteOwnUse(id: string, own: string): Promise<UseRow | null> {
    const row = (await db.prepare(`DELETE FROM connection_uses WHERE id = ? AND starts_with(added_by, ?) RETURNING *`).get(id, own)) as RawUse | undefined;
    return row ? toUse(row) : null;
  }

  /** Stamp the issue sweep's look at a tracker use (AFK-2656): the next asks for what moved since. */
  async function setIssuesSeenAt(id: string, at: string): Promise<void> {
    await db.prepare(`UPDATE connection_uses SET issues_seen_at = ?::timestamptz WHERE id = ?`).run(at, id);
  }

  /**
   * The `deliver` use a product's Vercel target goes through (AFK-9817), with
   * the connection, or null where none names the target.
   */
  async function deliverUseOf(productId: string, target: string): Promise<{ use: UseRow; connection: ClientConnectionRow } | null> {
    const row = (await db
      .prepare(
        `SELECT ${CONNECTION_COLUMNS}, u.id AS use_id FROM connection_uses u JOIN connections c ON c.id = u.connection_id
          WHERE u.product_id = ? AND u.purpose = 'deliver' AND u.scope = ? ORDER BY u.created_at DESC LIMIT 1`,
      )
      .get(productId, target)) as (Raw & { use_id: string }) | undefined;
    if (!row) return null;
    const use = await getUse(row.use_id);
    return use ? { use, connection: toConnection(row) } : null;
  }

  /**
   * A `deliver` use for each Vercel target of the client's products that
   * names a team one of its Vercel connections reaches and has none yet
   * (AFK-9817), and for each publish target whose owner an installation of
   * afk's GitHub App the client holds reaches (AFK-12418): what connecting
   * a team or giving an installation, and the boot's move, write. How many
   * were written.
   */
  async function writeDeliverUses(clientId: string): Promise<number> {
    const rows = (await db
      .prepare(
        `SELECT t.product_id, t.name,
                (SELECT c.id FROM connections c
                  WHERE c.client_id = p.client_id
                    AND ((t.spec::jsonb->>'kind' = 'vercel' AND c.tool = 'vercel' AND c.reach = t.spec::jsonb->>'team')
                      OR (t.spec::jsonb->>'kind' = 'publish' AND c.tool = 'github-app' AND lower(c.reach) = lower(split_part(t.spec::jsonb->>'to', '/', 1))))
                  ORDER BY c.created_at LIMIT 1) AS connection_id
           FROM delivery_targets t JOIN products p ON p.id = t.product_id
          WHERE p.client_id = ? AND (t.spec::jsonb->>'kind' = 'vercel' OR (t.spec::jsonb->>'kind' = 'publish' AND t.spec::jsonb->>'to' NOT LIKE 'stub://%'))
            AND NOT EXISTS (SELECT 1 FROM connection_uses u WHERE u.product_id = t.product_id AND u.purpose = 'deliver' AND u.scope = t.name)`,
      )
      .all(clientId)) as { product_id: string; name: string; connection_id: string | null }[];
    let written = 0;
    for (const r of rows) {
      if (!r.connection_id) continue;
      await db
        .prepare(`INSERT INTO connection_uses (id, connection_id, product_id, purpose, scope, public) VALUES (?, ?, ?, 'deliver', ?, false)`)
        .run(randomUUID(), r.connection_id, r.product_id, r.name);
      written++;
    }
    return written;
  }

  /** Every connection's credential reference: what the suite holds no session's environment to. */
  async function connectionCredentialRefs(): Promise<string[]> {
    const rows = (await db.prepare(`SELECT credential_ref FROM connections`).all()) as { credential_ref: string }[];
    return rows.map((r) => r.credential_ref);
  }

  /**
   * Point a connection's credential at where it is held now (AFK-10249), once
   * the move into OpenBao has written it there: only while the row still
   * names `from`, so a Change made meanwhile is never written over.
   */
  async function repointConnectionCredential(id: string, from: string, to: string): Promise<boolean> {
    return (await db.prepare(`UPDATE connections SET credential_ref = ? WHERE id = ? AND credential_ref = ?`).run(to, id, from)).changes > 0;
  }

  /**
   * Confirm a deploy key's host key (AFK-9811), or clear it with null, on a
   * client's connection or, where `clientId` is null, one of no client's.
   */
  async function setHostKey(id: string, clientId: string | null, line: string | null): Promise<ClientConnectionRow | null> {
    const row = (await db
      .prepare(`UPDATE connections c SET host_key = ? WHERE c.id = ? AND c.client_id IS NOT DISTINCT FROM ?::text AND (?::text IS NOT NULL OR c.product_id IS NULL) RETURNING ${CONNECTION_COLUMNS}`)
      .get(line, id, clientId, clientId)) as Raw | undefined;
    return row ? toConnection(row) : null;
  }

  /**
   * A product's land and import uses (AFK-9811), each with its connection:
   * its own, and those serving every product of its client. Only a client's
   * own connections, so one of no client's lands nothing.
   */
  async function listLandUses(clientId: string, productId: string): Promise<LandUseRow[]> {
    const rows = (await db
      .prepare(
        `SELECT ${CONNECTION_COLUMNS}, u.id AS use_id, u.purpose, u.product_id AS use_product, u.scope
           FROM connection_uses u JOIN connections c ON c.id = u.connection_id
          WHERE c.client_id = ? AND u.purpose IN ('land', 'import') AND (u.product_id = ? OR u.product_id IS NULL)
          ORDER BY u.product_id NULLS LAST, u.created_at, u.id`,
      )
      .all(clientId, productId)) as (Raw & { use_id: string; purpose: "land" | "import"; use_product: string | null; scope: string })[];
    return rows.map((r) => ({ useId: r.use_id, purpose: r.purpose, productId: r.use_product, scope: r.scope, connection: toConnection(r) }));
  }

  /**
   * The use a managed product publishes its artefacts through (AFK-14487),
   * with its connection: one of its client's own, so one of no client's
   * publishes nothing.
   */
  async function publishUseOf(productId: string): Promise<{ use: UseRow; connection: ClientConnectionRow } | null> {
    const row = (await db
      .prepare(
        `SELECT ${CONNECTION_COLUMNS}, u.id AS use_id, u.product_id AS use_product, u.purpose, u.scope, u.public AS use_public, u.issues_seen_at, u.created_at AS use_created
           FROM connection_uses u JOIN connections c ON c.id = u.connection_id
          WHERE u.product_id = ? AND u.purpose = 'publish' AND c.client_id IS NOT NULL
          ORDER BY u.created_at DESC, u.id LIMIT 1`,
      )
      .get(productId)) as (Raw & { use_id: string; use_product: string; purpose: UsePurpose; scope: string; use_public: boolean; issues_seen_at: string | Date | null; use_created: string | Date }) | undefined;
    if (!row) return null;
    return {
      connection: toConnection(row),
      use: toUse({ id: row.use_id, connection_id: row.id, product_id: row.use_product, purpose: row.purpose, scope: row.scope, public: row.use_public, issues_seen_at: row.issues_seen_at, created_at: row.use_created }),
    };
  }

  /** The connections Another host's move found no client for (AFK-9811), with their uses. */
  async function listUnclaimed(): Promise<{ rows: UnclaimedConnectionRow[]; uses: UseRow[] }> {
    const rows = (await db.prepare(`SELECT ${CONNECTION_COLUMNS} FROM connections c WHERE c.client_id IS NULL AND c.product_id IS NULL ORDER BY c.created_at, c.id`).all()) as Raw[];
    if (rows.length === 0) return { rows: [], uses: [] };
    const uses = (await db
      .prepare(`SELECT u.* FROM connection_uses u JOIN connections c ON c.id = u.connection_id WHERE c.client_id IS NULL AND c.product_id IS NULL ORDER BY u.created_at, u.id`)
      .all()) as RawUse[];
    return { rows: rows.map((r) => ({ ...toConnection(r), clientId: null })), uses: uses.map(toUse) };
  }

  async function getUnclaimed(id: string): Promise<UnclaimedConnectionRow | null> {
    const row = (await db.prepare(`SELECT ${CONNECTION_COLUMNS} FROM connections c WHERE c.id = ? AND c.client_id IS NULL AND c.product_id IS NULL`).get(id)) as Raw | undefined;
    return row ? { ...toConnection(row), clientId: null } : null;
  }

  /**
   * *Give to a client…* (AFK-9811): a connection of no client becomes
   * `clientId`'s, with its key at the client's path, only while it is still
   * no client's. Null where another give won.
   */
  async function giveConnection(id: string, clientId: string, credentialRef: string): Promise<ClientConnectionRow | null> {
    const row = (await db
      .prepare(`UPDATE connections c SET client_id = ?, credential_ref = ? WHERE c.id = ? AND c.client_id IS NULL AND c.product_id IS NULL RETURNING ${CONNECTION_COLUMNS}`)
      .get(clientId, credentialRef, id)) as Raw | undefined;
    return row ? toConnection(row) : null;
  }

  /**
   * Write what Another host's move made of one entry (AFK-9811): each
   * connection and its uses, by ids the move derives from the entry, so a
   * second run writes nothing twice.
   */
  async function putMoved(moved: MovedConnection[]): Promise<void> {
    await db.transaction(async () => {
      for (const { connection: c, uses } of moved) {
        await db
          .prepare(
            `INSERT INTO connections (id, client_id, product_id, kind, tool, place, reach, name, public, identity_kind, identity_name, credential_ref, lapses_at, installation_id, host_key, fixture, checked_at)
             VALUES (@id, @clientId, NULL, @kind, @tool, @reach, @reach, @name, false, @identityKind, @identityName, @credentialRef, @lapsesAt, @installationId, @hostKey, @fixture, statement_timestamp())
             ON CONFLICT (id) DO NOTHING`,
          )
          .run({
            id: c.id,
            clientId: c.clientId,
            kind: KIND_OF_TOOL[c.tool],
            tool: c.tool,
            reach: c.reach,
            name: c.name ?? null,
            identityKind: c.identity.kind,
            identityName: c.identity.name,
            credentialRef: c.credentialRef,
            lapsesAt: c.lapsesAt,
            installationId: c.installationId ?? null,
            hostKey: c.hostKey,
            fixture: c.fixture,
          });
        for (const u of uses) {
          await db
            .prepare(`INSERT INTO connection_uses (id, connection_id, product_id, purpose, scope, public) VALUES (?, ?, ?, ?, ?, false) ON CONFLICT (id) DO NOTHING`)
            .run(u.id, c.id, u.productId, u.purpose, u.scope);
        }
      }
    })();
  }

  return {
    listClientConnections,
    listAllConnections,
    getConnection,
    listUses,
    listReadUses,
    listConnections,
    putConnection,
    renameConnection,
    deleteConnection,
    putUse,
    seedConnection,
    getUse,
    listUseIdsAddedBy,
    deleteUse,
    deleteOwnUse,
    deliverUseOf,
    writeDeliverUses,
    connectionCredentialRefs,
    repointConnectionCredential,
    setIssuesSeenAt,
    setHostKey,
    listLandUses,
    publishUseOf,
    listUnclaimed,
    getUnclaimed,
    giveConnection,
    putMoved,
  };
}

/** What a connection reaches: a product has at most one code host, tracker and wiki, and any number of Vercel targets (`deliver`, AFK-9817). */
export type ConnectionKind = "code" | "tracker" | "wiki" | "deliver";

/**
 * The tools afk knows how to name. Each has an adapter once a part of the
 * plan builds one (AFK-2650, AFK-2652). `github-app` is an installation of
 * afk's own GitHub App, the one that lands (AFK-9812), apart from the
 * reader App's `github`.
 */
export type ConnectionTool = "github" | "github-issues" | "jira" | "confluence" | "git" | "vercel" | "github-app";

/** The kind each tool serves, as the release before's `kind` column reads it. */
export const KIND_OF_TOOL: Record<ConnectionTool, ConnectionKind> = { github: "code", "github-issues": "tracker", jira: "tracker", confluence: "wiki", git: "code", vercel: "deliver", "github-app": "code" };

/**
 * Who a credential is, as the tool says: a service account or an app
 * installation; a login the host names (`user`, AFK-9786), which may be a
 * person's or a machine user's, since GitHub's `/user` answers alike for
 * both; a person Jira or Confluence names (`atlassian`, AFK-9813); a
 * token the host doesn't name (`unnamed`, whose name is the host); on
 * Vercel (AFK-9817), afk's integration's installation (`integration`) or a
 * login Vercel names, whose token it is (`vercel`); or a deploy key (`key`,
 * AFK-9811), named by the host it opens.
 */
export interface Identity {
  kind: "service" | "app" | "user" | "atlassian" | "unnamed" | "integration" | "vercel" | "key";
  /** The account's name in the tool: afk-payments, Sam Okafor. */
  name: string;
}
