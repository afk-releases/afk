import { adoptionSettled, awaitingAdoption } from "./adoption-grace";
import { outsideCall } from "./call-via";
import { type AnswerDelivery, answerDelivery } from "./answer-delivery";
import type { QuestionImages } from "./asset-ingest";
import { COMMAND_PLACED } from "./command-outcome";
import { COMMAND_ANSWERS, type DeferredQuestion, designPinLink, HELD_FOR_ORIGIN } from "./domain/cards";
import type { SessionEvent } from "./domain/chrome-status";
import { JOB_PROFILE } from "./job-profiles";
import type { RoleJob } from "./domain/jobs";
import { isRoleJob, isLiveStatus, backstopRest, type HarnessSession, type SessionStatus } from "./domain/sessions";
import { type TodoWait, BY_PLATFORM, type Todo } from "./domain/todos";
import { mayJoinEpics, FOUND_WORK_EPIC_REFUSAL } from "./found-work";
import { answerText } from "./grill";
import type { LiveSessionFace } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { keptForLostAsk } from "./lost-call-tells";
import { log } from "./log";
import { type HeldDraftFate, isDraftCard, draftCard, madeDraft, settleHeldDraft } from "./loose-end-drafts";
import { planSettle, questionName, resolveRoutedName, routedNames, NOTHING_APPLIED, type SettleApply, type SettleForward, type SettleNotApplied } from "./origin-settle";
import { holderOf } from "./owed-answers";
import { askedRoleMessage, roleRoutedQuestionsMessage } from "./preambles";
import { storedFields, heldOnFor } from "./question-routes";
import { mayRead, callerFor, reachRefusal } from "./reach";
import { reachRun, type ReachRun, type ReachResult, ROUTE_SETTLE_MS } from "./reach-run";
import { ROLE_COPY } from "./role-copy";
import { cantStartParkLine } from "./role-start-dos";
import { isReviving } from "./revives-in-flight";
import { originRef } from "./session-rows";
import { deferQuestion, holdQuestion, heldQuestionsFor, cardHeldQuestion, getDeferredQuestion, undeliveredHeldQuestions, withdrawDeferredQuestion, markHeldDelivered, rehold, heldQuestionsDeliveredTo, settleHeldQuestion, dropHeld, goneHolders } from "./store/bound/deferred-questions";
import { forwardKinds, kindOf, kindsPayload } from "./route-policy";
import { getEpic } from "./store/bound/epics";
import { getTodo, setTodoWait, getProduct } from "./store/bound/products";
import { appendSessionEvent, getSession, getSessionByRef, listLimitedSessions, listSessionsFor, routeHolder, routedTo, settledLiveSince } from "./store/bound/sessions";
import type { AskQuestionSpec, OriginAnswerItem } from "./question-types";
import { wakeTitle } from "./wakes";
import { handClickOps } from "./click-ops-switch";

/**
 * Questions held for a role or an origin while their Do is parked (AFK-555,
 * AFK-589), and an origin's answers to a Do's questions (AFK-178), moved
 * out of `session-manager.ts` by AFK-5222 (SM5 of AFK-5132's plan): holding
 * a batch, handing it to the holder as it comes up, watching it settle,
 * and writing what it answered. Reaches sessions through `reach-run.ts`.
 */

/**
 * Whether `sessionId` is a session of the role `q` is held for, on the
 * same product (AFK-13024): another of its sessions may have answered the
 * later route. An origin's or an unheld row has no such role.
 */
async function sameHeldRole(q: DeferredQuestion, sessionId: string): Promise<boolean> {
  if (q.heldFor === null || q.heldFor === HELD_FOR_ORIGIN) return false;
  const s = await getSession(sessionId);
  return s?.altitude === "product" && s.job === q.heldFor && s.attachId === heldProduct(q);
}

/**
 * The product whose role a held row waits for (AFK-2383): its own, but for
 * one that sat with another product's role.
 */
export function heldProduct(q: Pick<DeferredQuestion, "productId" | "heldOn">): string {
  // A held row is always a product's: `holdQuestion` writes one (AFK-8606).
  return q.heldOn ?? q.productId ?? "";
}

/** What a Do parked on these held rows waits on (AFK-555, AFK-589): the oldest's holder. */
export async function heldWaitOf(held: DeferredQuestion[]): Promise<TodoWait> {
  const first = held[0];
  const { label, origin } = await holderOf(first);
  return origin ? { kind: "origin", sessionId: first.deliveredTo!, name: label } : { kind: "role", role: label };
}

/** The line of a Do parked on what is held for it: whose answer, to what. */
function heldLine(on: TodoWait, held: DeferredQuestion[]): string {
  const who = on.kind === "role" ? `the ${on.role}` : on.kind === "origin" ? on.name : "";
  return `${who}'s answer to: ${held.map((q) => q.header ?? q.question).join("; ")}`.slice(0, 200);
}

/** How long the park sweep leaves a role it just tried before trying it again with what is held for it (AFK-555). */
export const HELD_RETRY_MS = 10 * 60_000;

/** Why a held copy of a question settled beside it is withdrawn (AFK-13163). */
export const HELD_TWIN = "a copy of a question its holder settled beside it";

/** When each product's role was last tried with what is held for it, keyed `productId:job`. */
const heldTries = new Map<string, number>();

/**
 * The role sessions `watchHeld` is already watching, each with the listener that watches it. On globalThis, since the
 * live sessions are one per process while the routes and the park sweep's clock that watch them, and the ready sweep
 * whose `offOldAccount` takes a watcher off, are bundled apart (AFK-3100, Verification standard 2.15).
 */
export const watchedHolders = ((globalThis as unknown as { __afkWatchedHolders?: WeakMap<LiveSessionFace, (event: SessionEvent) => Promise<void>> }).__afkWatchedHolders ??= new WeakMap<
  LiveSessionFace,
  (event: SessionEvent) => Promise<void>
>());

/**
 * What a held forward's event says became of its question (AFK-11193), so
 * the Do's line says it: a closed Do's draft filed, or in the user's Inbox
 * (`draft`); a question on an open todo goes back to its Do to be asked
 * again (`askAgain`), on past the holder.
 */
function heldForwardFate(row: DeferredQuestion, fate: HeldDraftFate | null): Record<string, unknown> {
  if (isDraftCard(row)) return fate ? { draft: fate } : {};
  return { askAgain: true };
}

