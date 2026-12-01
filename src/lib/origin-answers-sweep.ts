import type { ClockSpec } from "./clock";
import { sessionsOwedAnswers } from "./store/bound/deferred-questions";
import { adoptionSettled } from "./adoption-grace";
import { answerDelivery } from "./answer-delivery";
import { liveSessions } from "./live-sessions";
import { log } from "./log";

/**
 * The origin answers sweep (AFK-3613): an answer the user gave to what a
 * role, a pass or an exploration stored is told by its answer, at its
 * session's turn end, or at its next start. A telling held for a turn end
 * lives in a server's memory, and a restart takes it; a revive that never
 * came up puts its answers back untold, and nothing starts an ended session
 * again by itself. So this tells again whatever the store still holds
 * untold for a session with no todo. A Do's answers are its todo's, which
 * the ready sweep's revive tells (AFK-1137).
 *
 * Ten minutes, as the amendment retry: the tellings above catch nearly
 * everything, and a board with nothing untold costs one store read a tick.
 * A role on a wholly held pool is brought up by nobody (`waitsForPool`,
 * AFK-3510), so its answers wait for a tick after an account is back. Only
 * answers given in the last week are read, so one no session can hear — an
 * exploration the user ended by hand — stops being tried.
 */
export const ORIGIN_ANSWERS_SWEEP_MS = 10 * 60 * 1000;

/** How far back an untold answer is still told. */
export const ORIGIN_ANSWERS_WINDOW_MS = 7 * 86_400_000;

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface OriginAnswersWorld {
  settled: () => boolean;
  deliver: (sessionId: string) => Promise<boolean>;
}

const platformWorld: OriginAnswersWorld = {
  // Not while a restart's runners are still coming back (AFK-705): one
  // revived beside the runner its adoption takes would be a second.
  settled: () => adoptionSettled(liveSessions.listLive().map((s) => s.id)),
  // What the user answered, and what a holder settled of what was held (AFK-7627).
  deliver: async (sessionId) => {
    const user = await answerDelivery.deliverOriginAnswers(sessionId, false, { waitsForPool: true });
    const held = await answerDelivery.deliverSessionHeldAnswers(sessionId, { waitsForPool: true });
    return user || held;
  },
};

/** One tick: tell each session with no todo what the store holds untold for it, each wrapped so one failing never stops the rest. */
export async function sweepOriginAnswers(
  world: OriginAnswersWorld = platformWorld,
  now = Date.now(),
  log: (msg: string) => void = () => {},
): Promise<string[]> {
  if (!world.settled()) return [];
  const told: string[] = [];
  for (const sessionId of await sessionsOwedAnswers(new Date(now - ORIGIN_ANSWERS_WINDOW_MS).toISOString())) {
    try {
      if (await world.deliver(sessionId)) told.push(sessionId);
    } catch (e) {
      log(`origin answers: could not tell session ${sessionId} its answers (${e instanceof Error ? e.message : e})`);
    }
  }
  return told;
}

/** The sweep's clock, started from `clocks.ts` beside the others. */
export const originAnswersClock: ClockSpec = {
  name: "origin answers sweep",
  everyMs: ORIGIN_ANSWERS_SWEEP_MS,
  // An answer is a person's act, so its telling wakes the session on the integration tier too (AFK-2459).
  carriesActs: true,
  tick: async () => void (await sweepOriginAnswers(platformWorld, Date.now(), log.said("origin-answers-sweep"))),
};
