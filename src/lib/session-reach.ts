/**
 * How the platform puts its words in front of a session that already exists
 * (AFK-1104): one decision, as one pure function. `SessionManager.reach`
 * gathers the facts, asks `planReach` what to do, and does it — tells a live
 * session, revives an ended one, brings up a stand-in of its role, stamps a
 * parked Do's answers due, or refuses. Every platform wake of an existing
 * conversation goes through it: a route, a work review, a rest's hour, a
 * peer's message to an ended session, an answer, a lost runner, a reset
 * usage window. A person's own message (`resume`), a role's scheduled wake
 * (`wakeRole`) and a Do's fresh Start are not reaches, and stay outside;
 * a Start on a parked card is, since it revives the Do that parked (AFK-2300).
 *
 * The matrix, in order:
 *
 * - **Live.** The session itself is live: tell it, or leave it to its own CLI
 *   where the caller only revives (`ifLive: "leave"`). A role's newest row
 *   reached as its role is the exception while it is full: at or over the
 *   context ceiling, and not presenting a sitting, it hears nothing meant for
 *   its role, which goes to a stand-in or a fresh session (AFK-1738).
 * - **A stand-in.** It is a standing role's, and another session of that role
 *   is live on the same product and not full: that one hears it instead
 *   (AFK-449, AFK-1738), where the caller allows a stand-in.
 * - **Off Activity.** A Do whose todo is closed or off Activity is gone —
 *   before anything for most callers, and only once it is not live for an
 *   answer's delivery (`tellDo`).
 * - **Another Do.** A Do whose todo another Do holds is gone, for every
 *   caller, before anything is saved or revived (AFK-1611). `revive`'s own
 *   refusal stays only as the guard against a race (AFK-800).
 * - **Ended by you.** The user ended it by hand (AFK-1611, AFK-1018). Their
 *   End stands against every wake that would carry on the session's own
 *   conversation — a peer's message, answers, its rest's hour, its usage
 *   window resetting, a pass told it is no longer waited on — and a role's is
 *   reached as its role instead (`asRole`). It gives way only to a runner
 *   lost mid-work, since End stops a turn and what was lost ran after it,
 *   and to the wakes that put the work it filed to its filer: a routed
 *   question, a work review, a stale park, the Delivery lead's ask — the work
 *   outlives the conversation, and refusing would put them to the user.
 * - **Cold.** No resume handle (or a retired job): gone, or reached as its
 *   role. A role's row is revived only while warm (AFK-700), and otherwise a
 *   fresh session of the role is started; a role never run is started fresh,
 *   and its newest row that left no handle is launched again (AFK-560).
 * - **Parked.** A parked Do — a Do on an open todo still on Activity, whether
 *   addressed as the todo's Do or as a session — is stamped due for the ready
 *   sweep (AFK-589), its words saved for that revive (AFK-1649), rather than
 *   revived outside the caps, where the caller says so. The rule: a wake of
 *   a parked Do waits for a slot, unless it restores one that was held (a
 *   lost runner) or holds none (an origin woken to answer, AFK-673).
 * - **Its own end.** A parked Do whose wait is its own landing or its
 *   Verify, which the platform ends by itself, has a peer's message saved
 *   for the revive that end brings, and is not stamped due (AFK-5119): a
 *   due turn comes cold after hours in the queue, only to park again.
 *
 * Facts are read with awaits, so they can be stale by the time the plan is
 * run: who may come up is still decided by `revive`'s own check-and-claim
 * (AFK-800), never here.
 */

/** Who a reach is addressed to: a session by its row, a product's role by its job, or the Do on a todo. */
export type ReachAddressKind = "session" | "role" | "do";

/** What `SessionManager.reach` read before deciding. */
export interface ReachFacts {
  address: ReachAddressKind;
  /** The addressed row: the session, the role's newest, the todo's newest Do. False where there is none. */
  target: false | {
    /** Live in this process's map. */
    live: boolean;
    /** Has a resume handle. */
    handle: boolean;
    /** Has a handle and is not a retired job (`isResumable`). */
    resumable: boolean;
    /** A standing role's session at product altitude. */
    role: boolean;
    /** Ended by the user, or replaced (`endedForGood`). */
    byHand: boolean;
    /** A role's row stopped within the hour, under the context ceiling (`roleWarm`). Read only where it decides. */
    warm: boolean;
    /**
     * Live, at or over the context ceiling and not the product manager
     * presenting a sitting (`hearsForRole`, AFK-1738). Read only for a live
     * row addressed as its role.
     */
    full: boolean;
    /**
     * Addressed as a session: it is a Do on an open todo still on Activity,
     * so parked where it is not live (AFK-1649). The todo's Do reads
     * `onActivity` instead.
     */
    parkedDo: boolean;
  };
  /** Another session of the target's role is live on its product, and not full (AFK-1738). */
  standInLive: boolean;
  /** For a Do: its todo is open and on Activity. */
  onActivity: boolean;
  /** For a Do: another Do holds its todo (`doRefusal`), which makes it gone whatever the caller (AFK-1611). */
  otherDo: boolean;
  /** For a parked Do: it waits on its own landing or its Verify, not yet ended (`waitsOnItsOwnEnd`, AFK-5119). */
  ownEnd: false | "landing" | "verify";
}

