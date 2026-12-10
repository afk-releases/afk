import { log } from "./log";
import { HOLDER, leaseOn } from "./leader-holder";
import { leadership, setLeadership, type Leadership } from "./leader-gate";
import { outsideRequest } from "./request-note";
import type { ExitCause } from "./exit-note";

/**
 * Which of a hub's servers leads (AFK-1066). A hub runs its server as two
 * replicas, a leader and a standby, and only the leader does anything: it
 * alone is routed to, runs the sessions' links, every clock, the lander and
 * the coordinators. The standby boots as far as the store and waits. One row
 * in the store (`server_leases`, `takeLease`) says who leads, and the
 * standby takes it over when the leader's hold runs out:
 *
 * - **The leader renews** every `RENEW_MS`, for `TTL_MS`, on the database's
 *   clock. A renewal refused means another took over: it exits at once. A
 *   timer of its own exits it `TTL_MS - RENEW_MS` after the last renewal
 *   that succeeded, counted from when that renewal was sent, whether or not
 *   a renewal is still waiting on the store (AFK-4251): one running to its
 *   statement timeout decides nothing. So a stalled leader is gone before
 *   its hold could run out, and comes back as a standby. The store's claims
 *   (`claimDo`) hold through even the moments it takes.
 * - **A renewal goes down a connection of its own** (`aside.ts`, AFK-6139),
 *   never queued behind the pool's statements: a takeover's, the clocks' and
 *   the live sessions' filled the pool past a hold while the thread was
 *   free, and two leaders lost the lease that way in a day. But a leader
 *   whose pool answers nothing serves nobody, so a renewal's hold counts
 *   from when it was sent or from when the pool was last seen answering
 *   (`answeredAt`), whichever is earlier: a busy pool that answers keeps its
 *   leader, and a wedged one still hands over within `TTL_MS - RENEW_MS`.
 * - **A renewal held with the thread is waited for** (AFK-6139). A hold of
 *   the thread that ends past the deadline runs the overdue renewal and the
 *   deadline's timer together, the renewal sent first and the timer run
 *   before its answer is read. So where the renewal in flight went out late,
 *   more than `LATE_MS` past its time, the timer waits for its answer up to
 *   `LATE_GRACE_MS` past the deadline's start, a second short of the
 *   hold, and only then exits. A renewal that went out on time and waits on
 *   the store gets no grace.
 * - **At boot**, before it stands for the lease, a server takes its own
 *   address out of the EndpointSlice where the slice still names it
 *   (`withdrawLeader`, AFK-5772), waiting at most `WITHDRAW_MS`. A leader
 *   that exits on a lost lease, a crash or an OOM kill never reaches the
 *   SIGTERM code below, and the kubelet restarts its container in the same
 *   pod, at the address the slice names. Whatever the slice says, a process
 *   serves none of the door's requests until it leads and its takeover has
 *   finished (`serving()`, `leader-gate.ts`): `proxy.ts` answers the rest 503
 *   at once, which every sender retries, but where a warm standby holds them
 *   (below), and a runner's hello is refused 409
 *   until the session factories the takeover wires are there
 *   (`runner-routes.ts`).
 * - **On SIGTERM** (a rolling update, a drain) the leader hands the lease
 *   to a warm standby (AFK-8527), and the old process never leads beside
 *   the new. A standby that has pre-warmed writes a row naming its pod's
 *   address (`standBy`, renewed at each read of the lease), and the leader
 *   stopping points the door's slice at the newest one in one write
 *   (`pointAt`), so the slice never names nobody: Envoy Gateway answers a
 *   Service with no ready endpoint 503 itself, with nothing to hold or
 *   retry. It goes on leading, renewing and serving while it drains: at
 *   least `DRAIN_MIN_MS`, then until `DRAIN_QUIET_MS` pass with no request
 *   reaching it and nothing in flight but streams and long polls
 *   (`door-traffic.ts`), at most `DRAIN_CAP_MS`, so Envoy's push has landed
 *   and dropped its pooled connections here before this process goes. Then
 *   it hands the lease straight to that standby (`hand`), with a hold of
 *   `HAND_TTL_MS` the standby renews as its own, leaves it a line on the
 *   drain, adds its door and route tallies to the store, and exits.
 *   Meanwhile the standby holds every request the door sends it (`hold`,
 *   `admitted` in `leader-gate.ts`), on every port the slice carries, at
 *   most `HOLD_MS` and `HOLD_MAX` at once, reads the lease every
 *   `HOLD_POLL_MS` while it holds one, and serves them once its takeover
 *   has finished. Only where no warm standby is noted, or the slice can't
 *   be pointed at it, does the leader give the lease up and take its own
 *   address out of the slice instead (`withdraw`, AFK-5335), beside its
 *   stop mark, exiting only once that is done, has failed `WITHDRAW_TRIES`
 *   times or has taken `WITHDRAW_MS`: a slice left naming a pod that has
 *   gone had the door hold each request for its connect timeout (10 s by
 *   Envoy's default) and answer 503. Until the new leader publishes, that
 *   slice names nobody and the door answers 503 at once, as at boot; the
 *   door's own retry (`DOOR_RETRY` in `leader-slice.ts`) covers a slice
 *   that still names this pod.
 *   Before giving it up it writes its stop mark for the hub's server
 *   readings (`stopping`, AFK-3957), waiting at most 3 s while it still
 *   holds the lease, beside the drain, so the handover can come up to 3 s
 *   later but never overlaps. Once it stops renewing, the mark and the
 *   release or hand are bound by the same deadline as a renewal: the
 *   process exits once `TTL_MS - RENEW_MS` has passed since its last
 *   renewal, given up or not (AFK-4251). A lost lease writes none, so its
 *   exit stays immediate.
 *   Every exit but a clean stop's, a lost lease or a stop that ran out its
 *   hold or couldn't give the lease up, first writes its cause and its line
 *   where the next process in the pod reads them (`exiting`,
 *   `exit-note.ts`, AFK-13589): synchronously, to the pod's own note on the
 *   home, so the exit waits on nothing.
 *   Next's own handler would exit first, the moment its server closes, so
 *   the chart sets `NEXT_MANUAL_SIG_HANDLE=1` and this is the only one.
 * - **On taking it**, the leader first takes over what the last one left in
 *   flight (`takeover.ts`, AFK-2013), then puts its own address in the
 *   EndpointSlice the chart's Service reads (`AFK_LEADER_SLICE`), and again
 *   at every renewal, so the door reaches only the leader, whatever the
 *   Deployment's readiness says. Nothing reaches it before its takeover is
 *   done, so nothing it is asked can be taken for its predecessor's work.
 *   Between the takeover and the door, it warms the routes people open
 *   first (`warm-up.ts`, AFK-4636), so the first person it serves meets it
 *   warm. The warm-up stops at `WARM_BY_MS` after the lease was taken, and
 *   the door is pointed here then whether or not it has finished: with the
 *   standby's `STANDBY_MS` before it, the door is pointed somewhere within
 *   `HANDOVER_MS` of the old leader giving the lease up. A standby that
 *   finds the lease held warms the same routes once (`preWarm`), so the
 *   warm-up at its takeover finds them warm already, and holds nobody where
 *   that pre-warm ended (AFK-10628). A leader that can't
 *   point the door at itself for as long as a hold lasts gives up and exits
 *   too.
 * - **Ready, to the kubelet** (AFK-7701), once this process leads, or once
 *   its standby's pre-warm has ended or `READY_BY_MS` has passed and its
 *   warm standby's row is written, or `STANDBY_MS` has passed waiting on it
 *   (AFK-9085) (`ready-mark.ts`). A rolling update stops the next old pod,
 *   often the leader, only once the new one reads Ready, so the new standby
 *   is warm, and noted for the leader to hand to, before the lease can come
 *   to it. Readiness routes nothing: the door
 *   reaches the leader through the slice alone.
 *
 * Everything the old leader held only in memory went with it, as on a
 * restart: runners say hello again and are adopted, browsers reconnect, and
 * the boot marks or resumes what was in flight (ADR 0088).
 *
 * Off unless `AFK_LEADER_LEASE=1`, which the hub chart sets: a Mac's one
 * server boots as it always has.
 */

