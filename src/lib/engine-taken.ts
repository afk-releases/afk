import { TAKEN_SUBTYPE, takenUuid } from "./domain/session-events.ts";

/**
 * The engine's own word that a message joined its conversation (AFK-10649):
 * the frame a runner writes in its outbox where its engine took a message
 * the hub named by a `uuid`, and the runner's record of what it received and
 * has not yet had a frame stored for. A tell is heard at its frame, never by
 * comparing stored times, which a runner's outbox, an adopted backlog or the
 * pipe to the CLI can each put out of order.
 *
 * Claude Code says it in its replay of the message (`--replay-user-messages`:
 * a `user` message with `isReplay` and the input's `uuid`), which it writes
 * as the message joins its conversation: at a mid-turn fold just before the
 * `requesting` of the request that carries it, at a turn's start just after
 * that request's first stream event. Kiro's engine writes the frame itself,
 * once the turn's `session/prompt` is written (`kiro-engine.ts`).
 *
 * Imported by the runner, so nothing here reaches past the model's own
 * `session-events.ts`, which imports nothing.
 */

export { TAKEN_SUBTYPE, takenUuid };

/** The most uuids a hello names as received and not yet framed: a handful in practice, bounded so every hello stays small. */
export const RECEIVED_CAP = 50;

/** The shape of a uuid the hub mints for a tell, as a hello's `received` is read against (rule 2.5). */
export const TOLD_IN_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface TakenFrame {
  type: "system";
  subtype: typeof TAKEN_SUBTYPE;
  uuid: string;
}

/** The frame for the message the hub named `uuid`. */
export function takenFrame(uuid: string): TakenFrame {
  return { type: "system", subtype: TAKEN_SUBTYPE, uuid };
}

/** The uuid of Claude Code's replay of a user message, or null where the message is no replay. */
export function replayUuid(message: unknown): string | null {
  const m = message as { type?: unknown; isReplay?: unknown; uuid?: unknown } | null;
  return m?.type === "user" && m.isReplay === true && typeof m.uuid === "string" ? m.uuid : null;
}

/** The uuid the hub gave an input message, or null where it gave none. */
export function inputUuid(message: unknown): string | null {
  const u = (message as { uuid?: unknown } | null)?.uuid;
  return typeof u === "string" && TOLD_IN_UUID.test(u) ? u : null;
}

/** A hello's `received`, read with a pattern and a bound (rule 2.5): null where it names none, as a runner from before. */
export function helloReceived(named: unknown): string[] | null {
  if (!Array.isArray(named)) return null;
  return named.filter((u): u is string => typeof u === "string" && TOLD_IN_UUID.test(u)).slice(0, RECEIVED_CAP);
}

/**
 * A runner's record of the messages it received with a uuid (AFK-10649):
 * each from its `/input` until a server has acknowledged storing its frame,
 * which is what its hello names as `received`. A second frame of one uuid,
 * as a second replay of it, is dropped.
 */
export class TakenLedger {
  /** Each uuid received, with the outbox seq of its frame once written. */
  private held = new Map<string, number | null>();

  /** An input arrived: where it carries a uuid, it is received. */
  receive(message: unknown): void {
    const uuid = inputUuid(message);
    if (uuid && !this.held.has(uuid)) this.held.set(uuid, null);
  }

  /** Whether the engine's word for `uuid` is the first, and so to be framed; marks it framed. */
  take(uuid: string): boolean {
    if (this.held.get(uuid) !== null) return false;
    this.held.set(uuid, -1);
    return true;
  }

  /** The frame for `uuid` was written to the outbox under `seq`. */
  framed(uuid: string, seq: number): void {
    if (this.held.has(uuid)) this.held.set(uuid, seq);
  }

  /** What a hello names: every uuid whose frame no server has acknowledged by `acked`, newest kept where past the cap. */
  received(acked: number): string[] {
    for (const [uuid, seq] of this.held) if (seq !== null && seq >= 0 && seq <= acked) this.held.delete(uuid);
    return [...this.held.keys()].slice(-RECEIVED_CAP);
  }
}