/** A held row as the spec a route hands a role. */
function heldSpec(q: DeferredQuestion): AskQuestionSpec {
  return {
    question: q.question,
    ...(q.header ? { header: q.header } : {}),
    ...(q.multiSelect ? { multiSelect: true } : {}),
    options: q.options,
    ...(q.canvasUrl ? { canvas_url: q.canvasUrl } : {}),
    ...(q.design ? { design: designPinLink(q.design) } : {}),
    ...(q.hand ? { hand: q.hand, kind: "ops" as const } : {}),
    ...(q.command ? { command: q.command, kind: "ops" as const } : {}),
  };
}

/** A held row as an origin's answers settle it: a drafted loose end marked so, which names no role (AFK-13476). */
function settleSpec(q: DeferredQuestion): AskQuestionSpec {
  return isDraftCard(q) ? { ...heldSpec(q), loose_end: true } : heldSpec(q);
}

/** The `kinds` a held forward records (AFK-13476), read when the Do asks it again (`forwardedKinds`). */
const heldKinds = (question: string, forward: SettleForward | undefined) => kindsPayload(forwardKinds([{ question, ...kindOf(forward ?? {}) }]));

export class HeldAnswers {
  private adoptedOrLapsed(sessionId: string, withinMs?: number): Promise<boolean> {
    return reachRun.adoptedOrLapsed(sessionId, withinMs);
  }
  // As the manager's own `appendEvent`.
  private async appendEvent(sessionId: string, type: string, payload: unknown): Promise<SessionEvent> {
    const live = this.live.get(sessionId);
    return live ? await live.record(type, payload) : await appendSessionEvent(sessionId, type, payload);
  }
  private deliverHeldAnswers(...args: Parameters<AnswerDelivery["deliverHeldAnswers"]>): ReturnType<AnswerDelivery["deliverHeldAnswers"]> {
    return answerDelivery.deliverHeldAnswers(...args);
  }
  private endIfReleased(origin: LiveSessionFace): void {
    reachRun.endIfReleased(origin);
  }
  private listLive(): ReturnType<typeof liveSessions.listLive> {
    return liveSessions.listLive();
  }
  private get live(): Map<string, LiveSessionFace> {
    return liveSessions.live;
  }
  private reach(...args: Parameters<ReachRun["reach"]>): Promise<ReachResult> {
    return reachRun.reach(...args);
  }
  private windowHolding(sessionId: string): Promise<string | null> {
    return reachRun.windowHolding(sessionId);
  }

  /**
   * Hold a Do's batch for the session it has sat with past `ROUTE_PARK_MS`
   * (AFK-589): one row per question, delivered to that session from the
   * start — it already has the routed message, and answers into these rows
   * (`answerFromOrigin` falls through to them). Marked for its job where it
   * is a role, so a role that dies before it rests is waited for again as
   * AFK-555's are; marked `origin` otherwise, which is never re-held, since
   * no other session is that origin. Its rest or end is watched as a held
   * role's is (`watchHeld`). A role reached as the todo's filer rather
   * than by the hop (`asOrigin`) is marked so (AFK-4718): what it sends on
   * goes past it when the Do asks again, as an origin's that is no role does.
   * Returns what it is called, as the Do's note names it; null where the
   * todo or the session has gone.
   */
  async holdWith(
    doSessionId: string,
    todoId: string,
    questions: AskQuestionSpec[],
    holderId: string,
    images: QuestionImages = new Map(),
    asOrigin = false,
  ): Promise<string | null> {
    const todo = await getTodo(todoId);
    if (!todo || todo.state !== "open") return null;
    const holder = await getSession(holderId);
    if (!holder) return null;
    const heldFor = holder.altitude === "product" && holder.job && isRoleJob(holder.job) ? holder.job : HELD_FOR_ORIGIN;
    for (const q of questions) {
      await holdQuestion({
        productId: todo.productId,
        todoId: todo.id,
        sessionId: doSessionId,
        ...storedFields(q, images),
        heldFor,
        heldOn: heldOnFor(holder.attachId, heldFor, todo.productId),
        ...(asOrigin && heldFor !== HELD_FOR_ORIGIN ? { heldOrigin: true } : {}),
        deliveredTo: holderId,
      });
    }
    const live = this.live.get(holderId);
    if (live && isLiveStatus(live.status)) {
      this.watchHeld(live);
    } else {
      // Gone already: settled once the Do has heard it is held.
      setTimeout(async () => await heldAnswers.settleHeldTo(holderId), 0).unref?.();
    }
    const { label, origin } = await holderOf({ heldFor, deliveredTo: holderId });
    return origin ? label : `the ${label}`;
  }

  /**
   * Hold the batch of an exploration, a pass or a role for the role it went
   * to (AFK-7627), as `holdWith` holds a Do's: asked through `afk-tool`,
   * whose shell call can't wait on the route, so held at once. Keyed on the
   * asking session alone, on no todo, and delivered to the holder from the
   * start: it already has the routed message, and answers naming the
   * asker's own ref (`answerFromOrigin`). Its rest or end is watched as a
   * held role's is. What it settles reaches the asker as a message, live or
   * revived (`deliverSessionHeldAnswers`). Null where the holder is gone or
   * is no product's role, and the call stays out with it.
   */
  async holdForSession(
    askerId: string,
    productId: string,
    questions: AskQuestionSpec[],
    holderId: string,
    images: QuestionImages = new Map(),
  ): Promise<string | null> {
    const holder = await getSession(holderId);
    if (!holder || holder.altitude !== "product" || !holder.job || !isRoleJob(holder.job)) return null;
    const heldFor = holder.job;
    for (const q of questions) {
      await holdQuestion({
        productId,
        todoId: null,
        sessionId: askerId,
        ...storedFields(q, images),
        heldFor,
        heldOn: heldOnFor(holder.attachId, heldFor, productId),
        deliveredTo: holderId,
      });
    }
    const live = this.live.get(holderId);
    if (live && isLiveStatus(live.status)) {
      this.watchHeld(live);
    } else {
      // Gone already: settled once the asker has heard it is held, outside
      // the afk-tool call that asked, which never waits on it.
      outsideCall(() =>
        setTimeout(
          () =>
            void heldAnswers
              .settleHeldTo(holderId)
              .catch((e) => log.error("session-manager", `could not settle what ${askerId} held for ${holderId}`, e)),
          0,
        ).unref?.(),
      );
    }
    return `the ${ROLE_COPY[heldFor].self}`;
  }

