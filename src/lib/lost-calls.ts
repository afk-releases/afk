import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

/**
 * The calls to afk's own tools a session's runner asked for and never had
 * answered (AFK-14080). The hub runs a tool call to its end after the pod
 * that asked has gone, and keeps its result only under a call id the revived
 * CLI never asks again, so the revive told the session it never finished.
 * Each call is held here from its start, under the runner life it came on,
 * until a request for it returns its answer to a runner still asking; what
 * is left once that life has gone is what the loss cut off, and the revive
 * takes it (`takeLostCalls`).
 *
 * A request cut by a cell's door past 60 s is ordinary, and the runner
 * sends it again under the same call id, so only a request still open when
 * the answer comes counts as delivered. Held in memory, on `globalThis` as
 * `runningCalls` is, since the route's bundle and the revive's hold separate
 * copies of a module: a hub restart between the finish and the revive leaves
 * only `CUT_OFF_CALL`'s words, as a restart ends the call itself.
 */

/** The runner life a call came on: gone once its runner died or its link retired. */
export interface CallLife {
  readonly gone: boolean;
}

/**
 * A lost call as the revive tells it: its name as the session knows it, the
 * answer the hub gave it, and whether it parked the session. `kept` marks a
 * lost `ask_questions` that never finished, given its holder's answer kept
 * while the session was away (AFK-14810) rather than a result of its own.
 */
export interface LostCall {
  name: string;
  answer: unknown;
  parked: boolean;
  kept?: true;
}

interface Held {
  name: string;
  life: CallLife;
  done: boolean;
  answer: unknown;
  parked: boolean;
  kept?: true;
  /** Set by a revive that took the call while it still ran: told once it finishes. */
  then: ((call: LostCall) => void) | null;
  drop: ReturnType<typeof setTimeout> | null;
}

/** The seat a tool runs in while its call is answered: which life asked, and whether the tool parked the session. */
export interface CallSeat {
  life: CallLife;
  parked: boolean;
}

/**
 * How long a finished call nobody took is held: a day, as `runner_calls`
 * keeps a result, far past any revive, so a session never revived (ended by
 * hand, its todo closed) leaves nothing behind.
 */
export const LOST_CALL_KEEP_MS = { ms: 24 * 60 * 60 * 1000 };

const g = globalThis as unknown as {
  __afkLostCalls?: Map<string, Map<string, Held>>;
  __afkCallSeat?: AsyncLocalStorage<CallSeat>;
};
const held = (g.__afkLostCalls ??= new Map());
const seats = (g.__afkCallSeat ??= new AsyncLocalStorage<CallSeat>());

function forget(sessionId: string, callId: string): void {
  const calls = held.get(sessionId);
  const call = calls?.get(callId);
  if (!call) return;
  if (call.drop) clearTimeout(call.drop);
  calls!.delete(callId);
  if (calls!.size === 0) held.delete(sessionId);
}

/** A tool call starts on `life`, named as the session knows it (`mcp__harness__wait_for`). */
export function noteCall(sessionId: string, callId: string, name: string, life: CallLife): void {
  const calls = held.get(sessionId) ?? new Map<string, Held>();
  held.set(sessionId, calls);
  if (!calls.has(callId)) calls.set(callId, { name, life, done: false, answer: null, parked: false, then: null, drop: null });
}

/**
 * A call's tool has answered. One a revive took while it ran is told now,
 * and forgotten; any other waits for its request, or for the revive.
 */
export function callAnswered(sessionId: string, callId: string, answer: unknown, parked: boolean): void {
  const call = held.get(sessionId)?.get(callId);
  if (call) finish(sessionId, callId, call, { name: call.name, answer, parked });
}

function finish(sessionId: string, callId: string, call: Held, told: LostCall): void {
  Object.assign(call, { done: true, answer: told.answer, parked: told.parked, kept: told.kept });
  if (call.then) {
    const tell = call.then;
    forget(sessionId, callId);
    tell(told);
    return;
  }
  call.drop = setTimeout(() => forget(sessionId, callId), LOST_CALL_KEEP_MS.ms);
  call.drop.unref?.();
}

