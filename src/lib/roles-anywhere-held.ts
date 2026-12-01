/**
 * The certificates afk's server holds for its own calls through IAM Roles
 * Anywhere (AFK-2634): one per account, `cell:hub account:<id>`, issued by
 * the installation's CA for a day (`gateway/roles-anywhere-pki.ts`) and
 * kept in this process alone, never on disk but for the mode-600 helper
 * file a Check's CLI turn reads. Kept on `globalThis`, since the server
 * bundles this module more than once. No store import: `account-token.ts`
 * reads it at spawn, synchronously.
 */

export interface HeldCertificate {
  certificate: string;
  privateKey: string;
  /** When it lapses, ISO. */
  notAfter: string;
}

const g = globalThis as unknown as { __afkRolesAnywhereHeld?: Map<string, HeldCertificate> };
const held = (g.__afkRolesAnywhereHeld ??= new Map());

/** The certificate held for an account, where it has an hour left in it. */
export function hubRolesAnywhereCertificate(accountId: string, now = Date.now()): HeldCertificate | null {
  const c = held.get(accountId);
  return c && Date.parse(c.notAfter) - now > 3600_000 ? c : null;
}

export function holdRolesAnywhereCertificate(accountId: string, c: HeldCertificate): void {
  held.set(accountId, c);
}

export function forgetRolesAnywhereCertificates(): void {
  held.clear();
}
