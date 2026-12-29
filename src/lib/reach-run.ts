import { log } from "./log";
import { saveDoMessage } from "./store/bound/do-messages";
import { doClaimHolder } from "./store/bound/leases";
import { getTodo, claimTodoWait, markAnswersDue } from "./store/bound/products";
import { createSession, getSession, holdsTakenFinding, listSessionsFor, lastSessionEnd, sessionWarmth, recordSessionStatus } from "./store/bound/sessions";
import { adoptionSettled, awaitingAdoption } from "./adoption-grace";
import { type DoClaims, doClaims } from "./do-claims";
import { BY_PLATFORM } from "./domain/todos";
import { backstopRest, isLiveStatus, isResumable, isRoleJob, ROLE_WARM_MS } from "./domain/sessions";
import { wakeTitle } from "./wakes";
import type { SessionEvent } from "./domain/chrome-status";
import type { RoleJob } from "./domain/jobs";
import type { HarnessSession, SessionStatus, WakeJob, WakeOwner } from "./domain/sessions";
import type { Todo, TodoWaitState } from "./domain/todos";
import { planReach, waitsOnItsOwnEnd, type GoneWhy, type ReachPolicy } from "./session-reach";
import { endedForGood } from "./start-failure";
import { liveSessions } from "./live-sessions";
import { liveRoles, ROLE_WARM_CONTEXT, type LiveRoles } from "./role-sessions";
import { roleStartHold } from "./role-start-watch";
import { roleWakes, type RoleWakes } from "./role-wakes";
import { tierWakeQuiet, WAKE_WAIT_MS } from "./wake-from";
import type { LiveSessionFace } from "./live-session-face";
import { owedAnswers, untell, type Owed, type Said, type Untellable } from "./owed-answers";
import { isReviving } from "./revives-in-flight";
import { QUESTIONS_TOOL } from "./transcript";
import { waitsOnAsker } from "./route-loops";

/**
 * Reaching a session with the platform's words, and keeping what a route
 * promises (AFK-5221, SM4 of AFK-5132's plan): `reach`, the one place that
 * decides whether to tell a session, revive it, bring up a stand-in of its
 * role or save its words, and the watch on an origin a route reached. Below
 * the manager, so the routes, and the concerns still in the manager, call
 * this rather than `session-manager.ts`. What it calls on the manager is
 * handed in, as `RouteStarts`.
 */

/**
 * A Do that may not come up because its todo already has one (AFK-800): a
 * start, revive or adoption refused, with the reason a caller can say.
 */
export class DoRefused extends Error {}

/**
 * How long an origin must stay at rest before what is out with it comes back
 * to the user (AFK-178). Not a timeout on the origin's thinking: a settle on
 * the one state signal there is. An origin rests between turns, and a second
 * Do's questions pushed while it answered the first start their own turn a
 * moment after the first one's result — forwarding in that moment would ring
 * the user for questions about to be answered.
 */
export const ROUTE_SETTLE_MS = 5_000;

/**
 * How long an adopted origin waits for the Dos that asked it to be adopted
 * too before it reads who still holds it (AFK-673). A restart's runners all
 * say hello within one watch interval (`runner-link.ts`, two seconds), so an
 * asker not live here by then has no runner left to come back in.
 */
const ADOPT_SETTLE_MS = 10_000;

/**
 * Whether a route should revive this role session rather than start its
 * role fresh (AFK-700): it stopped within `ROLE_WARM_MS` and holds under
 * `ROLE_WARM_CONTEXT`. A row with no events reads from its birth.
 */
export async function roleWarm(record: HarnessSession, now = Date.now()): Promise<boolean> {
  const { lastAt, contextTokens } = await sessionWarmth(record.id);
  return now - Date.parse(lastAt ?? record.createdAt) < ROLE_WARM_MS && contextTokens < ROLE_WARM_CONTEXT;
}

/**
 * Whether a session's last end leaves it ended for good: a person's End, or
 * the platform replacing a role's live session with its next wake
 * (AFK-1040). Neither is revived to hear an answer: a person stopped it, or
 * a newer session carries the role.
 */
/** Who a reach is addressed to (AFK-1104): a session by its row, a product's role by its job, or the Do on a todo — its newest `do` row, unless the caller already read it. */
export type ReachAddress =
  | { session: HarnessSession }
  | { roleOf: { productId: string; job: RoleJob } }
  | { doOf: Todo; record?: HarnessSession };

// Moved to owed-answers.ts by AFK-5222, and named here for queued branches until SM9.
export { untell, type Owed, type Said, type Untellable } from "./owed-answers";

/**
 * Who a reach found, for its caller to say the right words to: the row it
 * reached, as the addressed session itself, a live session of its role
 * standing in, or a fresh session of the role; the live session where it is
 * told rather than woken; and how many owed answers go ahead of the words.
 */
export interface ReachedAs<S extends LiveSessionFace = LiveSessionFace> {
  target: HarnessSession | null;
  record: HarnessSession;
  as: "self" | "standIn" | "fresh";
  live: S | null;
  owed: number;
  /**
   * The wait a `clearsWait` reach claimed off the Do's todo (AFK-4483):
   * null where another delivery claimed it first, or none stood.
   */
  wait?: TodoWaitState | null;
}

