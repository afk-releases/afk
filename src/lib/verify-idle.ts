import { lastSessionEnd } from "./store/bound/sessions";

/*
 * A Verify left idle with no verdict (AFK-11200). A Verify takes no
 * messages, so once a turn ends with its round still running and nothing
 * of its own left running, nothing would start another turn: it held its
 * pod and its round until a person ended it. afk ends it `VERIFY_IDLE_MS`
 * after such a turn (`session-turn-ends.ts`), and its round lapses by its
 * kind's sweep as any round whose session has gone does, its note saying why.
 */

/** How long a Verify sits quiet with its round running before afk ends it. */
export const VERIFY_IDLE_MS = 5 * 60_000;

/**
 * The `session_ended` afk writes as it ends one. Not the idle hold's `idle`,
 * which its readers take as an hour idle, and a revive's cue for a role or an
 * exploration.
 */
export const VERIFY_IDLE_END = { by: "afk", verifyIdle: true } as const;

/** The round's note where afk ended its session so. */
export const VERIFY_IDLE_NOTE = `its session sat idle ${VERIFY_IDLE_MS / 60_000} minutes after a turn that recorded no verdict, so afk ended it`;

/** A lapsed round's note where its session ended any other way without a verdict. */
export const LAPSED_NOTE = "its session ended without recording a verdict";

/**
 * The note a lapse of this session's round writes: `VERIFY_IDLE_NOTE` where
 * afk ended it idle, and `LAPSED_NOTE` otherwise, a read that fails included.
 */
export async function goneNote(sessionId: string | null): Promise<string> {
  if (!sessionId) return LAPSED_NOTE;
  const end = await lastSessionEnd(sessionId).catch(() => null);
  return end?.verifyIdle ? VERIFY_IDLE_NOTE : LAPSED_NOTE;
}
