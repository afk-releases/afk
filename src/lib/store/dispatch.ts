import { AsyncResource } from "node:async_hooks";
import { inAside } from "./aside";
import type { Source, SourceCount } from "../domain/store-driver";
export type { Source, SourceCount } from "../domain/store-driver";

/**
 * Which of the pool's connections a statement goes down (AFK-3081).
 *
 * postgres.js, given a statement while every connection is busy, sends it
 * down the next busy one in turn, pipelined behind whatever runs there. So a
 * statement of seconds, a clock's or another person's, held every request
 * whose statement happened to land behind it, and pages that never read
 * what it read froze with it. Its `max_pipeline` can't stop that: at 1 it
 * still pipelines one deep, and a BEGIN pipelined behind a statement never
 * reserves its connection; at 0 no BEGIN ever does.
 *
 * So the store opens its connections as one-connection postgres.js
 * instances and hands each statement out itself, in this order:
 * 1. **An idle connection,** the one idle longest, as postgres.js's own
 *    open queue picks, so every connection's prepared statements stay warm.
 * 2. **Behind a connection running only its own request's statements**
 *    (`group`, the request's note): a request's burst keeps the
 *    pipelining that hides the round trip to Postgres, and what it waits
 *    behind it was waiting for anyway. A slots-only gate, which ended
 *    pipelining, read bursts 2 to 7 times slower (AFK-2213).
 * 3. **A FIFO queue,** for the first connection that comes free or that
 *    rule 2 then allows.
 *
 * A statement outside any request (a clock, a sweep) has no group, so
 * nothing pipelines behind it and it pipelines behind nothing. A
 * transaction (`hold`) takes an idle connection for its whole life. While
 * anything is queued, a new statement queues behind it, so a request
 * pipelining its own statements can't keep a queued one from the next idle
 * connection.
 *
 * A statement made inside `aside` (`aside.ts`, AFK-6139), the hub's lease
 * and a pod's presence, takes none of these: it goes at once down
 * {@link ASIDE}, the driver's connection of its own, whatever the pool holds.
 *
 * **A person's statements go first** (AFK-6139). Each statement has a
 * {@link Source}, read from its group: a person's request, the line's (a
 * runner's or an agent's call, the MCP, git, a script), or the server's own
 * work outside any request (a clock, a sweep, a takeover, a kept read
 * refreshed off a look). On a hub, a takeover's and the live sessions'
 * statements filled every connection and queued for tens of seconds, and
 * people's looks waited behind them. So:
 * - a person's statement queues behind people's only, and the first
 *   connection that frees goes to the oldest of them;
 * - `reserve` connections are kept for people: the rest's statements take
 *   an idle one only while more than that many are idle;
 * - nothing starves: while both wait, every {@link SHARE}th connection
 *   freed goes to the oldest of the rest, the reserve's included.
 * Each source's statements, those that waited for a connection and how long
 * they waited are counted (`bySource`), and so is how long each source held
 * connections: from a connection leaving idle to its being idle again,
 * booked to the source of the statement that took it, since only a
 * request's or a session's own statements pipeline behind it. The hub's
 * server readings keep them by the hour (AFK-4277). A statement that queues
 * is told so (`queued`) and told again once it has a connection, which is
 * how route timings book its wait (`in-flight.ts`).
 *
 * **One session's calls share {@link perSession} connections** (AFK-5991).
 * A Do's script once sent a thousand harness calls a minute from three
 * processes, each call a request of its own, and every one took an idle
 * connection the other sessions and the cells' agents needed. So a line
 * statement whose session's other requests already hold that many plain
 * connections goes behind the one of them with the fewest in flight, as
 * rule 2 pipelines a request behind itself: it waits for its own session's
 * earlier calls, and never joins the queue, which would hold everyone
 * else's behind it. A request alone never meets the bound, since its own
 * statements don't count against it. A transaction is never bounded (its
 * process's turn is taken before it asks for a connection, so holding it
 * would hold every transaction behind it), and nor is a read other requests
 * may join, which the store hands over with no session.
 */
export interface Dispatch {
  /** Run one statement of `group` on the connection the rules choose, by its index. */
  run<T>(group: object | undefined, send: (lane: number) => Promise<T>): Promise<T>;
  /** Run `fn`, a transaction of `group`, on an idle connection held for it alone until it settles. */
  hold<T>(fn: (lane: number) => Promise<T>, group?: object): Promise<T>;
  /** Each source's statements since the dispatcher began: sent, those that waited for a connection, their wait in ms, and the connection-ms it held. */
  bySource?(): Record<Source, SourceCount>;
  /** Statements waiting for a connection now. */
  readonly queued: number;
  /**
   * When the pool was last seen answering (AFK-6139): now while no statement
   * waits for a connection, else the later of the last statement answered,
   * an error included, and when the queue last began. A hub leader holds its
   * lease, renewed down {@link ASIDE}, only that long past it, so a wedged
   * pool still hands over while a busy one that answers keeps its leader.
   */
  answeredAt(): number;
}