  /**
   * What a Do parked on what is held for it waits on (AFK-555, AFK-589), or
   * null where nothing is: the role, or the origin it sat with.
   */
  async heldWait(todoId: string): Promise<TodoWait | null> {
    // A drafted loose end holds nobody (AFK-1162).
    const held = (await heldQuestionsFor(todoId)).filter((q) => !isDraftCard(q));
    return held.length > 0 ? await heldWaitOf(held) : null;
  }

  /**
   * The floor under a hold (AFK-555), `parkOnSitting`'s twin: park this Do
   * on the role — or the origin (AFK-589) — where it ended its turn with
   * questions held for it and no wait written. False, and nothing written,
   * where nothing is held or the Do named a wait or a rest of its own.
   */
  async parkOnHeld(_doSessionId: string, todoId: string): Promise<boolean> {
    const todo = await getTodo(todoId);
    if (!todo || todo.state !== "open" || todo.waitOn || todo.restAt) return false;
    const held = (await heldQuestionsFor(todo.id)).filter((q) => !isDraftCard(q));
    if (held.length === 0) return false;
    const on = await heldWaitOf(held);
    // A role whose starts keep failing says so (AFK-12149), and the line goes back when it comes up.
    const why = (await cantStartParkLine(todo.id, held)) ?? heldLine(on, held);
    await setTodoWait(BY_PLATFORM, todo.id, { on, why });
    return true;
  }

  /**
   * Questions held for a role whose todo has closed before the role answered
   * (AFK-5298), each made a drafted loose end from its own words where it
   * isn't one, so it outlives the close as a Do's own draft does: answered
   * into the closed body, or put to the user where the role sends it on.
   * Returns them as they now stand.
   */
  private async draftHeldOnClose(rows: DeferredQuestion[], todo: Todo): Promise<DeferredQuestion[]> {
    const product = await getProduct(todo.productId);
    const out: DeferredQuestion[] = [];
    for (const q of rows) {
      if (!isDraftCard(q) && product) await cardHeldQuestion(q.id, draftCard(madeDraft(q, todo, product)));
      const now = await getDeferredQuestion(q.id);
      if (now && isDraftCard(now) && !now.answeredAt && !now.withdrawnAt) out.push(now);
    }
    return out;
  }

  /**
   * Hand a role session whatever is held for its job on its product
   * (AFK-555), one message per todo, and watch it settle them. Called as any
   * session starts or revives — a no-op for one that is not a product role
   * — so a role a human, a cadence or a route brings up is handed the held
   * batches whoever started it.
   */
  async deliverHeldTo(session: LiveSessionFace): Promise<void> {
    const row = await getSession(session.id);
    if (row?.altitude !== "product" || !row.job || !isRoleJob(row.job)) return;
    const job = row.job;
    const waiting = (await undeliveredHeldQuestions()).filter((q) => heldProduct(q) === row.attachId && q.heldFor === job);
    if (waiting.length === 0) return;
    const product = await getProduct(row.attachId);
    const byTodo = new Map<string, DeferredQuestion[]>();
    // A session's own, on no todo (AFK-7627), go by the session that asked.
    const bySession = new Map<string, DeferredQuestion[]>();
    for (const q of waiting) {
      if (q.todoId) byTodo.set(q.todoId, [...(byTodo.get(q.todoId) ?? []), q]);
      else bySession.set(q.sessionId, [...(bySession.get(q.sessionId) ?? []), q]);
    }
    let delivered = false;
    for (const [askerId, all] of bySession) {
      if (await this.deliverSessionHeldTo(session, job, askerId, all)) delivered = true;
    }
    for (const [todoId, all] of byTodo) {
      const todo = await getTodo(todoId);
      let listed = all;
      if (!todo) {
        for (const q of all) await withdrawDeferredQuestion(q.id, "its todo closed before the role answered it");
        continue;
      }
      // A drafted loose end outlives its todo's close (AFK-1162), and so does
      // any other question held for a role, made one from its words (AFK-5298).
      if (todo.state !== "open") listed = await this.draftHeldOnClose(all, todo);
      // Claimed before they are sent (AFK-654): a role session coming up
      // while the park sweep reaches it reads the same undelivered rows, and
      // each would hand them over. Only what this call stamped goes out.
      const rows: DeferredQuestion[] = [];
      for (const q of listed) if (await markHeldDelivered(q.id, session.id)) rows.push(q);
      if (rows.length === 0) continue;
      const questions = rows.map(heldSpec);
      // Held for this product's role by a Do on another (AFK-2383): put as
      // `routeAcross` first put it, since this role answers for its own
      // product only.
      const from = todo.productId === row.attachId ? null : await getProduct(todo.productId);
      const closed = todo.state !== "open";
      const clickOps = await handClickOps(questions, row.attachId);
      const message = from && !closed
        ? askedRoleMessage({
            ref: todo.ref,
            who: `Its Do session, working ${todo.ref} ${JSON.stringify(todo.title)},`,
            questions,
            role: ROLE_COPY[job].self,
            fromProduct: from.name,
            ops: job === "ops_manager",
            ...clickOps,
          })
        : roleRoutedQuestionsMessage({
            todo: { ref: todo.ref, title: todo.title },
            questions,
            role: ROLE_COPY[job].self,
            ops: job === "ops_manager",
            held: true,
            ...(closed ? { closed: true } : {}),
            ...clickOps,
          });
      try {
        await session.sendPlatformMessage(message, {
          type: "questions_routed",
          payload: { todo: todo.ref, ...routedNames(questions), held: true },
        });
      } catch (e) {
        // Never handed over, so they wait for the next try.
        for (const q of rows) await rehold(q.id, session.id);
        throw e;
      }
      delivered = true;
    }
    if (delivered) this.watchHeld(session);
  }

