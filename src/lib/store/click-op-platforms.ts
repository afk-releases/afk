import { randomUUID } from "node:crypto";
import type { DeclaredPlatform, PlatformSpec } from "../domain/click-op-platforms";
import type { PgDb } from "./connection";

interface PlatformRow {
  id: string;
  product_id: string | null;
  client_id: string | null;
  name: string;
  spec: string;
  why: string;
  proposed_by: string;
  approved_by_product_id: string;
  approved_at: string | Date;
  at_name: string | null;
  approver_name: string | null;
}

const iso = (v: string | Date): string => (v instanceof Date ? v.toISOString() : v);

/** Only the spec's own fields, in a fixed order, so equal declarations write equal text. */
export function platformSpecText(s: PlatformSpec): string {
  return JSON.stringify({
    signIn: s.signIn,
    account: { url: s.account.url, read: s.account.read },
    signOut: { url: s.signOut.url, ...(s.signOut.press ? { press: s.signOut.press } : {}) },
    hosts: s.hosts.map((h) => ({ host: h.host, kind: h.kind, ...(h.inspect ? { inspect: { methods: h.inspect.methods, paths: h.inspect.paths } } : {}) })),
    // Only where it names some (AFK-11820), so a declaration from before them writes the text it wrote.
    ...(s.keyShapes?.length ? { keyShapes: s.keyShapes.map((k) => ({ prefix: k.prefix, chars: k.chars, min: k.min, max: k.max })) } : {}),
  });
}

function platformOf(r: PlatformRow): DeclaredPlatform {
  const spec = JSON.parse(r.spec) as PlatformSpec;
  return {
    ...spec,
    id: r.id,
    name: r.name,
    at: r.product_id ? { scope: "product", id: r.product_id, name: r.at_name ?? "" } : { scope: "client", id: r.client_id!, name: r.at_name ?? "" },
    why: r.why,
    proposedBy: r.proposed_by,
    approvedBy: { id: r.approved_by_product_id, name: r.approver_name ?? "" },
    approvedAt: iso(r.approved_at),
  };
}

const SELECT = `SELECT p.*, COALESCE(pp.name, c.name) AS at_name, ap.name AS approver_name
  FROM click_op_platforms p
  LEFT JOIN products pp ON pp.id = p.product_id
  LEFT JOIN clients c ON c.id = p.client_id
  LEFT JOIN products ap ON ap.id = p.approved_by_product_id`;

/** A declaration as its approve writes it. */
export interface PlatformWrite extends PlatformSpec {
  name: string;
  at: { scope: "product" | "client"; id: string };
  why: string;
  proposedBy: string;
  approvedByProductId: string;
}

/**
 * Click-op platforms a product or a client declares (AFK-11816). What may be
 * declared, and by whose verdict, is `click-op-platforms.ts`'s and
 * `guardrails/hold.ts`'s; nothing here decides it.
 */
