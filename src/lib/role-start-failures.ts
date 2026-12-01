import { ROLE_LABEL, type RoleJob } from "./domain/jobs";
import { startBackoffMs } from "./start-failure";

/**
 * A standing role whose sessions keep failing at their start, counted
 * (AFK-12149). On 29 Nov 2026 afk's ops manager failed its start 192 times
 * in three hours, a fresh session about once a minute from the clocks and
 * the sweeps, and nothing told anyone. So each product role's starts are
 * counted here, by product and job, from `watchStart`'s settle
 * (`role-start-watch.ts`):
 *
 * - **The backoff.** Each start in a row that ends before its first turn
 *   adds one, and the role's unattended wakes and the sweeps' reaches are
 *   refused `held` until `startBackoffMs` of the count has run since the
 *   last, a minute doubling to an hour, as a todo's failed start backs off
 *   (AFK-548). A start that reaches its first turn clears it, and so does a
 *   person's fix: the role switched on, or a credential reaching it written,
 *   re-scoped or removed.
 * - **The alert.** At the third failure in a row, the product's Admins get
 *   an Inbox item, pushed once, which stands until a start reaches its first
 *   turn or the role is switched off. Only a failure while neither
 *   OpenBao's alert nor the start alert of the product's cell stood counts
 *   toward it (`told`): the board already tells those causes.
 *
 * On `globalThis`, since `watchStart`, the sweeps and the routes each load
 * this module in a bundle of their own (Verification standard 2.15). The
 * leader's clock keeps it in the store's settings ({@link KEPT_KEY}) and
 * takes it up at a restart, so the backoff and the alert outlive it.
 */

/** The failures in a row, counted while no alert of the board's stood, at which the Admins are told. */
export const ALERT_AFTER = 3;

/** The settings key the count is kept under. */
export const KEPT_KEY = "role_start_failures.v1";

/** One product role's starts. */
export interface RoleStarts {
  productId: string;
  job: RoleJob;
  /** Starts in a row that ended before their first turn, since one reached it or a person's fix: what the backoff counts. */
  failures: number;
  /** When the last of them failed (epoch ms); null once a fix cleared the backoff. */
  failedAt: number | null;
  /** The credentials reaching the role at the last failure, each by id and when it was written: a change to them is a fix. */
  credentials: string | null;
  /** Failures in a row since a start reached its first turn, counted only while no alert of the board's stood. */
  told: number;
  /** When the alert went up (epoch ms), or null while it is down. */
  alertSince: number | null;
  /** The last failure's first line, cut and redacted (`cutStartError`). */
  why: string | null;
  /** The last failed session's ref, where it has one. */
  sessionRef: string | null;
  /** The Dos whose wait line the alert rewrote, put back when the role comes up. */
  saidOn: string[];
  /** While the alert stands: the refs of the Dos waiting on the role's answers, as the leader's tick last read them. */
  dos: string[];
  /** While the alert stands: the verdicts the role owes, as the leader's tick last read them. */
  verdicts: string[];
}

interface State {
  roles: Map<string, RoleStarts>;
  restored: boolean;
  written: string | null;
}

const g = globalThis as unknown as { __afkRoleStarts?: State };

function state(): State {
  return (g.__afkRoleStarts ??= { roles: new Map(), restored: false, written: null });
}

function keyOf(productId: string, job: string): string {
  return `${productId}:${job}`;
}

/** For tests: forget every count, as a fresh server with nothing kept does. */
export function resetRoleStartsForTests(): void {
  g.__afkRoleStarts = undefined;
}

/** For tests: every backoff has run, as the minutes after a failure would, while the counts and alerts stand. */
export function roleStartBackoffsRunForTests(): void {
  for (const r of state().roles.values()) r.failedAt = null;
}

/** A product role's starts as counted, or null where none failed since it last came up. */
export function roleStarts(productId: string, job: RoleJob): RoleStarts | null {
  return state().roles.get(keyOf(productId, job)) ?? null;
}

/**
 * A start of the role ended before its first turn. `boardTold` is whether
 * OpenBao's alert or the start alert of the product's cell stood: the
 * backoff counts it, the alert doesn't. True where this failure raised the
 * alert.
 */
export function roleStartFailed(
  productId: string,
  job: RoleJob,
  f: { why: string; sessionRef: string | null; credentials: string | null; boardTold: boolean },
  now = Date.now(),
): boolean {
  const roles = state().roles;
  const r: RoleStarts = roles.get(keyOf(productId, job)) ?? { productId, job, failures: 0, failedAt: null, credentials: null, told: 0, alertSince: null, why: null, sessionRef: null, saidOn: [], dos: [], verdicts: [] };
  r.failures += 1;
  r.failedAt = now;
  r.credentials = f.credentials;
  r.why = f.why;
  r.sessionRef = f.sessionRef;
  if (!f.boardTold) r.told += 1;
  roles.set(keyOf(productId, job), r);
  if (r.alertSince !== null || r.told < ALERT_AFTER) return false;
  r.alertSince = now;
  return true;
}

/** A start of the role reached its first turn: the count, the backoff and the alert go. What stood before, for its Dos' lines. */
export function roleStartUp(productId: string, job: RoleJob): RoleStarts | null {
  return roleStartForgotten(productId, job);
}

