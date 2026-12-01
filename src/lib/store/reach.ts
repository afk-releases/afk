import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import { prepareQuietly } from "./connection";
import type { AfkRead, AfkReadKind, GrantWidth, ReachGrant } from "../domain/clients";

/**
 * Reach (AFK-993, T13 of AFK-988's plan): what a client opens of its work to
 * its other products and to other clients, and the log each client sees of
 * afk's own sessions reading it. Who may read what is `src/lib/reach.ts`'s;
 * this is the record it reads.
 */

/** What one product's sessions reach beyond themselves, read in one go. */
export interface ReachInputs {
  productId: string;
  clientId: string;
  /** Product afk's slug test is the caller's: here, only the slug. */
  slug: string;
  /** The client keeps its products apart. */
  apart: boolean;
  /** The client's other products. */
  siblings: string[];
  /** The live grants this product reads by. */
  grants: { width: GrantWidth; productId: string | null; documentId: string | null; route: string | null; edit: boolean }[];
}

/** A session's reach inputs: `ReachInputs` from the session's side, a client session's included. */
export interface CallerInputs {
  /** Null for a client session. */
  productId: string | null;
  slug: string | null;
  clientId: string;
  apart: boolean;
  /** For a client session, every product of its client. */
  siblings: string[];
  grants: ReachInputs["grants"];
}

/** An asset's owner, by its columns. */
export interface AssetOwnerRow {
  todoId: string | null;
  docId: string | null;
  productId: string | null;
}

export interface GiveGrant {
  readerProductId: string;
  ownerClientId: string;
  width: GrantWidth;
  productId?: string | null;
  documentId?: string | null;
  route?: string | null;
  edit?: boolean;
  givenBy: string;
  /** The person giving it (AFK-1036), beside the name `givenBy` keeps. */
  givenByPersonId?: string | null;
}

export interface AfkReadEntry {
  sessionId: string;
  clientId: string;
  kind: AfkReadKind;
  what: string;
  detail?: string | null;
}

interface GrantRow {
  id: string;
  reader_product_id: string;
  reader_product_name: string;
  reader_client_id: string;
  reader_client_name: string;
  owner_client_id: string;
  owner_client_name: string;
  width: GrantWidth;
  product_id: string | null;
  product_name: string | null;
  document_id: string | null;
  document_title: string | null;
  route: string | null;
  edit: boolean | number;
  given_by: string;
  given_at: string;
  revoked_by: string | null;
  revoked_at: string | null;
}

/**
 * How much of a read's `what` and `detail` a client's log keeps: a row of an
 * append-only log a client reads a page of 200 at a time, so its size is
 * held, and a text past it is kept cut with a mark that says how much was
 * left out (AFK-8984).
 */
export const READ_WHAT_MAX = 500;
export const READ_DETAIL_MAX = 20_000;