/** What a reach came to: told live, woken (revived, or a role started fresh), due for the ready sweep, left to a live session's own CLI, or gone. */
export type ReachResult<S extends LiveSessionFace = LiveSessionFace> =
  | { told: S }
  /** Held for the session's turn end (`tell`), when this reach runs again. */
  | { held: S }
  | { woke: S; fresh: boolean }
  | { due: true; record: HarnessSession }
  /** Saved for the revive its own landing's or Verify's end brings, and not stamped due (AFK-5119). */
  | { saved: "landing" | "verify"; record: HarnessSession }
  | { live: S }
  | { gone: GoneWhy }
  /** On the integration tier, a clock's own finding that would have revived or started a session, recorded instead (AFK-2459). */
  | { quiet: string }
  /** A role that would have come up on a wholly held pool (`waitsForPool`, AFK-3510), or while its failed starts' backoff runs (AFK-12149), brought up by nobody: why it is held. */
  | { poolHeld: string }
  /** A session a lost runner's revive is still bringing back, brought up by nobody (`waitsForPool`, AFK-9483): why it is held. */
  | { reviving: string };

/** How a reach goes (`planReach`'s policy), and what it carries beside its words. */
export type ReachOptions<S extends LiveSessionFace = LiveSessionFace> = ReachPolicy & {
  owedFirst?: boolean;
  /** What `say` answers goes ahead of what it is owed, where it is news the Do parked for (AFK-2570). */
  saidFirst?: boolean;
  clearsWait?: boolean;
  /**
   * With `clearsWait`: the Do's own landing or Verify wait, not yet ended,
   * stays on its todo (AFK-12863), as a revive for what it is owed leaves
   * it, and only the due stamp goes.
   */
  keepsOwnEnd?: boolean;
  /**
   * Where a parked Do is due (`parked: "due"`), its words are saved for
   * the sweep's revive (AFK-1649), as `sender`'s: a peer's name, or null
   * for the platform's own word. Without it nothing is said now — a
   * Do's answers are already stored where its revive reads them.
   */
  saves?: { sender: string | null };
  route?: { askerId: string };
  title?: string;
  prime?: (session: S, how: "told" | "woke") => void | Promise<void>;
  /** One held reach per key on a session: the first, run again, reads everything a second would. Unique where absent. */
  key?: string;
  /** What runs at a held session's turn end, in place of this reach again: for a caller that claimed before reaching. */
  again?: () => Promise<unknown>;
  /**
   * The clock's own finding this reach carries, named for the log: on the
   * integration tier it revives and starts nobody from a clock's tick
   * (`tierWakeQuiet`, AFK-2459), and comes to `quiet` instead.
   */
  clockFinding?: string;
  /**
   * A person waits on this reach (AFK-4709): its target's runner, spared
   * at boot, is waited for this long at most, and past it the reach is
   * refused in words (`DoRefused`) with nothing started.
   */
  adoptWithinMs?: number;
  /**
   * A sweep that reaches again on its next tick (AFK-3510): a role that
   * would be started, revived or relaunched on a wholly held pool is
   * brought up by nobody, and this comes to `poolHeld`, as `wakeRole`
   * waits (AFK-3440). Otherwise each tick would mint a fresh session
   * that errors at spawn, or revive a warm one whose failed start keeps
   * it warm for the next.
   */
  waitsForPool?: boolean;
  /**
   * With `waitsForPool`, a fresh role or a revive waits too where no account
   * in its pool has room for it once the sessions running there are counted
   * (AFK-12491): only the work review (`reviewWork`) sets it, and it is
   * never keyed on `waitsForPool` alone.
   */
  waitsForRoom?: boolean;
  /**
   * This reach waits on no lost runner's revive (AFK-9483): it is that
   * revive's own (`reachLost`), or has waited for it already.
   */
  lostRevive?: true;
  /**
   * When the caller's own wait runs out (epoch ms), as the peer hook's does
   * (AFK-9483): a wait on a lost runner's revive ends by it.
   */
  deadline?: number;
};

/**
 * How long a reach that would revive a session waits for the revive a lost
 * runner's death has pending on it (AFK-9483): that revive's first try comes
 * at `RUNNER_REVIVE.firstMs` and a spawn, and one still pending past this is
 * retrying an outage that would refuse the reach's revive too, waiting out a
 * second death's move window (`RUNNER_REVIVE.moveHeldMs`, AFK-11809), which
 * ends in no revive where no move comes, or waiting out a signal death's
 * move window (AFK-12911), whose move came within 11 s of the death in every
 * case on record: past this none is likely to come, so the reach revives it,
 * and that revive's wait, finding it live again, revives nothing.
 * Tests shorten it.
 */
export const LOST_REVIVE_WAIT = { ms: 30_000 };