  /**
   * Hand a role session what a session on no todo held for its job
   * (AFK-7627), as `deliverHeldTo` hands a Do's: claimed, then put as the
   * route first put it, naming the asker's own ref. Withdrawn where the
   * asker has gone. Whether anything was handed over.
   */
  private async deliverSessionHeldTo(session: LiveSessionFace, job: RoleJob, askerId: string, all: DeferredQuestion[]): Promise<boolean> {
    const asker = await getSession(askerId);
    if (!asker) {
      for (const q of all) await withdrawDeferredQuestion(q.id, "the session that asked it has gone");
      return false;
    }
    const rows: DeferredQuestion[] = [];
    for (const q of all) if (await markHeldDelivered(q.id, session.id)) rows.push(q);
    if (rows.length === 0) return false;
    const questions = rows.map(heldSpec);
    const ref = (await originRef(asker)) ?? asker.title;
    const from = !rows[0].productId || heldProduct(rows[0]) === rows[0].productId ? null : await getProduct(rows[0].productId);
    const who = isRoleJob(asker.job)
      ? `${from ? "Its" : "This product's"} ${ROLE_COPY[asker.job].self}`
      : from
        ? `The session ${JSON.stringify(asker.title)}`
        : `${JOB_PROFILE[asker.job].family === "pass" ? "The pass" : "The exploration"} ${JSON.stringify(asker.title)},`;
    const message = askedRoleMessage({
      ref,
      who,
      questions,
      role: ROLE_COPY[job].self,
      ...(from ? { fromProduct: from.name } : {}),
      ops: job === "ops_manager",
      ...(await handClickOps(questions, heldProduct(rows[0]))),
    });
    try {
      await session.sendPlatformMessage(message, {
        type: "questions_routed",
        payload: { todo: ref, ...routedNames(questions), held: true },
      });
    } catch (e) {
      for (const q of rows) await rehold(q.id, session.id);
      throw e;
    }
    return true;
  }

  /**
   * Try again to reach each role something is held for (AFK-555) — the park
   * sweep's tick. A live session of the job is handed it; otherwise the
   * newest is revived while warm (or relaunched, where it left no handle),
   * or a fresh one started (`reach`, AFK-700), and `deliverHeldTo` hands it
   * over as it comes up. A role tried within `HELD_RETRY_MS` is left for the
   * next tick, so one whose revival keeps failing is not respawned every
   * minute. Held questions never expire.
   */
  async deliverHeld(now = Date.now()): Promise<void> {
    // A restarted server's live map lacks the runners it spared until their
    // hello (AFK-4494, AFK-2030's case): a role live in one would read as
    // away, and be revived or started beside itself. Nothing is stamped, so
    // the next tick tries.
    if (!adoptionSettled(this.listLive().map((s) => s.id))) return;
    // Before the undelivered rows are read, so what it holds again is handed on this tick.
    await this.settleGoneHolders();
    const pairs = new Map<string, { productId: string; job: RoleJob }>();
    for (const q of await undeliveredHeldQuestions()) {
      if (q.todoId) {
        const todo = await getTodo(q.todoId);
        if (!todo) {
          await withdrawDeferredQuestion(q.id, "its todo closed before the role answered it");
          continue;
        }
        // A drafted loose end outlives its todo's close (AFK-1162), and so does
        // any other question held for a role, made one from its words (AFK-5298).
        if (todo.state !== "open") await this.draftHeldOnClose([q], todo);
      } else if (!(await getSession(q.sessionId))) {
        // A session's own, on no todo (AFK-7627): held while it is there to hear.
        await withdrawDeferredQuestion(q.id, "the session that asked it has gone");
        continue;
      }
      // An origin's rows are delivered from the start (AFK-589), so never here.
      if (!q.heldFor || q.heldFor === HELD_FOR_ORIGIN) continue;
      const productId = heldProduct(q);
      pairs.set(`${productId}:${q.heldFor}`, { productId, job: q.heldFor });
    }
    for (const [key, { productId, job }] of pairs) {
      if (now - (heldTries.get(key) ?? 0) < HELD_RETRY_MS) continue;
      heldTries.set(key, now);
      if (!(await getProduct(productId))?.rolesOn.includes(job)) continue;
      try {
        // A live session of the job is handed it now; one brought up is
        // handed it by `deliverHeldTo` as it comes up.
        const reached = await this.reach({ roleOf: { productId, job } }, async () => [], {
          ifLive: "tell",
          standIn: "live",
          byHand: "revive",
          needs: "handle",
          title: wakeTitle("Held questions"),
          // What is held stays held for the next try (AFK-3510).
          waitsForPool: true,
          prime: async (session, how) => {
            if (how === "woke") await session.wakeForRoute();
          },
        });
        if ("told" in reached) await this.deliverHeldTo(reached.told);
      } catch (e) {
        log.error("session-manager", `could not reach the ${job} on ${productId} with what is held for it`, e);
      }
    }
  }

  /**
   * Settle what is out with a holder whose row reads ended or error and
   * whose watcher died with the leader that handed it over (AFK-12334): a
   * takeover's boot marks such a session so without settling it. One this
   * leader still holds a face for is its own watcher's to settle, whatever
   * its status, and one spared for adoption or coming back from a revive is
   * left too. One line is logged for each holder settled.
   */
  async settleGoneHolders(): Promise<void> {
    for (const { id, status } of await goneHolders()) {
      if (this.claimedHere(id)) continue;
      try {
        const settled = await this.settleHeldTo(id);
        if (!settled) continue;
        const { held, forwarded, kept, dropped } = settled;
        if (held + forwarded + kept + dropped === 0) continue;
        log.info("held-answers", `settled what was out with ${id}, ${status} with no watcher here: ${held} held again, ${forwarded} forwarded, ${kept} kept, ${dropped} dropped`);
      } catch (e) {
        log.error("held-answers", `could not settle what is out with ${id}, ${status}`, e);
      }
    }
  }

  /** A holder this leader has a face for, spares for adoption or is reviving: its own watcher settles it (AFK-12334). */
  private claimedHere(id: string): boolean {
    return this.live.has(id) || awaitingAdoption(id) || isReviving(id);
  }

