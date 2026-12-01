import { AsyncLocalStorage } from "node:async_hooks";
import { STORED_LINE } from "./stored-line";

export { STORED_LINE };

/**
 * A tool call that came through `afk-tool` (AFK-7504): the command's mark
 * (`VIA_HEADER`, AFK-7502), read once where the runner's `/mcp/<server>`
 * route hands the call to the session's server, and held for the call's own
 * work while it runs. A call through the command runs inside a shell call,
 * which Claude Code stops at 10 minutes at most, so nothing it does may wait
 * on a person, a role or a machine past that:
 *
 * - what would wait on a person is stored, as for a person who is not in
 *   the conversation, even while one watches (`awayForCall`);
 * - what would wait on a route to the filer or a role is held for its
 *   holder at once;
 * - what waits on machine work or a slot holds at most
 *   {@link COMMAND_HOLD_MS} (`commandHold`), then hands back the state the
 *   tool already gives when its own bound runs out;
 * - research runs in the background, its answer told as a message.
 *
 * A call from the engine's own MCP client carries no mark, and everything
 * here leaves it as it was.
 */
export interface CallVia {
  /** Something this call stored or handed off, whose outcome reaches the session as a message. */
  stored: boolean;
  /**
   * False once the call has answered: work it started and left running
   * reads as unmarked from then on, wherever {@link outsideCall} was missed.
   */
  open?: boolean;
}

const g = globalThis as unknown as { __afkCallViaV1?: AsyncLocalStorage<CallVia> };
const calls = (g.__afkCallViaV1 ??= new AsyncLocalStorage<CallVia>());

/**
 * The most a marked call holds on machine work or a slot: under the
 * 10 minutes at most that Claude Code gives a shell call, with room for the
 * command's own start and its retries.
 */
export const COMMAND_HOLD_MS = 8 * 60_000;

/** Run `fn` as a call through `afk-tool`, its own record of what it stored. */
export function viaCommand<T>(fn: () => T, via: CallVia = { stored: false }): T {
  return calls.run(via, fn);
}

/** Whether the call being served came through `afk-tool`, and is still being served. */
export function calledByCommand(): boolean {
  const via = calls.getStore();
  return !!via && via.open !== false;
}

/** The marked call being served, to hand to {@link inCall} from work it starts outside it; undefined outside one. */
export function currentCall(): CallVia | undefined {
  return calledByCommand() ? calls.getStore() : undefined;
}

/** Run `fn` as part of `via`'s call again, where it is a step the call waits on taken inside work run {@link outsideCall}; as it is where `via` is undefined. */
export function inCall<T>(via: CallVia | undefined, fn: () => T): T {
  return via ? calls.run(via, fn) : fn();
}

/** Note that the call being served stored something: its result leads with {@link STORED_LINE}. Nothing outside a marked call. */
export function noteStored(): void {
  const via = currentCall();
  if (via) via.stored = true;
}

/**
 * The most in force: `AFK_COMMAND_HOLD_MS` on a scratch server or in a test,
 * as `AFK_ROUTE_PARK_MS` stands in for the route's bound, so a check need
 * not wait eight minutes. Unset, or not a positive whole number, reads
 * {@link COMMAND_HOLD_MS}.
 */
export function commandHoldMs(): number {
  const n = Number.parseInt(process.env.AFK_COMMAND_HOLD_MS ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : COMMAND_HOLD_MS;
}

/** A hold's bound, as a marked call may hold it: `ms`, or {@link commandHoldMs} where that is shorter. */
export function commandHold(ms: number): number {
  return calledByCommand() ? Math.min(ms, commandHoldMs()) : ms;
}

/**
 * Run `fn` outside the call being served: work it starts and doesn't hold
 * on itself, such as a lander's turn, a delivery's queued work or a deploy,
 * is not that call's, and waits as an unmarked one would. AsyncLocalStorage
 * follows every promise and timer made inside the call, so each such fork
 * is taken through this.
 */
export function outsideCall<T>(fn: () => T): T {
  return calls.exit(fn);
}
