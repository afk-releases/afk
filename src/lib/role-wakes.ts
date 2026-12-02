import { scheduledWakesHeld } from "./capacity";
import { heldFrom, tierWakeQuiet, WAKE_WAIT_MS, WAKE_WAIT_TRIES, wakeFrom } from "./wake-from";
import { getProduct } from "./store/bound/products";
import { noteHeldWake } from "./store/bound/held-wakes";
import { openDeferredQuestionsOfSession } from "./store/bound/deferred-questions";
import { getSession, holdsTakenFinding } from "./store/bound/sessions";
import { type EffortLevel } from "./domain/effort";
import { type RoleJob, type SessionJob } from "./domain/jobs";
import { isLiveStatus, isMidTurn, passKindOf, WORDLESS_LINE, type AltitudeJob, type HarnessSession, type PassKind, type RoleWakeResult, type WakeJob, type WakeOwner } from "./domain/sessions";
import { passSpellHolder, passSpellReason } from "./domain/delivery-chains";
import { JOB_PROFILE, skillsMissing } from "./job-profiles";
import { killSwitchEngaged } from "./kill-switch-engaged";
import type { LiveSessionFace, SessionIdentity, TellResult, UserInput } from "./live-session-face";
import { livePresence } from "./live-presence";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { dialsFor } from "./model-dials";
import { moneyWait } from "./money-wait";
import { isOpenBaoOutage } from "./openbao";
import { whenOpenBaoOk } from "./openbao-watch";
import type { PlatformText } from "./platform-text";
import { reviveHold } from "./revive-hold";
import { roleStartHold } from "./role-start-watch";
import { isAmbient } from "./rest-verdict";
import { liveRoles } from "./role-sessions";
import { adoptionSettled } from "./adoption-grace";
import { PoolHeld, pickForSession } from "./session-pick";
import { readPools } from "./pool-read";
import { roomKeptLine } from "./hold-words";
import type { SessionSpec } from "./session-spec";
import { carriesStamp } from "./told-stamp";
import { isProductSlug } from "./cells/names";
import { putBackUnheard } from "./lost-tells";
import { QUESTIONS_TOOL } from "./transcript";
import { wakePrompt, wakeTitle } from "./wakes";
export type { TellResult } from "./live-session-face";

/**
 * Waking a standing role, and the platform's one door for words to one
 * (AFK-5220, SM3 of AFK-5132's plan): below the manager, so a sweep, a tool
 * or a route that wakes or tells a role imports this rather than
 * `session-manager.ts`. Starting the session itself is `session-starts.ts`'s
 * and `session-launcher.ts`'s (SM7, AFK-5224), handed in as `RoleWakeStarts`.
 */

const g = globalThis as unknown as {
  __afkWakingRoles?: Set<string>;
  __afkRoleWakeStarts?: RoleWakeStarts;
};

/**
 * What a role wake calls to start its session (AFK-5220): handed in by the
 * manager as it loads, with `setRoleWakeStarts`, so nothing here imports
 * `session-manager.ts`. SM7 (AFK-5224) moved both below the manager, but
 * above `reach-run.ts`, which loads this module, so a plain import would
 * close a cycle at load and the seam stays.
 */
export interface RoleWakeStarts {
  startProductSession(
    productId: string,
    firstPrompt: UserInput,
    model?: string,
    effort?: EffortLevel | null,
    job?: AltitudeJob,
    titleOverride?: string,
    born?: (record: HarnessSession) => Promise<void>,
  ): Promise<LiveSessionFace>;
  launch(
    record: HarnessSession,
    specFactory: () => Promise<SessionSpec>,
    firstPrompt: UserInput | undefined,
    opts: { model?: string; effort?: EffortLevel | null; job: SessionJob },
    before?: (session: LiveSessionFace) => void | Promise<void>,
  ): Promise<LiveSessionFace>;
  /** A job's launch spec (`PRODUCT_JOBS`): handed in, since the specs reach the lander and its guardrail files, which wake roles here. */
  jobSpec(job: AltitudeJob, productId: string, sessionId: string): Promise<SessionSpec>;
}

// On `globalThis` (`g` above), as `session-factories.ts` keeps its factories
// (AFK-5974): Next bundles a module once per bundle, so a route that loads
// this module without the manager still finds what the manager set in
// another bundle. The first copy of the manager to load wires it, and a
// later one leaves it.

/** The manager hands its starts in as it loads (AFK-5220). */
export function setRoleWakeStarts(starts: RoleWakeStarts): void {
  g.__afkRoleWakeStarts ??= starts;
}

/** The session `tell` names in `prefer`, where it is live, not stuck starting, and the product's session of `job` (AFK-8902). */
async function preferredLive(prefer: string | undefined, productId: string, job: string): Promise<LiveSessionFace | undefined> {
  const live = prefer ? liveSessions.get(prefer) : undefined;
  if (!live || !awake(live)) return undefined;
  return isRoleOf(await live.identity(), productId, job) ? live : undefined;
}

/** A live session that has started: never one stuck starting (AFK-7392). */
function awake(live: LiveSessionFace): boolean {
  if (!isLiveStatus(live.status)) return false;
  return !stuckStarting(live);
}

/** Whether a session's row is the product's session of `job`. */
function isRoleOf(row: SessionIdentity | null, productId: string, job: string): boolean {
  if (row?.altitude !== "product") return false;
  return row.attachId === productId && row.job === job;
}

function roleWakeStarts(): RoleWakeStarts {
  const handed = g.__afkRoleWakeStarts;
  if (!handed) throw new Error("RoleWakeStarts is not wired, so no role wake can start a session: session-manager.ts sets it with setRoleWakeStarts as it loads, and the boot loads it at takeover");
  return handed;
}

/**
 * The roles being woken right now, by owner and job (AFK-654), on
 * `globalThis` for the same reason (AFK-1117): a sweep in instrumentation's
 * copy and a Run now in a route's would each pass a claim of their own.
 */
