import { type AnswerDelivery, answerDelivery } from "./answer-delivery";
import type { SessionEvent } from "./domain/chrome-status";
import type { EffortLevel } from "./domain/effort";
import type { SessionJob } from "./domain/jobs";
import type { HarnessSession } from "./domain/sessions";
import { type HeldAnswers, heldAnswers } from "./held-answers";
import type { LiveSessionFace, UserInput } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { dialsFor, modelScopeOf } from "./model-dials";
import type { SessionSpec } from "./session-spec";
import { settleRoleStart } from "./role-start-watch";
import { didNotStartLine, lostConversation } from "./start-failure";
import { clearStartFailure, getTodo, recordStartFailure } from "./store/bound/products";
import { appendSessionEvent, forgetSessionCliId, getSession } from "./store/bound/sessions";
import { startErrorWords } from "./start-error";

/**
 * Launching a session and settling its start (AFK-548), moved out of
 * `session-manager.ts` by AFK-5224 (SM7 of AFK-5132's plan): the one path
 * to a new CLI process, and what every start and revive does once that
 * process is up or has failed. Above `held-answers.ts` and
 * `answer-delivery.ts`, and below `session-revives.ts` and
 * `session-starts.ts`, which import it.
 */

/**
 * How long a person's own request waits on another session (AFK-4709): a
 * lingering process taken for their message or Start, or a Do's runner
 * spared at boot that a Start revives. Well inside the door's cut, 15 s on a
 * hub (Verification standard 2.33), so past it they hear why in words
 * rather than the door's 504. Every take seen ended within about 4.4 s.
 */
export const PERSON_WAIT_MS = 8_000;


/**
 * How a live session is made (AFK-5224): the manager hands its swappable
 * `liveSession` in as it loads, with `setSessionFactory`. `LiveSession`'s
 * core, `live-session.ts`, sits above this module, since it composes the
 * concerns that load this one (AFK-5226), so a plain import would close a
 * cycle, and this stays a seam.
 */
export interface SessionFactory {
  liveSession(id: string, specFactory: () => Promise<SessionSpec>): LiveSessionFace;
}

// On `globalThis`, as `session-factories.ts` keeps its factories (AFK-5974):
// Next bundles a module once per bundle, so a route that loads this module
// without the manager still finds what the manager set in another bundle.
// The first copy of the manager to load wires it, and a later one leaves it.
const g = globalThis as unknown as { __afkSessionFactory?: SessionFactory };

/** The manager hands its factory in as it loads (AFK-5224). */
export function setSessionFactory(factory: SessionFactory): void {
  g.__afkSessionFactory ??= factory;
}

function sessionFactory(): SessionFactory {
  const handed = g.__afkSessionFactory;
  if (!handed) throw new Error("SessionFactory is not wired, so no session can be made: session-manager.ts sets it with setSessionFactory as it loads, and the boot loads it at takeover");
  return handed;
}

export class SessionLauncher {
  /** How long a person's own request waits on another session: `PERSON_WAIT_MS`, which tests shorten (AFK-4709). */
  personWaitMs = PERSON_WAIT_MS;

  /** How a live session is made: the manager's `liveSession`, which tests swap. */
  liveSession(id: string, specFactory: () => Promise<SessionSpec>): LiveSessionFace {
    return sessionFactory().liveSession(id, specFactory);
  }
  private setLive(session: LiveSessionFace): void {
    liveSessions.set(session);
  }
  private deliverHeldTo(session: LiveSessionFace): ReturnType<HeldAnswers["deliverHeldTo"]> {
    return heldAnswers.deliverHeldTo(session);
  }
  private deliverOriginAnswers(...args: Parameters<AnswerDelivery["deliverOriginAnswers"]>): ReturnType<AnswerDelivery["deliverOriginAnswers"]> {
    return answerDelivery.deliverOriginAnswers(...args);
  }
  private deliverSittingAnswers(...args: Parameters<AnswerDelivery["deliverSittingAnswers"]>): ReturnType<AnswerDelivery["deliverSittingAnswers"]> {
    return answerDelivery.deliverSittingAnswers(...args);
  }
  private deliverHeldAnswers(...args: Parameters<AnswerDelivery["deliverHeldAnswers"]>): ReturnType<AnswerDelivery["deliverHeldAnswers"]> {
    return answerDelivery.deliverHeldAnswers(...args);
  }
  // As the manager's own `appendEvent`.
  private async appendEvent(sessionId: string, type: string, payload: unknown): Promise<SessionEvent> {
    const live = liveSessions.live.get(sessionId);
    return live ? await live.record(type, payload) : await appendSessionEvent(sessionId, type, payload);
  }