  /**
   * Keep what a held delivery promises (AFK-555), as `watchRoute` does a
   * route's: a role that comes to rest, or ends, with held questions still
   * unsettled has had its look, and they go back to the Do as forwarded —
   * except where it died before it rested, which is a role never reached,
   * and they wait for it again.
   */
  watchHeld(role: LiveSessionFace) {
    const settleSoon = () =>
      setTimeout(async () => {
        if (backstopRest(role.status)) await heldAnswers.settleHeldTo(role.id);
      }, ROUTE_SETTLE_MS).unref?.();
    if (!watchedHolders.has(role)) {
      const onEvent = async (event: SessionEvent) => {
        if (event.type !== "status") return;
        const { status } = event.payload as { status: SessionStatus };
        if (!isLiveStatus(status)) {
          role.emitter.off("event", onEvent);
          watchedHolders.delete(role);
          await heldAnswers.settleHeldTo(role.id);
        } else if (backstopRest(status)) {
          settleSoon();
        }
      };
      watchedHolders.set(role, onEvent);
      role.emitter.on("event", onEvent);
      // Already over, so no status will say so (AFK-654, `watchOrigin`'s
      // case): `deliverHeldTo` watches only after many store round trips,
      // and a role that failed fast meanwhile would strand what it holds.
      // Next tick, so the delivery that called this has finished first.
      if (!isLiveStatus(role.status)) {
        role.emitter.off("event", onEvent);
        watchedHolders.delete(role);
        setTimeout(async () => await heldAnswers.settleHeldTo(role.id), 0).unref?.();
        return;
      }
    }
    // Already at rest, so no status will say so — `watchRoute`'s own case.
    if (backstopRest(role.status)) settleSoon();
  }

  /**
   * A role holding held questions has come to rest or ended (AFK-555).
   * Those it read and left are forwarded to the Do as unsettled, but for a
   * command, which waits for the role's next session (AFK-7220); those
   * delivered after its last rest, by a role that has now died, are held
   * again for the next try. An origin's (AFK-589) are never held again —
   * no other session is that origin — so they are forwarded either way, and
   * the Do asks them again past it. Each row goes on only where this
   * settle's own write moved it from this holder (AFK-12334), so two
   * settles racing, or one racing a delivery, settle it once. One whose
   * question a later route already answered or sent on is dropped instead
   * (AFK-13024). How many it held again, forwarded, kept with the holder and
   * dropped, or null where it left them all for later.
   */
  async settleHeldTo(roleId: string): Promise<{ held: number; forwarded: number; kept: number; dropped: number } | null> {
    const rows = await heldQuestionsDeliveredTo(roleId);
    if (rows.length === 0) return null;
    // Waiting on its account's usage window (AFK-1962), it has not had its
    // look: they stay with it, and `wakeAfterLimit` watches them again once
    // the window resets.
    if (await this.windowHolding(roleId)) return null;
    const role = this.live.get(roleId);
    const alive = !!role && isLiveStatus(role.status);
    // Spared at boot and not adopted yet (AFK-4494): its runner may be alive
    // with these in hand, so none is held again for another session. Looked
    // at once it is adopted, or its grace is out.
    if (!alive && awaitingAdoption(roleId)) {
      void this.settleOnceAdopted(roleId).catch((e) => log.error("session-manager", `could not settle what is held by ${roleId} after adoption`, e));
      return null;
    }
    // A dead role its usage window still marks rested on a turn the window
    // cut (AFK-10014): that rest read nothing, so all it held waits for its
    // next session, as for one dead before it rested.
    const cut = !alive && (await listLimitedSessions()).some((s) => s.id === roleId && Date.parse(s.limitedUntil) > Date.now());
    const lastRest = cut ? 0 : role?.lastRestAt ?? 0;
    const label = (await holderOf(rows[0])).label;
    const todos = new Set<string>();
    const askers = new Set<string>();
    const count = { held: 0, forwarded: 0, kept: 0, dropped: 0 };
    // A process that came up after a row was handed to the one before it,
    // and has not rested since, has not had its look (AFK-10014): one
    // revived on another account as the last ended, say. Its own rest settles it.
    const unread = (q: DeferredQuestion) => !!role && alive && !backstopRest(role.status) && Date.parse(q.deliveredAt!) < role.bornAt;
    if (rows.some(unread)) this.watchHeld(role!);
    for (const held of rows) {
      if (unread(held)) {
        count.kept++;
        continue;
      }
      // A lost ask held again while its asker asked it afresh, and had it
      // settled on that route (AFK-13024): nothing is owed on this copy.
      if (await this.settledLive(held, roleId)) {
        if (await dropHeld(held.id, roleId, "a later route settled the same question")) count.dropped++;
        continue;
      }
      // One whose todo has closed since it was handed over goes on as a made draft (AFK-5298).
      const todo = held.todoId && !isDraftCard(held) ? await getTodo(held.todoId) : null;
      const [q] = todo && todo.state !== "open" ? await this.draftHeldOnClose([held], todo) : [held];
      if (!q) continue;
      // A command (AFK-7220) is placed only by the role's own forward, so one
      // it rested on without settling waits for its next session.
      if ((!alive && q.heldFor !== HELD_FOR_ORIGIN && lastRest < Date.parse(q.deliveredAt!)) || q.command) {
        if (await rehold(q.id, roleId)) count.held++;
        continue;
      }
      if (!(await settleHeldQuestion(q.id, { labels: [], typed: null, by: label, why: "it stopped without settling it", forwarded: true }, roleId))) continue;
      count.forwarded++;
      // A draft's Do has closed (AFK-1162): the backstop carries it to the user.
      if (isDraftCard(q)) {
        await settleHeldDraft(q, { by: label, forwarded: true, mine: false, answer: null, why: "it stopped without settling it" });
        continue;
      }
      if (q.todoId) todos.add(q.todoId);
      else askers.add(q.sessionId);
    }
    for (const todoId of todos) await this.deliverHeldAnswers(todoId);
    for (const askerId of askers) await answerDelivery.deliverSessionHeldAnswers(askerId);
    if (role) this.endIfReleased(role);
    return count;
  }

  /**
   * Whether a later route than this held row's settled its question
   * (AFK-13024): an answer or forward naming it on its asker's log, from
   * any session on the row's todo, written after the row was held, by this
   * holder, or by a session of the same role on the same product.
   */
  private async settledLive(q: DeferredQuestion, holderId: string): Promise<boolean> {
    const onTodo = q.todoId ? await listSessionsFor("todo", q.todoId) : [];
    const settled = await settledLiveSince([q.sessionId, ...onTodo.map((s) => s.id)], [q.question], Date.parse(q.createdAt));
    for (const { holderId: by } of settled) if (by === holderId || (await sameHeldRole(q, by))) return true;
    return false;
  }