const wakingRoles = (g.__afkWakingRoles ??= new Set<string>());
/** How long a wake kept through a held pool waits at most before it is tried again (AFK-3462). */
const POOL_RECHECK_MS = 5 * 60 * 1000;
/** How often the same refused unattended wake is said in the log at most (AFK-7160). */
const REFUSAL_LOG_MS = 3_600_000;
/**
 * How long a role session may stay `starting` and still be its role's live
 * session (AFK-7392): the hub's wait for a runner's hello (`HELLO_WAIT_MS`
 * in `cells/sessions.ts`), room for a pool to scale up from nothing and
 * pull. A start's wait for room in its cell stops that wait for up to six
 * hours, so a pod that can't be placed would otherwise hold its role that
 * long.
 */
export const STUCK_START_MS = 20 * 60_000;

/**
 * Whether `live` has been starting past `STUCK_START_MS` (AFK-7392): the
 * ops manager on afk from 23:02 on 15 Nov 2026, resumed on a Sandbox whose
 * pod no node could take, took every wake of its role for over an hour.
 * The `tell` door passes over such a session, so its words wake the role,
 * and that wake replaces it (`replaceable`).
 */
export function stuckStarting(live: Pick<LiveSessionFace, "status" | "statusSince">, now = Date.now()): boolean {
  return live.status === "starting" && now - live.statusSince >= STUCK_START_MS;
}

/**
 * Distinct keys for held tells that name none. On globalThis, since routes and clocks hold tells on one shared live
 * session, whose `whenTurnEnds` drops a second under a key already waiting (AFK-3100, Verification standard 2.15).
 */
const heldTells = ((globalThis as unknown as { __afkHeldTells?: { n: number } }).__afkHeldTells ??= { n: 0 });

export class RoleWakes {
  /**
   * Hold `again` for `session`'s turn end where it holds words now
   * (AFK-2018): finishing. True when held.
   */
  holdForTurnEnd(session: LiveSessionFace, opts: { key?: string }, again: () => Promise<unknown>): boolean {
    if (!session.holdsWordsForTurnEnd()) return false;
    // Run at the turn end as the clock that held it, if one did (AFK-2459).
    const from = wakeFrom();
    session.whenTurnEnds(opts.key ?? `tell-${++heldTells.n}`, async () => await heldFrom.run(from, again));
    return true;
  }

  /**
   * The one door for the platform's words to a standing role (AFK-2018):
   * held for the turn end where its live session holds words now, so a role
   * that is finishing never has them pushed into a closed stream; told where
   * it is live; otherwise woken with them as its task (`wakeRole`), or
   * dropped, as `ifAway` says. `say` is asked for the words only once it is
   * known they go somewhere — with the live session, or null for a wake — so
   * a caller that claims rows claims them there, and `untell` puts them back
   * wherever they never arrive, a run after a hold included. What the words
   * came to reaches `settled`, the held run's too, which is how a caller
   * stamps who heard them.
   *
   * A wake answers before its session is up, so where that start then fails
   * (AFK-2569) `untell` runs and `settled` hears again, `{ refused:
   * "start-failed" }`, after the `woke` it heard first: whoever stamped on
   * `woke` clears its stamp there, and its sweep tries again. So too where
   * the words were told to a session still starting that then fails its
   * start (AFK-4905): one already up never fails it. Not on an OpenBao
   * outage, so nothing is put back for a sweep to say while it is still
   * out. Words that carry a stamp (`carriesStamp`) are kept nowhere here:
   * once OpenBao is back the lost-tells sweep puts the stamp back from the
   * failed session's event, a restart in between included, and the
   * caller's next tick says them again (AFK-6122). Words with none are kept
   * in this process (AFK-5710): a wake's `wakeRole` repeats with the same
   * words, and words told into such a start run the failed start's put-back
   * once OpenBao is back, then the same `tell` again.
   *
   * `hearsForRole` (AFK-4905) tells only a session that hears for the role,
   * under `ROLE_WARM_CONTEXT`, and where every live one is full wakes a
   * fresh one beside it, as a routed question reaches one (AFK-1738). A
   * `label` from `say` titles the wake, so a run held for a turn end that
   * finds other words than the tick did is titled by what it found.
   */
  async tell(
    to: { roleOf: { productId: string; job: RoleJob } },
    say: (live: LiveSessionFace | null) => Promise<{ message: PlatformText; event: { type: string; payload: unknown }; label?: string } | null>,
    opts: {
      key?: string;
      ifAway: "wake" | "drop";
      /** Pass over a live session too full to hear for the role (AFK-1738, AFK-4905): it is told, or one is woken beside it. */
      hearsForRole?: boolean;
      /** A session told first, whatever its context, while it is live as this role's and not stuck starting (AFK-8902): the alert poll's recovery goes to the session told of the bad. */
      prefer?: string;
      wake?: { label: string; title?: string; attended: boolean; scheduled?: boolean; waitsForMoney?: boolean; untilPoolBack?: string };
      untell?: () => Promise<void>;
      /** What the words came to, once they came to something other than a hold — the run after a hold included. */
      settled?: (r: Exclude<TellResult, { held: LiveSessionFace }>) => Promise<void>;
    },
  ): Promise<TellResult> {
    // The words last said, so a start that fails on an outage knows whether they carry a stamp.
    let said: Awaited<ReturnType<typeof say>> = null;
    const r = await this.tellOnce(to, async (live) => (said = await say(live)), opts);
    const stamped = () => carriesStamp(said?.event);
    if (!("held" in r)) await opts.settled?.(r);
    const startFailed = async () => {
      await opts.untell?.();
      await opts.settled?.({ refused: "start-failed" });
    };
    if ("woke" in r && r.woke) this.ifWokenStartFails(r.woke, startFailed);
    if ("told" in r) {
      r.told.ifStartFails(async (why) => {
        if (!isOpenBaoOutage(why)) return await startFailed();
        // The lost-tells sweep's, once OpenBao is back (AFK-6122).
        if (stamped()) return;
        this.tellWhenOpenBaoBack(`${to.roleOf.job}'s words on ${to.roleOf.productId}`, async () => {
          await startFailed();
          const again = await this.tell(to, say, opts);
          log.info("session-manager", `${to.roleOf.job}'s words on ${to.roleOf.productId}, told again now OpenBao is back: ${Object.keys(again)[0]}`);
        });
      });
    }
    return r;
  }