export const LEASE = "server";
export const TTL_MS = 15_000;
export const RENEW_MS = 5_000;
export const STANDBY_MS = 2_000;
/** How long the door may reach no server in a handover: Q4's 5 s (AFK-4636). */
export const HANDOVER_MS = 5_000;
/** How long after taking the lease the door is pointed here at the latest, warm or not: what the handover leaves once the standby has noticed. */
export const WARM_BY_MS = HANDOVER_MS - STANDBY_MS;
/** How long a standby reads not Ready while its pre-warm runs, at most: the pre-warm's own bound (`PRE_WARM_MS`, AFK-7701). */
export const READY_BY_MS = 60_000;
/** How long a pod's presence row stands, and how often its server renews it (AFK-4064). */
export const PRESENCE_TTL_MS = 30_000;
/** How far past the deadline's start (`lastRenewed`: the last renewal's send, or the pool's last answer where earlier) a leader waits for a renewal that went out late (AFK-6139): a second short of the hold, so the standby never takes the lease while it waits. */
export const LATE_GRACE_MS = TTL_MS - 1_000;
/** How late past `RENEW_MS` a renewal goes out before it reads as the thread held rather than on time. */
export const LATE_MS = 1_000;
export const PRESENCE_MS = 10_000;
/** How long a warm standby's row stands, renewed at each of its reads of the lease (AFK-8527). */
export const STANDING_TTL_MS = 3 * STANDBY_MS;
/** How long a request waits at a warm standby for it to lead and serve, at most: the lease's hold less a renewal (AFK-8527). */
export const HOLD_MS = TTL_MS - RENEW_MS;
/** How many requests a warm standby holds at once; the rest get today's 503 (AFK-8527). */
export const HOLD_MAX = 512;
/** How often a standby holding a request reads the lease, rather than every `STANDBY_MS`. */
export const HOLD_POLL_MS = 250;
/** A stopping leader's drain (AFK-8527): at least this long after the door is pointed at the standby, */
export const DRAIN_MIN_MS = 1_000;
/** until no request has reached it for this long and none it serves is in flight but streams and long polls, */
export const DRAIN_QUIET_MS = 500;
/** and at most this long, whatever still reaches it. */
export const DRAIN_CAP_MS = 3_000;
/** How often the drain reads what reaches this process. */
export const DRAIN_TICK_MS = 50;
/** The hold a handed lease starts with, so a successor that never reads it costs this long, not a whole hold (AFK-8527). */
export const HAND_TTL_MS = 2 * STANDBY_MS;
/** How long a server exiting waits for its door and route tallies to reach the store. */
export const FLUSH_WAIT_MS = 2_000;

