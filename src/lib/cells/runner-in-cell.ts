import { getClient } from "../store/bound/clients";
import { clientOfSession } from "../scope-of";
import { researchParent } from "../research/tokens";
import { cellInPool } from "./joining";
import { cellsForgotten, forgetHeldCells, rememberCell } from "../runner-auth";

/**
 * Which cell may speak for a session. Guardrail code (ADR 0081), kept apart
 * from `sessions.ts` so `.afk/guardrails.yaml` holds a change to it and
 * nothing more (AFK-1284).
 */

const CELL_OF_TTL_MS = 60_000;
const cellTokens = ((globalThis as unknown as { __afkCellTokens?: Map<string, { cellId: string | null; at: number }> }).__afkCellTokens ??= new Map());
const cellOf = ((globalThis as unknown as { __afkSessionCell?: Map<string, { cellId: string | null; at: number }> }).__afkSessionCell ??= new Map());

/**
 * Whether the cell whose token a request carries serves this session's
 * client (AFK-639): the sign-in gate's check on every pod request on a hub.
 * A session's cell is kept for a minute, since a pod speaks every two
 * seconds (AFK-715's note); a client moved to another cell is refused in
 * the old one within that.
 *
 * Given the request's `bearer`, a yes is recorded for the runner link this
 * server holds (AFK-2960), whose hello then passes without the store. A
 * check that a forget overtook starts again, so neither cache nor the record
 * keeps an answer read before a client moved.
 */
export async function runnerInCell(sessionId: string, cellToken: string | null, bearer?: string): Promise<boolean> {
  if (!cellToken) return false;
  const since = cellsForgotten();
  let cell = cellTokens.get(cellToken);
  if (!cell || Date.now() - cell.at > CELL_OF_TTL_MS) {
    const fresh = { cellId: await cellInPool(cellToken), at: Date.now() };
    if (cellsForgotten() !== since) return runnerInCell(sessionId, cellToken, bearer);
    cell = fresh;
    cellTokens.set(cellToken, cell);
    if (cellTokens.size > 64) cellTokens.delete(cellTokens.keys().next().value!);
  }
  const cellId = cell.cellId;
  if (!cellId) return false;
  let known = cellOf.get(sessionId);
  if (!known || Date.now() - known.at > CELL_OF_TTL_MS) {
    const clientId = await clientOfSession(sessionId);
    const fresh = { cellId: clientId ? ((await getClient(clientId))?.cellId ?? null) : null, at: Date.now() };
    if (cellsForgotten() !== since) return runnerInCell(sessionId, cellToken, bearer);
    known = fresh;
    cellOf.set(sessionId, known);
  }
  const inCell = known.cellId === cellId;
  if (inCell && bearer) rememberCell(sessionId, bearer, cellToken, since);
  return inCell;
}

/**
 * Whether the cell whose token a request carries may speak for this research
 * pod (AFK-1007): the cell that serves its parent session's client, as for
 * the parent's own runner. A pod this hub no longer knows is refused.
 */
export async function researchInCell(researchId: string, cellToken: string | null): Promise<boolean> {
  const parent = researchParent(researchId);
  return parent ? runnerInCell(parent, cellToken) : false;
}

/** A client moved: its sessions' cells are read afresh, and no held link's cell is taken without the store (AFK-2960). */
export function forgetSessionCells(): void {
  forgetHeldCells();
  cellOf.clear();
  cellTokens.clear();
}
