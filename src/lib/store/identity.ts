import type { PgDb } from "./connection";
import { isRef, normalizeRef, resolveTodoPrefix } from "../refs";
import type { TodoPrefix } from "../domain/clients";

/**
 * Take the next number for a prefix. One statement, so it is atomic without a
 * transaction, and `next` is bumped whether or not the caller's insert then
 * succeeds — numbers are burnt rather than reused, because a ref that once
 * named a deleted todo must never come back naming a different one.
 *
 * The counter is keyed on the prefix alone and always has been, which is what
 * makes a chosen todo prefix (TODO-121) cost nothing here: a prefix nobody has
 * used yet starts at 1 by itself, one rotated back to resumes where it left
 * off rather than minting a ref twice, and two clients that pick the same
 * prefix share one sequence instead of colliding.
 */
export async function allocateRefOn(handle: PgDb, prefix: string): Promise<string> {
  const row = (await handle
    .prepare(
      `INSERT INTO ref_counters (prefix, next) VALUES (?, 2)
       ON CONFLICT(prefix) DO UPDATE SET next = ref_counters.next + 1
       RETURNING next`,
    )
    .get(prefix)) as { next: number };
  return `${prefix}-${row.next - 1}`;
}

export function makeIdentity(db: PgDb) {
  /** Take the next ref for a prefix, e.g. "TODO-31". Never reuses a number. */
  async function allocateRef(prefix: string): Promise<string> {
    return allocateRefOn(db, prefix);
  }

  /**
   * Give a prefix a counter without spending a number. Called the moment a
   * prefix is *chosen* rather than first used, so the prose auto-linker knows
   * about AFK- before AFK-1 exists, and so the UI can say which number the
   * next todo will get.
   */
  async function seedRefCounter(prefix: string): Promise<void> {
    await db.prepare(
      "INSERT INTO ref_counters (prefix, next) VALUES (?, 1) ON CONFLICT(prefix) DO NOTHING",
    ).run(prefix);
  }

  /** The number the next ref on this prefix will carry. 1 for an unused one. */
  async function nextRefNumber(prefix: string): Promise<number> {
    const row = (await db
      .prepare("SELECT next FROM ref_counters WHERE prefix = ?")
      .get(prefix)) as { next: number } | undefined;
    return row?.next ?? 1;
  }

  /**
   * The prefix a ref minted at this attachment takes, and which rung of the
   * chain answered: a product's own override, else its client's, else TODO;
   * a client's own, else TODO. One query, written once, because two things
   * mint under it — a todo filed on a product, and an exploration started on a
   * product or a client (AFK-174) — and a second copy of the chain is a second
   * place for a rotated prefix to be read two ways.
   */
  async function prefixAt(
    at: { productId: string } | { clientId: string },
  ): Promise<Omit<TodoPrefix, "next">> {
    if ("clientId" in at) {
      const row = (await db
        .prepare("SELECT todo_prefix AS client FROM clients WHERE id = ?")
        .get(at.clientId)) as { client: string | null } | undefined;
      return resolveTodoPrefix(null, row?.client);
    }
    const row = (await db
      .prepare(
        `SELECT p.todo_prefix AS own, c.todo_prefix AS client
           FROM products p JOIN clients c ON c.id = p.client_id
          WHERE p.id = ?`,
      )
      .get(at.productId)) as { own: string | null; client: string | null } | undefined;
    return resolveTodoPrefix(row?.own, row?.client);
  }

  /**
   * Every prefix todos have ever been minted under or are set to be minted
   * under — the union of the counters (which is the history, rotated-away
   * prefixes included) and what is chosen right now. What matters is that no
   * chosen prefix is missing, because a missing one stops auto-linking in
   * prose.
   */
  async function knownTodoPrefixes(): Promise<string[]> {
    const rows = (await db
      .prepare(
        `SELECT prefix FROM ref_counters
         UNION SELECT todo_prefix FROM clients WHERE todo_prefix IS NOT NULL
         UNION SELECT todo_prefix FROM products WHERE todo_prefix IS NOT NULL
         ORDER BY prefix`,
      )
      .all()) as { prefix: string }[];
    return rows.map((r) => r.prefix);
  }

  /**
   * Todo lookups take either identity: the UUID every foreign key points at,
   * or the ref a human or agent actually says. Case-insensitive on the ref.
   */
  async function lookup<T>(table: string, idOrRef: string): Promise<T | undefined> {
    return (await db
      .prepare(`SELECT * FROM ${table} WHERE id = ? OR ref = ?`)
      .get(idOrRef, normalizeRef(idOrRef))) as T | undefined;
  }

  /**
   * Collapse either identity to the UUID the table is keyed on, so a ref works
   * anywhere an id does — writes included, not just the getters. If agents are
   * to speak refs (they are), every entry point has to hear them.
   *
   * A UUID costs nothing here (a shape check, no query), and an unknown ref is
   * returned untouched so the caller's own "no such todo" check still fires.
   */
  async function uuidFor(table: string, idOrRef: string): Promise<string> {
    if (!isRef(idOrRef)) return idOrRef;
    const row = (await db
      .prepare(`SELECT id FROM ${table} WHERE ref = ?`)
      .get(normalizeRef(idOrRef))) as { id: string } | undefined;
    return row?.id ?? idOrRef;
  }

  return {
    allocateRef,
    seedRefCounter,
    nextRefNumber,
    prefixAt,
    knownTodoPrefixes,
    lookup,
    uuidFor,
  };
}

export type Identity = ReturnType<typeof makeIdentity>;
