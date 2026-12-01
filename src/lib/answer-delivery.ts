import { droppedBy } from "./deferred-questions";
import { afkCallsAside, afkCallWorldOn, type ToldAnswer } from "./afk-call-answers";
import type { DeferredQuestion } from "./domain/cards";
import { type HarnessSession, isRoleJob } from "./domain/sessions";
import { type Todo, BY_PLATFORM } from "./domain/todos";
import { livePresence } from "./live-presence";
import type { LiveSessionFace } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { outsideCall } from "./call-via";
import { outsideRequest } from "./request-note";
import { type OwedAnswers, owedAnswers, answeredOn, answeredPayload, heldAnswersSaid, toldInFor } from "./owed-answers";
import { type ReachRun, type ReachResult, reachRun } from "./reach-run";
import { ROLE_COPY } from "./role-copy";
import { hasControl, showsBrowser } from "./screens";
import { waitsOnItsOwnEnd } from "./session-reach";
import { newerCardOn } from "./newer-card";
import { untoldHeldAnswersFor, untoldHeldAnswersOfSession, heldQuestionsOfSession, untoldDeferredAnswersFor, untoldDeferredAnswersOfSession, openDeferredQuestionsOfSession, markDeferredUntold, markDeferredSpent, spendDeferredCard, openDeferredQuestionsFor } from "./store/bound/deferred-questions";
import { untoldDoMessagesFor } from "./store/bound/do-messages";
import { listDeliveries } from "./store/bound/deliveries";
import { fixtureAccept } from "./proof-session";
import { nudgeClock } from "./clock";
import { PROMOTE_CLOCK } from "./afk-jobs";
import { listDocsFor } from "./store/bound/docs";
import { getTodo, markAnswersDue, setTodoWait } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { type PlatformText, type AnsweredOn, originSittingAnswersMessage, standingInForAnswers, wakeTitle } from "./wakes";

/**
 * Answers carried to the session that asked (AFK-528, AFK-588, AFK-589),
 * moved out of `session-manager.ts` by AFK-5222 (SM5 of AFK-5132's plan):
 * what the user answered of a stored question, and what a holder settled,
 * told to a live Do or stamped due for the ready sweep, and an origin's
 * stored answers told to it, live or revived.
 */

/** The nudge the ready sweep's clock leaves here when it starts (`readyClock`), on `globalThis` as the clock is. */
const sweepNudge = globalThis as unknown as { __afkNudgeReadySweep?: () => void };

/**
 * Each Do kept running for its browser (AFK-10488), and when someone last
 * watched it or held its control: on `globalThis`, one per process, since
 * `wait_for`'s route bundle arms a keep the clocks' copy checks and the
 * turn end's arms again (Verification standard 2.15).
 */
const screenKeeps = ((globalThis as unknown as { __afkScreenKeeps?: Map<string, { todoId: string; quietSince: number; timer: ReturnType<typeof setInterval> }> }).__afkScreenKeeps ??= new Map());

/** Whether a Do is kept running for its browser now (AFK-10488). */
export function keptForScreens(doSessionId: string): boolean {
  return screenKeeps.has(doSessionId);
}

/** The store as setting a role's accepted Delivery items aside reads it (AFK-12333). */
const afkCallWorld = afkCallWorldOn({ listDeliveries, markDeferredSpent, fixtureAccept });

export class AnswerDelivery {
  private claimTold(...args: Parameters<OwedAnswers["claimTold"]>): ReturnType<OwedAnswers["claimTold"]> {
    return owedAnswers.claimTold(...args);
  }
  private heldAnswersFor(...args: Parameters<OwedAnswers["heldAnswersFor"]>): ReturnType<OwedAnswers["heldAnswersFor"]> {
    return owedAnswers.heldAnswersFor(...args);
  }
  private get live(): Map<string, LiveSessionFace> {
    return liveSessions.live;
  }
  private newerCardOn(...args: Parameters<typeof newerCardOn>): ReturnType<typeof newerCardOn> {
    return newerCardOn(...args);
  }
  private parkedDoOf(...args: Parameters<OwedAnswers["parkedDoOf"]>): ReturnType<OwedAnswers["parkedDoOf"]> {
    return owedAnswers.parkedDoOf(...args);
  }
  private reach(...args: Parameters<ReachRun["reach"]>): Promise<ReachResult> {
    return reachRun.reach(...args);
  }
  private sittingAnswersFor(...args: Parameters<OwedAnswers["sittingAnswersFor"]>): ReturnType<OwedAnswers["sittingAnswersFor"]> {
    return owedAnswers.sittingAnswersFor(...args);
  }
  private userPresent(sessionId: string): boolean {
    return livePresence.userPresent(sessionId);
  }