  /**
   * Put back what a caller did on `wakeRole`'s ok, should the session it
   * started never come up (AFK-2569): `wakeRole` answers before the start's
   * outcome is known. Not on an OpenBao outage, so its stamp still holds
   * while OpenBao is out: a stamped wake's stamp goes back by the lost-tells
   * sweep once it is back (AFK-6122), and an unstamped wake `wakeRole`
   * repeats itself (AFK-768).
   */
  ifWokenStartFails(sessionId: string, undo: () => Promise<void>): void {
    liveSessions.get(sessionId)?.ifStartFails(async (why) => {
      if (!isOpenBaoOutage(why)) await undo();
    });
  }

  async tellOnce(
    to: Parameters<RoleWakes["tell"]>[0],
    say: Parameters<RoleWakes["tell"]>[1],
    opts: Parameters<RoleWakes["tell"]>[2],
  ): Promise<TellResult> {
    const { productId, job } = to.roleOf;
    // Never one stuck starting (AFK-7392): the wake below replaces it.
    const liveOf = async () => {
      const first = await preferredLive(opts.prefer, productId, job);
      if (first) return first;
      const live = opts.hearsForRole ? await liveRoles.findLiveRoleSession({ altitude: "product", id: productId }, job, { hearsForRole: true }) : await liveRoles.liveRoleOf(productId, job);
      return live && !stuckStarting(live) ? live : undefined;
    };
    const live = await liveOf();
    if (live) {
      const again = async () => {
        const r = await this.tell(to, say, opts);
        if ("refused" in r) log.info("session-manager", `${job}'s held words on ${productId} were not delivered: ${r.refused}`);
      };
      if (this.holdForTurnEnd(live, opts, again)) return { held: live };
      const said = await say(live);
      if (!said) return { dropped: "nothing to say" };
      try {
        await live.sendPlatformMessage(said.message, said.event);
      } catch (e) {
        await opts.untell?.();
        throw e;
      }
      return { told: live };
    }
    if (opts.ifAway === "drop" || !opts.wake) return { dropped: "none live" };
    const said = await say(null);
    if (!said) return { dropped: "nothing to say" };
    let woke: RoleWakeResult;
    try {
      // Its event too, so a cold wake records what it was told as a live
      // session's does (AFK-1945): the readiness list names its todos.
      woke = await this.wakeRole({ altitude: "product", id: productId }, job, {
        ...opts.wake,
        label: said.label ?? opts.wake.label,
        task: said.message,
        event: said.event,
        hearsForRole: opts.hearsForRole,
      });
    } catch (e) {
      await opts.untell?.();
      throw e;
    }
    if (!woke.ok && woke.reason === "already-live") {
      // Another wake of the role is bringing one up (AFK-654's single
      // flight): words held for one finishing session all run at its end,
      // and only the first wakes. The rest go to the session that wake
      // brings up, once it reaches the live map, rather than being dropped.
      // What `say` claimed for the wake is put back first, and claimed again
      // for that session.
      await opts.untell?.();
      for (let tries = 0; tries < WAKE_WAIT_TRIES; tries++) {
        if (await liveOf()) return await this.tellOnce(to, say, opts);
        await new Promise((r) => setTimeout(r, WAKE_WAIT_MS));
      }
    }
    if (!woke.ok && woke.reason === "adopting") {
      // The server has just restarted (AFK-2030): the role may be live in a
      // runner not yet adopted. What `say` claimed is put back, and the words
      // go again once adoption settles, which its grace bounds — to that
      // session, once adopted, rather than to a second one.
      await opts.untell?.();
      await this.adoptionSettles();
      return await this.tellOnce(to, say, opts);
    }
    if (!woke.ok) {
      if (woke.reason !== "already-live") await opts.untell?.();
      return { refused: woke.reason };
    }
    return { woke: woke.sessionId };
  }

  /**
   * Until a restarted server has adopted every runner it spared, or their
   * grace is out (AFK-2030): what `adoptionSettled` reads, waited for.
   */
  async adoptionSettles(): Promise<void> {
    while (!adoptionSettled(liveSessions.listLive().map((s) => s.id))) await new Promise((r) => setTimeout(r, WAKE_WAIT_MS));
  }

