import type { ClockSpec } from "./clock";
import { cellOfProduct } from "./capacity";
import { cellStartAlerts } from "./cells/start-watch";
import type { RoleJob } from "./domain/jobs";
import { isRoleJob, type HarnessSession, type RoleWakeResult, type WakeJob, type WakeOwner } from "./domain/sessions";
import type { StartOutcome } from "./live-session-face";
import { nudge } from "./live";
import { log } from "./log";
import { isOpenBaoOutage } from "./openbao";
import { openBaoAlert } from "./openbao-watch";
import { redactText } from "./redaction";
import { currentRules } from "./redaction-rules";
import {
  cutStartError,
  KEPT_KEY,
  roleStartAlertsUp,
  restoreRoleStarts,
  roleStartBackAt,
  roleStartFailed,
  roleStartFixed,
  roleStartForgotten,
  roleStartHeldWhy,
  roleStarts,
  roleStartsKept,
  roleStartsRestored,
  roleStartsToKeep,
  roleStartUp,
  type RoleStarts,
} from "./role-start-failures";
import { readWaiting, sayCantStart, unsayCantStart } from "./role-start-dos";
import { credentialsForProductJob } from "./store/bound/credentials";
import { getProduct } from "./store/bound/products";
import { getSetting, setSettingQuietly } from "./store/bound/settings";

/**
 * What afk does with a product role's start (AFK-12149), around the count
 * `role-start-failures.ts` keeps: settling each start from `watchStart`,
 * holding the role's unattended wakes and the sweeps' reaches while the
 * backoff runs, and the clock that keeps the count. The Inbox's alert is
 * `role-start-alerts.ts`'s, and the lines of the Dos parked on the role
 * `role-start-dos.ts`'s.
 *
 * Only a product's roles are counted: at client altitude the one job is an
 * exploration a person starts (`CLIENT_JOB_PROFILE`), so no role starts
 * there by itself.
 */

/** The credentials reaching a role, each by id and when it was written: a write, a re-scope or a removal by any writer changes it. */
async function credentialsOf(productId: string, job: RoleJob): Promise<string> {
  const rows = await credentialsForProductJob(productId, job);
  return rows.map((c) => `${c.id}@${c.writtenAt}`).sort().join(",");
}

/** Whether the board already tells why a start in this product's cell fails: OpenBao's alert, or the cell's start alert. */
async function boardTells(productId: string, now: number): Promise<boolean> {
  if (openBaoAlert() !== null) return true;
  const cell = await cellOfProduct(productId).catch(() => null);
  return !!cell && cellStartAlerts(now).some((a) => a.key === `alert:cell-start:${cell.id}`);
}

/** Take up what the last leader kept, where this server hasn't yet. */
async function restored(): Promise<void> {
  if (!roleStartsRestored()) restoreRoleStarts(await getSetting(KEPT_KEY));
}

/**
 * A product role's start settled (`watchStart`). One that reached its first
 * turn clears the count and takes the alert down; one that failed counts,
 * but for an OpenBao outage, which `wakeWhenOpenBaoBack` tries again once it
 * is back (rule 2.35). A start a person or a replace ended counts as
 * nothing, and one lost to a restart never settles here, so it is unknown
 * rather than failed (rule 2.6).
 */
export async function settleRoleStart(row: Pick<HarnessSession, "id" | "ref" | "altitude" | "attachId" | "job">, outcome: StartOutcome, now = Date.now()): Promise<void> {
  if (row.altitude !== "product" || !isRoleJob(row.job)) return;
  await restored();
  if (outcome.up) return await cameUp(row, row.job);
  if ("why" in outcome && !isOpenBaoOutage(outcome.why)) await failed(row, row.job, outcome.why, now);
}

/** A start reached its first turn: the count goes, and the alert with it, and each Do's line goes back. */
async function cameUp(row: Pick<HarnessSession, "id" | "ref" | "attachId">, job: RoleJob): Promise<void> {
  const was = roleStartUp(row.attachId, job);
  if (!was) return;
  const down = was.alertSince !== null;
  log.info("role-starts", `${job} on ${row.attachId} reached its first turn in ${row.ref ?? row.id} after ${was.failures} failed start${was.failures === 1 ? "" : "s"}${down ? ", so its alert is down" : ""}`);
  if (down) await unsayCantStart(was);
  nudge();
}