  /**
   * The single private path to a new CLI process.
   *
   * An explicit `model` is this one session's and goes no further — it is
   * what a pre-session picker sends. Without one the chain answers, from the
   * job this start is doing, in the scope it is on: see `dialsFor`.
   */
  async launch(
    record: HarnessSession,
    specFactory: () => Promise<SessionSpec>,
    firstPrompt: UserInput | undefined,
    opts: {
      model?: string;
      effort?: EffortLevel | null;
      job: SessionJob;
    },
    // Anything said to the session before it spawns — a route's platform
    // message (AFK-556), as `revive`'s callback does for a revival.
    before?: (session: LiveSessionFace) => void | Promise<void>,
  ): Promise<LiveSessionFace> {
    const id = record.id;
    const session = this.liveSession(id, specFactory);
    session.bornAs(record);
    this.setLive(session);
    await before?.(session);
    // Both dials the same way, and note the asymmetry `undefined` carries for
    // effort: it means "nothing said, read the chain", where `null` is a
    // human saying Auto on this one session. A start with no composer behind
    // it — every button on a todo — says nothing and gets the
    // chain, which is the whole point of there being one.
    const dials = await dialsFor(opts.job, await modelScopeOf(record), { model: opts.model, effort: opts.effort });
    void session.start(firstPrompt, dials.model ?? undefined, dials.effort);
    await this.watchStart(session);
    // A role's session, whoever started it, is handed what was held for its
    // job (AFK-555) — behind its first prompt, since `start` holds platform
    // messages there.
    await this.deliverHeldTo(session);
    return session;
  }

  /**
   * What every start and revive does once its process is up or has failed
   * (AFK-548). A Do that failed leaves the line its card reads, and the
   * count the retry backs off on, on its todo; one that came up clears both
   * and hears whatever answers a failed revive left untold. An origin hears
   * every answer the store holds untold for it once it is up (AFK-3613).
   *
   * A revive Claude Code answered with "No conversation found" for the very
   * handle it resumed (AFK-2212) forgets that handle, and its transcript says
   * so: the session is cold from then on, so no wake revives it again — an
   * exploration is gone to every route, a role is started afresh, a parked
   * Do is demoted with the reason on its card — where every wake had been
   * failing the same way, once an hour, for good.
   *
   * A product role's start is counted (AFK-12149, `settleRoleStart`): one
   * that failed adds to the backoff its wakes wait out, and one that came
   * up clears it.
   */
  async watchStart(session: LiveSessionFace): Promise<void> {
    const row = await getSession(session.id);
    if (!row) return;
    const todoId = row.altitude === "todo" && row.mode === "do" ? row.attachId : null;
    const handle = row.cliSessionId;
    void session.startOutcome.then(async (outcome) => {
      try {
        if (!outcome.up && "why" in outcome && handle && lostConversation(outcome.why) === handle) {
          if (await forgetSessionCliId(row.id, handle)) await this.appendEvent(row.id, "conversation_lost", { handle });
        }
        await settleRoleStart(row, outcome).catch((e) => log.error("role-starts", `could not count ${session.id}'s start`, e));
        if (todoId === null) {
          // Whatever it is owed, read from the store (AFK-3613): what a
          // failed revive put back (AFK-548), and a turn end held on a
          // server that has since gone.
          if (outcome.up) await this.deliverOriginAnswers(session.id);
        } else if (outcome.up) {
          const failed = (await getTodo(todoId))?.startFailedAt;
          await clearStartFailure(todoId);
          if (failed) {
            await this.deliverSittingAnswers(todoId);
            await this.deliverHeldAnswers(todoId);
          }
        } else if ("why" in outcome) {
          await recordStartFailure(todoId, didNotStartLine(await startErrorWords(outcome.why)));
        }
      } catch (e) {
        log.error("session-manager", `could not settle ${session.id}'s start`, e);
      }
    });
  }

}

export const sessionLauncher = new SessionLauncher();