  /**
   * A message to the Do on this todo carrying answers (AFK-548's shared
   * shape for `deliverSittingAnswers` and `deliverHeldAnswers`): a platform
   * message where it is live — `starting` included. Where it has parked,
   * nothing revives it here any more (AFK-589): its answers are stamped due
   * and the ready sweep is nudged, which revives it with them as a due
   * rest, counted against both caps and the load hold and ahead of new
   * Ready work — `"due"`, and the answers stay untold until that revive
   * tells them. Nobody waits on a parked Do's reply, and an origin
   * answering several at once would otherwise run its product past its
   * cap. Null where no Do can hear it: none ever ran, the todo left
   * Activity, or the user ended the Do by hand.
   */
  private async tellDo(
    todo: Todo,
    record: HarnessSession,
    /** The answers, claimed told (AFK-654) — read only where they are sent now; null where another claimed them first. */
    claim: () => Promise<{ message: PlatformText; event: { type: string; payload: unknown }; rows: DeferredQuestion[] } | null>,
    /**
     * Answered on the Do's own page (AFK-886): where it is live, the turn
     * they start is the user's. A parked Do's due answers wait for the
     * sweep, by when the user may be gone, so they are told as a card's.
     */
    here = false,
  ): Promise<LiveSessionFace | "due" | null> {
    let rows: DeferredQuestion[] = [];
    const reached = await this.reach(
      { doOf: todo, record },
      async () => {
        const answers = await claim();
        rows = answers?.rows ?? [];
        return answers ? [answers] : null;
      },
      {
        ifLive: "tell",
        standIn: "none",
        byHand: "refuse",
        needs: "handle",
        offActivity: "parked",
        parked: "due",
        prime: (s) => {
          if (here) s.answeredHere(rows.findLast((r) => r.answeredBy)?.answeredBy?.id ?? null);
        },
      },
    );
    return "told" in reached ? reached.told : "held" in reached ? reached.held : "due" in reached ? "due" : null;
  }

  /**
   * Hand the Do on this todo what the role settled of what was held for it
   * (AFK-555), `deliverSittingAnswers`' twin: a platform message where it is
   * live; where it has parked, its answers are due and the ready sweep
   * revives it with them, inside the caps (AFK-589). Left untold where no
   * Do can hear it — none ever ran, the todo left Activity, or the user
   * ended the Do by hand.
   */
  async deliverHeldAnswers(todoId: string): Promise<boolean> {
    const todo = await getTodo(todoId);
    if (!todo || todo.state !== "open") return false;
    if ((await untoldHeldAnswersFor(todo.id)).length === 0) return false;
    const record = await this.parkedDoOf(todo.id);
    if (!record) return false;
    return !!(await this.tellDo(todo, record, async () => await this.heldAnswersFor(todo, true, record.id)));
  }