  /**
   * Wake a standing role with a platform-written task — AFK-335's shared
   * primitive across every event that starts a role rather than a human:
   * AFK-341's pass schedules and Run now here, and AFK-343's loose ends,
   * work review, demo acceptance, the daily spend sweep and a ceiling
   * reached, all meant to call this rather than grow a second wake path.
   *
   * Each wake is a fresh session, never a revival of an old row — "a manager
   * is its documents, and a session is a disposable reader of them"
   * (AFK-335's plan) — titled by `opts.label` and the date rather than from
   * the prompt (`wakeTitle`), which is why the prompt is built by
   * `wakePrompt` and registered with `promptBeneath` via
   * `isPlatformPrompt` rather than left to
   * `stillUnnamed`'s usual heuristic.
   *
   * Refuses — never messages the live session instead — when that job is
   * already live for this owner (`findLiveRoleSessions`): the live session may be
   * live for an unrelated reason, a routed question mid-grill among them,
   * and queuing a second task into it would stall whatever it is actually
   * doing. A caller simply tries again later; skipping a tick costs nothing.
   * Also refuses when the owner has not switched the job on at all. With
   * two sessions of the role live, each is read, and any one refusing
   * refuses the wake, naming itself as the refusal's `holder`. A refused unattended wake leaves a line in the log at
   * most hourly (`logRefusal`, AFK-7160).
   *
   * `opts.pass` (AFK-9568) is a scheduled pass's own wake, the pass
   * schedule's for the codebase, UX and security passes: only a live pass
   * of that same kind refuses it, or is replaced where `replaceable` allows,
   * and it starts beside any other live session of its role, ending none,
   * as a routed question wakes a fresh session beside a full one. A pass is
   * the role's longest wake, and on a busy line the role was rarely wholly
   * idle, so the pass waited out every routed question and message for
   * hours. Ending none matters as much: a routed session resting on its own
   * card in a person's Inbox would hand that card's answer to the fresh
   * session (AFK-1018), here the pass.
   *
   * `opts.attended` says whether a human is watching this session as it
   * runs, which `wakePrompt` states so the role knows whether to wait for an
   * answer or resolve a candidate itself (the architecture and UX pass
   * skills both assume someone is there unless told otherwise). It decides
   * one thing more (AFK-7160): an unattended wake replaces a live session
   * of the role that is idle, rests `waiting` on its own stored cards alone
   * and has nobody viewing it (`replaceable`). Nothing else holds such a
   * session live but the card, which outlives the replace and whose answer reaches
   * the fresh session (AFK-1018), so it held its role off every later wake
   * for as long as the card stood: the Delivery lead's on afk from 15:32 on
   * 14 Nov 2026. So does one that rests `stalled` (AFK-7977), which holds
   * nothing at all and which nothing else ends: the Delivery lead's on afk
   * from 13:59 on 17 Nov 2026. A turn that ended before it said anything
   * rests `stalled` too (`WORDLESS_LINE`, AFK-9176), and its replace puts
   * back the stamps on what it was told and never heard. An attended wake,
   * Run now's, keeps the plain refusal.
   *
   * `opts.replaceIfLive` (AFK-380) is the broader exception to "refuses,
   * never messages", ending an idle session whatever it rests on: a kick-off's preparation passes it (AFK-1955, the demo
   * cadence's assembly until then), because preparing must not get stuck
   * behind a stale product manager session nobody is watching. Bounded by
   * `isMidTurn`: a session still mid-turn is not ended out from under
   * whatever it is doing — this still refuses `already-live`, the same as an
   * ordinary caller, and the person is told to try again; so does one holding a finding it took and still
   * owes a card for. The transcript review's wake passes it too, and the
   * commit review's (AFK-1627): an idle session of the role can't judge a
   * commit that landed after it started, so it is never the review a
   * delivery waits for. Every other caller keeps the plain refusal but for
   * a stored card's rest, above, and Run now keeps it even there, since a
   * human about to open the session should not have it pulled out from
   * under them.
   *
   * `opts.untilAdopted` (AFK-2030) waits out the seconds after a restart in
   * which this server has not yet adopted the runners it spared, rather than
   * refusing `adopting`: for a caller that claims its wake before making it
   * and never tries again (the ceiling notice, the work review's notice).
   *
   * `opts.untilPoolBack` (AFK-3462) is the same callers' way past a wholly
   * held pool: a wake refused `held` is kept, in this process, under its
   * owner, job and this key, and woken again once the pool's first account
   * is back (`keepUntilPoolBack`). The refusal is still returned, so the
   * caller logs it as before. A later wake under the same key settles the
   * kept one, so a caller that also tries again on its own never wakes the
   * role twice. A restart loses what is kept, as it does an unstamped wake
   * waiting on OpenBao; a stamped one's stamp goes back by the lost-tells
   * sweep (AFK-6122).
   *
   * `opts.title` (AFK-455) replaces the dated title, for a wake that serves
   * one kick-off and is named by it (`preparingKickOffTitle`, `startedKickOffTitle`)
   * rather than by the day it woke.
   */
  async wakeRole(
    owner: WakeOwner,
    job: WakeJob,
    opts: {
      label: string;
      title?: string;
      task: PlatformText;
      attended: boolean;
      replaceIfLive?: boolean;
      scheduled?: boolean;
      waitsForMoney?: boolean;
      untilAdopted?: boolean;
      untilPoolBack?: string;
      event?: { type: string; payload: unknown };
      /** Wake beside a live session too full to hear for the role (AFK-1738), rather than refuse `already-live`: the door's `hearsForRole`. */
      hearsForRole?: boolean;
      /** A scheduled pass's own wake (AFK-9568): refused only by a live pass of this kind, and its refusals one spell of the pass. */
      pass?: PassKind;
      /** A finding's wake, as an alert's: it never waits for room, however `scheduled` marks it (AFK-12491). */
      finding?: boolean;
    },
  ): Promise<RoleWakeResult> {
    const kept = opts.untilPoolBack ? `${owner.altitude}:${owner.id}:${job}:${opts.label}:${opts.untilPoolBack}` : null;
    if (kept) this.settleKeptWake(kept);
    const result = await this.wakeRoleOnce(owner, job, opts);
    if (kept && !result.ok && result.reason === "held") this.keepUntilPoolBack(kept, owner, job, opts, result);
    if (!result.ok && !opts.attended) await this.logRefusal(owner, job, opts.label, result, Date.now(), opts.pass).catch((e) => log.error("role-wakes", `could not log ${job}'s refused ${opts.label} wake on ${owner.id}`, e));
    return result;
  }

  /** When each refused unattended wake was last logged, by owner, job, reason and live session (AFK-7160). */
  private refusalsLogged = new Map<string, number>();