export { HOLDER, leaseOn };

export interface LeaderWorld {
  take(holder: string, ttlMs: number): Promise<boolean>;
  release(holder: string): Promise<void>;
  /** Point the door at this process; called on taking the lease and at each renewal. */
  publish(): Promise<void>;
  exit(code: number): void;
  now(): number;
  every(ms: number, fn: () => void): { stop(): void };
  after(ms: number, fn: () => void): void;
  onTerm(fn: () => void): void;
  log(line: string): void;
  /**
   * When the store's pool was last seen answering, on `now()`'s clock: now
   * while nothing waits for a connection (AFK-6139). A renewal's hold counts
   * from no later than this. Absent, a renewal's own send.
   */
  answeredAt?(): Promise<number>;
  /** A lease read or renewal that failed, for the hub's server readings (AFK-3957). */
  leaseFailed?(message: string): void;
  /**
   * Just before an exit other than a clean stop's: its cause and the line it logged, for the next process in the pod
   * (AFK-13589). Synchronous, never the store, so the exit keeps its bound; one that throws is logged and the exit goes on.
   */
  exiting?(cause: ExitCause, reason: string): void;
  /** On SIGTERM only, before the lease is given up: the stop mark (AFK-3957), and the running tool calls handed over (AFK-11490). Losing the lease exits at once, with neither. */
  stopping?(code: number): Promise<void>;
  /** On SIGTERM, as a leader: take this pod's address out of the door's slice (AFK-5335). True where it did. */
  withdraw?(): Promise<boolean>;
  /**
   * Warm the routes people open first, before the door is pointed here, stopping by `until` on `now()`'s clock (AFK-4636),
   * holding people's requests meanwhile only where `holds`: false once this process's pre-warm has ended (AFK-10628).
   */
  warm?(until: number, holds: boolean): Promise<void>;
  /** A standby's warm-up of the same routes, once, while another leads (AFK-4636): nothing waits on it but readiness. */
  preWarm?(): Promise<void> | void;
  /** Called once, as this process should read Ready to the kubelet: it leads, or its pre-warm ended or passed `READY_BY_MS` (AFK-7701). */
  ready?(): void;
  /** Called once, as this process takes the lease, before the takeover: the stall profile's start (AFK-6139). */
  led?(): void;
  /** A warm standby's row, saying where the door reaches it, renewed at each of its reads of the lease (AFK-8527). */
  standBy?(): Promise<void>;
  /** That row taken out: as this process leads, and at its own SIGTERM. */
  sitDown?(): Promise<void>;
  /** On SIGTERM, as a leader: the warm standby to hand the lease to, other than this process, or null (AFK-8527). */
  successor?(): Promise<{ holder: string; ip: string } | null>;
  /** Point the door's slice at that standby's address and pod, in one write, so it never names nobody. */
  pointAt?(ip: string, pod: string): Promise<void>;
  /** Hand the lease to `to` rather than give it up, with `line` for it to log: true where it went. */
  hand?(holder: string, to: string, line: string): Promise<boolean>;
  /** The line a leader that handed this process the lease left it, read once as this process leads. */
  handedLine?(): Promise<string | null>;
  /** What the door sends this process: when a request last reached it, and how many it serves now, streams and long polls apart (`door-traffic.ts`). */
  traffic?(): { lastArrivalAt: number; inFlight: number };
  /** This process's door and route tallies, into the store, as it exits rather than at the next minute (AFK-8527). */
  flush?(): Promise<void>;
}

export type { Leadership } from "./leader-gate";

/** What a server does once it leads: take over what was in flight, before the door is pointed here, then the rest of its boot. */
export interface Lead {
  takeOver(): Promise<void>;
  lead(): Promise<void>;
}

/**
 * Stand by until the lease is this process's, then take over and `lead()`
 * once, and keep it until the process ends. Returns at once; both run when
 * the lease is taken, and the door is pointed here between them.
 */