  /**
   * Hand the Do on this todo what the user answered of what it stored — at
   * the sitting (AFK-528) or on its stored card (AFK-588) — every answer it has not yet been told, in one message. A live Do hears
   * it as a platform message; a parked one's answers are due, and the ready
   * sweep revives it with them inside the caps, ahead of new Ready work
   * (AFK-589). Left untold where no Do can hear it — none ever ran, the
   * todo left Activity, or the user ended the Do by hand, which an answer
   * does not overturn — so the answer stays on its question for whoever
   * reads it.
   *
   * `here`: the user answered on the Do's own page (AFK-886). A live Do's
   * turn is then the user's, and it is told so; a parked one's wait for the
   * sweep, and are told as a card's.
   *
   * Never into a session still starting, whose spawn may yet fail, nor one
   * finishing (AFK-1137), idle between its last result and its process
   * ending: held for that turn's end, or for the revive. A Do mid-turn hears
   * it at once, as it hears a role's or origin's (`deliverHeldAnswers`).
   */
  async deliverSittingAnswers(todoId: string, here = false): Promise<boolean> {
    const todo = await getTodo(todoId);
    if (!todo || todo.state !== "open") return false;
    if ((await untoldDeferredAnswersFor(todo.id)).length === 0) return false;
    const record = await this.parkedDoOf(todo.id);
    if (!record) return false;
    const session = this.live.get(record.id);
    if (session && (session.status === "starting" || session.holdsWordsForTurnEnd())) {
      session.whenTurnEnds("sitting-answers", () => this.deliverSittingAnswers(todoId, here));
      return true;
    }
    return !!(await this.tellDo(todo, record, async () => await this.sittingAnswersFor(todo, true, here, record.id), here));
  }

  /**
   * Hand an exploration, a pass or a role what the user answered of what it
   * stored — at the sitting (AFK-530) or on its stored card (AFK-588) — as
   * `deliverSittingAnswers` does a Do: a platform message where it is
   * live, a revive outside any cap where it has ended. Left untold where the
   * user ended it by hand — that ending withdrew what was still open, and an
   * answer does not overturn it — or it never recorded a CLI session.
   *
   * `here`: the user answered on this session's own page (AFK-886), so the
   * turn the answer starts is theirs, live or revived — it is delivered now,
   * in their request — and it is told so.
   *
   * Never into a session still starting, whose spawn may yet fail, nor one
   * finishing (AFK-2018), whose stream has closed: it is told as that turn
   * or that session ends.
   *
   * Every answer waits in the store until it is claimed told (AFK-3613), so
   * a turn end held in a server's memory that a restart took is told by
   * the adoption, the next start or revive, or the origin answers sweep,
   * which passes `waitsForPool` so a role on a wholly held pool is brought
   * up by nobody and its answers wait for its next tick.
   */
  async deliverOriginAnswers(sessionId: string, here = false, opts: { waitsForPool?: boolean } = {}): Promise<boolean> {
    const owed = await this.owedOf(sessionId, here);
    if (!owed) return false;
    const { record, standing } = owed;
    const holding = this.live.get(record.id);
    if (holding && (holding.status === "starting" || holding.holdsWordsForTurnEnd())) {
      holding.whenTurnEnds("origin-answers", () => this.deliverOriginAnswers(sessionId, here, opts));
      return true;
    }
    // A standing role's session that cannot be revived — the user ended it
    // by hand, or it left no resume handle — is reached as its role
    // (AFK-1018): a live session of the role, or a fresh one, hears the
    // answers, since the role answers as the role. Anyone else is left
    // untold, as before.
    const ref = record.ref ?? record.title;
    // Claimed before they are sent (AFK-654), as a Do's are (`claimTold`),
    // and before a fresh session of its role is made to hear them.
    // The message they go in, where the session is live here (AFK-10649).
    const toldIn = toldInFor(sessionId);
    const untold: ToldAnswer[] = await this.claimTold(standing, sessionId, toldIn);
    if (untold.length === 0) return false;
    let on: AnsweredOn = "card";
    const reached = await this.reach(
      { session: record },
      async (to) => {
        const stillOpen = (await openDeferredQuestionsOfSession(sessionId)).filter((q) => q.todoId === null).length;
        on = answeredOn(here);
        const dropped = await droppedBy(untold);
        const answers = originSittingAnswersMessage(ref, untold, stillOpen, on, dropped);
        const job = to.record.job;
        // A record is the session's own and so off a fresh session's lists: the
        // note names it, so the stand-in can settle its "asked" lines.
        const records = to.as !== "self" ? (await listDocsFor({ sessionId: record.id })).filter((d) => d.record) : [];
        const message =
          to.as !== "self" && isRoleJob(job) ? standingInForAnswers(ref, ROLE_COPY[job].self, records, answers) : answers;
        return [{ message, event: { type: "sitting_answered", payload: answeredPayload(untold, dropped, on) }, rows: untold, toldIn }];
      },
      {
        ifLive: "tell",
        standIn: "none",
        byHand: "asRole",
        needs: "handle",
        title: wakeTitle(`Answers for ${ref}`),
        prime: (s) => {
          if (on === "here") s.answeredHere(untold.findLast((r) => r.answeredBy)?.answeredBy?.id ?? null);
        },
        // A stand-in finishing (AFK-2018): what was claimed goes back, and
        // this delivery runs whole again once it has gone, claiming afresh.
        key: "origin-answers",
        again: () => this.deliverOriginAnswers(sessionId, here, opts),
        waitsForPool: opts.waitsForPool,
      },
    );
    if ("held" in reached) {
      for (const q of untold) await markDeferredUntold(q.id);
      return true;
    }
    const session = "told" in reached ? reached.told : "woke" in reached ? reached.woke : null;
    if (!session) {
      for (const q of untold) await markDeferredUntold(q.id);
      return false;
    }
    // Where it never comes up, `reach` puts them back untold, for its next
    // start or the sweep (AFK-548, AFK-3613).
    return true;
  }