export interface ReachPolicy {
  /** The session itself is live: tell it, or leave it to its own CLI. */
  ifLive: "tell" | "leave";
  /**
   * Whether a role's other live session may hear it instead (`live`), and
   * whether a cold role is reached as a fresh session of the role
   * (`warmOrFresh`, AFK-700).
   */
  standIn: "none" | "live" | "warmOrFresh";
  /** A session the user ended by hand: refused, revived, or reached as its role (AFK-1018). */
  byHand: "refuse" | "revive" | "asRole";
  /** What makes a row revivable: a resume handle, or a handle on a job that is not retired. */
  needs: "handle" | "resumable";
  /** For a Do: a todo closed or off Activity is gone before anything (`first`), or only once it is not live (`parked`). */
  offActivity?: "first" | "parked";
  /**
   * A parked Do is revived at once, or stamped due for the ready sweep with
   * what it is to hear saved for that revive (AFK-589, AFK-1649), or left
   * alone, where only a live one is to hear it (AFK-1921).
   */
  parked?: "revive" | "due" | "leave";
  /**
   * With `parked: "due"`: a Do waiting on its own landing or Verify has the
   * words saved for the revive that end brings, and is not stamped due
   * (AFK-5119). A peer's message only: answers, the platform's word and a
   * filer's ask still stamp it due.
   */
  untilOwnEnd?: boolean;
}

/**
 * Whether a parked Do's wait is one the platform ends by itself, not yet
 * ended (AFK-5119): its own landing, or its Verify's round. False once the
 * wait carries how it ended, or anything has stamped it met.
 */
export function waitsOnItsOwnEnd(todo: { waitOn?: { kind: string; outcome?: unknown } | null; waitMetAt?: string | null }): false | "landing" | "verify" {
  const wait = todo.waitOn;
  if (!wait || todo.waitMetAt || wait.outcome != null) return false;
  return wait.kind === "landing" || wait.kind === "verify" ? wait.kind : false;
}

/**
 * Whether a wait is met with how it ended (AFK-12863): a met stamp beside an
 * outcome. A stamp alone may be only answers owed (`markAnswersDue` stamps
 * any wait), which leaves a Do's own landing or Verify unmet, so its end is
 * still written. The store's `OWN_END_UNMET` reads it the same way.
 */
export function metWithOutcome(todo: { waitOn?: { kind: string; outcome?: unknown } | null; waitMetAt?: string | null }): boolean {
  return !!todo.waitMetAt && todo.waitOn?.outcome != null;
}

/** Why a reach came to nothing — said to logs and to the few callers that pass it on. */
export type GoneWhy = "no session" | "off Activity" | "another Do" | "ended by hand" | "cannot be resumed" | "waits on the asker";

export type ReachPlan =
  | { kind: "tell"; who: "self" | "standIn" }
  | { kind: "leave" }
  | { kind: "revive" }
  /** Launch the role's newest row again under itself: its spawn failed and left no handle (AFK-560). */
  | { kind: "relaunch" }
  /** A fresh session of the target's role. */
  | { kind: "fresh" }
  | { kind: "due" }
  /** Saved for the revive its own landing's or Verify's end brings, and not stamped due (AFK-5119). */
  | { kind: "saved"; until: "landing" | "verify" }
  | { kind: "gone"; why: GoneWhy };

/** What to do with a reach, from what was read. Pure. */
export function planReach(facts: ReachFacts, policy: ReachPolicy): ReachPlan {
  const { target } = facts;
  const isDo = facts.address === "do";
  if (isDo && policy.offActivity === "first" && !facts.onActivity) return { kind: "gone", why: "off Activity" };
  if (!target) {
    // A role never run is started with what it is to hear (AFK-556).
    return facts.address === "role"
      ? facts.standInLive ? { kind: "tell", who: "standIn" } : { kind: "fresh" }
      : { kind: "gone", why: "no session" };
  }
  if (target.live && !(facts.address === "role" && target.full)) {
    return policy.ifLive === "tell" ? { kind: "tell", who: "self" } : { kind: "leave" };
  }
  // A full session of the role is passed over as its stand-in would be (AFK-1738).
  if (target.live) return facts.standInLive ? { kind: "tell", who: "standIn" } : { kind: "fresh" };
  if (isDo && policy.parked === "leave") return { kind: "leave" };
  const asRole = (): ReachPlan =>
    target.role
      ? facts.standInLive ? { kind: "tell", who: "standIn" } : { kind: "fresh" }
      : { kind: "gone", why: target.byHand ? "ended by hand" : "cannot be resumed" };
  if (policy.standIn !== "none" && target.role && facts.standInLive) return { kind: "tell", who: "standIn" };
  if (isDo && policy.offActivity === "parked" && !facts.onActivity) return { kind: "gone", why: "off Activity" };
  if (isDo && facts.otherDo) return { kind: "gone", why: "another Do" };
  const revivable = policy.needs === "handle" ? target.handle : target.resumable;
  if (facts.address === "role") {
    // As `startRole` did before this module (AFK-560, AFK-700): warm and resumable is revived, a row that left no handle
    // is launched again, anything else is started fresh.
    if (!target.handle) return { kind: "relaunch" };
    return target.warm ? { kind: "revive" } : { kind: "fresh" };
  }
  if (policy.byHand === "asRole" && (target.byHand || !target.handle)) return asRole();
  if (policy.parked === "due" && (isDo ? facts.onActivity : target.parkedDo)) {
    if (!target.handle) return { kind: "gone", why: "cannot be resumed" };
    if (target.byHand && policy.byHand !== "revive") return { kind: "gone", why: "ended by hand" };
    if (policy.untilOwnEnd && facts.ownEnd) return { kind: "saved", until: facts.ownEnd };
    return { kind: "due" };
  }
  if (policy.standIn === "warmOrFresh" && target.role) return target.handle && target.warm ? { kind: "revive" } : { kind: "fresh" };
  if (!revivable) return { kind: "gone", why: "cannot be resumed" };
  if (policy.byHand === "refuse" && target.byHand) return { kind: "gone", why: "ended by hand" };
  return { kind: "revive" };
}
