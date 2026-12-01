import type { Product } from "./domain/products";
import { installedVersion } from "./installs";
import { getCell } from "./store/bound/cells";
import { getClient } from "./store/bound/clients";
import { listMacs } from "./store/bound/macs";

/* ---------------------------------------------------------------------------
 * Where a recording of a journey ran (AFK-5607), as a stamp the sweep
 * compares: afk's own install, which runs the recorder's own steps, and the
 * place its slow run went to, a Mac's for a fast check that runs
 * `where: mac` (as `recordOneInCell` sends it), else the cell that serves
 * the product's client, each by the version its agent last reported.
 *
 * A recording starts stamped with afk's install alone, and `recordOne`
 * stamps it again with its place once it has read the fast check. So a
 * failure before that, a clone afk couldn't make among them, names afk's
 * install and nothing else. A recording of main whose newest failure
 * `afkFaultOf` calls afk's own is recorded again once the stamp it names
 * differs from the place's now, so at most once per change of place, and a
 * stamp-less failure from before this counts as changed once.
 * ------------------------------------------------------------------------- */

/** Which place a slow run goes to, where `recordOne` has read it. */
export type RecordPlace = "cell" | "mac";

/** The reason a journey is marked for this, as the journey's page and its Inbox row give it ("Recorded after …"). */
export const PLACE_CHANGED = "the place its recording failed in changed";

const CELL = " · cell ";
const MACS = " · macs ";

/** A place's stamp from what it is made of: afk's install, then the cell, or each Mac by name. */
export function placeStampOf(afk: string | null, place: { cell: { id: string; agentVersion: string | null } | null } | { macs: { name: string; agentVersion: string | null }[] } | null): string {
  const own = `afk ${afk ?? "dev"}`;
  if (!place) return own;
  if ("cell" in place) return `${own}${CELL}${place.cell ? `${place.cell.id} ${place.cell.agentVersion ?? "?"}` : "none"}`;
  const macs = place.macs.map((m) => `${m.name} ${m.agentVersion ?? "?"}`).sort();
  return `${own}${MACS}${macs.length > 0 ? macs.join(", ") : "none"}`;
}

/** Which place a stamp names beside afk's install, so the place now is read the same way. */
export function placeOfStamp(stamp: string): RecordPlace | null {
  if (stamp.includes(CELL)) return "cell";
  if (stamp.includes(MACS)) return "mac";
  return null;
}

/** The stamp of the place a product's recording goes to now: afk's install alone, where `where` is null. */
export async function placeStamp(product: Product, where: RecordPlace | null): Promise<string> {
  const afk = installedVersion();
  if (where === null) return placeStampOf(afk, null);
  if (where === "mac") return placeStampOf(afk, { macs: (await listMacs()).map((m) => ({ name: m.name, agentVersion: m.agentVersion })) });
  const client = product.clientId ? await getClient(product.clientId) : null;
  const cell = client?.cellId ? await getCell(client.cellId) : null;
  return placeStampOf(afk, { cell: cell ? { id: cell.id, agentVersion: cell.agentVersion } : null });
}

/** Whether a recording that failed at `then` is due again: where its place now differs, or it names none, from before stamps. */
export async function placeChanged(product: Product, then: string | null): Promise<boolean> {
  if (then === null) return true;
  return (await placeStamp(product, placeOfStamp(then))) !== then;
}
