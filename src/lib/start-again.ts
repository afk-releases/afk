import type { Actor } from "./domain/jobs";
import { type HarnessSession, isLiveStatus, isRetiredMode } from "./domain/sessions";
import { firstTurnMissed, missedWordsWhole } from "./first-turn";
import { refuseOnKillSwitch } from "./kill-switch";
import type { LiveSessionFace, UserInput } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { assertSessionsWired } from "./session-factories";
import { sessionLauncher } from "./session-launcher";
import { sessionRevives } from "./session-revives";
import { appendSessionEvent, getSession, getSessionAttachment, listSessionEvents } from "./store/bound/sessions";

/**
 * A conversation a person started that a restart took before its first turn
 * (AFK-5904). It has no resume handle, so no revive reaches it, and nothing
 * else would start it again: a Do's lost start goes back to the ready sweep
 * (AFK-3841), a role's tells are put back for its next wake (AFK-5305) and a
 * Verify's round is released for its sweep (AFK-5298), but a person's words
 * went unanswered. The boot sweep starts it again under its row, with the
 * same first message, once; where it can't, the transcript says so
 * (`first_start_lost`) and offers the person one press that does.
 */

/** Its `user_input` events, in order: what a person typed, or a wake. */
interface Said {
  text?: string;
  attachments?: { id: string }[];
  person?: Actor;
  wake?: boolean;
}

/**
 * The words that opened this session, with their files: a person's, or an
 * exploration's or chat's, whoever opened it. Null where a wake
 * opened it, or a role or Verify that nobody typed to, since those have a
 * second start of their own, or where nothing was said.
 */
export async function firstWordsOf(record: HarnessSession): Promise<UserInput | null> {
  const first = (await listSessionEvents(record.id)).find((e) => e.type === "user_input");
  const said = (first?.payload ?? null) as Said | null;
  if (!said || said.wake || typeof said.text !== "string") return null;
  if (!said.person && record.job !== "explore") return null;
  const files = await Promise.all((said.attachments ?? []).map(async (a) => await getSessionAttachment(record.id, a.id)));
  return {
    text: said.text,
    attachments: files.filter((f) => f !== null).map((f) => ({ name: f.name, mediaType: f.mediaType, data: f.bytes.toString("base64"), text: f.text })),
    ...(said.person ? { speaker: { id: said.person.id, name: said.person.name } } : {}),
  };
}

/** Why this session can't be started again from its first message, or null where it can. */
export async function startAgainRefusal(record: HarnessSession | null | undefined): Promise<string | null> {
  if (!record) return "there is no such session";
  if (record.cliSessionId) return "it reached its first turn, so a message resumes it";
  if (record.altitude === "todo") return record.mode === null || !isRetiredMode(record.mode) ? "a Do's lost start is started again from its todo" : `${record.mode} is a retired job`;
  const live = liveSessions.get(record.id);
  if (live && isLiveStatus(live.status)) return "it is already running";
  if (!(await firstTurnMissed(record.id))) return "it never lost its first turn";
  return null;
}

/**
 * Start this session again under its row, with the message a person typed to
 * open it (AFK-5904): a fresh process, since there is no conversation to
 * resume, on the same spec and job a revive would build. `by` is who pressed
 * Start again, or null where the boot sweep did. Throws why it can't.
 */
export async function startAgain(sessionId: string, by: Actor | null): Promise<LiveSessionFace> {
  assertSessionsWired("Starting a session again");
  // Claimed before the first await, so two presses at once launch one CLI:
  // the live map holds the row only once `launch` sets it live.
  if (startingAgain.has(sessionId)) throw new Error("this session can't be started again: it is already running");
  startingAgain.add(sessionId);
  try {
    await refuseOnKillSwitch("Starting a session again");
    const record = await getSession(sessionId);
    const refused = await startAgainRefusal(record);
    if (refused) throw new Error(`this session can't be started again: ${refused}`);
    const first = await firstWordsOf(record!);
    if (!first) throw new Error("this session can't be started again: a wake opened it, not a message");
    await appendSessionEvent(sessionId, "started_again", by ? { by: { id: by.id, name: by.name } } : {});
    return await sessionLauncher.launch(record!, sessionRevives.relaunchFor(record!), first, { job: record!.job });
  } finally {
    startingAgain.delete(sessionId);
  }
}

/**
 * The rows a `startAgain` is under way on, until its launch has set them
 * live. On `globalThis`, since the message route and the boot sweep each load
 * this module in a bundle of their own.
 */
const g = globalThis as unknown as { __afkStartingAgain?: Set<string> };
const startingAgain = (g.__afkStartingAgain ??= new Set<string>());

/**
 * The boot sweep's part (AFK-5904): of the rows it marked `error`, each a
 * conversation opened and whose first turn the restart took is started again, once.
 * One started again before, or whose start throws, is left `error` with a
 * `first_start_lost` line saying why, which offers its person Start again.
 * Returns the ids started again and those offered the press.
 */
export async function startLostConversations(errored: string[]): Promise<{ started: string[]; offered: string[] }> {
  const started: string[] = [];
  const offered: string[] = [];
  for (const id of errored) {
    try {
      const record = await getSession(id);
      if (!record || (await startAgainRefusal(record)) || !(await firstWordsOf(record))) continue;
      const missed = await firstTurnMissed(id);
      const why = missed ? missedWordsWhole(missed) : "the platform restarted before its first turn";
      if ((await listSessionEvents(id)).some((e) => e.type === "started_again")) {
        await appendSessionEvent(id, "first_start_lost", { why, again: "it was started again once already, and that start was lost too" });
        offered.push(id);
        continue;
      }
      try {
        await startAgain(id, null);
        started.push(id);
      } catch (e) {
        await appendSessionEvent(id, "first_start_lost", { why, again: `starting it again failed (${e instanceof Error ? e.message : String(e)})` });
        offered.push(id);
      }
    } catch (e) {
      log.error("start-again", `could not start session ${id} again after a restart took its first turn`, e);
    }
  }
  return { started, offered };
}