  /**
   * A line in the server's log for a refused unattended wake (AFK-7160),
   * naming the role, the product, the reason and the live session holding
   * it, at most once an hour for the same refusal: a sweep tries a refused
   * wake every tick and stamps nothing, and a wake like the Work review's is
   * never tried again, so without it a role held for hours says nothing.
   * A wake whose skill is off says so itself (`wakeRoleNow`).
   *
   * Every refusal by a live session is also noted, ahead of the hourly
   * gate, into its holder's spell in `held_wakes` (AFK-8391), which the
   * held-wake check tells afk's ops manager of once it has stood two hours
   * at rest. A holder mid-turn is held for a reason: its refusal breaks the
   * spell rather than adding to it. The holder is the session that refused
   * (`holder` on the result, AFK-9568), never the role's first live one,
   * which beside a routed session may be another.
   *
   * A scheduled pass's refusals (`pass`, AFK-9568) are noted into the pass's
   * own spell instead, under `pass:<kind>`, whichever session refused, so a
   * pass held by one session after another is told at two hours too. A
   * refusal nothing else tells counts: a live pass of its kind at rest, a
   * restart's adoption, another wake of the role under way. One that
   * explains the wait breaks the spell: a pass of its kind mid-turn, which
   * is the pass running, and money, a pause or a held pool, which each have
   * a reading of their own and hold the teller too.
   */
  async logRefusal(owner: WakeOwner, job: WakeJob, label: string, result: Extract<RoleWakeResult, { ok: false }>, now = Date.now(), pass?: PassKind): Promise<void> {
    if (result.reason === "skill-off") return;
    const live = result.reason === "already-live" && result.holder ? liveSessions.get(result.holder) : undefined;
    if (pass) await this.notePassRefusal(owner, job, label, result, live, now, pass);
    else if (live) {
      // A store that fails here keeps the log line below.
      const held = { ownerId: owner.id, job, holder: live.id, at: new Date(now).toISOString(), label, holderStatus: live.status, atRest: !isMidTurn(live.status) };
      await noteHeldWake(held).catch((e) => log.error("role-wakes", `could not note ${job}'s held ${label} wake on ${owner.id}`, e));
    }
    const key = `${owner.altitude}:${owner.id}:${job}:${result.reason}:${live?.id ?? "-"}`;
    const last = this.refusalsLogged.get(key);
    if (last !== undefined && now - last < REFUSAL_LOG_MS) return;
    for (const [k, at] of this.refusalsLogged) if (now - at >= REFUSAL_LOG_MS) this.refusalsLogged.delete(k);
    this.refusalsLogged.set(key, now);
    const product = await getProduct(owner.id);
    const holder = live
      ? `, held by its live session ${(await getSession(live.id))?.ref ?? live.id} (${live.status}${live.restVerdict ? `, ${live.restVerdict.state}: ${live.restVerdict.line}` : ""})`
      : result.reason === "already-live"
        ? ", while another wake of the role is under way"
        : "";
    log.info("role-wakes", `${job}'s ${label} wake on ${product?.name ?? owner.id} ${refusedWords(result)}${holder}; said again at most hourly`);
  }

  /** A scheduled pass's refusal, into the pass's own spell (AFK-9568): `logRefusal` says which count and which break it. */
  private async notePassRefusal(owner: WakeOwner, job: WakeJob, label: string, result: Extract<RoleWakeResult, { ok: false }>, live: LiveSessionFace | undefined, now: number, pass: PassKind): Promise<void> {
    if (result.reason === "role-off" || result.reason === "product-off") return;
    const counts = result.reason === "adopting" || (result.reason === "already-live" && !(live && isMidTurn(live.status)));
    const held = {
      ownerId: owner.id,
      job,
      holder: passSpellHolder(pass),
      at: new Date(now).toISOString(),
      label,
      holderStatus: passSpellReason(result.reason, live?.id),
      atRest: counts,
    };
    await noteHeldWake(held).catch((e) => log.error("role-wakes", `could not note ${job}'s held ${label} wake on ${owner.id}`, e));
  }

  /** For tests: forget which refusals were logged, as a restart does. */
  forgetRefusalsForTests(): void {
    this.refusalsLogged.clear();
  }

  async wakeRoleOnce(
    owner: WakeOwner,
    job: WakeJob,
    opts: Parameters<RoleWakes["wakeRole"]>[2],
  ): Promise<RoleWakeResult> {
    // A role's own scheduled wake waits while its cell is paused after the
    // current turn or now (AFK-1188): the room is wanted elsewhere. Its
    // caller tries again next tick, as for one already live.
    if (opts.scheduled && (await scheduledWakesHeld(owner.id))) return { ok: false, reason: "paused" };
    // Scheduled manager work waits while money is tight (AFK-1948): its
    // product's last seven days have spent a week at the pace, or its client's meter
    // guard holds. It stays due, and its caller tries again next tick.
    if (opts.waitsForMoney) {
      const why = await moneyWait(owner.id);
      if (why) return { ok: false, reason: "money", why };
    }
    // No role wakes while the kill switch is engaged (AFK-1062), the ops
    // manager's included; its caller tries again next tick, as for a pause.
    // Nor while a restored board's revives are held (AFK-3342): a role's
    // warm session would otherwise be passed over for a fresh one.
    if ((await killSwitchEngaged()) || (await reviveHold())?.pending) return { ok: false, reason: "paused" };
    // One wake of a role on an owner at a time (AFK-654). The live check
    // below and the session reaching the live map are many store round
    // trips apart on Postgres, so two sweeps waking the ops manager at once
    // would both find none live and start two. A wake already under way
    // reads as the role being live, which is what it is about to be.
    const key = `${owner.altitude}:${owner.id}:${job}`;
    if (wakingRoles.has(key)) return { ok: false, reason: "already-live" };
    wakingRoles.add(key);
    try {
      return await this.wakeRoleNow(owner, job, opts);
    } finally {
      wakingRoles.delete(key);
    }
  }

