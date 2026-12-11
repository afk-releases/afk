import type { ClockSpec } from "./clock";
import { adoptionSettled } from "./adoption-grace";
import { isLiveStatus, isResumable } from "./domain/sessions";
import type { HarnessSession } from "./domain/sessions";
import { heldTyped } from "./held-content";
import { HELD_CARRIED_EVENT, HELD_REFUSALS, HELD_REFUSED_EVENT } from "./held-line";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { appendEvent } from "./session-events";
import { isKillSwitchRefused } from "./kill-switch-refused";
import { DoRefused } from "./reach-run";
import { isReviveHeld } from "./revive-hold";
import { carryHeld, heldTryFailed, refuseHeld, sessionsHolding, untellUnheardHeld, untoldHeldOf } from "./store/bound/held-messages";
import { getTodo } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";

/**
 * A person's held messages whose session isn't taking a turn here
 * (AFK-13833). Held mid-turn, a message goes at the turn's end, from the
 * store, whichever server sees that end (`idleSendingHeld`). Where the
 * session's process ends first, by a park, a rest, an idle end or a lost
 * runner, afk revives the session for it, as a person's message to an ended
 * or parked session revives it, and it goes as the first message the revived
 * process takes. It is refused only where nothing can resume: the todo is
 * closed, or the session has no conversation.
 *
 * The turn's end a hold arms is this server's memory, so a sweep reads the
 * store too, and does the same for what a restart, a lost runner or a failed
 * revive left.
 */

/** How often the sweep reads the store: a person waits on the file, and a board holding nothing costs one read a tick. */
export const HELD_SWEEP_MS = 60_000;

/** How old a held message is before the sweep takes it up, so a turn's end or a start under way gets there first. */
export const HELD_SETTLE_MS = 30_000;

/**
 * How a revive for a held message that failed is tried again (rule 2.35): a
 * minute after the first failure, twice as long after each since, up to half
 * an hour, and refused after ten, about three hours in. A revive failing that
 * long meets a cause a person has to clear, such as a pool every account of
 * which is held, and the person's line then says so in words rather than
 * that the file will go. A kill switch or a revive hold counts no try, since
 * each lifts by a person's act: the next try waits the gap the counted tries
 * so far give, a minute where there are none. A start that comes up counts
 * them from none again.
 */
export const HELD_RETRY = { first: 60_000, cap: 30 * 60_000, tries: 10 };

/** A revive the start of which can never come up for this session: another Do holds its todo, or it has no conversation. */
function neverStarts(e: unknown): boolean {
  return e instanceof DoRefused || (e instanceof Error && e.message.startsWith("this session cannot be resumed"));
}

/** Refuse what this session holds, with afk's reason, on its line. */
async function refuse(sessionId: string, seqs: number[], reason: string): Promise<void> {
  await refuseHeld(sessionId, reason);
  await appendEvent(sessionId, HELD_REFUSED_EVENT, { seqs, reason });
}

/**
 * A revive for this session's held messages failed, or its start came up and
 * failed: the next try waits, and the messages are refused where it can never
 * start or the tries run out.
 */
export async function heldReviveFailed(sessionId: string, e: unknown): Promise<void> {
  const seqs = (await untoldHeldOf(sessionId)).map((m) => m.eventSeq);
  const why = e instanceof Error ? e.message : String(e);
  if (neverStarts(e)) return await refuse(sessionId, seqs, `the session can't be started again: ${why}`);
  const tries = await heldTryFailed(sessionId, HELD_RETRY, !isKillSwitchRefused(e) && !isReviveHeld(e));
  if (tries >= HELD_RETRY.tries) await refuse(sessionId, seqs, `afk tried ${tries} times to start the session again and couldn't: ${why}`);
}

/** What delivering needs beyond the store: the suite scripts the revive. */
export interface HeldWorld {
  revive: (sessionId: string, speaker: { id: string; name: string } | null) => Promise<unknown>;
}

const platformWorld: HeldWorld = {
  // A message of no words and no files is a held message's revive (`sendUserMessage`).
  revive: async (sessionId, speaker) => await (await import("./session-revives")).sessionRevives.resume(sessionId, { text: "", speaker }),
};

/** Why nothing can resume this session for its held messages, or null where something can. */
async function refusalOf(record: HarnessSession): Promise<string | null> {
  if (record.altitude === "todo") {
    const todo = await getTodo(record.attachId);
    if (!todo || todo.state !== "open") return HELD_REFUSALS.closed;
  }
  return isResumable(record) ? null : HELD_REFUSALS.noConversation;
}

/**
 * Deliver what this session holds: sent now where it is live and idle here,
 * left to its turn's end where it is in one, and otherwise its session
 * revived for it, or refused where nothing can resume. Whether it acted.
 */
export async function deliverHeld(sessionId: string, world: HeldWorld = platformWorld): Promise<boolean> {
  const live = liveSessions.get(sessionId);
  if (live && isLiveStatus(live.status)) return await live.sendHeldWhenIdle();
  // Its last life is over, so what it was told and never heard goes again.
  await untellUnheardHeld(sessionId);
  const waiting = await untoldHeldOf(sessionId);
  if (waiting.length === 0) return false;
  const record = await getSession(sessionId);
  if (!record) return false;
  const seqs = waiting.map((m) => m.eventSeq);
  const refusal = await refusalOf(record);
  if (refusal) {
    await refuse(sessionId, seqs, refusal);
    return true;
  }
  // Its line says so once a spell, however many tries the revive takes.
  if (await carryHeld(sessionId)) await appendEvent(sessionId, HELD_CARRIED_EVENT, { seqs });
  const { person } = await heldTyped(sessionId, seqs.at(-1)!);
  await world.revive(sessionId, person).catch(async (e: unknown) => await heldReviveFailed(sessionId, e));
  return true;
}

/** What a sweep tick needs of the world beyond the store. */
export interface HeldSweepWorld extends HeldWorld {
  settled: () => boolean;
}

const sweepWorld: HeldSweepWorld = {
  ...platformWorld,
  // Not while a restart's runners are still coming back (AFK-705): one revived beside the runner its adoption takes would be a second.
  settled: () => adoptionSettled(liveSessions.listLive().map((s) => s.id)),
};

/** One tick: deliver each session's held messages, each wrapped so one failing never stops the rest. The sessions acted on. */
export async function sweepHeld(world: HeldSweepWorld = sweepWorld, now = Date.now(), say: (msg: string) => void = () => {}): Promise<string[]> {
  if (!world.settled()) return [];
  const acted: string[] = [];
  for (const sessionId of await sessionsHolding(new Date(now - HELD_SETTLE_MS).toISOString(), new Date(now).toISOString())) {
    try {
      if (await deliverHeld(sessionId, world)) acted.push(sessionId);
    } catch (e) {
      say(`held messages: could not deliver session ${sessionId}'s (${e instanceof Error ? e.message : e})`);
    }
  }
  return acted;
}

/** The sweep's clock, started from `clocks.ts` beside the others. */
export const heldMessagesClock: ClockSpec = {
  name: "held messages sweep",
  everyMs: HELD_SWEEP_MS,
  // A held message is a person's act, so its delivery wakes the session on the integration tier too, as an answer's does (AFK-2459).
  carriesActs: true,
  tick: async () => void (await sweepHeld(sweepWorld, Date.now(), log.said("held-messages-sweep"))),
};
