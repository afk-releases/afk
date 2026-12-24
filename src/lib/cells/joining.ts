import { addCell, forgetCell, getCell } from "../store/bound/cells";
import { stillJoined } from "../dial-out/identity";
import { forgetHeldCells } from "../runner-auth";
import { signCellCertificate, type SignedCertificate } from "./certificates";
import { cellOfToken, cellToken, forgetCellToken, readJoinToken } from "./tokens";

/**
 * How a cell joins this hub and how its agent is let in (AFK-811): the
 * sign-in gate's lookup, the one trade of a join token for a certificate and
 * a cell token, and a certificate's renewal. Kept out of `coordinator.ts` so
 * the guardrail manifest holds it alone (AFK-1371).
 */

/** The cell an agent's token is signed for, if it is still joined: the sign-in gate's lookup. */
export async function cellInPool(token: string): Promise<string | null> {
  const cellId = cellOfToken(token);
  if (!cellId) return null;
  return stillJoined(await getCell(cellId)) ? cellId : null;
}

/**
 * Forget a cell's identity: refused beside the key first, so a store restored
 * from elsewhere can't let it back in, then its row, which also leaves its
 * clients with no cell. False where it has no row or was already forgotten.
 * Once the row is gone, no held runner's hello is taken on a cell token
 * verified before (AFK-2960), so the next one asks the store.
 */
export async function forgetIdentity(cellId: string): Promise<boolean> {
  const cell = await getCell(cellId);
  if (!cell || !stillJoined(cell)) return false;
  await forgetCellToken(cellId);
  const forgot = await forgetCell(cellId);
  forgetHeldCells();
  return forgot;
}

/**
 * Trade a join token for the cell's first certificate and its token, once.
 * The certificate is signed before the row is made, so a CSR cert-manager
 * refuses leaves the token unspent.
 */
export async function join(
  token: string,
  csr: string,
  name: string,
): Promise<{ cellId: string; token: string } & SignedCertificate> {
  const read = readJoinToken(token);
  if ("refused" in read) throw new Error(read.refused);
  if (await getCell(read.cellId)) throw new Error("that join token has been used: make a new one with Add a cell…");
  const signed = await signCellCertificate(read.cellId, csr);
  if (await getCell(read.cellId)) throw new Error("that join token has been used: make a new one with Add a cell…");
  await addCell(read.cellId, name.trim().slice(0, 80) || "New cell");
  return { cellId: read.cellId, token: cellToken(read.cellId), ...signed };
}

/** A new certificate for a joined cell, asked for with the one it holds. */
export async function renew(cellId: string, csr: string): Promise<SignedCertificate> {
  return signCellCertificate(cellId, csr);
}