/** The role was switched off, or went where nothing counts it: everything goes. What stood before. */
export function roleStartForgotten(productId: string, job: RoleJob): RoleStarts | null {
  const key = keyOf(productId, job);
  const r = state().roles.get(key) ?? null;
  state().roles.delete(key);
  return r;
}

/**
 * A person's fix (the role switched on, a credential reaching it changed):
 * the backoff goes, so the next due wake tries at once. The alert stays
 * until a start reaches its first turn, so it never says the role works
 * before it does.
 */
export function roleStartFixed(productId: string, job: RoleJob): void {
  const key = keyOf(productId, job);
  const r = state().roles.get(key);
  if (!r) return;
  if (r.alertSince === null) {
    state().roles.delete(key);
    return;
  }
  r.failures = 0;
  r.failedAt = null;
  r.credentials = null;
}

/** The Dos whose line the alert rewrote, recorded so they are put back when the role comes up. */
export function roleStartSaidOn(productId: string, job: RoleJob, todoIds: readonly string[]): void {
  const r = state().roles.get(keyOf(productId, job));
  if (!r) return;
  for (const id of todoIds) if (!r.saidOn.includes(id)) r.saidOn.push(id);
}

/** What waits on the role while its alert stands, as the leader's tick read it, for the alert to say without reading the board. */
export function roleStartWaiting(productId: string, job: RoleJob, waiting: { dos: string[]; verdicts: string[] }): void {
  const r = state().roles.get(keyOf(productId, job));
  if (!r) return;
  r.dos = waiting.dos;
  r.verdicts = waiting.verdicts;
}

/** When the role's next start may be tried, where a backoff stands at `now`; null where none does. */
export function roleStartBackAt(r: Pick<RoleStarts, "failures" | "failedAt">, now = Date.now()): number | null {
  if (r.failedAt === null || r.failures <= 0) return null;
  const at = r.failedAt + startBackoffMs(r.failures);
  return now < at ? at : null;
}

/** Every product role whose alert stands, in the order they went up. */
export function roleStartAlertsUp(): RoleStarts[] {
  return [...state().roles.values()].filter((r) => r.alertSince !== null).sort((a, b) => a.alertSince! - b.alertSince!);
}

/** The role as a sentence names it: "the ops manager", "the UX manager". */
export function theRole(job: RoleJob): string {
  const label = ROLE_LABEL[job];
  return `the ${/^[A-Z]{2}/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1)}`;
}

/** A time of day as the log and a held refusal say it, in UTC: "18:33 UTC". */
function clockWords(at: number): string {
  return `${new Date(at).toISOString().slice(11, 16)} UTC`;
}

/**
 * Why a wake is held (term 1 of AFK-12149): the role, how many starts
 * failed in a row, and the next try. Never a pool's words.
 */
export function roleStartHeldWhy(job: RoleJob, failures: number, backAt: number): string {
  const n = failures === 1 ? "its last start" : `its last ${failures} starts`;
  return `${theRole(job)} failed ${n} before the first turn, so it is not started again before ${clockWords(backAt)}`;
}

/**
 * A start's error as the alert may say it: its first line, cut before its
 * first `: ` where a parser goes on to quote what it read (AFK-12132's YAML
 * error quoted the kubeconfig's head there), at most 160 characters. The
 * caller runs the redaction rules over it as well.
 */
export function cutStartError(why: string): string {
  const first = why.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const at = first.indexOf(": ");
  const cut = (at >= 0 ? first.slice(0, at) : first).replace(/:$/, "").trim() || "it failed before its first turn";
  return cut.length > 160 ? `${cut.slice(0, 157)}…` : cut;
}

// ---------------------------------------------------------------------------
// Kept across a restart: the leader's clock writes it, and takes it up first.

interface Kept {
  roles: RoleStarts[];
}

/** Whether this server has taken up what was kept yet. */
export function roleStartsRestored(): boolean {
  return state().restored;
}

/**
 * Take up what the last leader kept. What this server counted before then
 * stands over it, since it happened after.
 */
export function restoreRoleStarts(value: string | null): void {
  const s = state();
  s.restored = true;
  if (value === null) return;
  let kept: Kept;
  try {
    kept = JSON.parse(value) as Kept;
    if (!Array.isArray(kept.roles)) throw new Error("not a kept count");
  } catch {
    return;
  }
  s.written = value;
  for (const r of kept.roles) {
    const key = keyOf(r.productId, r.job);
    if (!s.roles.has(key)) s.roles.set(key, keptRole(r));
  }
}

/** A kept role's record, its lists as empty where a kept value predates them. */
function keptRole(r: Partial<RoleStarts> & Pick<RoleStarts, "productId" | "job">): RoleStarts {
  return { failures: 0, failedAt: null, credentials: null, told: 0, alertSince: null, why: null, sessionRef: null, saidOn: [], dos: [], verdicts: [], ...r };
}

/** The count as the clock would keep it, where it differs from what was last written; null where it doesn't. */
export function roleStartsToKeep(): string | null {
  const value = JSON.stringify({ roles: [...state().roles.values()] } satisfies Kept);
  return value === state().written ? null : value;
}

/** The clock wrote it. */
export function roleStartsKept(value: string): void {
  state().written = value;
}
