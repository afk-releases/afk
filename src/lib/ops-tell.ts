import type { PlatformText } from "./platform-text";
import type { RoleJob } from "./domain/jobs";
import type { TellResult } from "./live-session-face";

/**
 * The ops manager's door for the platform's own clocks (AFK-4671, AFK-4905):
 * the alert poll, the ops wake sweep, the lander's raises and the ask
 * checks all say their words through `roleWakes.tell`, so a live session of
 * the role is told rather than the wake refused `already-live` until every
 * session of the role has ended. Only a session that hears for the role
 * is told (`hearsForRole`, AFK-1738): where every live one is full, a fresh
 * one is woken beside it, and later words go to that one.
 */

/** Words to the ops manager, as `SessionManager.tell` takes them. */
export interface OpsSaid {
  message: PlatformText;
  event: { type: string; payload: unknown };
  /** Titles the wake where these words wake the role, in place of the teller's own label: what a held run found. */
  label?: string;
}

/**
 * What the one door made of the words: told a live session, by id; woken
 * with them (null where a tier records the wake quietly); held for a
 * finishing session's turn end; refused; or dropped, where `say` found
 * nothing to say.
 */
export type OpsTold = { told: string } | { woke: string | null } | { held: true } | { refused: string } | { dropped: true };

/** What `settled` hears: everything but a hold, the held run's own end included. */
export type OpsSettled = Exclude<OpsTold, { held: true }>;

/**
 * How one source reaches the door. `key` holds one run per session while it
 * finishes, so a tick meanwhile adds nothing and that run re-reads what is
 * due when it says it. `label` titles a cold wake; `scheduled` and
 * `waitsForMoney` gate only a cold wake, as `wakeRole` reads them.
 * `prefer` names a session told first, whatever its context, while it is
 * live, as the alert poll's recovery goes to the session told of the bad
 * (AFK-8902).
 */
export interface OpsTellHow {
  key: string;
  label: string;
  scheduled?: boolean;
  waitsForMoney?: boolean;
  untilPoolBack?: string;
  prefer?: string;
}

/**
 * Say words to a product's ops manager: `say` is handed the session it
 * tells, or null for a wake, and returns null where nothing is due by then;
 * `settled` hears what the words came to, a held run's too, and is where a
 * caller stamps who heard them. The suite stands in for it.
 */
export type OpsTell = (
  productId: string,
  how: OpsTellHow,
  say: (liveSessionId: string | null) => Promise<OpsSaid | null>,
  settled: (r: OpsSettled) => Promise<void>,
) => Promise<OpsTold>;

/** The door's result, as the ops manager's tellers read it. */
function opsTold(r: TellResult): OpsTold {
  if ("told" in r) return { told: r.told.id };
  if ("held" in r) return { held: true };
  if ("woke" in r) return { woke: r.woke };
  if ("refused" in r) return { refused: r.refused };
  return { dropped: true };
}

/** The live `OpsTell` for a role: the one door, waking it unattended where none of its live sessions hears. */
export const roleTeller = (job: RoleJob): OpsTell => async (productId, how, say, settled) => {
  // Loaded when it is used, as the lander's sweep always loaded it: the door reaches the session manager's seams.
  const { roleWakes } = await import("./role-wakes");
  const r = await roleWakes.tell({ roleOf: { productId, job } }, async (live) => await say(live?.id ?? null), {
    key: how.key,
    ifAway: "wake",
    hearsForRole: true,
    prefer: how.prefer,
    wake: { label: how.label, attended: false, scheduled: how.scheduled, waitsForMoney: how.waitsForMoney, untilPoolBack: how.untilPoolBack },
    settled: async (done) => await settled(opsTold(done) as OpsSettled),
  });
  return opsTold(r);
};

/** The ops manager's door. */
export const tellOpsManager: OpsTell = roleTeller("ops_manager");

/** Whether the words reached the role: told a live session, or woken with them. */
export function opsHeard(r: OpsSettled): r is { told: string } | { woke: string | null } {
  return "told" in r || "woke" in r;
}