export function standForLeader(world: LeaderWorld, { takeOver, lead }: Lead, holder = HOLDER): Leadership {
  let leadingSince: number | null = null;
  let lastRenewed = 0;
  // The last renewal answered held only from the pool's last answer, before its send (AFK-6139).
  let poolHeld = false;
  let lastPublished = 0;
  let renewing: { stop(): void } | null = null;
  let leaving = false;
  // A stopping leader draining before it hands the lease on (AFK-8527): it still leads, renews and serves.
  let draining = false;
  // A warm standby whose row says where the door reaches it, and whether this process was one when it took the lease.
  let standing = false;
  let wasStanding = false;
  let lastStood = -Infinity;
  // Requests held for this process to serve (AFK-8527), and what the hold has met since it began.
  const waiters = new Set<{ at: number; resolve: (serves: boolean) => void }>();
  const heldSeen = { count: 0, longestMs: 0, turnedAway: 0 };
  // The door waits for the takeover: a renewal while it runs keeps the lease but doesn't publish.
  let takenOver = false;
  // Requests wait for it too, whatever the slice says (AFK-5772): set as the takeover ends, before the warm-up.
  let serving = false;

  let preWarmed = false;
  // Whether that pre-warm ended rather than failed: a leader warmed by it holds nobody behind its own warm-up (AFK-10628).
  let preWarmEnded = false;
  let isReady = false;
  const beReady = (line: string) => {
    if (isReady) return;
    isReady = true;
    world.log(line);
    world.ready?.();
  };

  let exited = false;
  const exit = (code: number, why?: { cause: ExitCause; reason: string }) => {
    if (exited) return;
    exited = true;
    if (why && world.exiting) {
      try {
        world.exiting(why.cause, why.reason);
      } catch (e) {
        world.log(`why this server exits could not be noted for the next process in its pod: ${(e as Error).message}`);
      }
    }
    world.exit(code);
  };

  const endHolds = (serves: boolean) => {
    const at = world.now();
    for (const w of waiters) {
      heldSeen.longestMs = Math.max(heldSeen.longestMs, at - w.at);
      if (!serves) heldSeen.turnedAway++;
      w.resolve(serves);
    }
    waiters.clear();
  };

  const lose = (cause: ExitCause, why: string) => {
    if (leaving && !draining) return;
    leaving = true;
    draining = false;
    endHolds(false);
    renewing?.stop();
    world.log(`${why}, so this server stops and comes back as a standby`);
    exit(1, { cause, reason: why });
  };

  // The hold began no earlier than the renewal was sent, so this process
  // leads only until `TTL_MS - RENEW_MS` past that, whatever a renewal still
  // waiting on the store would say (AFK-4251). The timer acts on the deadline
  // it was armed for, never on the clock, which Node may read a millisecond
  // or two short when it fires: only a later renewal stops it.
  const deadline = () => lastRenewed + TTL_MS - RENEW_MS;
  // A renewal that went out late, its timer held with the thread, and isn't
  // answered yet (AFK-6139): the send it was armed at, or null.
  let lateInFlight: number | null = null;
  let lastTick = 0;
  const watch = () => {
    const at = deadline();
    const check = () => {
      if (deadline() > at) return;
      // A hold of the thread that ends past the deadline runs the overdue
      // renewal and this timer in one timers phase, the renewal sent first
      // and this run before its answer is read. Its answer is waited for,
      // short of the hold, so the standby still can't take the lease first.
      const bound = lastRenewed + LATE_GRACE_MS;
      if (lateInFlight !== null && world.now() < bound) return void world.after(bound - world.now(), check);
      const s = Math.round((world.now() - lastRenewed) / 1000);
      lose("unrenewed", poolHeld ? `the store's pool has answered nothing for ${s} s, though the lease's own connection renewed it` : `the lease has not been renewed for ${s} s`);
    };
    world.after(Math.max(0, at - world.now()), check);
  };
  // Where a renewal sent at `sent` holds from: its send, or the pool's last answer where that is earlier (AFK-6139).
  const heldFrom = async (sent: number): Promise<number> => {
    const answered = world.answeredAt ? await world.answeredAt().catch(() => sent) : sent;
    return Math.min(sent, answered);
  };

  // A leader the door can't reach serves nobody: one that can't point the
  // door at itself for as long as a hold lasts lets a standby try.
  const publish = async () => {
    try {
      await world.publish();
      lastPublished = world.now();
    } catch (e) {
      world.log(`pointing the door here failed: ${(e as Error).message}`);
      if (world.now() - lastPublished >= TTL_MS) lose("unpointed", `the door could not be pointed here for ${Math.round((world.now() - lastPublished) / 1000)} s`);
    }
  };

  const renew = async () => {
    if (leaving && !draining) return;
    const sent = world.now();
    if (lastTick > 0 && sent - lastTick > RENEW_MS + LATE_MS) lateInFlight = sent;
    lastTick = sent;
    try {
      if (!(await world.take(holder, TTL_MS))) return lose("refused", "another server holds the lease now");
      if (leaving && !draining) return;
      const from = await heldFrom(sent);
      if (leaving && !draining) return;
      lastRenewed = Math.max(lastRenewed, from);
      poolHeld = from < sent;
      watch();
      // A draining leader has pointed the door at its successor: it never points it back.
      if (takenOver && !leaving) await publish();
    } catch (e) {
      world.leaseFailed?.(`the lease could not be renewed: ${(e as Error).message}`);
      // The store didn't answer. Keep leading while the hold may still be
      // ours; past it, a standby may have taken over.
      if (world.now() >= deadline()) lose("renewal-failed", `the lease could not be renewed for ${Math.round((world.now() - lastRenewed) / 1000)} s (${(e as Error).message})`);
    } finally {
      if (lateInFlight === sent) lateInFlight = null;
    }
  };

  // The warm-up before the door (AFK-4636), held to its bound by this
  // world's own timer: at `until` the door is pointed here, warm or not.
  const warmUp = async (until: number): Promise<void> => {
    const warm = world.warm;
    const left = until - world.now();
    if (!warm || left <= 0) return;
    let ended = false;
    await new Promise<void>((resolve) => {
      world.after(left, () => {
        if (ended) return;
        ended = true;
        world.log(`the warm-up passed its ${Math.round(WARM_BY_MS / 1000)} s bound, so the door is pointed here unwarmed`);
        resolve();
      });
      void warm(until, !preWarmEnded).then(
        () => {
          ended = true;
          resolve();
        },
        (e: unknown) => {
          ended = true;
          world.log(`the warm-up failed, so the door is pointed here unwarmed: ${(e as Error).message}`);
          resolve();
        },
      );
    });
  };

  // One read of the lease waits at a time, at the soonest moment asked for:
  // every `STANDBY_MS`, or every `HOLD_POLL_MS` while a request is held here.
  let pollAt = Infinity;
  let taking = false;
  const poll = (ms: number) => {
    const at = world.now() + ms;
    if (at >= pollAt) return;
    pollAt = at;
    world.after(ms, () => {
      if (pollAt !== at) return;
      pollAt = Infinity;
      void tryTake();
    });
  };

  // A warm standby says where the door reaches it (AFK-8527), at most once a
  // `STANDBY_MS`, so a stopping leader can hand it the lease. It holds
  // requests only once that row is written.
  let stood: Promise<void> = Promise.resolve();
  const stand = (beforeReady = false) => {
    const standBy = world.standBy;
    if (!standBy || (!isReady && !beforeReady) || leaving || world.now() - lastStood < STANDBY_MS) return;
    lastStood = world.now();
    stood = standBy().then(
      () => {
        if (!leaving && leadingSince === null) standing = true;
      },
      (e: unknown) => world.log(`this standby's row could not be written: ${(e as Error).message}`),
    );
  };
  // A standby reads ready only once its row is written, or `STANDBY_MS` has
  // passed waiting on it (AFK-9085): a rolling update stops the old leader as
  // soon as the probe sees ready, and a leader with no row to read hands
  // nothing on.
  let readying = false;
  const standThenReady = (line: string) => {
    if (isReady || readying) return;
    readying = true;
    stand(true);
    let done = false;
    const go = () => {
      if (done) return;
      done = true;
      beReady(line);
    };
    world.after(STANDBY_MS, go);
    void stood.then(go);
  };
  const sitDown = () => {
    standing = false;
    const off = world.sitDown;
    if (off) void stood.then(() => off()).catch((e: unknown) => world.log(`this server's standby row could not be taken out: ${(e as Error).message}`));
  };

  // A request the door sent, held until this process serves (AFK-8527):
  // only at a warm standby that has written its row, or a leader that was one
  // when it took the lease, and never more than `HOLD_MAX` at once.
  const hold = (): Promise<boolean> | null => {
    if (serving && (!leaving || draining)) return Promise.resolve(true);
    const holds = !leaving && (leadingSince === null ? standing : wasStanding);
    if (!holds) return null;
    if (waiters.size >= HOLD_MAX) {
      heldSeen.turnedAway++;
      return null;
    }
    heldSeen.count++;
    return new Promise<boolean>((resolve) => {
      const w = { at: world.now(), resolve };
      waiters.add(w);
      world.after(HOLD_MS, () => {
        if (!waiters.delete(w)) return;
        heldSeen.turnedAway++;
        heldSeen.longestMs = Math.max(heldSeen.longestMs, HOLD_MS);
        resolve(false);
      });
      if (leadingSince === null) poll(HOLD_POLL_MS);
    });
  };

  const tryTake = async (): Promise<void> => {
    if (leaving || taking || leadingSince !== null) return;
    taking = true;
    let taken = false;
    const sent = world.now();
    try {
      taken = await world.take(holder, TTL_MS);
    } catch (e) {
      world.log(`the lease could not be read: ${(e as Error).message}`);
      world.leaseFailed?.(`the lease could not be read: ${(e as Error).message}`);
    } finally {
      taking = false;
    }
    if (leaving) return;
    if (!taken) {
      // Another leads: warm what a takeover would, once, so this process's
      // own warm-up at the door is short when its turn comes (AFK-4636).
      // Not Ready until it has, at most `READY_BY_MS`, so a rolling update
      // stops the old leader only once this standby is warm (AFK-7701).
      if (!preWarmed) {
        preWarmed = true;
        const bound = Math.round(READY_BY_MS / 1000);
        world.after(READY_BY_MS, () => standThenReady(`the pre-warm passed its ${bound} s bound, so this standby reads ready unwarmed`));
        void Promise.resolve()
          .then(() => world.preWarm?.())
          .then(
            () => {
              preWarmEnded = true;
              standThenReady("the pre-warm has ended, so this standby reads ready");
            },
            (e: unknown) => standThenReady(`the pre-warm failed, so this standby reads ready unwarmed: ${(e as Error).message}`),
          );
      }
      stand();
      poll(waiters.size > 0 ? HOLD_POLL_MS : STANDBY_MS);
      return;
    }
    wasStanding = standing;
    sitDown();
    const from = await heldFrom(sent);
    const took = world.now();
    leadingSince = lastPublished = took;
    lastRenewed = from;
    lastTick = took;
    poolHeld = from < sent;
    watch();
    renewing = world.every(RENEW_MS, () => void renew());
    world.log(`${holder} leads`);
    world.led?.();
    beReady("leading, so this server reads ready");
    // What the leader that handed it over saw of its drain (AFK-8527), in this log, since its own pod is gone.
    if (wasStanding && world.handedLine)
      void world.handedLine().then(
        (line) => line && world.log(`the last leader handed this server the lease: ${line}`),
        (e: unknown) => world.log(`the last leader's handover line could not be read: ${(e as Error).message}`),
      );
    await takeOver().catch((e: unknown) => world.log(`taking over what was in flight failed: ${(e as Error).message}`));
    if (leaving) return;
    serving = true;
    if (wasStanding) {
      const at = world.now();
      const longest = Math.max(heldSeen.longestMs, ...[...waiters].map((w) => at - w.at));
      world.log(
        `serving, having held ${heldSeen.count} request${heldSeen.count === 1 ? "" : "s"} for the handover, the longest for ${longest} ms` +
          (heldSeen.turnedAway ? `, and turned ${heldSeen.turnedAway} away` : ""),
      );
    }
    endHolds(true);
    await warmUp(took + WARM_BY_MS);
    if (leaving) return;
    takenOver = true;
    lastPublished = world.now();
    await publish();
    await lead().catch((e: unknown) => world.log(`booting failed: ${(e as Error).message}`));
  };

  // A slice written in between refuses the replace on its version, so try
  // again; and wait at most `WITHDRAW_MS` in all, so the release still exits.
  const withdrawOnTerm = (): Promise<void> => {
    const withdraw = world.withdraw;
    if (!withdraw) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const end = (line?: string) => {
        if (done) return;
        done = true;
        if (line) world.log(line);
        resolve();
      };
      world.after(WITHDRAW_MS, () => end(`the door's slice wasn't written within ${WITHDRAW_MS / 1000} s, so this server stops without withdrawing from it`));
      void (async () => {
        for (let i = 1; i <= WITHDRAW_TRIES; i++) {
          try {
            await withdraw();
            return end();
          } catch (e) {
            if (i === WITHDRAW_TRIES) end(`this server's address could not be taken out of the door's slice as it stops: ${(e as Error).message}`);
          }
        }
      })();
    });
  };

  // The door and route tallies into the store before the process goes
  // (AFK-8527), waiting at most `FLUSH_WAIT_MS`: no leader's work, so
  // nothing waits on it but the exit.
  const flushThenExit = (code: number) => {
    const flush = world.flush;
    if (!flush) return exit(code);
    let gone = false;
    const go = () => {
      if (gone) return;
      gone = true;
      exit(code);
    };
    world.after(FLUSH_WAIT_MS, () => {
      if (!gone) world.log(`the door and route tallies weren't written within ${FLUSH_WAIT_MS / 1000} s, so this server exits without them`);
      go();
    });
    void flush().then(go, (e: unknown) => {
      world.log(`the door and route tallies could not be written as this server exits: ${(e as Error).message}`);
      go();
    });
  };

  // Neither the mark nor the release may keep this process past its hold
  // (AFK-4251): at the deadline it goes, given up or not.
  const exitByDeadline = () =>
    world.after(Math.max(0, deadline() - world.now()), () => {
      if (exited) return;
      const why = "the lease was not given up within its hold, so the standby waits out the rest of it";
      world.log(why);
      exit(143, { cause: "stop-deadline", reason: why });
    });

  // A release the store refused: the standby waits out the hold, and the exit says why (AFK-13589).
  const releaseFailed = (e: unknown) => {
    const why = `giving the lease up failed, so the standby waits out its hold: ${(e as Error).message}`;
    world.log(why);
    exit(143, { cause: "release-failed", reason: why });
  };

  // Today's way down, where there is no warm standby to hand to or the door
  // can't be pointed at one: the door's slice stops naming this pod, so
  // nothing is sent to an address that is about to go (AFK-5335), and the
  // lease is given up for whichever standby reads it first.
  const giveUp = (marked: Promise<void>) => {
    renewing?.stop();
    draining = false;
    const withdrawn = withdrawOnTerm();
    exitByDeadline();
    void marked.finally(() => {
      if (exited) return;
      world.log(`stopping, so the lease is given up for the standby`);
      void world.release(holder).then(
        () => void withdrawn.finally(() => flushThenExit(0)),
        releaseFailed,
      );
    });
  };

  // How long the door keeps sending here once it is pointed at the
  // successor: at least `DRAIN_MIN_MS`, then until `DRAIN_QUIET_MS` pass with
  // no arrival and nothing in flight but streams and long polls, at most
  // `DRAIN_CAP_MS`. Envoy drops this pod's pooled connections once its push
  // lands, so what follows closes none a request is going down.
  const drain = (from: number) =>
    new Promise<{ ended: "quiet" | "cap"; lastMs: number | null; inFlight: number }>((resolve) => {
      const check = () => {
        if (exited) return;
        const t = world.traffic?.() ?? { lastArrivalAt: 0, inFlight: 0 };
        const now = world.now();
        const lastMs = t.lastArrivalAt > from ? t.lastArrivalAt - from : null;
        if (now - from >= DRAIN_MIN_MS && now - Math.max(from, t.lastArrivalAt) >= DRAIN_QUIET_MS && t.inFlight === 0)
          return resolve({ ended: "quiet", lastMs, inFlight: 0 });
        if (now - from >= DRAIN_CAP_MS) return resolve({ ended: "cap", lastMs, inFlight: t.inFlight });
        world.after(DRAIN_TICK_MS, check);
      };
      check();
    });

  // The way down with a warm standby (AFK-8527): the door is pointed at it
  // in one write, so the slice never names nobody; this process goes on
  // leading, renewing and serving while the door still sends here; then the
  // lease goes straight to the standby, which held what reached it meanwhile.
  const handOver = async (marked: Promise<void>) => {
    let next: { holder: string; ip: string } | null = null;
    try {
      next = (await world.successor?.()) ?? null;
      // The holder starts with its pod's name (`leader-holder.ts`), which the slice names beside the address for `lead-last.sh`.
      if (next) await world.pointAt!(next.ip, next.holder.split("/")[0]);
    } catch (e) {
      world.log(`the door could not be pointed at a warm standby, so this server withdraws from it instead: ${(e as Error).message}`);
      next = null;
    }
    if (exited) return;
    if (!next) return giveUp(marked);
    const from = world.now();
    world.log(`stopping, so the door now reaches the standby ${next.holder} at ${next.ip}, and this server drains before it hands the lease over`);
    const drained = await drain(from);
    await marked;
    if (exited) return;
    renewing?.stop();
    draining = false;
    exitByDeadline();
    const line =
      `the door was pointed here ${world.now() - from} ms before the hand, ` +
      (drained.lastMs === null ? "and no request reached the last leader after that" : `and the last request reached the last leader ${drained.lastMs} ms after that`) +
      (drained.ended === "quiet" ? ", so its drain ended quiet" : `, so its drain ended at its ${DRAIN_CAP_MS / 1000} s cap with ${drained.inFlight} in flight`);
    const handed = await world.hand!(holder, next.holder, line).catch((e: unknown) => {
      world.log(`handing the lease over failed: ${(e as Error).message}`);
      return false;
    });
    if (exited) return;
    if (handed) {
      world.log(`the lease is handed to ${next.holder}: ${line}`);
      return flushThenExit(0);
    }
    world.log(`the lease wasn't handed over, so it is given up for the standby`);
    void world.release(holder).then(
      () => flushThenExit(0),
      releaseFailed,
    );
  };

  // A stop asked for is a clean exit (0), so a rolling update reads each old
  // pod Completed rather than Error; only a lease it couldn't give up says so.
  world.onTerm(() => {
    if (leaving) return;
    leaving = true;
    // The stop mark first, while this process still holds the lease, so it
    // never runs beside the leader that takes it over (AFK-3957).
    const marked = (world.stopping?.(0) ?? Promise.resolve()).catch(() => {});
    if (leadingSince === null) {
      renewing?.stop();
      endHolds(false);
      sitDown();
      return void marked.finally(() => flushThenExit(0));
    }
    if (world.successor && world.pointAt && world.hand && takenOver) {
      draining = true;
      return void handOver(marked);
    }
    giveUp(marked);
  });

  world.log(`${holder} stands by for the lease`);
  void tryTake();
  return {
    leading: () => leadingSince !== null && (!leaving || draining),
    serving: () => serving && (!leaving || draining),
    since: () => leadingSince,
    hold,
  };
}

