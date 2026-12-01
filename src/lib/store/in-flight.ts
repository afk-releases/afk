import { enter, markNote, partBehind, partStatement, type RequestNote } from "../request-note";
import type { Driver } from "./driver-types";
import { inAside } from "./aside";

/**
 * The statements in flight on the pool, counted in the order they arrived
 * (AFK-2213), without changing how the pool schedules them. Each is marked
 * on its request's note (`enter`, `request-note.ts`) as `query` for as long
 * as it is in flight, and as `wait` while it waits for a connection:
 *
 * - **Where a dispatcher hands statements out** (`Driver.marksWait`, a
 *   board's Postgres), it marks the wait itself, from the statement's
 *   queueing to its hand-out (`boardDispatcher` in `driver.ts`, AFK-4277),
 *   and `wait` comes first while both marks stand. So the wait is measured:
 *   a person's statement handed the connection kept for people reads
 *   `query`, whatever of the line's arrived before it and still queue, and a
 *   statement pipelined behind its own request's or session's reads `query`
 *   too, as `bySource` counts neither as waiting.
 * - **Elsewhere** (PGlite, a test's fresh schema) it is inferred: `wait`
 *   while as many statements that arrived before it are still in flight as
 *   the pool has connections (`Driver.pool`). Under pipelining that errs
 *   both ways, so there `wait` is "in flight while `pool` earlier
 *   statements were", never a measured wait for a connection.
 *
 * - **It counts and never holds.** The driver hands statements to
 *   connections (`dispatch.ts`, AFK-3081): a statement past the pool's
 *   size is pipelined behind its own request's or queued for the first
 *   connection free, so either way it waits behind another's. Slots here
 *   that held it would end that pipelining, and a burst of the Roadmap,
 *   pace and `/api/status` at nudge rate read its p50 1.7 to 7 times
 *   slower with them (AFK-2213), so a reading must not cost the board that.
 * - **Every statement the server sends is counted,** the runners' and the
 *   clocks' included, since they share the pool: the wrapper is the root
 *   driver `openPgDb` hands out, so a NOTIFY, the guard's EXPLAIN, a script
 *   and the migrations all pass through it. Only the readings of timed
 *   requests are kept.
 * - **A transaction is one in flight for its whole life,** since it holds
 *   its connection from BEGIN to COMMIT. Its own statements add none, and
 *   are marked `query` as they run.
 * - **The part of a read that sent it** (`timePart`, AFK-11001) counts it
 *   and its time in flight, and, where it waits here, its wait.
 * - **LISTEN has a connection of its own,** outside the pool: not counted,
 *   and nor is a statement made inside `aside` (`aside.ts`, AFK-6139), the
 *   hub's lease, which has another.
 */
export function countedInFlight(d: Driver): Driver {
  const pool = Math.max(1, d.pool);
  // The dispatcher marks the wait itself: every statement is `query` here.
  const inferred = !d.marksWait;
  // In arrival order: the first `pool` are on a connection.
  const flying: Flight[] = [];
  function arrive(): Flight {
    const f: Flight = { note: markNote(), left: null, part: partStatement() };
    flying.push(f);
    // On a connection at once, or behind the pool's first `pool`.
    const waits = inferred && flying.length > pool;
    // The dispatcher tells the part itself where it hands statements out (`boardDispatcher`).
    if (waits) partBehind();
    f.left = enter(waits ? "wait" : "query", f.note);
    return f;
  }
  function depart(f: Flight): void {
    f.left?.();
    f.part?.();
    const i = flying.indexOf(f);
    if (i < 0) return;
    flying.splice(i, 1);
    // The first waiting statement has a connection now.
    if (inferred && i < pool && flying.length >= pool) {
      const next = flying[pool - 1];
      next.left?.();
      next.left = next.tx ? null : enter("query", next.note);
    }
  }
  async function counted<T>(fn: () => Promise<T>): Promise<T> {
    // Down the connection of its own (`aside.ts`, AFK-6139): never on the pool, so never counted against it.
    if (inAside()) return fn();
    const f = arrive();
    try {
      return await fn();
    } finally {
      depart(f);
    }
  }
  return {
    channel: d.channel,
    pool: d.pool,
    query: (text, params) => counted(() => d.query(text, params)),
    exec: (script) => counted(() => d.exec(script)),
    explain: (text) => counted(() => d.explain(text)),
    begin: async (fn) => {
      const f: Flight = { note: markNote(), left: null, tx: true };
      flying.push(f);
      // Waiting, if behind the pool; on a connection, its own statements mark themselves.
      f.left = !inferred || flying.length <= pool ? null : enter("wait", f.note);
      try {
        return await d.begin((tx) => fn(marked(tx)));
      } finally {
        depart(f);
      }
    },
    listen: (channel, onNotify, onListen) => d.listen(channel, onNotify, onListen),
    close: () => d.close(),
    ...(d.answeredAt ? { answeredAt: () => d.answeredAt!() } : {}),
    ...(d.bySource ? { bySource: () => d.bySource!() } : {}),
    ...(d.marksWait ? { marksWait: true } : {}),
  };
}

interface Flight {
  /** The note it is marked on: its shared read's, or the request it was sent for (`markNote`), if any. */
  note: RequestNote | undefined;
  /** Ends the mark it holds on that request now. */
  left: (() => void) | null;
  /** A transaction, whose statements mark themselves once it has its connection. */
  tx?: boolean;
  /** Ends its count on the part of a read that sent it (`partStatement`, AFK-11001). */
  part?: () => void;
}

/** A transaction's driver, each statement marked `query` on the request's note. */
function marked(d: Driver): Driver {
  async function running<T>(fn: () => Promise<T>): Promise<T> {
    const left = enter("query");
    try {
      return await fn();
    } finally {
      left();
    }
  }
  return {
    channel: d.channel,
    pool: d.pool,
    query: (text, params) => running(() => d.query(text, params)),
    exec: (script) => running(() => d.exec(script)),
    explain: (text) => running(() => d.explain(text)),
    begin: (fn) => d.begin((tx) => fn(marked(tx))),
    listen: (channel, onNotify, onListen) => d.listen(channel, onNotify, onListen),
    close: () => d.close(),
  };
}