/**
 * The live sessions this process watches for a route's rest, as origin or as asker. On globalThis, since the live
 * sessions are one per process while ask_questions' routes and the revive and adoption reclaim, bundled apart, each
 * watch them: one copy's listener is enough (AFK-3100, Verification standard 2.15).
 */
const watched = ((globalThis as unknown as { __afkReachWatched?: { origins: WeakSet<LiveSessionFace>; askers: WeakSet<LiveSessionFace> } }).__afkReachWatched ??= {
  origins: new WeakSet<LiveSessionFace>(),
  askers: new WeakSet<LiveSessionFace>(),
});
const watchedOrigins = watched.origins;
const watchedAskers = watched.askers;

/**
 * What a reach calls above it (AFK-5221): handed in by the manager as it
 * loads, with `setRouteStarts`, so nothing here imports `session-manager.ts`.
 * SM5 (AFK-5222) took the owed and held answers off it, and SM7 (AFK-5224)
 * the Do claims, now `do-claims.ts`'s. What is left lives in modules that
 * import this one, so a plain import would close a cycle at load: `revive`
 * and `putWaitBack` in `session-revives.ts` (SM6, AFK-5223), and
 * `windowHolding` in `session-accounts.ts` (SM7). SM8 (AFK-5225) takes the
 * untelling.
 */
export interface RouteStarts {
  revive(record: HarnessSession, wake: (session: LiveSessionFace) => void | Promise<void>): Promise<LiveSessionFace>;
  putWaitBack(todoId: string, sessionId: string, wait: TodoWaitState | null): Promise<void>;
  windowHolding(sessionId: string): Promise<string | null>;
}

// On `globalThis`, as `session-factories.ts` keeps its factories (AFK-5974):
// Next bundles a module once per bundle, so a route that loads this module
// without the manager still finds what the manager set in another bundle.
// The first copy of the manager to load wires it, and a later one leaves it.
const g = globalThis as unknown as { __afkRouteStarts?: RouteStarts };

/** The manager hands its starts in as it loads (AFK-5221). */
export function setRouteStarts(starts: RouteStarts): void {
  g.__afkRouteStarts ??= starts;
}

function routeStarts(): RouteStarts {
  const handed = g.__afkRouteStarts;
  if (!handed) throw new Error("RouteStarts is not wired, so no reach can revive or claim a session: session-manager.ts sets it with setRouteStarts as it loads, and the boot loads it at takeover");
  return handed;
}

/** The nudge the ready sweep's clock leaves when it starts (`readyClock`), on `globalThis` as the clock is. */
const sweepNudge = globalThis as unknown as { __afkNudgeReadySweep?: () => void };