/**
 * Finish with `answer` each `ask_questions` still running on a gone life of
 * the session (AFK-14810): its route died with the life that asked, so it
 * never finishes by itself, and the answer its holder gave while the session
 * was away is what it came to. Taken as `callAnswered` takes a finish, with
 * no await, so a revive that took it tells it, and one still to come carries
 * it in its words. Whether any was there to finish.
 */
export function answerLostAsks(sessionId: string, answer: unknown): boolean {
  let any = false;
  for (const [callId, call] of [...(held.get(sessionId) ?? [])]) {
    if (!lostAsk(call)) continue;
    finish(sessionId, callId, call, { name: call.name, answer, parked: false, kept: true });
    any = true;
  }
  return any;
}

/** An `ask_questions` a gone life left running. */
function lostAsk(call: Held): boolean {
  if (call.done || !call.life.gone) return false;
  return call.name.endsWith("__ask_questions");
}

/** A request for the call returned its answer to a runner still asking: nothing is owed of it. */
export function callDelivered(sessionId: string, callId: string): void {
  forget(sessionId, callId);
}

/** A call that failed with no answer: the CLI hears the failure where it still asks, and nobody is told it later. */
export function callFailed(sessionId: string, callId: string): void {
  forget(sessionId, callId);
}

/** A life its hub closed (a person's End, a finish): nothing it had out was cut off by a loss. */
export function forgetLife(sessionId: string, life: CallLife): void {
  for (const [callId, call] of [...(held.get(sessionId) ?? [])]) if (call.life === life) forget(sessionId, callId);
}

/**
 * What a revive is owed of the calls its session's gone lives had out, taken
 * once: the finished ones, forgotten here, and the names of those still
 * running, each told through `tell` once it finishes. Read and claimed with
 * no await, so a call that finishes while the revive builds its words is
 * told in them or by `tell`, never both and never neither. A call on a life
 * still live is left alone.
 */
export function takeLostCalls(sessionId: string, tell: (call: LostCall) => void): { finished: LostCall[]; running: string[] } {
  const finished: LostCall[] = [];
  const running: string[] = [];
  for (const [callId, call] of [...(held.get(sessionId) ?? [])]) {
    if (!call.life.gone) continue;
    if (call.done) {
      finished.push({ name: call.name, answer: call.answer, parked: call.parked, ...(call.kept ? { kept: true as const } : {}) });
      forget(sessionId, callId);
    } else {
      call.then = tell;
      running.push(call.name);
    }
  }
  return { finished, running };
}

/** A life long gone, for the calls a revive that never came up puts back. */
const GONE: CallLife = { gone: true };

/** Hold again the finished calls a revive took and never told, its start having failed: the next revive takes them. */
export function putBackLostCalls(sessionId: string, calls: readonly LostCall[]): void {
  for (const call of calls) {
    const callId = `put-back-${randomUUID()}`;
    noteCall(sessionId, callId, call.name, GONE);
    const put = held.get(sessionId)!.get(callId)!;
    finish(sessionId, callId, put, call);
  }
}

/** Run a call's tool in its seat, so a park it makes knows which life asked. */
export function inCallSeat<T>(seat: CallSeat, run: () => Promise<T>): Promise<T> {
  return seats.run(seat, run);
}

/**
 * Whether a session's park, asked by the tool now running, comes from a life
 * that has gone (AFK-14080): its `finish` would end whichever life now holds
 * the session id, a revived one included, so the seat is marked parked
 * instead, and the words that tell the call's result end that life once
 * they have reached it.
 */
export function parkOfGoneLife(): boolean {
  const seat = seats.getStore();
  if (!seat?.life.gone) return false;
  seat.parked = true;
  return true;
}
