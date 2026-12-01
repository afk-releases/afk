import { isCredentialUnreadable, readAccountSecret } from "./account-token";
import { clearCredentialUnreadable, clearTokenRefused, listAccounts } from "./store/bound/accounts";
import type { CheckReport } from "./account-check";
import type { Account } from "./domain/clients";
import { log } from "./log";

/**
 * How an account whose credential holds its work gets out again by itself
 * (AFK-1983), read once per sweep tick. A start that met an unreadable
 * credential, or a turn its provider refused, stamps the account, and the
 * sweep holds its clients' work rather than failing each todo once. A
 * person saving a credential or a Check that signs in lifts the stamp; so
 * does this, for the faults that pass without anyone:
 *
 * - An unreadable credential is read again, with no spawn, and the stamp
 *   lifts once it reads: a restore, a restart or a store made visible.
 *   OpenBao sealed or unreachable is the board's fault, not the account's,
 *   and leaves the stamp as it is. The sweep also reads the credential of
 *   each account it is about to start work on, the same way, and stamps one
 *   that can't be read before anything spawns on it (`credentialFault`).
 * - A refused credential is Checked on a backoff, 15 minutes doubling to an
 *   hour, and the stamp lifts once a Check signs in, so a refusal that
 *   passed can't stall the line. One Check per account at a time, and never
 *   awaited by the tick: a Check takes up to 90 seconds.
 */
export const REFUSED_CHECK_BASE_MS = 15 * 60_000;
export const REFUSED_CHECK_CAP_MS = 60 * 60_000;

/** How long after the `n`th failed Check of a refused account the next waits. */
export function refusedCheckBackoffMs(failures: number): number {
  return Math.min(REFUSED_CHECK_CAP_MS, REFUSED_CHECK_BASE_MS * 2 ** Math.max(0, Math.min(failures - 1, 8)));
}

/** One refused account's Checks: the stamp they are for, when the last began, how many failed, and whether one is running. */
interface CheckState {
  stampedAt: string;
  lastAt: number;
  failures: number;
  running: boolean;
}

/**
 * Kept on `globalThis`, so every copy of this module a bundle makes reads
 * one backoff. A restart forgets it, and checks each refused account once.
 */
const KEY = Symbol.for("afk.credential-recheck");
type Global = typeof globalThis & { [KEY]?: Map<string, CheckState> };
function checks(): Map<string, CheckState> {
  const g = globalThis as Global;
  return (g[KEY] ??= new Map());
}

/** For tests: forget every account's backoff. */
export function resetCredentialRechecksForTests(): void {
  checks().clear();
}

export interface RecheckWorld {
  /** Check an account: a one-turn sign-in. Absent reads as never, so a scripted world runs none. */
  check?: (account: Account) => Promise<Pick<CheckReport, "signedIn">>;
}

/**
 * One tick's pass: lift what reads again, and start the Checks that are
 * due. Resolves once the reads are done; the Checks run on behind it.
 */
export async function recheckCredentials(world: RecheckWorld, now = Date.now()): Promise<void> {
  const accounts = await listAccounts();
  const state = checks();
  for (const a of accounts) {
    if (a.credentialUnreadable && credentialFault(a) === null) await clearCredentialUnreadable(a.id);
  }
  const refused = new Set(accounts.filter((a) => a.tokenRefusedAt && !a.credentialUnreadable).map((a) => a.id));
  for (const id of state.keys()) if (!refused.has(id)) state.delete(id);
  for (const a of accounts) {
    if (!refused.has(a.id) || !world.check) continue;
    const s = state.get(a.id);
    // A new stamp starts a new backoff, checked at once.
    const fresh = !s || s.stampedAt !== a.tokenRefusedAt;
    if (!fresh && (s.running || now < s.lastAt + refusedCheckBackoffMs(s.failures))) continue;
    const next: CheckState = { stampedAt: a.tokenRefusedAt!, lastAt: now, failures: fresh ? 0 : s.failures, running: true };
    state.set(a.id, next);
    void checkOnce(world.check, a, next);
  }
}

/**
 * Why an account's own credential can't be read now, as `readAccountSecret`
 * says it; null where it reads, and undefined where the read failed on
 * something that is not the account's (OpenBao sealed), which says nothing
 * of it either way. No spawn: a file or OpenBao's memory.
 */
export function credentialFault(account: Account): string | null | undefined {
  try {
    readAccountSecret(account);
    return null;
  } catch (e) {
    if (isCredentialUnreadable(e)) return e.message;
    log.error("credential-recheck", `could not read ${account.name}'s credential`, e instanceof Error ? e.message : e);
    return undefined;
  }
}

async function checkOnce(check: NonNullable<RecheckWorld["check"]>, account: Account, s: CheckState): Promise<void> {
  try {
    const report = await check(account);
    if (report.signedIn) {
      await clearTokenRefused(account.id);
      checks().delete(account.id);
      return;
    }
    s.failures += 1;
  } catch (e) {
    s.failures += 1;
    log.error("credential-recheck", `the Check of ${account.name}'s refused credential failed`, e);
  } finally {
    s.running = false;
  }
}
