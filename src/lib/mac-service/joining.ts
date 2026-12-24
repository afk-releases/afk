import { addMac, forgetMac, getMac } from "../store/bound/macs";
import { stillJoined } from "../dial-out/identity";
import { signMacCertificate, type SignedCertificate } from "../cells/certificates";
import { onHub } from "../hub";
import { forgetMacToken, macOfToken, macToken, readJoinCode } from "./tokens";

/**
 * How a Mac joins afk's pool and how its agent is let in (AFK-646): the
 * sign-in gate's lookup, and the one trade of a join code for a token. Kept
 * out of `coordinator.ts` so the guardrail manifest holds it alone (AFK-1371).
 *
 * **On a hub** (AFK-1931) a Mac joins as a cell does ([ADR 0069](doc:d050a9b6-14af-4679-8efd-bb487f927efa)):
 * on the door's join hostname, its code buys a 48 h client certificate as
 * well as its token, for the machines hostname, where the agent renews it
 * with the one it holds. A Mac board has no door, so there the certificate
 * request is optional and the trade is the token alone, as it always was.
 */

/** The Mac an agent's token is signed for, if it is still in the pool: the sign-in gate's lookup. */
export async function macInPool(token: string): Promise<string | null> {
  const macId = macOfToken(token);
  if (!macId) return null;
  // A row the board lost (the integration tier re-seeds) comes back at the next hello.
  return stillJoined(await getMac(macId)) ? macId : null;
}

/**
 * Forget a Mac's identity: refused beside the key first, so neither a re-seed
 * nor a restore lets it back in, then its row. False where it has no row or
 * was already forgotten.
 */
export async function forgetIdentity(macId: string): Promise<boolean> {
  const mac = await getMac(macId);
  if (!mac || !stillJoined(mac)) return false;
  await forgetMacToken(macId);
  return forgetMac(macId);
}

/**
 * Whether a join code still buys a join: signed, unexpired and unspent. What
 * the join hostname's setup script and agent source are fetched with, before
 * the Mac has a certificate (AFK-1931).
 */
export async function joinCodeLive(code: string): Promise<boolean> {
  const read = readJoinCode(code);
  return !("refused" in read) && !(await getMac(read.macId));
}

export type Joined = { macId: string; token: string } & Partial<SignedCertificate>;

/**
 * Trade a join code for the Mac's token, once, and on a hub its first
 * certificate. The certificate is signed before the row is made, so a
 * request cert-manager refuses leaves the code unspent.
 */
export async function join(code: string, csr?: string | null): Promise<Joined> {
  const read = readJoinCode(code);
  if ("refused" in read) throw new Error(read.refused);
  if (await getMac(read.macId)) throw new Error("that join code has been used: make a new one with Add a Mac…");
  if (!csr && onHub()) throw new Error("on a hub a Mac joins with a certificate request: run the command Add a Mac… shows");
  const signed = csr ? await signMacCertificate(read.macId, csr) : null;
  if (await getMac(read.macId)) throw new Error("that join code has been used: make a new one with Add a Mac…");
  await addMac(read.macId, "New Mac", read.guest === true);
  return { macId: read.macId, token: macToken(read.macId), ...signed };
}

/** A new certificate for a joined Mac, asked for with the one it holds (AFK-1931). */
export async function renew(macId: string, csr: string): Promise<SignedCertificate> {
  return signMacCertificate(macId, csr);
}
