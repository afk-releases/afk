import { randomUUID } from "node:crypto";
import { log } from "../log";

/**
 * The hub's mailbox for an agent that dials out to it (AFK-1095): a cell's
 * agent (`cells/coordinator.ts`) and a Mac's (`mac-service/coordinator.ts`).
 * The agent long-polls for what to do and posts its answers back, so the hub
 * never reaches into a peer and needs no route to it.
 *
 * What lives here is what a restart may drop:
 * - who is holding a poll now;
 * - the commands queued for each peer's next poll;
 * - the tasks asked and not yet answered.
 * Each coordinator keeps what goes into its orders: a cell's clients and
 * chart, a Mac's jobs.
 *
 * A poll answer can be lost on the way: the peer gives up on a slow one, or
 * a dead instance's poll took it. So a task handed over stays unconfirmed
 * until a later hello or poll lists it among what the peer holds (AFK-4589).
 * One the peer doesn't hold is handed again while unconfirmed, since the
 * peer never started it, and fails (`lost`) once confirmed, since then its
 * agent restarted under it; a command with no task waits out nothing and is
 * not handed again. A task handed again keeps the timeout its ask set, and
 * the command of a task already answered or timed out is never handed, so a
 * late answer leaves no second run queued. A task is answered only by the
 * peer it was asked of.
 *
 * A peer holds one poll at a time, and none while it says hello, so a poll
 * still held at its hello or its next poll is a dead instance's, or one the
 * live instance let go, as a cell agent does its extra poll (AFK-13521),
 * whose answer nobody reads (AFK-1794): it ends there, handed nothing, rather than
 * taking the next command into a closed connection.
 *
 * Its state lives on `globalThis` by name, so a route bundle and the server
 * share one mailbox.
 */

/** A peer's answer to a task. */
export interface TaskAnswer {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
}

/** What a peer's list of held tasks made of those handed to it (AFK-4589). */
export interface Judged {
  /** Listed as held before and missing now: lost to a restart, and failed. */
  failed: { taskId: string; action: string }[];
  /** Never listed: their answer never reached the peer, so they are queued to be handed again. */
  again: { taskId: string; action: string; handedMs: number }[];
}

/** What became of an answer: taken; for no task still waiting; or from a peer the task wasn't asked of. */
export type Answered = "taken" | "unknown" | "not-yours";

