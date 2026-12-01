import { checkAccount, checkDraft, type CheckReport } from "./account-check";
import { liftSignInFault } from "./kiro-signin";
import type { Account } from "./domain/clients";
import { nudge } from "./live";
import { log } from "./log";
import { outsideRequest } from "./request-note";
import { outsideCount } from "./store/connection";
import { clearCredentialUnreadable, clearProviderStop, clearTokenRefused, markTokenRefused } from "./store/bound/accounts";

/**
 * A stored account's Check, run after its request has been answered
 * (AFK-4711). A check is a real sign-in that can take up to 90 s
 * (`CHECK_TIMEOUT_MS`), and a hub's door cuts a request at 15 s, so the
 * route starts it here and replies at once; the account dialog reads it back
 * from here, so a reload or a second tab shows the same check.
 *
 * Kept in this server's memory, as the terminal's opens are (AFK-4624): the
 * door reaches a hub's leader alone (AFK-1066), and a takeover loses only a
 * check under way, whose stamps a Check pressed again puts right. One check
 * runs per account at a time: a Check pressed while one runs joins it, since
 * each spends a turn. An ended one is kept for `KEPT_MS`. The check runs
 * outside the request that started it and any count it is part of (AFK-1806,
 * Verification standard 2.44): its statements, its usage readings and its
 * stamps are its own work, written after the reply, never that request's.
 */
export type AccountCheck =
  | { state: "checking"; startedAt: string }
  | { state: "done"; startedAt: string; endedAt: string; report: CheckReport }
  | { state: "failed"; startedAt: string; endedAt: string; error: string };

/** How long an ended check is read back, for a reload or a second tab. */
export const KEPT_MS = 10 * 60_000;

interface Kept {
  check: AccountCheck;
  /** The check under way, which a request that waits for it awaits. */
  running: Promise<AccountCheck> | null;
}

const g = globalThis as unknown as { __afkAccountChecks?: Map<string, Kept> };
const kept = (): Map<string, Kept> => (g.__afkAccountChecks ??= new Map());

/** The account's check under way, or one that ended within `KEPT_MS`; null otherwise. */
export function accountCheck(id: string, now = Date.now()): AccountCheck | null {
  const k = kept().get(id);
  if (!k) return null;
  if (k.check.state !== "checking" && now - Date.parse(k.check.endedAt) > KEPT_MS) {
    kept().delete(id);
    return null;
  }
  return k.check;
}

/**
 * Start the account's check, or join the one under way, and hand back the
 * promise of how it ends. The caller that answers at once leaves it.
 */
export function startAccountCheck(account: Account): Promise<AccountCheck> {
  return begin(account.id, account.name, (startedAt) => runCheck(account, startedAt));
}

/** What Add account checks before it stores anything: the body the add route takes, read. */
export type Draft = Parameters<typeof checkDraft>[0];

/**
 * Add account's Check of an account not yet stored (AFK-7878), kept as a
 * stored account's is, by the id the dialog mints for each press, since a
 * draft has no id of its own. Only how it ends is kept, never the draft: its
 * key is in the closure until the check ends, and gone with it.
 */
export function startDraftCheck(id: string, draft: Draft): Promise<AccountCheck> {
  return begin(draftKey(id), draft.name || "a new account", (startedAt) => runDraft(draft, startedAt));
}

/**
 * A draft's check as `accountCheck` reads a stored account's, except that one
 * that has ended is handed over once and dropped: only the dialog that pressed
 * Check reads it, so nothing keeps a report nobody will ask for again.
 */
export function draftCheck(id: string, now = Date.now()): AccountCheck | null {
  const check = accountCheck(draftKey(id), now);
  if (check && check.state !== "checking") kept().delete(draftKey(id));
  return check;
}

/** Kept apart from stored accounts' ids, which are UUIDs too. */
const draftKey = (id: string) => `draft:${id}`;

function begin(key: string, name: string, run: (startedAt: string) => Promise<AccountCheck>): Promise<AccountCheck> {
  // A check nobody read back, its dialog closed, goes once it is past keeping, as each new one starts.
  const now = Date.now();
  for (const [k, e] of kept()) if (e.check.state !== "checking" && now - Date.parse(e.check.endedAt) > KEPT_MS) kept().delete(k);
  const was = kept().get(key);
  if (was?.running) return was.running;
  const startedAt = new Date().toISOString();
  const entry: Kept = { check: { state: "checking", startedAt }, running: null };
  const running = outsideRequest(() => outsideCount(() => run(startedAt)));
  entry.running = running
    .catch((e: unknown): AccountCheck => {
      log.warn("accounts", `the check of ${name} ended unread: ${e instanceof Error ? e.message : String(e)}`);
      return { state: "failed", startedAt, endedAt: new Date().toISOString(), error: "The check didn't finish. Check again." };
    })
    .then((check) => {
      entry.check = check;
      entry.running = null;
      nudge();
      return check;
    });
  kept().set(key, entry);
  nudge();
  return entry.running;
}

async function runCheck(account: Account, startedAt: string): Promise<AccountCheck> {
  try {
    const report = await checkAccount(account, { byHand: true });
    await stampFrom(account.id, report);
    return { state: "done", startedAt, endedAt: new Date().toISOString(), report };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    log.warn("accounts", `the check of ${account.name} failed: ${error}`);
    return { state: "failed", startedAt, endedAt: new Date().toISOString(), error: `The check didn't finish: ${error}` };
  }
}

async function runDraft(draft: Draft, startedAt: string): Promise<AccountCheck> {
  try {
    const report = await checkDraft(draft);
    return { state: "done", startedAt, endedAt: new Date().toISOString(), report };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    log.warn("accounts", `the check of ${draft.name || "a new account"} failed: ${error}`);
    return { state: "failed", startedAt, endedAt: new Date().toISOString(), error: `The check didn't finish: ${error}` };
  }
}

/**
 * A refusal stamps the account, as a session's would. A sign-in clears every
 * stamp a spawn's success would (AFK-1983), the unreadable credential's among
 * them, and lifts a provider's stop on money too (AFK-840): pressing Check
 * after raising the limit there is how the user releases the hold. So it
 * does a sign-in's renewal defect (AFK-8032), since Check renewed it.
 */
async function stampFrom(id: string, report: CheckReport): Promise<void> {
  if (report.signedIn) {
    await clearTokenRefused(id);
    await clearProviderStop(id);
    await clearCredentialUnreadable(id);
    await liftSignInFault(id);
  } else if (report.refused) await markTokenRefused(id);
}