  async wakeRoleNow(
    owner: WakeOwner,
    job: WakeJob,
    opts: {
      label: string;
      title?: string;
      task: PlatformText;
      attended: boolean;
      replaceIfLive?: boolean;
      untilAdopted?: boolean;
      event?: { type: string; payload: unknown };
      hearsForRole?: boolean;
      pass?: PassKind;
      /** Scheduled work, which waits for room on its accounts where unattended (AFK-12491). */
      scheduled?: boolean;
      /** A finding's wake, as an alert's: it never waits for room, however its sweep marks it (AFK-12491). */
      finding?: boolean;
    },
  ): Promise<RoleWakeResult> {
    const firstPrompt: UserInput = { text: wakePrompt(opts.task, opts.attended), attachments: [], wake: opts.event ? { event: opts.event } : {} };
    const title = opts.title ?? wakeTitle(opts.label);
    const product = await getProduct(owner.id);
    if (!product?.rolesOn.includes(job)) return { ok: false, reason: "role-off" };
    // Nothing would run: a cell refuses the session at once, and the words
    // put back for the sweep would wake it again every minute (AFK-10741).
    if (product.status !== "active") return { ok: false, reason: "product-off", why: `${product.name} is archived` };
    if (!isProductSlug(product.slug)) return { ok: false, reason: "product-off", why: `${product.name}'s slug ${product.slug} is not one a cell runs` };
    // A wake naming a skill its job may not run would run without it, and
    // nothing would say so (AFK-341 woke the UX manager that way for 34
    // hours, AFK-393). Refused and logged instead; `job-profiles.test.ts`
    // holds every registered wake to its jobs' skills, so this is the floor.
    const missing = skillsMissing(JOB_PROFILE[job], opts.task);
    if (missing.length) {
      log.error("session-manager", `refused a ${job} wake on ${product.name}: its task lists ${missing.join(", ")}, which a ${job} session may not run`);
      return { ok: false, reason: "skill-off", skills: missing };
    }
    // On the tier a clock's wake is recorded, not started (AFK-2459): its
    // caller stamps it as for a session, so no tick tries it again.
    const quiet = tierWakeQuiet();
    if (quiet) {
      log.info("session-manager", `the tier starts no session by itself: the ${quiet.clock}'s ${opts.label} wake would have started ${product.name}'s ${job} (AFK_TIER_WAKES=1 lets it)`);
      return { ok: true, sessionId: null, quiet: quiet.clock };
    }
    // A restarted server's live map lacks every runner it spared until that
    // runner's hello (ADR 0054), so the check below would miss a role live
    // in one of them and start a second beside it (AFK-2030). Held until
    // adoption settles, as the ready sweep is; the caller tries again, or,
    // where it claimed the wake first and never tries again, waits it out.
    if (!adoptionSettled(liveSessions.listLive().map((s) => s.id))) {
      if (!opts.untilAdopted) return { ok: false, reason: "adopting" };
      await this.adoptionSettles();
    }
    // Every live session of the role (AFK-7160): a replace ends each, and one
    // that may not be ended refuses the wake, so it never starts beside it.
    // A scheduled pass reads only the live passes of its own kind (AFK-9568),
    // and starts beside the rest.
    const lives = await this.holdersOf(owner, job, opts);
    for (const live of lives) {
      if (!(await this.replaceable(live, opts))) return { ok: false, reason: "already-live", holder: live.id };
    }
    // Nothing overrides a wholly held pool (AFK-3440): the spawn would only
    // fail its start, and a clock would mint an errored session every tick.
    // So the wake waits, and its caller tries again; before a replacing
    // wake ends the session it replaces.
    // Scheduled, unattended work waits for room on its accounts too (AFK-12491); a finding's wake never does.
    const held = await this.startsHeld(owner, job, opts.attended, { room: roomWaits(opts) });
    if (held) return held;
    for (const live of lives) {
      // A start the replace ends is a failed one (AFK-7392), so whatever was
      // told to it while it started is put back (AFK-4905) and its callers
      // say it again, to the fresh session, rather than lose it to an end.
      if (stuckStarting(live)) live.settleStart({ up: false, why: `it was still starting after ${STUCK_START_MS / 60_000} min, so the next wake of its role replaced it` });
      else if (live.restVerdict?.state === "stalled") await this.logStalledReplace(owner, job, opts.label, live);
      // A turn that said nothing heard none of what it was told (AFK-9176),
      // and a replace is an end the lost-tells sweep passes over: its
      // stamps go back here, so each teller says it again to the fresh session.
      if (live.restVerdict?.line === WORDLESS_LINE) await putBackUnheard(live.id).catch((e) => log.error("role-wakes", `could not put back what ${live.id} was told`, e));
      void live.endByHand({ replacing: true });
    }
    const session = await roleWakeStarts().startProductSession(owner.id, firstPrompt, undefined, undefined, job, title);
    if (opts.attended) livePresence.markUserPresent(session.id);
    // A wake whose spawn meets OpenBao out is not lost (AFK-768): its caller
    // has already stamped it, so it is woken again once OpenBao is back.
    // Words that carry their stamp are the lost-tells sweep's instead, which
    // puts it back once OpenBao is back, past a restart too (AFK-6122).
    session.ifStartFails((why) => {
      if (isOpenBaoOutage(why) && !carriesStamp(opts.event)) this.wakeWhenOpenBaoBack(owner, job, opts);
    });
    return { ok: true, sessionId: session.id };
  }

  /**
   * The live sessions of the role a wake must end or be refused by: every
   * one, or for a scheduled pass (`opts.pass`, AFK-9568) only the passes of
   * its own kind, by `passKindOf`.
   */
  private async holdersOf(owner: WakeOwner, job: WakeJob, opts: { hearsForRole?: boolean; pass?: PassKind }): Promise<LiveSessionFace[]> {
    const lives = await liveRoles.findLiveRoleSessions(owner, job, { hearsForRole: opts.hearsForRole });
    if (!opts.pass) return lives;
    const mine: LiveSessionFace[] = [];
    for (const live of lives) {
      const row = await getSession(live.id);
      if (row && passKindOf(row) === opts.pass) mine.push(live);
    }
    return mine;
  }

  /**
   * Whether a wake may end `live`, a live session of its role, to start its
   * own. Never one mid-turn, nor one holding a finding it took from a Do
   * and still owes a card for (AFK-344), which a replace would drop
   * (AFK-1627). Otherwise a `replaceIfLive` wake may; and so may any
   * unattended wake (AFK-7160) where the session rests `waiting` on its own
   * stored cards alone, carried or not, with nobody viewing it now: no
   * background task of its own live and no usage window holding it, the
   * other things a role's `waiting` rests on; or where it rests `stalled`
   * within the same bounds, card or none (AFK-7977), a turn that said
   * nothing included (AFK-9176). Any wake may end one stuck
   * starting (`stuckStarting`, AFK-7392), which would otherwise hold the
   * role until its start's wait for room ran out. Those cards
   * stay in the Inbox across the replace, and their answers reach the
   * fresh session (AFK-1018), so the role loses nothing, where leaving it
   * live held every later wake of the role off for as long as the card
   * stood.
   */
  async replaceable(live: LiveSessionFace, opts: { attended: boolean; replaceIfLive?: boolean }): Promise<boolean> {
    // Stuck starting (AFK-7392): it has no turn to cut short and nobody can
    // open it, so any wake replaces it, Run now's too.
    const stuck = stuckStarting(live);
    if ((isMidTurn(live.status) && !stuck) || (await holdsTakenFinding(live.id, QUESTIONS_TOOL))) return false;
    if (stuck) return true;
    if (opts.replaceIfLive) return true;
    const rest = live.restVerdict?.state;
    if (opts.attended || live.watched || (rest !== "waiting" && rest !== "stalled")) return false;
    // The card alone holds it: not a background task it waits on, nor a
    // usage window (a role session at product altitude has no named wake).
    if (live.usageLimited || live.liveTasks.some((t) => !isAmbient(t))) return false;
    // A stalled rest holds nothing at all (AFK-7977): it stopped without
    // finishing and without asking, so nothing would ever end it.
    if (rest === "stalled") return true;
    return (await openDeferredQuestionsOfSession(live.id)).length > 0;
  }