  /**
   * What `settleHeldTo` left with a holder awaiting adoption (AFK-4494),
   * once it is adopted — watched, as the last server watched it — or its
   * grace is out with no hello, when they settle as for any holder gone.
   */
  private async settleOnceAdopted(roleId: string): Promise<void> {
    await this.adoptedOrLapsed(roleId);
    const role = this.live.get(roleId);
    if (role && isLiveStatus(role.status)) this.watchHeld(role);
    else await this.settleHeldTo(roleId);
  }

  /**
   * A role's `answer_questions` on questions held for it (AFK-555): the
   * Do that asked has parked, so its answers are written to the held rows
   * and the Do is revived with them, rather than applied to a live card as
   * `LiveSessionFace.answerFromOrigin` does. In order, by text or header; a
   * forward sends its question on to the user through the Do, and whatever
   * the call leaves unsettled is forwarded as not answered — the role was
   * told to settle them all in one call. A copy of a question it settles,
   * held beside it, is withdrawn (AFK-13163).
   */
  private async answerHeld(originId: string, rows: DeferredQuestion[], items: OriginAnswerItem[], tell: () => Promise<unknown>) {
    const outcome = {
      answered: [] as string[],
      forwarded: [] as string[],
      notApplied: [] as { question: string; reason: string }[],
    };
    const label = (await holderOf(rows[0])).label;
    const record = await getSession(originId);
    const originLabel = await originRef(record) ?? record?.title ?? label;
    const specs = rows.map(settleSpec);
    // The plan's held mode (AFK-1106): every name resolved and every label
    // checked before anything is written, as a live card's are (AFK-285).
    const plan = planSettle(
      specs,
      items,
      "held",
    );
    const epics = await heldEpics(originId, rows, plan.questions, items);
    const settledBy = new Map<string, { doId: string; forwarded: boolean }>();
    // Written in the order the items came in, each its own.
    const steps: { at: number; apply?: SettleApply; forward?: SettleForward; skip?: SettleNotApplied }[] = [
      ...plan.apply.map((a) => ({ at: a.at, apply: a })),
      ...plan.forward.map((f) => ({ at: f.at!, forward: f })),
      ...plan.notApplied.map((n) => ({ at: n.at, skip: n })),
    ].sort((x, y) => x.at - y.at);
    for (const step of steps) {
      if (step.skip) {
        outcome.notApplied.push({ question: step.skip.question, reason: step.skip.reason });
        continue;
      }
      const i = step.at;
      const a = step.apply;
      const question = (a ?? step.forward!).question;
      const why = a ? a.why : step.forward!.why;
      const row = rows.find((q) => q.question === question)!;
      // A held command's forward places it for the user (AFK-7220): its row
      // is settled as placed, and the command stored as one of the user's.
      const places = !a && !!row.command;
      const labels = places ? [COMMAND_PLACED] : (a?.labels ?? []);
      const done = await settleHeldQuestion(row.id, {
        labels,
        typed: a?.typed ?? null,
        by: label,
        why: why ?? null,
        forwarded: !a && !places,
      });
      if (!done) {
        outcome.notApplied.push({ question, reason: "already settled" });
        continue;
      }
      await withdrawTwins(rows, row);
      if (places) {
        await deferQuestion({
          productId: row.productId,
          todoId: row.todoId,
          sessionId: row.sessionId,
          question: row.question,
          options: [{ label: COMMAND_ANSWERS.ran }, { label: COMMAND_ANSWERS.notRun }],
          forwardedBy: `the ${label}`,
          why: why ?? null,
          command: row.command,
        });
        settledBy.set(question, { doId: row.sessionId, forwarded: false });
        outcome.forwarded.push(question);
        await this.appendEvent(row.sessionId, "command_placed", { by: label, title: row.question, held: true, ...(why ? { why } : {}) });
        continue;
      }
      settledBy.set(question, { doId: row.sessionId, forwarded: !a });
      // A drafted loose end (AFK-1162): its Do has closed, so what the origin
      // settled is the platform's to act on.
      let fate: HeldDraftFate | null = null;
      if (isDraftCard(row)) {
        fate = await settleHeldDraft(row, {
          by: originLabel,
          forwarded: !a,
          mine: !!a?.mine,
          answer: !a || a.mine ? null : answerText(a.typed ? [...labels, "Other"] : labels, a.typed),
          why: why ?? null,
          ...(epics.has(i) ? { epic: epics.get(i)! } : {}),
        });
      }
      if (!a) {
        outcome.forwarded.push(question);
        await this.appendEvent(row.sessionId, "origin_forwarded", {
          origin: originLabel,
          originSessionId: originId,
          questions: [question],
          held: true,
          ...heldForwardFate(row, fate), ...heldKinds(question, step.forward),
          ...(why ? { why } : {}),
        });
      } else {
        outcome.answered.push(question);
        await this.appendEvent(row.sessionId, "origin_answered", {
          origin: originLabel,
          originSessionId: originId,
          question: specs.find((q) => q.question === question),
          answer: answerText(a.typed ? [...labels, "Other"] : labels, a.typed),
          why: a.why,
          held: true,
        });
      }
    }
    for (const row of rows) {
      if (settledBy.has(row.question)) continue;
      const why = `${label} did not answer it`;
      if (!await settleHeldQuestion(row.id, { labels: [], typed: null, by: label, why, forwarded: true })) continue;
      const fate = isDraftCard(row) ? await settleHeldDraft(row, { by: originLabel, forwarded: true, mine: false, answer: null, why }) : null;
      outcome.forwarded.push(row.question);
      await this.appendEvent(row.sessionId, "origin_forwarded", {
        origin: originLabel,
        originSessionId: originId,
        questions: [row.question],
        held: true,
        ...heldForwardFate(row, fate),
        why,
      });
    }
    await tell();
    return outcome;
  }

