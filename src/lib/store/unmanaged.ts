import type { PgDb } from "./connection";
import { refuseUnmanaged } from "../unmanaged";

/**
 * {@link refuseUnmanaged} for a store write that holds only the product's
 * id: reads the product's name and kind in the write's own connection. A
 * product that isn't there is left to the write to refuse.
 */
export async function refuseUnmanagedById(db: PgDb, productId: string, never: string): Promise<void> {
  const row = (await db.prepare("SELECT name, managed FROM products WHERE id = ?").get(productId)) as
    | { name: string; managed: boolean }
    | undefined;
  if (row) refuseUnmanaged({ name: row.name, managed: row.managed !== false }, never);
}
