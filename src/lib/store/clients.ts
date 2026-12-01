import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import { normalizeTodoPrefix } from "../refs";
import { clientSlug } from "../client-slug";
import type { Client, TodoPrefix } from "../domain/clients";
import type { Identity } from "./identity";

/** The seeded default client; every product lands here unless told otherwise. */
export const PERSONAL_CLIENT_ID = "personal";

interface ClientRow {
  id: string;
  name: string;
  slug: string | null;
  todo_prefix: string | null;
  /** The first account of the client's own pool (AFK-2754), as `CLIENT_COLUMNS` reads it; null for none. */
  pool_account_id: string | null;
  cell_id: string | null;
  products_apart: number | boolean;
  created_at: string;
}

/**
 * A client's row, with the first account of its own pool (AFK-2754) in
 * place of the retired `account_id`, which nothing reads or writes since
 * AFK-2757 (its drop waits on every place running past that, rule 2.3).
 */
const CLIENT_COLUMNS = `c.*, (SELECT m.account_id FROM account_pool_members m WHERE m.client_id = c.id
                                ORDER BY m.seq LIMIT 1) AS pool_account_id`;

/**
 * Clients: the entity products are owned by and work is done on behalf of.
 * The top of the model and the only container above a product.
 */
export function makeClients(db: PgDb, identity: Identity) {
  const { seedRefCounter, nextRefNumber } = identity;

  function toClient(r: ClientRow): Client {
    return {
      id: r.id,
      name: r.name,
      // Null only on a row written past the store — the seeded Personal on a
      // fresh store, a test's raw insert — whose id is its slug.
      slug: r.slug ?? r.id,
      todoPrefix: r.todo_prefix,
      createdAt: r.created_at,
      accountId: r.pool_account_id,
      cellId: r.cell_id,
      productsApart: !!r.products_apart,
    };
  }

  async function listClients(): Promise<Client[]> {
    // Cached as `getClient` is (AFK-3913): a product's page reads it in its metadata and again in its body.
    return db.cached(["clients", "account_pool_members"], "clients", async () => {
      // Personal first — it's the default home — then the rest by name.
      const rows = (await db
        .prepare(
          `SELECT ${CLIENT_COLUMNS} FROM clients c
           ORDER BY CASE WHEN id = '${PERSONAL_CLIENT_ID}' THEN 0 ELSE 1 END,
                    lower(name)`,
        )
        .all()) as ClientRow[];
      return rows.map(toClient);
    });
  }

  async function getClient(id: string): Promise<Client | null> {
    // Cached (AFK-721): a client is read beside every product page and band.
    return db.cached(["clients", "account_pool_members"], `client:${id}`, async () => {
      const row = (await db.prepare(`SELECT ${CLIENT_COLUMNS} FROM clients c WHERE c.id = ?`).get(id)) as
        | ClientRow
        | undefined;
      return row ? toClient(row) : null;
    });
  }

  async function createClient(name: string, todoPrefix?: string | null): Promise<Client> {
    const id = randomUUID();
    const prefix = todoPrefix ? normalizeTodoPrefix(todoPrefix) : null;
    const taken = (await db.prepare("SELECT COALESCE(slug, id) AS slug FROM clients").all()) as { slug: string }[];
    await db.prepare("INSERT INTO clients (id, name, slug, todo_prefix) VALUES (?, ?, ?, ?)").run(
      id,
      name,
      clientSlug(name, taken.map((r) => r.slug)),
      prefix,
    );
    if (prefix) await seedRefCounter(prefix);
    return (await getClient(id))!;
  }

  /**
   * Rename a client, set the prefix its todos are minted under (TODO-121),
   * set its cell (AFK-811), or keep its products apart (AFK-993).
   * Passing an empty string for the prefix clears it back to the default; a
   * bad one throws rather than being silently dropped, because a prefix that
   * reaches a row is one the ref regex has to be able to match.
   *
   * Choosing a prefix seeds its counter without spending a number, so the
   * prose auto-linker knows it before its first todo exists.
   */
  async function updateClient(
    id: string,
    patch: {
      name?: string;
      todoPrefix?: string | null;
      cellId?: string | null;
      productsApart?: boolean;
    },
  ): Promise<Client | null> {
    if (!(await getClient(id))) return null;
    const setsPrefix = patch.todoPrefix !== undefined;
    const prefix = patch.todoPrefix ? normalizeTodoPrefix(patch.todoPrefix) : null;
    // The cell (AFK-811): null leaves the client in no cell. An id that names
    // no cell joined here is refused rather than stored. A client's accounts
    // are its pool's (`setPool`, AFK-2757), never written here.
    const setsCell = patch.cellId !== undefined;
    if (
      patch.cellId &&
      !(await db.prepare("SELECT 1 FROM cells WHERE id = ? AND forgotten_at IS NULL").get(patch.cellId))
    ) {
      throw new Error(`no cell ${patch.cellId}`);
    }
    await db.prepare(
      `UPDATE clients SET
         name = COALESCE(?, name),
         todo_prefix = CASE WHEN ? THEN ? ELSE todo_prefix END,
         cell_since = CASE WHEN ? AND cell_id IS DISTINCT FROM ? THEN statement_timestamp() ELSE cell_since END,
         cell_id = CASE WHEN ? THEN ? ELSE cell_id END,
         products_apart = CASE WHEN ? THEN ? ELSE products_apart END
       WHERE id = ?`,
    ).run(
      patch.name ?? null,
      setsPrefix ? 1 : 0,
      prefix,
      // When the client was given its cell (AFK-3227), the move its old cell's release is told against.
      setsCell ? 1 : 0,
      patch.cellId ?? null,
      setsCell ? 1 : 0,
      patch.cellId ?? null,
      patch.productsApart !== undefined ? 1 : 0,
      patch.productsApart ?? false,
      id,
    );
    if (prefix) await seedRefCounter(prefix);
    return (await getClient(id))!;
  }

  /**
   * Which prefix this client's todos are minted under, and the number the next
   * one gets. The product-level answer is todoPrefixFor, which resolves that
   * product's override on top of this.
   */
  async function todoPrefixForClient(id: string): Promise<TodoPrefix> {
    const resolved = await identity.prefixAt({ clientId: id });
    return { ...resolved, next: await nextRefNumber(resolved.prefix) };
  }

  return {
    listClients,
    getClient,
    createClient,
    updateClient,
    todoPrefixForClient,
  };
}

export type Clients = ReturnType<typeof makeClients>;