  /**
   * A session's untold answers to tell now, with its record; null where there
   * are none. A role's Accept whose call afk's tick makes is kept back, waking
   * nobody (AFK-12333), and one given on its own page, whose turn is the
   * person's, is told at once.
   */
  private async owedOf(sessionId: string, here: boolean): Promise<{ record: HarnessSession; standing: ToldAnswer[] } | null> {
    const listed = await this.settleSuperseded((await untoldDeferredAnswersOfSession(sessionId)).filter((q) => q.todoId === null));
    if (listed.length === 0) return null;
    const record = await getSession(sessionId);
    if (!record) return null;
    const standing = isRoleJob(record.job) && !here ? await afkCallsAside(listed, afkCallWorld) : listed;
    // What waits for afk's call is judged by the promotion tick now, rather than at its next tick.
    if (standing.length < listed.length) nudgeClock(PROMOTE_CLOCK);
    return standing.length > 0 ? { record, standing } : null;
  }

  /**
   * Hand an exploration, a pass or a role what a holder settled of what it
   * held for it (AFK-7627), as `deliverOriginAnswers` hands it what the
   * user answered: a platform message where it is live, a revive outside
   * any cap where it has ended, and a standing role ended by hand reached as
   * its role. Never into a session still starting or finishing: told as
   * that turn or that session ends. Every answer waits in the store until
   * it is claimed told, so the origin answers sweep tells what a lost
   * server or a failed revive left.
   */
  async deliverSessionHeldAnswers(sessionId: string, opts: { waitsForPool?: boolean } = {}): Promise<boolean> {
    const listed = await untoldHeldAnswersOfSession(sessionId);
    if (listed.length === 0) return false;
    const record = await getSession(sessionId);
    if (!record) return false;
    const holding = this.live.get(record.id);
    if (holding && (holding.status === "starting" || holding.holdsWordsForTurnEnd())) {
      holding.whenTurnEnds("held-answers", () => this.deliverSessionHeldAnswers(sessionId, opts));
      return true;
    }
    const ref = record.ref ?? record.title;
    const toldIn = toldInFor(sessionId);
    const untold = await this.claimTold(listed, sessionId, toldIn);
    if (untold.length === 0) return false;
    const reached = await this.reach(
      { session: record },
      async (to) => {
        const said = await heldAnswersSaid(ref, untold, (await heldQuestionsOfSession(sessionId)).length, false);
        const job = to.record.job;
        const records = to.as !== "self" ? (await listDocsFor({ sessionId: record.id })).filter((d) => d.record) : [];
        const message =
          to.as !== "self" && isRoleJob(job) ? standingInForAnswers(ref, ROLE_COPY[job].self, records, said.message) : said.message;
        return [{ ...said, message, toldIn }];
      },
      {
        ifLive: "tell",
        standIn: "none",
        byHand: "asRole",
        needs: "handle",
        title: wakeTitle(`Answers for ${ref}`),
        key: "held-answers",
        again: () => this.deliverSessionHeldAnswers(sessionId, opts),
        waitsForPool: opts.waitsForPool,
      },
    );
    if ("held" in reached) {
      for (const q of untold) await markDeferredUntold(q.id);
      return true;
    }
    const session = "told" in reached ? reached.told : "woke" in reached ? reached.woke : null;
    if (!session) {
      for (const q of untold) await markDeferredUntold(q.id);
      return false;
    }
    return true;
  }