  /**
   * A line in the server's log for a replace of a stalled session
   * (AFK-7977), naming it and its rest line, so a reader can find what it
   * last said before the fresh session took its role.
   */
  private async logStalledReplace(owner: WakeOwner, job: WakeJob, label: string, live: LiveSessionFace): Promise<void> {
    try {
      const [product, row] = await Promise.all([getProduct(owner.id), getSession(live.id)]);
      log.info("role-wakes", `${job}'s ${label} wake on ${product?.name ?? owner.id} replaced its live session ${row?.ref ?? live.id}, idle and stalled: ${live.restVerdict?.line ?? ""}`);
    } catch (e) {
      log.error("role-wakes", `could not log ${job}'s replace of its stalled session ${live.id} on ${owner.id}`, e);
    }
  }

  /**
   * Why a role's wake would only fail its start, or null: the pick a fresh
   * session of the job at its owner's level would get (unowned, on the
   * job's model there, with no warm account) has no account, and not every
   * account was passed over for the model, the spawn's own test. A read
   * that throws lets the wake through, as before.
   */
  async wakeHeld(owner: WakeOwner, job: WakeJob, opts: { room?: boolean } = {}): Promise<Extract<RoleWakeResult, { reason: "held" }> | null> {
    try {
      const { model } = await dialsFor(job, { productId: owner.id });
      const level = { kind: "product" as const, id: owner.id };
      // Room kept (AFK-12491), only where its caller asks: no account fits the role's stretch once the sessions running there are counted.
      const kept = opts.room ? await roomHeld(level, job, model) : null;
      if (kept) return kept;
      const pick = await pickForSession(null, { level, model, warm: false });
      if (pick.account || pick.passed.every((p) => p.kind === "model")) return null;
      return { ok: false, reason: "held", why: new PoolHeld(pick).message, backAt: pick.backAt };
    } catch (e) {
      log.error("session-manager", `could not read the pool for ${job}'s wake on ${owner.id}, so it wakes`, e);
      return null;
    }
  }

  /**
   * What holds a wake's start: a wholly held pool (`wakeHeld`), or, for an
   * unattended wake, a role whose starts keep failing while its backoff runs
   * (AFK-12149, `roleStartHold`), held alike so every caller waits it out.
   * An attended wake, Run now's, is never held by the backoff, and its own
   * outcome counts.
   */
  async startsHeld(owner: WakeOwner, job: WakeJob, attended: boolean, opts: { room?: boolean } = {}): Promise<Extract<RoleWakeResult, { reason: "held" }> | null> {
    return (await this.wakeHeld(owner, job, opts)) ?? (attended ? null : await roleStartHold(owner, job));
  }

  /** Wakes refused on a wholly held pool (AFK-3462), by owner, job and their caller's key, each with its timer. */
  private wakesAwaitingPool = new Map<string, () => void>();