/** The lane `run` hands a statement made inside `aside`: the driver's connection of its own, past the pool's. */
export const ASIDE = -1;

/** How deep a request may pipeline its own statements down one connection: postgres.js's own `max_pipeline`. */
export const PIPELINE = 100;

/** While people's and the rest's statements both wait, one connection freed in this many goes to the rest's oldest. */
export const SHARE = 4;

export interface DispatchOptions {
  now?: () => number;
  /** A statement's source, from its group (the request it serves); `server` where there is none. */
  sourceOf?: (group: object | undefined) => Source;
  /**
   * The session whose call a line statement serves, read as it is sent:
   * none for a statement of a read other requests may join.
   */
  sessionOf?: (group: object | undefined) => string | undefined;
  /** Connections kept for people's statements. */
  reserve?: number;
  /**
   * Called as a statement queues for a connection, in its sender's context;
   * what it returns is called once the statement has one (AFK-4277).
   */
  queued?: () => () => void;
  /** Called as a statement goes down a connection behind its own request's or session's, in its sender's context (AFK-11001). */
  pipelined?: () => void;
}

/**
 * The plain connections one session's other calls may hold before a call of
 * its own goes behind them (AFK-5991): a quarter of what the pool shares
 * past the reserve, at least one, so a session bursting leaves the rest to
 * the line's other callers, other sessions and the cells' agents, as
 * AFK-7831's reserve is a fifth of a pod's limit. 2 of the board's 10, 1 of
 * a tier's 3.
 */
export function perSession(size: number, reserve: number): number {
  return Math.max(1, Math.floor((size - reserve) / 4));
}

interface Lane {
  /** Statements sent down it and not yet answered. */
  flying: number;
  /** The group every one of them belongs to; null where they have none, or it is idle. */
  group: object | null;
  /** Held by a transaction. */
  held: boolean;
  /** When it last came free, as a count of frees: the idle one freed first is used first. */
  freed: number;
  /** The session whose call it serves, where its first statement named one; null where idle or held. */
  session: string | null;
  /** The source of the statement that took it from idle; null while idle. */
  source: Source | null;
  /** When it left idle. */
  busySince: number;
}

interface Waiting {
  group: object | undefined;
  hold: boolean;
  person: boolean;
  source: Source;
  session: string | undefined;
  since: number;
  /** Told once it has a connection: what `queued` returned. */
  handed: (() => void) | undefined;
  start: (lane: number) => void;
}