export { leadership };

/**
 * The real world: the store's lease, the cluster's EndpointSlice, the process's timers and signals.
 * `readings` notes a lease that failed and a stop on the server's readings, handed in by
 * `instrumentation.ts`, since `server-readings.ts` reaches this module back (AFK-6048).
 * Its `readReleasesAhead`, the warm-ups' read ahead, is handed in from there too, so
 * this module, which many reach, doesn't reach the Releases reads (AFK-13655).
 */
export async function standForLeaderHere(lead: Lead, readings: Required<Pick<LeaderWorld, "leaseFailed" | "stopping">> & { readReleasesAhead: () => void }): Promise<Leadership> {
  const standing = leadership();
  if (standing) return standing;
  const { takeLease, releaseLease, notePod, poolAnsweredAt, standBy, sitDown, warmStandby, handLease, handoverLine } = await import("./store/bound/leases");
  // Leader or standby, this pod says it is up, so the leader can read its
  // log by name (read_hub_log, AFK-4064) with no right to list pods.
  const pod = process.env.POD_NAME;
  if (pod) {
    const note = () =>
      void notePod(pod, HOLDER, PRESENCE_TTL_MS).catch((e: unknown) => log.warn("leader", `this pod's presence could not be noted: ${(e as Error).message}`));
    note();
    setInterval(note, PRESENCE_MS).unref();
  }
  const { publishLeader, pointDoorAt, withdrawLeader } = await import("./leader-slice");
  const { doorTraffic } = await import("./door-traffic");
  const ip = process.env.POD_IP;
  // Loaded now, so an exit can end its window at once (AFK-6139).
  const { startServerProfile, endServerProfile } = await import("./stall-profile");
  const { thisPod, writeExitNote } = await import("./exit-note");
  const { preWarm, warmBeforeServing } = await import("./warm-up");
  const { clearReady, markReady } = await import("./ready-mark");
  // Not Ready until this process has stood and warmed (AFK-7701).
  try {
    clearReady();
  } catch (e) {
    log.warn("leader", `the readiness mark could not be cleared: ${(e as Error).message}`);
  }
  // A container restarted in its pod keeps the address the slice may still
  // name (AFK-5772): take it out before standing, so the door stops sending
  // here. Bounded, since the gate turns everything away meanwhile anyway.
  await withdrawWithin(() => withdrawLeader(), WITHDRAW_MS, (line) => log.info("leader", line));
  const here = standForLeader(
    {
      take: (holder, ttlMs) => takeLease(LEASE, holder, ttlMs),
      answeredAt: () => poolAnsweredAt(),
      release: (holder) => releaseLease(LEASE, holder),
      publish: publishLeader,
      withdraw: () => withdrawLeader(undefined, true),
      // The handover to a warm standby (AFK-8527), where this pod has an address the door can be pointed at.
      ...(ip && process.env.AFK_LEADER_SLICE
        ? {
            standBy: () => standBy(HOLDER, ip, STANDING_TTL_MS),
            sitDown: () => sitDown(HOLDER),
            successor: () => warmStandby(HOLDER),
            pointAt: async (to: string, pod: string) => void (await pointDoorAt(to, pod)),
            hand: (from: string, to: string, line: string) => handLease(LEASE, from, to, HAND_TTL_MS, line),
            handedLine: () => handoverLine(HOLDER),
          }
        : {}),
      traffic: () => doorTraffic(),
      flush: async () => {
        const { doorLogClock } = await import("./door-log");
        const { routeTimingsClock } = await import("./route-timings");
        await Promise.all([doorLogClock.tick(new Date()), routeTimingsClock.tick(new Date())]);
      },
      // A lease lost inside the profile's window writes its line before the process goes (AFK-6139).
      exit: (code) => {
        endServerProfile(`it exits (${code})`);
        process.exit(code);
      },
      // Why it exits, for the next process in this pod, before the profile's line and the exit (AFK-13589).
      exiting: (cause, reason) => writeExitNote(thisPod(), { holder: HOLDER, cause, reason, at: new Date().toISOString() }),
      led: () => startServerProfile(`${HOLDER} leads`),
      now: () => Date.now(),
      every: everyOutside,
      after: (ms, fn) => void afterOutside(ms, fn),
      onTerm: (fn) => void process.on("SIGTERM", fn),
      log: (line) => log.info("leader", line),
      leaseFailed: readings.leaseFailed,
      stopping: readings.stopping,
      warm: (until, holds) => warmBeforeServing(until, holds, readings.readReleasesAhead),
      preWarm: () => preWarm(readings.readReleasesAhead),
      ready: () => {
        try {
          markReady();
        } catch (e) {
          log.warn("leader", `the readiness mark could not be written: ${(e as Error).message}`);
        }
      },
    },
    lead,
  );
  setLeadership(here);
  return here;
}