  /**
   * An answer from a route's holder while the Do that asked is away
   * (AFK-7438): its runner lost or moved mid-turn, and not yet asking the
   * call again. Where the holder still holds every question it names, by
   * text or header (AFK-7496), on the newest Do's log (`routeHolder`), the
   * answer is kept there under each question's text (`origin_answer_kept`),
   * and the call asked again applies it once it parks on this holder
   * (`keptRoute`), or before it routes anywhere, live holder or not
   * (`answerSettled`, AFK-7558). Null where
   * nothing is out with this holder, and the answer is refused as before;
   * a name that matches none of what is out is refused with why.
   */
  private async keepAway(
    originId: string,
    todo: Todo,
    sessions: Awaited<ReturnType<typeof listSessionsFor>>,
    items: OriginAnswerItem[],
  ): Promise<{ answered: string[]; forwarded: string[]; notApplied: never[]; kept: string } | null> {
    if (items.length === 0 || items.some((item) => item.epic !== undefined)) return null;
    const asker = sessions.filter((s) => s.mode === "do").at(-1);
    if (!asker) return null;
    // Away: no live session, or one revived or adopted (`cameBack`) that has
    // not asked again; a live Do that never lost its runner moved on.
    const live = this.live.get(asker.id);
    if (live && isLiveStatus(live.status) && !live.cameBack) return null;
    // Named as a live or held answer may be, by text or header (AFK-7496),
    // among what is still out with this holder, and kept under the text.
    const out: { question: string; header?: string; filer?: true }[] = [];
    for (const q of await routedTo(originId, todo.ref)) {
      if ((await routeHolder(asker.id, [originId], todo.ref, q.question))?.sessionId === originId) out.push(q);
    }
    if (out.length === 0) return null;
    const named = items.map((item) => resolveRoutedName(item.question, out));
    const unnamed = named.findIndex((r) => r.question === undefined);
    if (unnamed >= 0) {
      throw new Error(`${named[unnamed].reason}. ${NOTHING_APPLIED}`);
    }
    items = items.map((item, i) => ({ ...item, question: named[i].question! }));
    // A role that holds all of it as the todo's filer (AFK-9211) answers as
    // the origin, so what it sends on climbs as a live forward would.
    const holder = await getSession(originId);
    const asFiler = items.every((item) => out.some((q) => q.question === item.question && q.filer));
    const filedAs = asFiler && holder?.altitude === "product" && holder.job && isRoleJob(holder.job) ? ROLE_COPY[holder.job].self : undefined;
    await appendSessionEvent(asker.id, "origin_answer_kept", { originSessionId: originId, todo: todo.ref, items, ...(filedAs ? { filedAs } : {}) });
    const told = await keptToLostAsk(asker.id, holder, items, out);
    // The Do may have asked again and parked on this holder since it was
    // judged away: then its park has already read what was kept, so it
    // applies this now.
    const back = this.live.get(asker.id);
    if (back && isLiveStatus(back.status) && back.routedTo === originId) await back.keptFrom(originId);
    const taken = items.filter((item) => item.mine).map((item) => item.question);
    if (taken.length > 0) {
      const holder = this.live.get(originId);
      if (holder) await holder.noteFindingTaken(todo.ref, taken);
      else await appendSessionEvent(originId, "finding_taken", { todo: todo.ref, questions: taken });
    }
    return {
      answered: items.filter((item) => !item.forward).map((item) => item.question),
      forwarded: items.filter((item) => item.forward).map((item) => item.question),
      notApplied: [],
      kept: keptNote(todo.ref, told, live),
    };
  }

  /**
   * An origin's `answer_questions` (AFK-178): the Do on that todo whose
   * questions are out with this origin applies them, and says what came of each.
   */
  async answerFromOrigin(originId: string, todoRef: string, items: OriginAnswerItem[]): Promise<string> {
    // Only an exploration or the product manager files into an epic (AFK-2929), on either route: a held
    // answer or a live one. Refused whole, as every epic refusal here is, so the re-sent forward files to upkeep.
    if (items.some((item) => item.epic != null) && !(await mayJoinEpics(originId))) {
      throw new Error(`\`epic\` on a forward is refused: ${FOUND_WORK_EPIC_REFUSAL}. Forward it without \`epic\` and it is filed into upkeep. ${NOTHING_APPLIED}`);
    }
    const todo = await getTodo(todoRef);
    if (!todo) {
      // A session above a todo asked (AFK-595) — a role on this product, or
      // a session on another — and the message named its own ref.
      const named = await getSessionByRef(todoRef);
      const asker = named ? this.live.get(named.id) : undefined;
      if (!named) throw new Error(`no todo or session ${todoRef}`);
      if (!asker || asker.routedTo !== originId) {
        // Held for this role (AFK-7627): answered into the store, and told
        // to the session as a message, live or revived.
        const held = (await heldQuestionsDeliveredTo(originId)).filter((q) => q.todoId === null && q.sessionId === named.id);
        if (held.length > 0) {
          if (items.some((item) => item.epic !== undefined)) {
            throw new Error(`${todoRef} asked from no todo, so nothing it asked is a drafted loose end: leave \`epic\` out. Nothing in this call was applied.`);
          }
          return JSON.stringify(
            await this.answerHeld(originId, held, items, async () => await answerDelivery.deliverSessionHeldAnswers(named.id)),
          );
        }
        throw new Error(`nothing from ${todoRef} is out with you: it was sent on, or its session has ended`);
      }
      if (items.some((item) => item.epic !== undefined)) {
        throw new Error(`${todoRef} asked from no todo, so nothing it asked is a drafted loose end: leave \`epic\` out. Nothing in this call was applied.`);
      }
      const record = await getSession(originId);
      const ref = await originRef(record);
      return JSON.stringify(
        await asker.answerFromOrigin({ sessionId: originId, ref, label: ref ?? record?.title ?? originId }, items),
      );
    }
    const sessions = await listSessionsFor("todo", todo.id);
    // Only a live one: a Do whose runner was lost keeps its last grill until
    // it is revived, and an answer applied there would reach no call
    // (AFK-7438).
    const asker = sessions
      .map((s) => this.live.get(s.id))
      .find((s) => s?.routedTo === originId && isLiveStatus(s.status));
    // `epic` is a draft's alone (AFK-1337): a live Do's finding an epic needs, its origin takes (AFK-2929).
    if (asker && items.some((item) => item.epic !== undefined)) {
      throw new Error(
        `${todo.ref}'s Do is still working, so nothing it asked is a drafted loose end: leave \`epic\` out: a finding your epic needs, you take (\`mine: true\`) and file into it yourself, since no Do files into an epic. Nothing in this call was applied.`,
      );
    }
    if (!asker) {
      // Held for this role while the Do parked (AFK-555): answered into the
      // store, and the Do revived with it.
      let held = (await heldQuestionsDeliveredTo(originId)).filter((q) => q.todoId === todo.id);
      // Handed over while its todo was open, which has closed since (AFK-5298).
      if (todo.state !== "open") held = await this.draftHeldOnClose(held, todo);
      if (held.length > 0) return JSON.stringify(await this.answerHeld(originId, held, items, async () => await this.deliverHeldAnswers(todo.id)));
      const kept = todo.state === "open" ? await this.keepAway(originId, todo, sessions, items) : null;
      if (kept) return JSON.stringify(kept);
      throw new Error(
        `nothing from ${todo.ref} is out with you: the user answered first, it was sent on, or its Do session has ended`,
      );
    }
    const record = await getSession(originId);
    const ref = await originRef(record);
    const origin = { sessionId: originId, ref, label: ref ?? record?.title ?? originId };
    // A finding the origin took over is written onto the origin's own
    // transcript, where `guardHoldingFinding` can read it in one indexed
    // query rather than by walking every todo this session ever filed
    // (AFK-296). The origin is live — it is the one calling — but the store
    // write stands behind that anyway, since nothing else here assumes it.
    return JSON.stringify(
      await asker.answerFromOrigin(origin, items, async (questions) => {
        const live = this.live.get(originId);
        if (live) await live.noteFindingTaken(todo.ref, questions);
        else await appendSessionEvent(originId, "finding_taken", { todo: todo.ref, questions });
      }),
    );
  }

