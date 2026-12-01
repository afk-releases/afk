import { listEnvironments } from "../store/bound/environments";
import { listProducts } from "../store/bound/products";
import { placeOfClientNow } from "./place";
import { takenDown } from "./stuck-sweep";
import { heldFor } from "./room-line";
import type { ProductEnvironment } from "../domain/releases";

/** Each Do's environment live in a cell, with the name of the product it is of. */
async function liveRowsInCell(cellId: string): Promise<{ productName: string; row: ProductEnvironment }[]> {
  const out: { productName: string; row: ProductEnvironment }[] = [];
  for (const p of await listProducts("active")) {
    const place = await placeOfClientNow(p.clientId);
    if (place.kind !== "cell" || place.cellId !== cellId) continue;
    for (const e of await listEnvironments(p.id)) if (e.name.startsWith("do-") && !takenDown(e)) out.push({ productName: p.name, row: e });
  }
  return out;
}

/**
 * How many Dos' environments are live in a cell, across every product it
 * serves: pinned copies, a Do's following copy among them (AFK-5508), and
 * any `do-<ref>` left from before, which a cell holds to its session budget.
 * One taken down as stuck (AFK-4808, `stuck-sweep.ts`) runs nothing, so it
 * holds no place. Below `own.ts` and `copies.ts`, which both admit by it.
 */
export async function liveInCell(cellId: string): Promise<number> {
  return (await liveRowsInCell(cellId)).length;
}

/**
 * The places left in a cell admitted by its budget, and the words for
 * none: each holder, with how long it has held its place (AFK-5080).
 */
export async function cellBudgetRoom(cellId: string, budget: number, now: number = Date.now()): Promise<{ free: number; why: string }> {
  const live = await liveRowsInCell(cellId);
  const holders = live
    .map(({ productName, row }) => {
      const held = heldFor(row, now);
      const by = [row.holder ? `held by ${row.holder}` : null, held ? `for ${held}` : null].filter(Boolean).join(" ");
      return `${row.name} of ${productName}${by ? ` (${by})` : ""}`;
    })
    .join(", ");
  return { free: budget - live.length, why: `its cell already runs ${live.length} Dos' environments and copies, its session budget of ${budget}: ${holders || "none afk counts"}` };
}

/** Why a cell admitted by its budget has no place for another Do's environment or copy, or null where it has. */
export async function cellBudgetFull(cellId: string, budget: number): Promise<string | null> {
  const { free, why } = await cellBudgetRoom(cellId, budget);
  return free > 0 ? null : why;
}