export function dispatcher(size: number, options: DispatchOptions | (() => number) = {}): Dispatch {
  const o = typeof options === "function" ? { now: options } : options;
  const now = o.now ?? Date.now;
  const sourceOf = o.sourceOf ?? (() => "server" as const);
  const sessionOf = o.sessionOf ?? (() => undefined);
  const lanes: Lane[] = Array.from({ length: Math.max(1, size) }, () => ({
    flying: 0,
    group: null,
    held: false,
    freed: 0,
    session: null,
    source: null,
    busySince: 0,
  }));
  const reserve = Math.max(0, Math.min(lanes.length - 1, o.reserve ?? 0));
  const bound = perSession(lanes.length, reserve);
  const queue: Waiting[] = [];
  const counts: Record<Source, SourceCount> = {
    person: { sent: 0, waited: 0, waitMs: 0, heldMs: 0 },
    line: { sent: 0, waited: 0, waitMs: 0, heldMs: 0 },
    server: { sent: 0, waited: 0, waitMs: 0, heldMs: 0 },
  };
  let frees = 0;
  let answered = 0;
  let queuedSince = 0;
  /** People's statements started from the queue since the rest's oldest last was, while it waited. */
  let ahead = 0;

  /**
   * Where a statement of `session` goes once the session's other requests
   * hold {@link bound} plain connections: behind the one of them with the
   * fewest in flight. -1 below the bound, or where none can take it.
   */
  function behindSession(group: object | undefined, session: string | undefined): number {
    if (!session) return -1;
    let others = 0;
    let best = -1;
    for (let i = 0; i < lanes.length; i++) {
      const l = lanes[i];
      if (l.held || l.session !== session) continue;
      if (l.group !== group) others++;
      if (l.flying < PIPELINE && (best < 0 || l.flying < lanes[best].flying)) best = i;
    }
    return others >= bound ? best : -1;
  }

  function place(group: object | undefined, hold: boolean, person: boolean, session?: string): number {
    const behind = hold ? -1 : behindSession(group, session);
    if (behind >= 0) return behind;
    let idle = -1;
    let idles = 0;
    for (let i = 0; i < lanes.length; i++) {
      const l = lanes[i];
      if (l.flying !== 0 || l.held) continue;
      idles++;
      if (idle < 0 || l.freed < lanes[idle].freed) idle = i;
    }
    if (idle >= 0 && !person && idles <= reserve) idle = -1;
    if (idle >= 0 || hold || !group) return idle;
    let best = -1;
    for (let i = 0; i < lanes.length; i++) {
      const l = lanes[i];
      if (l.held || l.group !== group || l.flying >= PIPELINE) continue;
      if (best < 0 || l.flying < lanes[best].flying) best = i;
    }
    return best;
  }

  function enter(lane: number, group: object | undefined, hold: boolean, source: Source, session?: string): void {
    const l = lanes[lane];
    // A statement gone behind its session's call keeps the call's group, session and source on the connection.
    if (l.flying++ > 0) return;
    l.held = hold;
    l.group = hold ? null : (group ?? null);
    l.session = hold ? null : (session ?? null);
    l.source = source;
    l.busySince = now();
  }

  /** Tell a statement sent at once, in its sender's context, that it goes down `lane` behind its own (AFK-11001). */
  function tellPipelined(lane: number): void {
    if (lanes[lane].flying > 0) o.pipelined?.();
  }

  function leave(lane: number): void {
    answered = now();
    const l = lanes[lane];
    l.flying--;
    if (l.flying === 0) {
      if (l.source) counts[l.source].heldMs += answered - l.busySince;
      l.source = null;
      l.group = null;
      l.held = false;
      l.session = null;
      l.freed = ++frees;
    }
    drain();
  }

  function startFrom(i: number, lane: number): void {
    const [w] = queue.splice(i, 1);
    enter(lane, w.group, w.hold, w.source, w.session);
    counts[w.source].waited++;
    counts[w.source].waitMs += now() - w.since;
    w.handed?.();
    w.start(lane);
  }

  /** Start what the freed connections allow: people's first, and the rest's oldest each SHARE-th while both wait. */
  function drain(): void {
    for (;;) {
      const rest = queue.findIndex((w) => !w.person);
      if (rest >= 0 && ahead >= SHARE - 1) {
        // Its turn waives the reserve: while people wait, the freed connection is often the only idle one.
        const lane = place(queue[rest].group, queue[rest].hold, true, queue[rest].session);
        if (lane >= 0) {
          ahead = 0;
          startFrom(rest, lane);
          continue;
        }
      }
      let started = false;
      for (let i = 0; i < queue.length; i++) {
        const w = queue[i];
        if (!w.person) continue;
        const lane = place(w.group, w.hold, true, w.session);
        if (lane < 0) continue;
        if (queue.some((x) => !x.person)) ahead++;
        startFrom(i, lane);
        started = true;
        break;
      }
      if (started) continue;
      for (let i = 0; i < queue.length; i++) {
        const w = queue[i];
        if (w.person) continue;
        const lane = place(w.group, w.hold, false, w.session);
        if (lane < 0) continue;
        ahead = 0;
        startFrom(i, lane);
        started = true;
        break;
      }
      if (!started) return;
    }
  }

  function admit<T>(group: object | undefined, hold: boolean, fn: (lane: number) => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (lane: number) => {
        let p: Promise<T>;
        try {
          p = fn(lane);
        } catch (err) {
          leave(lane);
          reject(err);
          return;
        }
        p.then(
          (v) => {
            leave(lane);
            resolve(v);
          },
          (err: unknown) => {
            leave(lane);
            reject(err);
          },
        );
      };
      const source = sourceOf(group);
      const person = source === "person";
      const session = source === "line" && !hold ? sessionOf(group) : undefined;
      counts[source].sent++;
      // Past its session's bound a statement goes behind the session's own call, never into the queue.
      const behind = hold ? -1 : behindSession(group, session);
      // A person's statement queues behind people's only; the rest's behind anything queued.
      const lane =
        behind >= 0 ? behind : !queue.some((w) => w.person || !person) ? place(group, hold, person, session) : -1;
      if (lane < 0) {
        if (queue.length === 0) queuedSince = now();
        // Started from whichever statement frees a connection, in its sender's context: a
        // transaction's own statements are marked on its request, not on the one that freed it.
        queue.push({ group, hold, person, source, session, since: now(), handed: o.queued?.(), start: AsyncResource.bind(start) });
        return;
      }
      tellPipelined(lane);
      enter(lane, group, hold, source, session);
      start(lane);
    });
  }

  return {
    run: (group, send) => (inAside() ? send(ASIDE) : admit(group, false, send)),
    hold: (fn, group) => admit(group, true, fn),
    bySource: () => ({ person: { ...counts.person }, line: { ...counts.line }, server: { ...counts.server } }),
    get queued() {
      return queue.length;
    },
    answeredAt: () => (queue.length === 0 ? now() : Math.max(answered, queuedSince)),
  };
}