  /**
   * The go-ahead check passing on the batch it holds (AFK-10942), by
   * `pass_on`: the live Do on the todo whose questions are out with it
   * climbs on past it, to the filer and then the role rung, carrying its
   * reading. Throws where nothing of the todo's is out with it.
   */
  async passOnFromCheck(checkId: string, todoRef: string, reading: string): Promise<string> {
    const todo = await getTodo(todoRef);
    if (!todo) throw new Error(`no todo ${todoRef}`);
    const sessions = await listSessionsFor("todo", todo.id);
    const asker = sessions.map((s) => this.live.get(s.id)).find((s) => s?.routedTo === checkId && isLiveStatus(s.status));
    const passed = asker ? await asker.passOnFromCheck({ reading }) : [];
    if (passed.length === 0) throw new Error(`nothing from ${todo.ref} is out with you: the user answered first, or its Do session has ended`);
    return JSON.stringify({ passedOn: passed, note: "Passed on with your reading to whoever would have had the batch without you. That is the whole of your work: end your turn now." });
  }
}

export const heldAnswers = new HeldAnswers();

/**
 * What a holder hears of its answer kept for an away Do (AFK-7438): whether
 * its lost call was told it (AFK-14810), or the Do's session `back` is
 * live, revived or adopted, its lost ask told to be made again (AFK-14816).
 */
function keptNote(ref: string, told: boolean, back: { status: SessionStatus } | undefined): string {
  if (back && isLiveStatus(back.status)) return `${ref}'s Do came back after losing its runner and has not asked this again yet, so this is kept on its log: it applies when that Do asks the same questions again.`;
  if (told) return `${ref}'s Do lost the call that asked this, so afk tells it this answer as that call's; it is kept on the Do's log too, and applies if the Do asks the same questions again.`;
  return `${ref}'s Do is not live, so this is kept on its log: it applies if that Do asks the same questions again, and is dropped otherwise.`;
}

/**
 * Tell the asker's lost `ask_questions` what its holder answered while the
 * asker was away (AFK-14810), naming what is still out with the holder.
 * Whether a lost ask was there to tell.
 */
async function keptToLostAsk(askerId: string, holder: HarnessSession | null, items: OriginAnswerItem[], out: { question: string }[]): Promise<boolean> {
  const label = holder?.job && isRoleJob(holder.job) ? `the ${ROLE_COPY[holder.job].self}` : ((await originRef(holder)) ?? holder?.title ?? "the session holding them");
  const unanswered = out.map((q) => q.question).filter((q) => !items.some((item) => item.question === q));
  return keptForLostAsk(askerId, label, items, unanswered);
}

/**
 * The epic each of an origin's forwards names for a drafted loose end
 * (AFK-1337), by item, checked with the labels: on a question that is no
 * draft, or naming no epic, it fails the call with nothing applied.
 */
async function heldEpics(
  originId: string,
  rows: DeferredQuestion[],
  questions: (string | undefined)[],
  items: OriginAnswerItem[],
): Promise<Map<number, { ref: string; title: string } | null>> {
  const epics = new Map<number, { ref: string; title: string } | null>();
  for (const [i, item] of items.entries()) {
    if (item.epic === undefined) continue;
    const row = rows.find((q) => q.question === questions[i]);
    if (!row) continue;
    if (!isDraftCard(row)) {
      throw new Error(
        `${questionName(heldSpec(row))}: \`epic\` is for a drafted loose end, which its Do has closed on — this one is not, so a finding your epic needs, you take (\`mine: true\`) and file into it yourself. ${NOTHING_APPLIED}`,
      );
    }
    if (item.epic === null) {
      epics.set(i, null);
      continue;
    }
    const epic = await getEpic(item.epic);
    if (!epic) {
      throw new Error(
        `${questionName(heldSpec(row))}: no epic ${item.epic} — pass an epic's ref, or null for none. ${NOTHING_APPLIED}`,
      );
    }
    // Beyond the origin's reach it is refused as read_todo refuses it (AFK-1494).
    if (!(await mayRead(await callerFor(originId), { productId: epic.productId }, { what: `Read epic ${epic.ref}` }))) {
      throw new Error(`${questionName(heldSpec(row))}: ${reachRefusal(`epic ${epic.ref}`)} ${NOTHING_APPLIED}`);
    }
    epics.set(i, { ref: epic.ref, title: epic.title });
  }
  return epics;
}

/**
 * Withdraw each copy of `settled` held beside it (AFK-13163), as two holds
 * racing once wrote: settled with it, never told or forwarded.
 */
async function withdrawTwins(rows: DeferredQuestion[], settled: DeferredQuestion): Promise<void> {
  for (const twin of rows) {
    if (twin.id !== settled.id && twin.question === settled.question) await withdrawDeferredQuestion(twin.id, HELD_TWIN);
  }
}