  /**
   * Tell a stored question's asker what was answered (AFK-588): a Do's
   * answers go to its todo's Do (`deliverSittingAnswers`), anyone else's to
   * the session that asked (`deliverOriginAnswers`). The one dispatch every
   * site that settles a stored question uses — the Inbox's answer, a
   * withdrawal, and the subject sweep — so none decides it again.
   */
  async deliverAnswersOf(q: Pick<DeferredQuestion, "todoId" | "sessionId">, here = false): Promise<boolean> {
    return q.todoId ? await this.deliverSittingAnswers(q.todoId, here) : await this.deliverOriginAnswers(q.sessionId, here);
  }

  /**
   * Of these untold answers, those still the user's latest word (AFK-3613).
   * An answered card is superseded where any session stored a card on the
   * same subject (`cardSubject`) after it was answered: that card is what
   * the user decides now, a Decline included, so an older Accept told late —
   * by an adoption, a start or the sweep — would act past it. It is settled
   * without telling: claimed told and its card spent, as a moved card's
   * Accept is voided (AFK-3074).
   */
  private async settleSuperseded(answers: DeferredQuestion[]): Promise<DeferredQuestion[]> {
    const standing: DeferredQuestion[] = [];
    for (const q of answers) {
      const newer = await this.newerCardOn(q);
      if (!newer) {
        standing.push(q);
        continue;
      }
      if (await markDeferredSpent(q.id)) {
        await spendDeferredCard(q.id);
        log.info("session-manager", `card ${q.id}'s answer is settled untold: card ${newer.id} asked the same since`);
      }
    }
    return standing;
  }

  /**
   * The ready sweep's retry of answers a failed revive left untold
   * (AFK-548): the sitting's first, then a role's. Since AFK-589 this only
   * stamps them due again, should the failed revive's put-back have lost
   * the stamp; the revive itself is the due-rest pass's, inside the caps,
   * paced by the todo's backoff. Whether anything was owed.
   */
  async retryAnswers(todoId: string): Promise<boolean> {
    const sitting = await this.deliverSittingAnswers(todoId);
    const held = await this.deliverHeldAnswers(todoId);
    // Words saved for it (AFK-1649) are stamped due again the same way, but
    // for a Do still waiting on its own landing or Verify, whose end tells
    // them (AFK-5119).
    const todo = await getTodo(todoId);
    const saved = (await untoldDoMessagesFor(todoId)).length > 0 && !(todo && waitsOnItsOwnEnd(todo));
    if (saved) {
      await markAnswersDue(todoId);
      sweepNudge.__afkNudgeReadySweep?.();
    }
    return sitting || held || saved;
  }

  /**
   * The floor under a deferral (AFK-528): park this Do where it ended its
   * turn with stored questions of its own still out and no wait written —
   * the same park `wait_for({ sitting: true })` writes: on the sitting, or
   * on its stored card where the product holds none (AFK-588). False, and
   * nothing written, where there is nothing out, the Do named a wait or a
   * rest of its own, or the user was in the turn that just ended; nor where
   * Screens offers its browser (AFK-10488), since the park would end its pod
   * and the browser with it, so it stays running and hears the answer live.
   */
  async parkOnSitting(doSessionId: string, todoId: string): Promise<boolean> {
    if (this.userPresent(doSessionId)) return false;
    if (await showsBrowser(doSessionId)) {
      this.keepForScreens(doSessionId, todoId);
      return false;
    }
    return await this.writeCardWait(todoId);
  }