export class ReachRun {
  private get live(): Map<string, LiveSessionFace> {
    return liveSessions.live;
  }
  private listLive(): ReturnType<typeof liveSessions.listLive> {
    return liveSessions.listLive();
  }
  private findLiveRoleSession(...args: Parameters<LiveRoles["findLiveRoleSession"]>): Promise<LiveSessionFace | undefined> {
    return liveRoles.findLiveRoleSession(...args);
  }
  private hearsForRole(live: LiveSessionFace, productId: string, job: RoleJob): Promise<boolean> {
    return liveRoles.hearsForRole(live, productId, job);
  }
  private adoptionSettles(): Promise<void> {
    return roleWakes.adoptionSettles();
  }
  private holdForTurnEnd(...args: Parameters<RoleWakes["holdForTurnEnd"]>): boolean {
    return roleWakes.holdForTurnEnd(...args);
  }
  /** A wholly held pool, or a role whose starts keep failing while its backoff runs (AFK-12149), in words of its own. */
  private async wakeHeld(owner: WakeOwner, job: WakeJob, opts: { room?: boolean } = {}): ReturnType<RoleWakes["wakeHeld"]> {
    return (await roleWakes.wakeHeld(owner, job, opts)) ?? (await roleStartHold(owner, job));
  }
  private launchRole(record: HarnessSession, wake: (session: LiveSessionFace) => void | Promise<void>): Promise<LiveSessionFace> {
    return roleWakes.launchRole(record, wake);
  }
  private revive(...args: Parameters<RouteStarts["revive"]>): Promise<LiveSessionFace> {
    return routeStarts().revive(...args);
  }
  private doRefusal(...args: Parameters<DoClaims["doRefusal"]>): string | null {
    return doClaims.doRefusal(...args);
  }
  private dosOn(todoId: string): Promise<HarnessSession[]> {
    return doClaims.dosOn(todoId);
  }
  private putWaitBack(...args: Parameters<RouteStarts["putWaitBack"]>): Promise<void> {
    return routeStarts().putWaitBack(...args);
  }
  private parkedDoOf(todoId: string): Promise<HarnessSession | undefined> {
    return owedAnswers.parkedDoOf(todoId);
  }
  private owedAnswersFor(todo: Todo, to: string): Promise<Owed[]> {
    return owedAnswers.owedAnswersFor(todo, to);
  }
  private untellOnFailure<T>(owed: Untellable[], send: () => Promise<T>): Promise<T> {
    return owedAnswers.untellOnFailure(owed, send);
  }
  private untellIfStartFails(session: LiveSessionFace, owed: Untellable): void {
    owedAnswers.untellIfStartFails(session, owed);
  }
  /**
   * Until this session's runner, spared at boot, is adopted or its grace is
   * out (AFK-4494), or `withinMs` has passed (AFK-4709): false only for the
   * last, while it is still awaited.
   */
  async adoptedOrLapsed(sessionId: string, withinMs = Infinity): Promise<boolean> {
    const until = Date.now() + withinMs;
    while (!this.live.has(sessionId) && awaitingAdoption(sessionId)) {
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, WAKE_WAIT_MS));
    }
    return true;
  }
  /**
   * Until a lost runner's revive of this session has brought it up or ended
   * (AFK-9483), or `until` has passed.
   */
  private async lostRevived(sessionId: string, until: number): Promise<void> {
    while (isReviving(sessionId) && !isLiveStatus(this.live.get(sessionId)?.status ?? "ended") && Date.now() < until) {
      await new Promise((r) => setTimeout(r, WAKE_WAIT_MS));
    }
  }
  /** Public since AFK-5222, so the held answers read it through the one seam. */
  windowHolding(sessionId: string): Promise<string | null> {
    return routeStarts().windowHolding(sessionId);
  }

  /**
   * Put the platform's words in front of a session that already exists
   * (AFK-1104): the one place that decides whether to tell it, revive it,
   * bring up a stand-in of its role, stamp a parked Do's answers due, or
   * refuse. `planReach` (`session-reach.ts`) decides from the facts read
   * here, and this does it. Whoever actually comes up is still decided by
   * `revive`'s own check-and-claim (AFK-800), since what was read can be
   * stale by then.
   *
   * `say` is asked what to say once it is known who hears it (`ReachedAs`),
   * and answers null where it has nothing after all — answers another
   * delivery claimed first. Rows a said message carries were claimed told,
   * and are untold where they never reach the session, as owed answers are.
   *
   * For a Do, `owedFirst` puts what it is owed ahead of the words (AFK-625),
   * told or woken (AFK-9548),
   * and `clearsWait` ends its wait — it is awake and judges again, bar an
   * own landing or Verify `keepsOwnEnd` leaves standing (AFK-12863) — putting
   * it back where the process never comes up (AFK-548) or the revive throws. A `route` marks the
   * session woken by the asker and watches it settle, whether it was told or
   * revived (`revivedBy`, `wokenByRoute`, `watchRoute`). `prime` runs on the
   * session before anything is said to it. A fresh session of a role is
   * titled `title`.
   */
  async reach(
    address: ReachAddress,
    say: (to: ReachedAs) => Promise<Said[] | null>,
    policy: ReachOptions,
  ): Promise<ReachResult> {
    const todo = "doOf" in address ? address.doOf : null;
    const target =
      "session" in address
        ? address.session
        : "doOf" in address
          ? (address.record ?? (await this.parkedDoOf(address.doOf.id)))
          : (await listSessionsFor("product", address.roleOf.productId)).filter((s) => s.job === address.roleOf.job).at(-1);
    const own = target ? this.live.get(target.id) : undefined;
    const live = !!own && isLiveStatus(own.status);
    // A route never tells a session whose own open question waits on the
    // asker (AFK-10277): neither would take the turn that answers. A role's
    // is passed over as a full one is, below; a session addressed as itself
    // is gone, and the batch falls to the next rung.
    const askerId = policy.route?.askerId;
    const loops = (s: LiveSessionFace) => !!askerId && waitsOnAsker(s.id, askerId);
    if (live && !("roleOf" in address) && loops(own!)) {
      log.info("route-loops", `reach passed over ${own!.id} for ${askerId}'s questions: it waits on ${askerId}, so they go to the next rung`);
      return { gone: "waits on the asker" };
    }
    // A role's newest row, live but full, hears nothing meant for its role (AFK-1738), nor one that waits on the asker.
    const looped = live && "roleOf" in address && loops(own!);
    if (looped) log.info("route-loops", `reach passed over ${own!.id} for ${askerId}'s questions: it waits on ${askerId}, so another session of its role hears them`);
    const full =
      live && "roleOf" in address && (looped || !(await this.hearsForRole(own!, address.roleOf.productId, address.roleOf.job)));
    const roleJob: RoleJob | null =
      "roleOf" in address
        ? address.roleOf.job
        : target && target.altitude === "product" && isRoleJob(target.job)
          ? target.job
          : null;
    const roleProduct = "roleOf" in address ? address.roleOf.productId : (target?.attachId ?? null);
    // Until a restarted server has adopted the runners it spared (AFK-4494,
    // as `wakeRole` waits, AFK-2030), a session read as away may be live in
    // one: reviving it, a stand-in or a fresh session of its role would be a
    // second beside it. Waited out, which the grace bounds, and planned again.
    // Any spared runner may hold a role, so a role's reach waits for them all;
    // any other waits only on its own target. A person's Start waits on it
    // no longer than `adoptWithinMs`, inside the door's cut (AFK-4709).
    // A target in the live map, ended or leaving, was adopted or started
    // here and awaits nothing (AFK-5186): `adoptedOrLapsed` returns at once
    // for it, so waiting on it would call this again with no wait between
    // until the grace ran out.
    if (!live || full) {
      if (roleJob ? !adoptionSettled(this.listLive().map((s) => s.id)) : !!target && !this.live.has(target.id) && awaitingAdoption(target.id)) {
        if (roleJob) await this.adoptionSettles();
        else if (!(await this.adoptedOrLapsed(target!.id, policy.adoptWithinMs))) {
          throw new DoRefused(
            `${todo?.ref ?? target!.ref ?? target!.id}'s Do may still be running from before afk restarted, so nothing was started. Try again in a minute`,
          );
        }
        return await this.reach(address, say, policy);
      }
    }
    const standIn =
      (!live || full) && roleJob && roleProduct && (policy.standIn !== "none" || policy.byHand === "asRole")
        ? await this.findLiveRoleSession({ altitude: "product", id: roleProduct }, roleJob, { hearsForRole: true, passOver: loops })
        : undefined;
    const byHand =
      !!target && !live && (policy.byHand !== "revive" || policy.parked === "due")
        ? endedForGood((await lastSessionEnd(target.id))?.by)
        : false;
    const warm =
      !!target && !live && !standIn && !!roleJob && !!target.cliSessionId &&
      ("roleOf" in address || policy.standIn === "warmOrFresh") &&
      (await roleWarm(target));
    // Another server's live Do too, where the store's claim says so
    // (AFK-1066), so nothing is saved for a Do that can never come up.
    const otherDo =
      !!todo && !!target && !live
        ? this.doRefusal(todo, await this.dosOn(todo.id), target.id) !== null ||
          (await doClaimHolder(todo.id, target.id)) !== null
        : false;
    // The todo a parked Do target is on (AFK-1649): the addressed todo, or
    // the session's own where a Do is addressed as a session (a filer).
    const doTodo =
      todo ??
      (target && !live && policy.parked === "due" && target.altitude === "todo" && target.mode === "do"
        ? ((await getTodo(target.attachId)) ?? null)
        : null);
    const parkedDo =
      !!target && !!doTodo && (!!todo || target.mode === "do") && doTodo.state === "open" && doTodo.onActivityAt !== null;
    const plan = planReach(
      {
        address: "session" in address ? "session" : "doOf" in address ? "do" : "role",
        target: target
          ? { live, handle: !!target.cliSessionId, resumable: isResumable(target), role: !!roleJob, byHand, warm, full, parkedDo }
          : false,
        standInLive: !!standIn,
        onActivity: !!todo && todo.state === "open" && todo.onActivityAt !== null,
        otherDo,
        ownEnd: !!doTodo && parkedDo && waitsOnItsOwnEnd(doTodo),
      },
      policy,
    );
    if (plan.kind === "gone") return { gone: plan.why };
    if (plan.kind === "leave") return { live: own! };
    // A session a lost runner's revive is still bringing back hears the words
    // of its loss first (AFK-9483): a revive here would leave that one to
    // find it live, and say nothing. A sweep tries again at its next tick;
    // anyone else waits for it, and plans again.
    if (
      (plan.kind === "revive" || plan.kind === "relaunch" || plan.kind === "fresh") &&
      "session" in address &&
      !policy.lostRevive &&
      isReviving(address.session.id)
    ) {
      if (policy.waitsForPool) return { reviving: `${address.session.ref ?? address.session.id} is still being revived after its runner was lost` };
      await this.lostRevived(address.session.id, Math.min(Date.now() + LOST_REVIVE_WAIT.ms, policy.deadline ?? Infinity));
      return await this.reach(address, say, { ...policy, lostRevive: true });
    }
    if (plan.kind === "due") {
      // Saved, not said (AFK-1649): the sweep's revive tells them after what
      // the Do is owed, inside the cell's ceiling and the load hold.
      if (policy.saves) {
        const said = await say({ target: target!, record: target!, as: "self", live: null, owed: 0 });
        if (!said) return { gone: "no session" };
        for (const s of said) await saveDoMessage(doTodo!.id, policy.saves.sender, s.message, s.event);
      }
      await markAnswersDue(doTodo!.id);
      sweepNudge.__afkNudgeReadySweep?.();
      return { due: true, record: target! };
    }
    if (plan.kind === "saved") {
      // Saved, and not stamped due (AFK-5119): the revive its landing's or
      // Verify's end brings tells them after how it ended (`reviveRest`).
      const said = await say({ target: target!, record: target!, as: "self", live: null, owed: 0 });
      if (!said) return { gone: "no session" };
      for (const s of said) await saveDoMessage(doTodo!.id, policy.saves?.sender ?? null, s.message, s.event);
      return { saved: plan.until, record: target! };
    }
    const carried = (said: Said[]) => said.map((s) => ({ rows: s.rows ?? [], saved: s.saved ?? [] }));
    if (plan.kind === "tell") {
      const session = plan.who === "self" ? own! : standIn!;
      // Before `say` claims anything (AFK-2018): a session finishing is told
      // nothing now, and this reach runs again once it has gone.
      if (this.holdForTurnEnd(session, policy, policy.again ?? (() => this.reach(address, say, policy)))) return { held: session };
      const record = plan.who === "self" ? target! : await getSession(session.id);
      if (!record) return { gone: "no session" };
      // Claimed before it is said (AFK-4483), as a revive claims it below: a met wait is told once.
      const wait = todo && policy.clearsWait ? await claimTodoWait(BY_PLATFORM, todo.id, { keepOwnEnd: policy.keepsOwnEnd }) : undefined;
      // The Do itself hears what it is owed as a revive would (AFK-9548), read after the claim.
      const owed = todo && policy.owedFirst && plan.who === "self" ? await this.owedAnswersFor(todo, record.id) : [];
      const said = await say({ target: target ?? null, record, as: plan.who, live: session, owed: owed.length, wait });
      if (!said) {
        for (const a of owed) await untell(a);
        if (todo && wait) await this.putWaitBack(todo.id, record.id, wait);
        return { gone: "no session" };
      }
      await policy.prime?.(session, "told");
      const told = policy.saidFirst ? [...said, ...owed] : [...owed, ...said];
      try {
        await this.untellOnFailure([...owed, ...carried(said)], async () => {
          for (const s of told) await session.sendPlatformMessage(s.message, s.event, undefined, s.toldIn);
        });
      } catch (e) {
        if (todo && wait) await this.putWaitBack(todo.id, record.id, wait);
        throw e;
      }
      for (const s of told) if (s.rows || s.saved) this.untellIfStartFails(session, { rows: s.rows ?? [], saved: s.saved ?? [] });
      if (policy.route) {
        session.revivedBy.add(policy.route.askerId);
        this.watchRoute(session, policy.route.askerId);
      }
      return { told: session };
    }
    const quiet = policy.clockFinding ? tierWakeQuiet() : null;
    if (quiet) {
      const whom = plan.kind === "fresh" ? `a fresh ${roleJob} on ${roleProduct}` : `${target!.title} (${target!.id})`;
      log.info("session-manager", `the tier starts no session by itself: the ${quiet.clock}'s ${policy.clockFinding} would have ${plan.kind === "fresh" ? "started" : "revived"} ${whom} (AFK_TIER_WAKES=1 lets it)`);
      return { quiet: quiet.clock };
    }
    if (policy.waitsForPool && roleJob && roleProduct) {
      const held = await this.wakeHeld({ altitude: "product", id: roleProduct }, roleJob, { room: policy.waitsForRoom === true });
      if (held) return { poolHeld: held.why };
    }
    const record =
      plan.kind === "fresh"
        ? await createSession("product", roleProduct!, policy.title ?? wakeTitle("Wake"), roleJob!)
        : target!;
    // Claimed and cleared in one write (AFK-4483), so of two deliveries of one wait only one is handed it.
    const wait = todo && policy.clearsWait ? await claimTodoWait(BY_PLATFORM, todo.id, { keepOwnEnd: policy.keepsOwnEnd }) : null;
    // A Do revived hears again what its last life was told and never read (AFK-9958).
    if (todo && policy.owedFirst && plan.kind === "revive" && record.mode === "do") await owedAnswers.untellUnheard(todo.id, record.id);
    const owed = todo && policy.owedFirst ? await this.owedAnswersFor(todo, record.id) : [];
    const said = await say({
      target: target ?? null,
      record,
      as: plan.kind === "fresh" ? "fresh" : "self",
      live: null,
      owed: owed.length,
      ...(todo && policy.clearsWait ? { wait } : {}),
    });
    if (!said) {
      for (const a of owed) await untell(a);
      if (todo && wait) await this.putWaitBack(todo.id, record.id, wait);
      if (plan.kind === "fresh") await recordSessionStatus(record.id, "ended");
      return { gone: "no session" };
    }
    const wake = async (s: LiveSessionFace) => {
      if (policy.route) {
        await s.wakeForRoute();
        s.revivedBy.add(policy.route.askerId);
      }
      await policy.prime?.(s, "woke");
      for (const a of policy.saidFirst ? [...said, ...owed] : [...owed, ...said]) await s.sendPlatformMessage(a.message, a.event, undefined, a.toldIn);
    };
    let session: LiveSessionFace;
    try {
      session = await this.untellOnFailure([...owed, ...carried(said)], async () =>
        plan.kind === "revive" ? await this.revive(record, wake) : await this.launchRole(record, wake),
      );
    } catch (e) {
      // A revive refused before it spawned (AFK-800's claim, the kill
      // switch) left the wait cleared with nothing coming up to judge it.
      if (todo && policy.clearsWait) await this.putWaitBack(todo.id, record.id, wait);
      throw e;
    }
    for (const a of [...owed, ...carried(said)]) this.untellIfStartFails(session, a);
    if (todo && policy.clearsWait) session.ifStartFails(async () => await this.putWaitBack(todo.id, session.id, wait));
    if (policy.route) this.watchRoute(session, policy.route.askerId);
    return { woke: session, fresh: plan.kind !== "revive" };
  }

  /**
   * Keep what a route promises (AFK-178). When the origin goes idle, or ends
   * — `backstopRest`, not `atRest` (AFK-366) — what is still out with it
   * comes back to the user, re-asked after a settle (`ROUTE_SETTLE_MS`). An
   * origin `awaiting_permission` on a card of its own does not count: it is
   * blocked on the same human the forward would reach, so treating that as
   * rest only moves the question, it does not unblock it. When the Do that
   * asked comes to rest itself, it no longer holds awake an origin the route
   * revived.
   */
  watchRoute(origin: LiveSessionFace, doSessionId: string) {
    this.watchOrigin(origin);
    const asker = this.live.get(doSessionId);
    if (asker) this.watchAsker(asker);
    // Gone from the live map already (AFK-654): it ended in the store round
    // trips before the route was watched, so nothing will say so, and the
    // origin it woke is let go now. Next tick, once the route is recorded.
    else setTimeout(() => reachRun.releaseOrigins(doSessionId), 0).unref?.();
  }

  /** `watchRoute`'s origin half: what is out with it settles at its rest. */
  private watchOrigin(origin: LiveSessionFace) {
    const settleSoon = () =>
      setTimeout(() => {
        if (backstopRest(origin.status)) reachRun.settleRoutesTo(origin.id);
      }, ROUTE_SETTLE_MS).unref?.();
    if (!watchedOrigins.has(origin)) {
      watchedOrigins.add(origin);
      const onEvent = (event: SessionEvent) => {
        if (event.type !== "status") return;
        const { status } = event.payload as { status: SessionStatus };
        if (!isLiveStatus(status)) {
          origin.emitter.off("event", onEvent);
          reachRun.settleRoutesTo(origin.id);
        } else if (backstopRest(status)) {
          settleSoon();
        }
      };
      origin.emitter.on("event", onEvent);
      // Already over, so no status will say so: a revival can fail before
      // the route is watched, now that reviving awaits the store (AFK-655).
      // Next tick, so the Do has recorded where its questions went first.
      if (!isLiveStatus(origin.status)) {
        origin.emitter.off("event", onEvent);
        setTimeout(() => reachRun.settleRoutesTo(origin.id), 0).unref?.();
      }
    }
    // Already at rest, so no status will say so: an origin already idle when
    // the route starts needs this to ever settle. An origin already parked
    // on a card of its own (AFK-249) does not pass `backstopRest`, so this
    // schedules nothing for it — the status change off that card, whenever
    // it comes, is what `onEvent` above is waiting for.
    if (backstopRest(origin.status)) settleSoon();
  }

  /**
   * `watchRoute`'s asker half: a Do that rests, ends or is starting again
   * lets its origins go. A Do `starting` is waiting for its pod, in its
   * cell's line for room or moved and not yet back on a node (AFK-10854):
   * it asks nothing meanwhile, and on a cell that can't grow the origin's
   * own pod may be the room it waits for. Once it is up and asks again,
   * its route wakes the origin again.
   */
  private watchAsker(asker: LiveSessionFace) {
    if (watchedAskers.has(asker)) return;
    watchedAskers.add(asker);
    const onEvent = (event: SessionEvent) => {
      if (event.type !== "status") return;
      const { status } = event.payload as { status: SessionStatus };
      if (!isLiveStatus(status)) asker.emitter.off("event", onEvent);
      if (!holdsOrigins(status)) reachRun.releaseOrigins(asker.id);
    };
    asker.emitter.on("event", onEvent);
    // Already at rest or over, so no status will say so (AFK-654): the route
    // is watched only after many store round trips, and an asker that rested
    // or ended meanwhile would hold its woken origin forever. Next tick, so
    // the route has added it to the origin's `revivedBy` first.
    if (!holdsOrigins(asker.status)) {
      if (!isLiveStatus(asker.status)) asker.emitter.off("event", onEvent);
      setTimeout(() => reachRun.releaseOrigins(asker.id), 0).unref?.();
    }
  }

  /**
   * An origin has come to rest (AFK-178): what is still out with it comes back
   * to the user, and an origin the route revived that nothing holds is ended.
   *
   * An origin parked on a card of its own has not stopped — it is blocked on
   * the same human the forward would reach, so treating that card as rest
   * only turns it into several more things on the user's slate (AFK-366,
   * reversing AFK-311's read of this; see adr/0022's Amended section). Every
   * caller today reaches this through `watchRoute`'s `backstopRest` checks,
   * so `origin.status` is never `awaiting_permission` here in practice — but
   * the guard below holds the invariant on this method itself, not only at
   * its callers, because a reason describing what we say when the backstop
   * fires on a blocked origin is worse than dead code: it documents the
   * exact thing this is not allowed to do.
   */
  settleRoutesTo(originId: string) {
    const origin = this.live.get(originId);
    if (origin?.status === "awaiting_permission") return;
    const why = "it stopped without settling it";
    for (const session of this.live.values()) {
      // Fire and forget, as before: a role's own revival inside this may
      // take a beat, and nothing here is waiting on it — `endIfReleased`
      // below is about the origin that just came to rest, not this.
      if (session.routedTo !== originId) continue;
      void (async () => {
        // One that rests waiting on its account's usage window was reached
        // and could not take a turn (AFK-1962): what is out with it is held
        // for it, to answer once the window resets, and the asker is told so.
        const window = await this.windowHolding(originId);
        if (window && (await session.holdOnWindow(originId, window))) return;
        // A role that died before it rested never read what was routed to it,
        // so that is held for the role rather than forwarded (AFK-555).
        if (origin && !isLiveStatus(origin.status) && session.unreadBy(origin) && (await session.holdRouted())) return;
        await session.forwardRouted(why, true);
      })();
    }
    if (origin) this.endIfReleased(origin);
  }

  /**
   * A Do that routed questions has started building (`startsBuilding`), come
   * to rest (AFK-178), or lost its pod and waits for another (AFK-10854), so
   * it holds awake no origin it revived. Ending one waits for the origin's own
   * rest, where `settleRoutesTo` asks again, rather than cutting a turn short.
   */
  releaseOrigins(doSessionId: string) {
    for (const origin of this.live.values()) {
      if (origin.revivedBy.delete(doSessionId)) this.endIfReleased(origin);
    }
  }

  /**
   * End an origin the platform woke, once no Do holds it and it is at rest.
   *
   * `wokenByRoute` is the half of the old `revivedBy !== null` test that
   * belongs here (AFK-265): a session the platform did not wake is not the
   * platform's to put back, which is ADR 0022's rule and is unchanged. What
   * ends such a session now is the rest verdict, on its own hold and with its
   * own guard — which, having found a Do still asking when it fired, armed
   * nothing again, so the last Do letting go arms it afresh here (AFK-1088):
   * a whole hold from the moment nothing holds the session.
   *
   * Not one holding a finding it took over and has raised nothing about
   * (AFK-304): the Do that gave it the finding closed on its `mine`, so
   * ending the origin here would take the finding with it, unseen, before
   * its card. That one is left to the rest verdict, whose guard reads it as
   * needing you. Read once the session is idle, so the check and the end
   * see the same session; asked again after the read, since a Do may ask
   * or the user may speak in between. Nor a role whose subagent still runs
   * (AFK-15176): its report starts the next turn, whose rest asks again.
   */
  endIfReleased(origin: LiveSessionFace) {
    const ends = () => origin.wokenByRoute && origin.revivedBy.size === 0 && origin.status === "idle";
    if (!ends()) {
      void origin.holdIfFinished();
      return;
    }
    void holdsTakenFinding(origin.id, QUESTIONS_TOOL).then(
      async (holding) => {
        if (holding) return void origin.holdIfFinished();
        if (!ends()) return;
        if (await origin.putsOffForSubagents({ end: "route", holds: ends, run: () => origin.endAfterTurn() })) return;
        origin.endAfterTurn();
      },
      (e) => log.error("session-manager", `could not read whether ${origin.id} holds a finding, so it is left running`, e),
    );
  }

  /** `reclaimRoute`, once the restart's runners have had time to come back. */
  reclaimRouteSoon(session: LiveSessionFace, hold: { wokenByRoute: boolean; askingTodos: string[] }) {
    if (!hold.wokenByRoute && hold.askingTodos.length === 0) return;
    setTimeout(() => void this.reclaimRoute(session, hold.askingTodos), ADOPT_SETTLE_MS).unref?.();
  }

  /**
   * Put back what held an adopted or lost-and-revived origin awake (AFK-673), which the last
   * server kept only in memory: each Do that asked it and is still live and
   * working here holds it again, watched as `routeToOrigin` watches it, and
   * one that rested, never came back or is still waiting for its pod
   * (AFK-10854) has released it, as `releaseOrigins` would have said. An
   * origin the route woke that nothing holds any more is ended at its rest,
   * by the same `endIfReleased`.
   */
  private async reclaimRoute(origin: LiveSessionFace, askingTodos: string[]) {
    if (this.live.get(origin.id) !== origin || !isLiveStatus(origin.status)) return;
    for (const ref of askingTodos) {
      const todo = await getTodo(ref);
      if (!todo) continue;
      for (const row of await listSessionsFor("todo", todo.id)) {
        const asker = this.live.get(row.id);
        if (!asker || !holdsOrigins(asker.status)) continue;
        origin.revivedBy.add(asker.id);
        this.watchAsker(asker);
      }
    }
    this.watchOrigin(origin);
    this.endIfReleased(origin);
  }
}

/**
 * Whether a Do at this status holds the origins it asked awake: only while
 * it is up and working. Not at rest, not over, and not `starting`, waiting
 * for its pod (AFK-10854).
 */
function holdsOrigins(status: SessionStatus): boolean {
  return isLiveStatus(status) && status !== "idle" && status !== "starting";
}

export const reachRun = new ReachRun();