/** A text cut to `max` characters, the cut saying how many it left out. */
export function cutMarked(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… (cut: ${(text.length - max).toLocaleString("en-GB")} more characters not kept)`;
}

const GRANT_SELECT = `
  SELECT g.*, rp.name AS reader_product_name, rp.client_id AS reader_client_id, rc.name AS reader_client_name,
         oc.name AS owner_client_name, p.name AS product_name, d.title AS document_title
    FROM reach_grants g
    JOIN products rp ON rp.id = g.reader_product_id
    JOIN clients rc ON rc.id = rp.client_id
    JOIN clients oc ON oc.id = g.owner_client_id
    LEFT JOIN products p ON p.id = g.product_id
    LEFT JOIN documents d ON d.id = g.document_id`;

function toGrant(r: GrantRow): ReachGrant {
  return {
    id: r.id,
    readerProductId: r.reader_product_id,
    readerProductName: r.reader_product_name,
    readerClientId: r.reader_client_id,
    readerClientName: r.reader_client_name,
    ownerClientId: r.owner_client_id,
    ownerClientName: r.owner_client_name,
    width: r.width,
    productId: r.product_id,
    productName: r.product_name,
    documentId: r.document_id,
    documentTitle: r.document_title,
    route: r.route,
    edit: !!r.edit,
    givenBy: r.given_by,
    givenAt: r.given_at,
    revokedBy: r.revoked_by,
    revokedAt: r.revoked_at,
  };
}

/** A grant that names what its width needs, and opens nothing of the reader's own. */
export function grantProblem(g: GiveGrant, owner: { productClient: string | null; documentClient: string | null; readerClient: string | null; apart: boolean }): string | null {
  if (!owner.readerClient) return "no such reading product";
  if (g.width === "document") {
    if (!g.documentId) return "a document grant names its document";
    if (owner.documentClient !== g.ownerClientId) return "that document is not this client's";
  } else {
    if (!g.productId) return `a ${g.width} grant names the product`;
    if (owner.productClient !== g.ownerClientId) return "that product is not this client's";
    if (g.productId === g.readerProductId) return "a product already reaches its own work";
    if (g.width === "route" && !g.route?.trim()) return "a route grant names its route";
  }
  if (g.edit && g.width !== "product") return "only a whole-product grant may edit";
  if (owner.readerClient === g.ownerClientId && !owner.apart) {
    return "this client's products already reach each other; keep them apart first";
  }
  return null;
}

export function makeReach(db: PgDb) {
  const insertRead = prepareQuietly(
    db,
    `INSERT INTO afk_reads (at, session_id, client_id, kind, what, detail)
     VALUES (@at, @sessionId, @clientId, @kind, @what, @detail)`,
    { evicts: false },
  );
  const insertReadsElsewhere = prepareQuietly(
    db,
    `INSERT INTO afk_reads (at, session_id, client_id, kind, what, detail)
     SELECT @at, @sessionId, id, @kind, @what, @detail FROM clients WHERE id <> @ownClientId`,
    { evicts: false },
  );

  /** One product's reach inputs, cached until a client, product or grant is written. */
  async function reachInputs(productId: string): Promise<ReachInputs | null> {
    return db.cached(["clients", "products", "reach_grants"], `reach:${productId}`, async () => {
      const own = (await db
        .prepare(
          `SELECT p.id, p.slug, p.client_id, c.products_apart
             FROM products p JOIN clients c ON c.id = p.client_id WHERE p.id = ?`,
        )
        .get(productId)) as { id: string; slug: string; client_id: string; products_apart: boolean | number } | undefined;
      if (!own) return null;
      const siblings = (await db
        .prepare("SELECT id FROM products WHERE client_id = ? AND id <> ?")
        .all(own.client_id, productId)) as { id: string }[];
      const grants = (await db
        .prepare(
          `SELECT width, product_id, document_id, route, edit FROM reach_grants
            WHERE reader_product_id = ? AND revoked_at IS NULL`,
        )
        .all(productId)) as { width: GrantWidth; product_id: string | null; document_id: string | null; route: string | null; edit: boolean | number }[];
      return {
        productId,
        clientId: own.client_id,
        slug: own.slug,
        apart: !!own.products_apart,
        siblings: siblings.map((s) => s.id),
        grants: grants.map((g) => ({
          width: g.width,
          productId: g.product_id,
          documentId: g.document_id,
          route: g.route,
          edit: !!g.edit,
        })),
      };
    });
  }

  async function giveGrant(g: GiveGrant): Promise<ReachGrant> {
    const [reader, product, document, owner] = await Promise.all([
      db.prepare("SELECT client_id FROM products WHERE id = ?").get(g.readerProductId) as Promise<{ client_id: string } | undefined>,
      g.productId ? (db.prepare("SELECT client_id FROM products WHERE id = ?").get(g.productId) as Promise<{ client_id: string } | undefined>) : undefined,
      g.documentId ? (db.prepare(DOC_CLIENT).get(g.documentId) as Promise<{ client_id: string | null } | undefined>) : undefined,
      db.prepare("SELECT products_apart FROM clients WHERE id = ?").get(g.ownerClientId) as Promise<{ products_apart: boolean | number } | undefined>,
    ]);
    if (!owner) throw new Error("no such client");
    const problem = grantProblem(g, {
      readerClient: reader?.client_id ?? null,
      productClient: product?.client_id ?? null,
      documentClient: document?.client_id ?? null,
      apart: !!owner.products_apart,
    });
    if (problem) throw new Error(problem);
    const id = randomUUID();
    await db
      .prepare(
        `INSERT INTO reach_grants (id, reader_product_id, owner_client_id, width, product_id, document_id, route, edit, given_by, given_by_person_id, given_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        g.readerProductId,
        g.ownerClientId,
        g.width,
        g.width === "document" ? null : g.productId,
        g.width === "document" ? g.documentId : null,
        g.width === "route" ? g.route!.trim() : null,
        g.width === "product" && !!g.edit,
        g.givenBy,
        g.givenByPersonId ?? null,
        new Date().toISOString(),
      );
    return (await getGrant(id))!;
  }

  async function getGrant(id: string): Promise<ReachGrant | null> {
    const row = (await db.prepare(`${GRANT_SELECT} WHERE g.id = ?`).get(id)) as GrantRow | undefined;
    return row ? toGrant(row) : null;
  }

  /** Revoke a grant its owner gave; a grant already revoked keeps its first stamp. */
  async function revokeGrant(id: string, ownerClientId: string, by: string, byPersonId: string | null = null): Promise<ReachGrant | null> {
    await db
      .prepare(
        `UPDATE reach_grants SET revoked_by = ?, revoked_by_person_id = ?, revoked_at = ?
          WHERE id = ? AND owner_client_id = ? AND revoked_at IS NULL`,
      )
      .run(by, byPersonId, new Date().toISOString(), id, ownerClientId);
    const grant = await getGrant(id);
    return grant && grant.ownerClientId === ownerClientId ? grant : null;
  }

  /** A client's live grants: those it gave, and those its products read by. */
  async function grantsOfClient(clientId: string): Promise<{ given: ReachGrant[]; received: ReachGrant[] }> {
    const given = (await db
      .prepare(`${GRANT_SELECT} WHERE g.owner_client_id = ? AND g.revoked_at IS NULL ORDER BY g.given_at DESC`)
      .all(clientId)) as GrantRow[];
    const received = (await db
      .prepare(`${GRANT_SELECT} WHERE rp.client_id = ? AND g.revoked_at IS NULL ORDER BY g.given_at DESC`)
      .all(clientId)) as GrantRow[];
    return { given: given.map(toGrant), received: received.map(toGrant) };
  }

  /** One line of a client's log of afk's reads. Quiet: no page shows it live. A text past its most is kept cut, and says so (AFK-8984). */
  async function recordAfkRead(entry: AfkReadEntry): Promise<void> {
    await insertRead.run({
      at: new Date().toISOString(),
      sessionId: entry.sessionId,
      clientId: entry.clientId,
      kind: entry.kind,
      what: cutMarked(entry.what, READ_WHAT_MAX),
      detail: entry.detail === undefined || entry.detail === null ? null : cutMarked(entry.detail, READ_DETAIL_MAX),
    });
  }

  /**
   * One read of afk's that may hold any client's rows, in every other
   * client's log (AFK-5991): one statement whatever the number of clients,
   * where a row each in turn wrote one a client.
   */
  async function recordAfkReadsElsewhere(entry: Omit<AfkReadEntry, "clientId"> & { ownClientId: string }): Promise<void> {
    await insertReadsElsewhere.run({
      at: new Date().toISOString(),
      sessionId: entry.sessionId,
      ownClientId: entry.ownClientId,
      kind: entry.kind,
      what: cutMarked(entry.what, READ_WHAT_MAX),
      detail: entry.detail === undefined || entry.detail === null ? null : cutMarked(entry.detail, READ_DETAIL_MAX),
    });
  }

  /** A client's log, newest first, a page at a time. */
  async function afkReadsOf(clientId: string, opts: { before?: string; limit?: number } = {}): Promise<AfkRead[]> {
    const before = opts.before ? "AND r.at < ?" : "";
    const params: unknown[] = [clientId, ...(opts.before ? [opts.before] : []), opts.limit ?? 200];
    const rows = (await db
      .prepare(
        `SELECT r.id, r.at, r.session_id, r.kind, r.what, r.detail, COALESCE(s.ref, t.ref, s.title, r.session_id) AS label
           FROM afk_reads r
           LEFT JOIN sessions s ON s.id = r.session_id
           LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
          WHERE r.client_id = ? ${before}
          ORDER BY r.at DESC, r.id DESC LIMIT ?`,
      )
      .all(...params)) as {
      id: number | string;
      at: string;
      session_id: string;
      kind: AfkReadKind;
      what: string;
      detail: string | null;
      label: string;
    }[];
    return rows.map((r) => ({
      id: Number(r.id),
      at: r.at,
      sessionId: r.session_id,
      sessionLabel: r.label,
      kind: r.kind,
      what: r.what,
      detail: r.detail,
    }));
  }


  /** Where an asset hangs (AFK-993): its todo, its document, or its slide's deck's product. */
  async function assetOwnerOf(id: string): Promise<AssetOwnerRow | null> {
    const row = (await db
      .prepare(
        `SELECT a.todo_id, a.doc_id, k.product_id AS slide_product
           FROM assets a
           LEFT JOIN demo_slides s ON s.id = a.slide_id
           LEFT JOIN demo_decks k ON k.id = s.deck_id
          WHERE a.id = ?`,
      )
      .get(id)) as { todo_id: string | null; doc_id: string | null; slide_product: string | null } | undefined;
    if (!row) return null;
    return { todoId: row.todo_id, docId: row.doc_id, productId: row.slide_product };
  }

  /**
   * A session's reach, read in one statement (AFK-993): its product (a Do's
   * is its todo's) or, for a client session, none; its client and whether it
   * keeps its products apart; its client's other products; and the live
   * grants its product reads by. Null where the session or its place is gone.
   */
  async function callerInputs(sessionId: string): Promise<CallerInputs | null> {
    const rows = (await db
      .prepare(
        `WITH s AS (SELECT altitude, attach_id FROM sessions WHERE id = ?),
       me AS (
         SELECT pr.id AS product_id, pr.slug, c.id AS client_id, c.products_apart
           FROM s
           LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
           LEFT JOIN products pr ON pr.id = CASE WHEN s.altitude = 'product' THEN s.attach_id ELSE t.product_id END
           JOIN clients c ON c.id = COALESCE(pr.client_id, CASE WHEN s.altitude = 'client' THEN s.attach_id END)
       )
     SELECT 'me' AS kind, product_id AS id, slug, client_id, products_apart AS apart,
            NULL AS width, NULL AS document_id, NULL AS route, CAST(NULL AS boolean) AS edit
       FROM me
     UNION ALL
     SELECT 'sibling', p.id, NULL, NULL, CAST(NULL AS boolean), NULL, NULL, NULL, CAST(NULL AS boolean)
       FROM products p JOIN me ON p.client_id = me.client_id
      WHERE me.product_id IS NULL OR p.id <> me.product_id
     UNION ALL
     SELECT 'grant', g.product_id, NULL, NULL, CAST(NULL AS boolean), g.width, g.document_id, g.route, g.edit
       FROM reach_grants g JOIN me ON g.reader_product_id = me.product_id
      WHERE g.revoked_at IS NULL`,
      )
      .all(sessionId)) as {
      kind: "me" | "sibling" | "grant";
      id: string | null;
      slug: string | null;
      client_id: string | null;
      apart: boolean | number | null;
      width: GrantWidth | null;
      document_id: string | null;
      route: string | null;
      edit: boolean | number | null;
    }[];
    const me = rows.find((r) => r.kind === "me");
    if (!me?.client_id) return null;
    return {
      productId: me.id,
      slug: me.slug,
      clientId: me.client_id,
      apart: !!me.apart,
      siblings: rows.filter((r) => r.kind === "sibling").map((r) => r.id!),
      grants: rows
        .filter((r) => r.kind === "grant")
        .map((r) => ({ width: r.width!, productId: r.id, documentId: r.document_id, route: r.route, edit: !!r.edit })),
    };
  }

  return { callerInputs, assetOwnerOf, reachInputs, giveGrant, getGrant, revokeGrant, grantsOfClient, recordAfkRead, recordAfkReadsElsewhere, afkReadsOf };
}

/** The client a document is under, through whichever owner it has. */
const DOC_CLIENT = `
  SELECT COALESCE(d.client_id, p.client_id, tp.client_id, sp.client_id, sc.id, stp.client_id) AS client_id
    FROM documents d
    LEFT JOIN products p ON p.id = d.product_id
    LEFT JOIN todos t ON t.id = d.todo_id LEFT JOIN products tp ON tp.id = t.product_id
    LEFT JOIN sessions s ON s.id = d.session_id
    LEFT JOIN products sp ON s.altitude = 'product' AND sp.id = s.attach_id
    LEFT JOIN clients sc ON s.altitude = 'client' AND sc.id = s.attach_id
    LEFT JOIN todos st ON s.altitude = 'todo' AND st.id = s.attach_id LEFT JOIN products stp ON stp.id = st.product_id
   WHERE d.id = ?`;