interface Pending {
  peer: string;
  action: string;
  resolve: (r: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Handed to the peer in a poll's answer, so only the peer can still finish it. */
  handed: boolean;
  /** When it was last handed, to say how long its answer went unread when it is handed again. */
  handedAt: number;
  /** Listed by the peer as held since it was handed (AFK-4589): from then on, missing means lost. */
  confirmed: boolean;
  /** The command that carries it, to hand again where its answer never reached the peer. */
  command: unknown;
  /** Told what the peer says of the task before it answers (AFK-2288). */
  onProgress?: (r: Record<string, unknown>) => void;
}

/** Ends a held poll: woken to answer, or superseded (`ended`) and handed nothing. */
type Waiter = (ended?: boolean) => void;

interface Box<C> {
  pollers: Map<string, Set<Waiter>>;
  commands: Map<string, C[]>;
  tasks: Map<string, Pending>;
}

export interface MailboxWords {
  /** Why a task failed where the peer gave no error: "the cell said it could not". */
  couldNot: string;
  /** Why a task failed that nobody answered in time. */
  timedOut: (action: string, timeoutMs: number) => string;
}

const g = globalThis as unknown as { __afkMailboxes?: Map<string, Box<unknown>> };

export interface Mailbox<C> {
  /** Queue a command with no answer expected for the peer's next poll, waking a poll it holds. */
  tell(peer: string, command: C): void;
  /**
   * Ask the peer something short and wait for its answer: `command` makes the
   * command that carries the task's id. Refused when the peer says it could
   * not, or doesn't answer within `timeoutMs`. `onProgress` is told what
   * the peer says of it while it runs, such as a check's output so far.
   */
  ask<R = Record<string, unknown>>(peer: string, action: string, timeoutMs: number, command: (taskId: string) => C, onProgress?: (r: Record<string, unknown>) => void): Promise<R>;
  /** A peer's answer to a task, taken only from the peer it was asked of. */
  answer(peer: string, taskId: string, r: TaskAnswer): Answered;
  /**
   * What a peer says of a task it still runs (AFK-2288), taken only from the
   * peer it was asked of, and only while it waits for an answer: it
   * answers nothing.
   */
  progress(peer: string, taskId: string, r: Record<string, unknown>): Answered;
  /**
   * The peer's queued commands, after whatever `more` adds first, held up to
   * `holdMs` while both are empty and nothing wakes it. It ends any poll the
   * peer still holds, which is a dead instance's (AFK-1794) or one it let go
   * (AFK-13521): that one answers empty.
   */
  poll(peer: string, holdMs: number, more?: () => Promise<C[]>): Promise<C[]>;
  /** Wake the peer's held poll, so it answers now. */
  wake(peer: string): void;
  /**
   * The peer said hello: a poll still held for it is a dead instance's, or
   * one it let go (AFK-13521), so it ends, handed nothing (AFK-1794).
   */
  hello(peer: string): void;
  /** The peers holding a poll now. */
  polling(): string[];
  /**
   * Judge every task handed to the peer by what it says it holds (AFK-4589).
   * One it has listed before and no longer holds is failed: its agent
   * restarted and lost it. One it has never listed went in an answer that
   * never reached it, and is queued to be handed again, first. A held one is
   * confirmed. The tasks failed, and those handed again with how long ago
   * their answer went, by action.
   */
  lost(peer: string, held: Set<string>, why: (action: string) => string): Judged;
}

/**
 * What a task its peer lost rejects with (AFK-2013): its agent restarted
 * under it, so nothing judged it. A record of the work it carried says
 * `interrupted` rather than `failed`, as for work afk restarted under.
 * Read it with `isLostTask`, never `instanceof`: the route that hears the
 * agent and the clock that waits on its task hold separate copies of this
 * module, sharing only the mailbox on `globalThis`.
 */
export class LostTaskError extends Error {
  readonly lostTask = true;
}

/** Whether `e` is a lost task's rejection, from whichever copy of this module made it. */
export function isLostTask(e: unknown): e is LostTaskError {
  return !!e && typeof e === "object" && (e as { lostTask?: unknown }).lostTask === true;
}

/** The mailbox of one kind of peer, named so a reloaded module finds its state. */
export function mailbox<C>(name: string, words: MailboxWords): Mailbox<C> {
  const all = (g.__afkMailboxes ??= new Map());
  let box = all.get(name) as Box<C> | undefined;
  if (!box) all.set(name, (box = { pollers: new Map(), commands: new Map(), tasks: new Map() }));
  const { pollers, commands, tasks } = box;

  function wake(peer: string): void {
    const waiting = pollers.get(peer);
    if (waiting) for (const done of [...waiting]) done();
  }

  function supersede(peer: string): void {
    const waiting = pollers.get(peer);
    if (waiting) for (const done of [...waiting]) done(true);
  }

  function tell(peer: string, command: C): void {
    const list = commands.get(peer) ?? [];
    list.push(command);
    commands.set(peer, list);
    wake(peer);
  }

  function take(peer: string): C[] {
    const queued = commands.get(peer) ?? [];
    commands.delete(peer);
    const out: C[] = [];
    for (const c of queued) {
      const taskId = (c as { taskId?: unknown }).taskId;
      if (typeof taskId !== "string") {
        out.push(c);
        continue;
      }
      // A task already answered or timed out is never handed (AFK-4589): a late answer, or a timeout, leaves no second run queued.
      const pending = tasks.get(taskId);
      if (!pending) continue;
      pending.handed = true;
      pending.handedAt = Date.now();
      out.push(c);
    }
    return out;
  }

  /** Hold a poll until it is woken or times out (false), or a newer one or a hello ends it (true). */
  function hold(peer: string, holdMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => done(), holdMs);
      function done(ended = false) {
        clearTimeout(timer);
        pollers.get(peer)?.delete(done);
        if (pollers.get(peer)?.size === 0) pollers.delete(peer);
        resolve(ended);
      }
      let set = pollers.get(peer);
      if (!set) pollers.set(peer, (set = new Set()));
      set.add(done);
    });
  }

  return {
    tell,
    wake,
    hello: supersede,
    ask<R>(peer: string, action: string, timeoutMs: number, command: (taskId: string) => C, onProgress?: (r: Record<string, unknown>) => void): Promise<R> {
      const taskId = `${peer}/${randomUUID()}`;
      return new Promise<R>((resolve, reject) => {
        const timer = setTimeout(() => {
          tasks.delete(taskId);
          reject(new Error(words.timedOut(action, timeoutMs)));
        }, timeoutMs);
        const cmd = command(taskId);
        tasks.set(taskId, { peer, action, resolve: resolve as (r: Record<string, unknown>) => void, reject, timer, handed: false, handedAt: 0, confirmed: false, command: cmd, onProgress });
        tell(peer, cmd);
      });
    },
    answer(peer, taskId, r) {
      const pending = tasks.get(taskId);
      if (!pending) return "unknown";
      if (pending.peer !== peer) return "not-yours";
      tasks.delete(taskId);
      clearTimeout(pending.timer);
      if (r.ok) pending.resolve(r.result ?? {});
      else pending.reject(new Error(r.error ?? words.couldNot));
      return "taken";
    },
    progress(peer, taskId, r) {
      const pending = tasks.get(taskId);
      if (!pending) return "unknown";
      if (pending.peer !== peer) return "not-yours";
      try {
        pending.onProgress?.(r);
      } catch (e) {
        log.warn("dial-out", `${peer}'s word on ${pending.action} ${taskId} was not taken: ${(e as Error).message}`);
      }
      return "taken";
    },
    async poll(peer, holdMs, more = async () => []) {
      supersede(peer);
      const next = async () => [...(await more()), ...take(peer)];
      const first = await next();
      if (first.length > 0 || holdMs <= 0) return first;
      if (await hold(peer, holdMs)) return [];
      return next();
    },
    polling: () => [...pollers.keys()],
    lost(peer, held, why) {
      const judged: Judged = { failed: [], again: [] };
      const resend: C[] = [];
      const now = Date.now();
      for (const [taskId, pending] of [...tasks]) {
        if (pending.peer !== peer || !pending.handed) continue;
        if (held.has(taskId)) {
          pending.confirmed = true;
          continue;
        }
        if (!pending.confirmed) {
          // Its answer never reached the peer, which never started it (AFK-4589): it goes again, unhanded.
          pending.handed = false;
          resend.push(pending.command as C);
          judged.again.push({ taskId, action: pending.action, handedMs: now - pending.handedAt });
          continue;
        }
        tasks.delete(taskId);
        clearTimeout(pending.timer);
        pending.reject(new LostTaskError(why(pending.action)));
        judged.failed.push({ taskId, action: pending.action });
      }
      if (resend.length > 0) commands.set(peer, [...resend, ...(commands.get(peer) ?? [])]);
      return judged;
    },
  };
}

/**
 * The task ids a hello or poll body says its agent holds (AFK-1273,
 * AFK-1794): absent from an agent that predates the list, whose tasks are
 * then never judged lost. Read whole, the body's own bound
 * (`MACHINE_BODY_MAX`) holding it, since a held task cut from it would be
 * judged lost (AFK-8995).
 */
export function heldTasks(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : undefined;
}