  /** The stored card's wait on the todo (AFK-588), where it holds no wait or rest and has questions out. */
  private async writeCardWait(todoId: string): Promise<boolean> {
    const todo = await getTodo(todoId);
    if (!todo || todo.state !== "open" || todo.waitOn || todo.restAt) return false;
    const open = await openDeferredQuestionsFor(todo.id);
    if (open.length === 0) return false;
    const named = open.map((q) => q.header ?? q.question).join("; ");
    // A Do's question is a stored card on every product (AFK-687).
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: `your answer to: ${named}`.slice(0, 200) });
    return true;
  }

  /**
   * Keep a Do running on its stored Question while Screens offers its
   * browser (AFK-10488), with an end of its own: a check every
   * `SCREEN_KEEP_CHECK_MS` parks it as `parkOnSitting` would once its
   * browser is no longer offered, or once it has sat `SCREEN_KEEP_MS` idle
   * with nobody watching it and nobody holding control. The keep goes, parking
   * nothing, once the Do has no Question out, holds a wait, or has ended.
   * Armed again by each turn end that keeps it, and by an adoption.
   */
  keepForScreens(doSessionId: string, todoId: string, now = Date.now()): void {
    const kept = screenKeeps.get(doSessionId);
    if (kept) {
      // A turn that ends kept again starts its quiet afresh: its Question may be new.
      kept.quietSince = now;
      return;
    }
    // Outside the call or request that armed it (Verification standard 2.44):
    // each check is the keep's own, never a wait_for call's long after it answered.
    const timer = outsideCall(() =>
      outsideRequest(() =>
        setInterval(() => void this.checkScreenKeep(doSessionId).catch((e) => log.warn("answer-delivery", `screen keep for ${doSessionId}`, e)), SCREEN_KEEP_CHECK_MS),
      ),
    );
    timer.unref?.();
    screenKeeps.set(doSessionId, { todoId, quietSince: now, timer });
  }

  private dropScreenKeep(doSessionId: string): void {
    const keep = screenKeeps.get(doSessionId);
    if (keep) clearInterval(keep.timer);
    screenKeeps.delete(doSessionId);
  }

  /** One check of a Do kept for its browser: whether it still is, and its park where its end has come. */
  async checkScreenKeep(doSessionId: string, now = Date.now()): Promise<"kept" | "parked" | "dropped"> {
    const keep = screenKeeps.get(doSessionId);
    if (!keep) return "dropped";
    const session = this.live.get(doSessionId);
    const todo = await getTodo(keep.todoId);
    if (!session || session.status === "ended" || session.status === "error" || !todo || todo.state !== "open" || todo.waitOn || todo.restAt || (await openDeferredQuestionsFor(todo.id)).length === 0) {
      this.dropScreenKeep(doSessionId);
      return "dropped";
    }
    if (session.status !== "idle" || session.watched || hasControl(doSessionId)) {
      keep.quietSince = now;
      return "kept";
    }
    if ((await showsBrowser(doSessionId)) && now - keep.quietSince < SCREEN_KEEP_MS) return "kept";
    this.dropScreenKeep(doSessionId);
    if (!(await this.writeCardWait(keep.todoId))) return "dropped";
    log.info("answer-delivery", `${doSessionId} was kept running for its browser and is parked on its stored Question now`);
    session.endAfterTurn();
    return "parked";
  }
}

/** How often a Do kept running for its browser is checked (AFK-10488). */
export const SCREEN_KEEP_CHECK_MS = 60_000;

/**
 * How long a Do kept running for its browser waits idle with nobody watching
 * it and nobody holding control before it parks (AFK-10488): its pod and Do
 * slot are what queued work, Verifies among them, waits on (AFK-892), and
 * half an hour covers a person who opens the Question in their Inbox and
 * then Screens, while a Question nobody has looked at for that long is
 * answered as well by a revive, at the cost of the browser's page.
 */
export const SCREEN_KEEP_MS = 30 * 60_000;

export const answerDelivery = new AnswerDelivery();