/**
 * The server's timers, started outside the request being served (AFK-8527):
 * a held request schedules the standby's lease reads from inside its own
 * note, and the read that takes the lease, the takeover and every clock the
 * leader then starts would otherwise be charged to that request for the
 * life of the process.
 */
export function afterOutside(ms: number, fn: () => void): ReturnType<typeof setTimeout> {
  return outsideRequest(() => setTimeout(fn, ms));
}

export function everyOutside(ms: number, fn: () => void): { stop: () => void } {
  const t = outsideRequest(() => setInterval(fn, ms));
  return { stop: () => clearInterval(t) };
}

/** How many times a stopping leader tries to take its address out of the slice: a write in between refuses one on its version. */
export const WITHDRAW_TRIES = 3;

/** How long a booting server waits to take its address out of the slice before it stands anyway. */
export const WITHDRAW_MS = 2_000;

/** `withdraw`, given at most `ms`: a slice it couldn't write is logged, never thrown, and the gate still holds. */
export async function withdrawWithin(withdraw: () => Promise<boolean>, ms: number, say: (line: string) => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), ms)));
  try {
    const r = await Promise.race([withdraw(), late]);
    if (r === "late") say(`the door's slice wasn't read within ${ms / 1000} s, so this server stands by without withdrawing from it`);
  } catch (e) {
    say(`this server's address could not be taken out of the door's slice: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}