export function makeClickOpPlatforms(db: PgDb) {
  /** The declarations that reach a product: its client's, then its own, each by name. */
  async function declaredPlatformsFor(productId: string): Promise<DeclaredPlatform[]> {
    const rows = (await db
      .prepare(
        `${SELECT} WHERE p.product_id = ? OR p.client_id = (SELECT client_id FROM products WHERE id = ?)
         ORDER BY (p.client_id IS NULL), lower(p.name)`,
      )
      .all(productId, productId)) as PlatformRow[];
    return rows.map(platformOf);
  }

  /** A client's declarations and those of every product of the client: what a new name of either may not meet. */
  async function declaredPlatformsOfClient(clientId: string): Promise<DeclaredPlatform[]> {
    const rows = (await db
      .prepare(`${SELECT} WHERE p.client_id = ? OR p.product_id IN (SELECT id FROM products WHERE client_id = ?) ORDER BY lower(p.name)`)
      .all(clientId, clientId)) as PlatformRow[];
    return rows.map(platformOf);
  }

  /** The declaration of this name at a product or a client, in any case; null where none is. */
  async function getDeclaredPlatform(at: { scope: "product" | "client"; id: string }, name: string): Promise<DeclaredPlatform | null> {
    const col = at.scope === "product" ? "product_id" : "client_id";
    const r = (await db.prepare(`${SELECT} WHERE p.${col} = ? AND lower(p.name) = lower(?)`).get(at.id, name.trim())) as PlatformRow | undefined;
    return r ? platformOf(r) : null;
  }

  /** Write an approved declaration, over one of the same name at the same place. */
  async function putDeclaredPlatform(w: PlatformWrite): Promise<DeclaredPlatform> {
    const now = new Date().toISOString();
    const col = w.at.scope === "product" ? "product_id" : "client_id";
    await db.transaction(async () => {
      const spec = platformSpecText(w);
      const moved = await db
        .prepare(`UPDATE click_op_platforms SET name = ?, spec = ?, why = ?, proposed_by = ?, approved_by_product_id = ?, approved_at = ?, updated_at = ? WHERE ${col} = ? AND lower(name) = lower(?)`)
        .run(w.name.trim(), spec, w.why, w.proposedBy, w.approvedByProductId, now, now, w.at.id, w.name.trim());
      if (moved.changes) return;
      await db
        .prepare(
          `INSERT INTO click_op_platforms (id, product_id, client_id, name, spec, why, proposed_by, approved_by_product_id, approved_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), w.at.scope === "product" ? w.at.id : null, w.at.scope === "client" ? w.at.id : null, w.name.trim(), spec, w.why, w.proposedBy, w.approvedByProductId, now, now, now);
    })();
    return (await getDeclaredPlatform(w.at, w.name))!;
  }

  /** Take a declaration off; false where there was none. */
  async function removeDeclaredPlatform(at: { scope: "product" | "client"; id: string }, name: string): Promise<boolean> {
    const col = at.scope === "product" ? "product_id" : "client_id";
    return (await db.prepare(`DELETE FROM click_op_platforms WHERE ${col} = ? AND lower(name) = lower(?)`).run(at.id, name.trim())).changes > 0;
  }

  /**
   * Write an approved declaration where `refusal`, read inside the same
   * transaction, finds nothing against it: transactions never interleave,
   * so two approves of one name can't both pass their checks. The refusal
   * where it found one, else null.
   */
  async function writeDeclaredPlatformIf(w: PlatformWrite, refusal: () => Promise<string | null>): Promise<string | null> {
    return await db.transaction(async () => {
      const why = await refusal();
      if (why) return why;
      await putDeclaredPlatform(w);
      return null;
    })();
  }

  /** The products told of a client's declaration its hold wrote: each stamped once its Security lead was told or woken. */
  async function platformTellsOf(holdId: string): Promise<string[]> {
    return (await db.prepare("SELECT product_id FROM click_op_platform_tells WHERE hold_id = ?").pluck().all(holdId)) as string[];
  }

  /** Stamp a product's Security lead told of a hold's declaration at `at`; false where it was already stamped. */
  async function claimPlatformTell(holdId: string, productId: string, at: string): Promise<boolean> {
    return (await db.prepare("INSERT INTO click_op_platform_tells (hold_id, product_id, told_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(holdId, productId, at)).changes > 0;
  }

  /** The tell stamped at `at` went nowhere: untold again, where it still reads `at`. How many went back. */
  async function unclaimPlatformTell(holdId: string, productId: string, at: string): Promise<number> {
    return (await db.prepare("DELETE FROM click_op_platform_tells WHERE hold_id = ? AND product_id = ? AND told_at = ?").run(holdId, productId, at)).changes;
  }

  return { declaredPlatformsFor, declaredPlatformsOfClient, getDeclaredPlatform, putDeclaredPlatform, removeDeclaredPlatform, writeDeclaredPlatformIf, platformTellsOf, claimPlatformTell, unclaimPlatformTell };
}
