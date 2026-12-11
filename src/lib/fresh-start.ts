import { STARTED_AFRESH_EVENT, type AfreshReason, type Engine } from "./fresh-start-words";
import type { LiveSessionFace } from "./live-session-face";
import { crossedEngine } from "./start-failure";
import { getTodo } from "./store/bound/products";
import { startedAfreshMessage } from "./wakes";

/**
 * The handle a spawn on an account of `engine` resumes (AFK-11535): the one
 * it was given, or none where that handle is another engine's, which neither
 * engine loads, and then the session starts afresh.
 */
export async function resumeOnEngine(session: LiveSessionFace, handle: string | undefined, engine: Engine): Promise<string | undefined> {
  const from = crossedEngine(handle, engine);
  if (!handle || !from) return handle;
  await startAfresh(session, handle, { kind: "engine", from, to: engine });
  return undefined;
}

/**
 * What a process's input holds as it spawns (AFK-13833): where the picked
 * account's engine can't load the conversation, the afresh start's opening
 * first, and then every message a person's held for the session merged into
 * the first message, which alone keeps its document blocks. The handle the
 * spawn resumes, as `resumeOnEngine` gives it.
 */
export async function inputAtSpawn(session: LiveSessionFace, handle: string | undefined, engine: Engine): Promise<string | undefined> {
  const resumed = await resumeOnEngine(session, handle, engine);
  await session.heldAtSpawn();
  return resumed;
}

/**
 * A revive that starts its session afresh rather than resume its
 * conversation (AFK-11535): the process spawns with no resume handle, and
 * hears first, ahead of whatever revived it, why and what to read again,
 * while the transcript says why to whoever reads it. One path for every
 * reason a conversation can't carry over, `reason` saying which.
 *
 * The old handle is left on the row: the fresh process's `init` replaces it,
 * so a spawn that then fails leaves the session revivable as it was, where
 * forgetting it (AFK-2212's way) would leave it cold.
 */
export async function startAfresh(session: LiveSessionFace, handle: string, reason: AfreshReason): Promise<void> {
  const ref = await doRefOf(session);
  await session.sendOpeningMessage(startedAfreshMessage(ref, reason), { type: STARTED_AFRESH_EVENT, payload: { handle, ...reason } });
}

/** The todo's ref where the session is a Do, else null. */
async function doRefOf(session: LiveSessionFace): Promise<string | null> {
  const known = await session.identity();
  if (known?.altitude !== "todo" || known.mode !== "do") return null;
  return (await getTodo(known.attachId))?.ref ?? null;
}