/** A start ended before its first turn: it counts, and at the third in a row the alert goes up. */
async function failed(row: Pick<HarnessSession, "id" | "ref" | "attachId">, job: RoleJob, error: string, now: number): Promise<void> {
  const why = redactText(cutStartError(error), await currentRules()).text;
  const [credentials, boardTold] = await Promise.all([credentialsOf(row.attachId, job), boardTells(row.attachId, now)]);
  const rose = roleStartFailed(row.attachId, job, { why, sessionRef: row.ref, credentials, boardTold }, now);
  const r = roleStarts(row.attachId, job)!;
  const backAt = roleStartBackAt(r, now);
  const board = boardTold ? " while the board's own alert stood" : "";
  // The live check's reading (done-when 4): each failed start, and the gap before its next try.
  log.info("role-starts", `${job} on ${row.attachId}: ${row.ref ?? row.id} failed before its first turn, ${r.failures} in a row${board}; next try not before ${new Date(backAt ?? now).toISOString()}: ${why}`);
  if (rose) {
    log.error("role-starts", `${job} on ${row.attachId} failed ${r.told} starts in a row, so its Admins are told`);
    await sayCantStart(r, row.id);
    await readWaiting(r, row.id);
  }
  nudge();
}

/**
 * Why a wake of the role is held while its backoff runs (AFK-12149), or
 * null where none stands: `held`, with the next try as `backAt`, as a held
 * pool's refusal is, so every caller that waits on a held pool waits on this
 * too. A change to the credentials reaching the role since the last failure
 * is a person's fix, and clears it.
 */
export async function roleStartHold(owner: WakeOwner, job: WakeJob, now = Date.now()): Promise<Extract<RoleWakeResult, { reason: "held" }> | null> {
  if (owner.altitude !== "product" || !isRoleJob(job)) return null;
  await restored();
  const r = roleStarts(owner.id, job);
  const backAt = r ? roleStartBackAt(r, now) : null;
  if (!r || backAt === null) return null;
  if (await fixedSince(owner.id, job, r)) return null;
  return { ok: false, reason: "held", why: roleStartHeldWhy(job, r.failures, backAt), backAt: new Date(backAt).toISOString() };
}

/** Whether the credentials reaching the role changed since its last failure, a person's fix, which clears the backoff. */
async function fixedSince(productId: string, job: RoleJob, r: RoleStarts): Promise<boolean> {
  try {
    if ((await credentialsOf(productId, job)) === r.credentials) return false;
  } catch (e) {
    log.error("role-starts", `could not read the credentials reaching ${job} on ${productId}, so its backoff stands`, e);
    return false;
  }
  roleStartFixed(productId, job);
  log.info("role-starts", `${job} on ${productId}: a credential reaching it changed since its last failed start, so it is tried at once`);
  return true;
}

/** A person switched the role on (a fix: the backoff goes) or off (everything goes, the alert with it). */
export async function roleSwitched(productId: string, job: RoleJob, on: boolean): Promise<void> {
  await restored();
  if (on) return roleStartFixed(productId, job);
  const was = roleStartForgotten(productId, job);
  if (was?.alertSince != null) await unsayCantStart(was);
  nudge();
}

/**
 * The leader's look at each standing alert: one whose role is off, or whose
 * product is gone, comes down, with its Dos' lines put back, whoever
 * switched it; the rest have what waits on them read again for the Inbox.
 */
export async function watchRoleStartAlerts(): Promise<void> {
  for (const r of roleStartAlertsUp()) {
    try {
      if ((await getProduct(r.productId))?.rolesOn.includes(r.job)) await readWaiting(r);
      else await roleSwitched(r.productId, r.job, false);
    } catch (e) {
      log.error("role-starts", `could not read what waits on ${r.job} on ${r.productId}`, e);
    }
  }
}

// ---------------------------------------------------------------------------
// Kept across a restart (Verification standard 2.15): the leader writes it.

/** How often the leader keeps the count. */
export const ROLE_START_WATCH_MS = 30_000;

/** The count's clock, on the hub's leader: takes up what was kept, reads what waits on each standing alert, and keeps what changed. */
export const roleStartWatchClock: ClockSpec = {
  name: "Role start watch",
  everyMs: ROLE_START_WATCH_MS,
  on: "hub",
  enabled: () => !process.env.VITEST,
  tick: async () => {
    await restored();
    await watchRoleStartAlerts();
    const value = roleStartsToKeep();
    if (value !== null) {
      await setSettingQuietly(KEPT_KEY, value);
      roleStartsKept(value);
    }
  },
};
