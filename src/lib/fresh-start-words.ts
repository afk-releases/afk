import type { engineOf } from "./domain/clients";

/**
 * Why a revive starts its session afresh rather than resume its
 * conversation (AFK-11535), as the transcript and the session's opening word
 * say it. One reason today: the account the pick gave runs another engine
 * than the one the conversation came from, and neither engine loads the
 * other's. Apart from `fresh-start.ts`, so the transcript's fold reads the
 * words without loading the runner's world.
 */
export type AfreshReason = { kind: "engine"; from: Engine; to: Engine };

/** An engine a session runs on, as its provider names it. */
export type Engine = ReturnType<typeof engineOf>;

/** The event a fresh start records, with the handle it left behind and its reason. */
export const STARTED_AFRESH_EVENT = "started_afresh";

/** An engine as a person reads it. */
export function engineName(engine: Engine): string {
  return engine === "kiro" ? "Kiro" : "Claude Code";
}

/** The transcript's line for a fresh start. */
export function startedAfreshLine(reason: AfreshReason): string {
  return `This conversation ran on ${engineName(reason.from)}, and the account afk gave this revive runs ${engineName(reason.to)} · it couldn't carry over, so the session starts afresh`;
}