  /** The timer a kept wake waits on, answering its cancel: the suite swaps it to fire one by hand. */
  poolWakeTimer: (fire: () => void, ms: number) => () => void = (fire, ms) => {
    const timer = setTimeout(fire, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  };

  settleKeptWake(kept: string): void {
    this.wakesAwaitingPool.get(kept)?.();
    this.wakesAwaitingPool.delete(kept);
  }

  /**
   * Wake again once the pool is back (AFK-3462): at `backAt`, when its first
   * account's hold ends, but within five minutes whatever it says, since an
   * account added to the pool frees it sooner, and never within a minute, so
   * a reading that lags its reset is not asked again in a loop. A try that
   * meets the pool held is kept again by `wakeRole` itself. One that meets
   * the role live, or the platform paused, is kept again here: every clock
   * the hold stopped resumes in the same minutes, and the role woken for one
   * of them must not drop this one.
   */
  keepUntilPoolBack(kept: string, owner: WakeOwner, job: WakeJob, opts: Parameters<RoleWakes["wakeRole"]>[2], held: { backAt: string | null; why?: string }): void {
    const { backAt, why } = held;
    this.settleKeptWake(kept);
    const until = backAt ? Date.parse(backAt) - Date.now() : POOL_RECHECK_MS;
    const ms = Math.min(Math.max(Number.isFinite(until) ? until : POOL_RECHECK_MS, 60_000), POOL_RECHECK_MS);
    // What held it, in its own words: a held pool's, or a role whose starts keep failing (AFK-12149).
    log.error("session-manager", `${job}'s ${opts.label} wake on ${owner.id} was held${why ? ` (${why})` : ""}, and is woken again once that lifts`);
    const cancel = this.poolWakeTimer(() => {
      this.wakesAwaitingPool.delete(kept);
      void this.wakeRole(owner, job, opts)
        .then((r) => {
          log.info("session-manager", `${job}'s ${opts.label} wake on ${owner.id}, tried again: ${r.ok ? "woken" : r.reason}`);
          if (!r.ok && (r.reason === "already-live" || r.reason === "paused") && !this.wakesAwaitingPool.has(kept)) {
            this.keepUntilPoolBack(kept, owner, job, opts, { backAt: null });
          }
        })
        .catch((e) => log.error("session-manager", `${job}'s ${opts.label} wake on ${owner.id} could not start again`, e));
    }, ms);
    this.wakesAwaitingPool.set(kept, cancel);
  }

  /**
   * Unstamped wakes that failed on an OpenBao outage, until it is back: by owner, job,
   * label and words (AFK-5710), so a second wake of one role in the same
   * outage keeps its own words beside the first's, and the same wake failing
   * twice is kept once.
   */
  private wakesAwaitingOpenBao = new Map<string, { owner: WakeOwner; job: WakeJob; opts: Parameters<RoleWakes["wakeRole"]>[2] }>();
  /** Unstamped tells into a start that failed on an OpenBao outage (AFK-5710), in the order they failed, each its put-back and tell again. */
  private tellsAwaitingOpenBao: { what: string; again: () => Promise<void> }[] = [];

  wakeWhenOpenBaoBack(owner: WakeOwner, job: WakeJob, opts: Parameters<RoleWakes["wakeRole"]>[2]): void {
    this.wakesAwaitingOpenBao.set(`${owner.altitude}:${owner.id}:${job}:${opts.label}:${opts.task}`, { owner, job, opts });
    log.error("session-manager", `${job}'s ${opts.label} wake on ${owner.id} failed on OpenBao, and is woken again once it is back`);
    whenOpenBaoOk(() => void this.againNowOpenBaoIsBack());
  }

  tellWhenOpenBaoBack(what: string, again: () => Promise<void>): void {
    this.tellsAwaitingOpenBao.push({ what, again });
    log.error("session-manager", `${what} were told into a start that failed on OpenBao, and are told again once it is back`);
    whenOpenBaoOk(() => void this.againNowOpenBaoIsBack());
  }

  /** For tests: forget every wake and tell kept for OpenBao, as a restart does. */
  forgetOpenBaoWaitsForTests(): void {
    this.wakesAwaitingOpenBao.clear();
    this.tellsAwaitingOpenBao = [];
  }

  /**
   * Once OpenBao is back: every kept wake, one at a time, then every kept
   * tell, so a tell finds the role a kept wake brought up. A wake refused
   * `already-live`, where an earlier one has just woken the role, says its
   * words to that session through the door instead (AFK-5710). Each kept
   * wake or tell adds a wait on OpenBao, and the first to run drains them
   * all, so a watch reset with waits in it never strands what is kept.
   */
  private async againNowOpenBaoIsBack(): Promise<void> {
    const wakes = [...this.wakesAwaitingOpenBao.values()];
    this.wakesAwaitingOpenBao.clear();
    const tells = this.tellsAwaitingOpenBao.splice(0);
    for (const w of wakes) {
      try {
        const r = await this.wakeRole(w.owner, w.job, w.opts);
        if (!r.ok && r.reason === "already-live") {
          const told = await this.tell(
            { roleOf: { productId: w.owner.id, job: w.job } },
            async () => ({ message: w.opts.task, event: w.opts.event ?? { type: "role_wake", payload: { label: w.opts.label } }, label: w.opts.label }),
            { ifAway: "wake", hearsForRole: w.opts.hearsForRole, wake: { label: w.opts.label, title: w.opts.title, attended: w.opts.attended } },
          );
          log.info("session-manager", `${w.job}'s ${w.opts.label} wake on ${w.owner.id}, again now OpenBao is back, met the role live: ${Object.keys(told)[0]}`);
        } else {
          log.info("session-manager", `${w.job}'s ${w.opts.label} wake on ${w.owner.id}, again now OpenBao is back: ${r.ok ? "woken" : r.reason}`);
        }
      } catch (e) {
        log.error("session-manager", `${w.job}'s ${w.opts.label} wake on ${w.owner.id} could not start again`, e);
      }
    }
    for (const t of tells) await t.again().catch((e) => log.error("session-manager", `${t.what} could not be told again`, e));
  }

  /** Spawn a role's row on its own job, with `wake` said to it first — a first start, a fresh one, or AFK-560's relaunch. */
  async launchRole(
    record: HarnessSession,
    wake: (session: LiveSessionFace) => void | Promise<void>,
  ): Promise<LiveSessionFace> {
    const job = record.job as RoleJob;
    return await roleWakeStarts().launch(record, () => roleWakeStarts().jobSpec(job, record.attachId, record.id), undefined, { job }, wake);
  }
}

/**
 * Start a product session of a job that is no role, on the seam a role
 * wake starts by (AFK-10942): afk's go-ahead check, which the question
 * route starts and nothing revives. `born` runs once its row exists and
 * before its spec is built.
 */
export async function startJobSession(
  productId: string,
  firstPrompt: UserInput,
  job: AltitudeJob,
  opts: { title: string; effort?: EffortLevel; born?: (record: HarnessSession) => Promise<void> },
): Promise<LiveSessionFace> {
  return await roleWakeStarts().startProductSession(productId, firstPrompt, undefined, opts.effort, job, opts.title, opts.born);
}

/** Role wakes, as this process makes them. */
export const roleWakes = new RoleWakes();

/** A wake refused for room (AFK-12491): no account in the role's pool fits its job's stretch once the sessions running there are counted. */
async function roomHeld(level: { kind: "product"; id: string }, job: WakeJob, model: string | null | undefined): Promise<Extract<RoleWakeResult, { reason: "held" }> | null> {
  const pools = await readPools();
  const pick = await pickForSession(null, { level, model, warm: false, pools, room: { work: { job }, waits: true } });
  if (pick.account || !pick.roomKept) return null;
  return { ok: false, reason: "held", why: roomKeptLine(pools.nameOf(pools.poolOf(level).from)), backAt: null, room: true };
}

/**
 * How the hub's log says a refusal: "was refused held: …", or, for a wait
 * for room (AFK-12491), "waits for room: the room left on Acme's accounts…".
 */
export function refusedWords(result: Extract<RoleWakeResult, { ok: false }>): string {
  const why = "why" in result ? `: ${result.why}` : "";
  return result.reason === "held" && result.room ? `waits for room${why}` : `was refused ${result.reason}${why}`;
}

/**
 * Whether a wake asks for room kept (AFK-12491, its plan's Derived 7):
 * scheduled work nobody attends, other than a finding's wake, which is an
 * alert's however its sweep marks it.
 */
export function roomWaits(opts: { scheduled?: boolean; attended: boolean; finding?: boolean }): boolean {
  return opts.scheduled === true && !opts.attended && opts.finding !== true;
}
