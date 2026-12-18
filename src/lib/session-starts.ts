import { todoAccountHold } from "./account-holds";
import { putOnActivity } from "./activity";
import { type AnswerDelivery, answerDelivery } from "./answer-delivery";
import { watchUnreceived } from "./retell-unreceived";
import { type DoClaims, doClaims, startingTodos } from "./do-claims";
import type { EffortLevel } from "./domain/effort";
import type { Actor } from "./domain/jobs";
import { type AltitudeJob, type HarnessSession, titleFromPrompt, type TodoSessionMode } from "./domain/sessions";
import { BY_PLATFORM, byPersonIf, type Todo } from "./domain/todos";
import { failedStartWords } from "./first-turn";
import { type HeldAnswers, heldAnswers } from "./held-answers";
import { holdRefusal } from "./holds";
import { JOB_PROFILE } from "./job-profiles";
import { killSwitchRefusal, refuseOnKillSwitch } from "./kill-switch";
import type { LiveSessionFace, UserInput } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { routeHeard } from "./adoption-grace";
import { isParkedCard, sayNeeds, unmetNeeds } from "./needs";
import { owedAnswers, type OwedAnswers, type Untellable } from "./owed-answers";
import { DoRefused, type ReachResult, type ReachRun, reachRun } from "./reach-run";
import { outsideRequest } from "./request-note";
import type { RunnerLink } from "./runner-link";
import { assertSessionsWired } from "./session-factories";
import { sessionLauncher, type SessionLauncher } from "./session-launcher";
import { sessionRevives } from "./session-revives";
import type { SessionSpec } from "./session-spec";
import { endsForDo, specFor, TODO_MODES } from "./session-specs";
import { freshStartJudged, LOST_START_LINE } from "./start-failure";
import { heldQuestionsDeliveredTo } from "./store/bound/deferred-questions";
import { claimDo } from "./store/bound/leases";
import { needsOf } from "./store/bound/needs";
import { clearStartFailure, getProduct, getTodo, requeueStart, setTodoRest } from "./store/bound/products";
import { appendSessionEvent, createSession, getSession, newestDoEnds, recordSessionStatus, recordStartLane, routeHoldOf, sessionEndedSince, setSessionVerifyKind } from "./store/bound/sessions";
import { outsideCount } from "./store/connection";
import { reviveOf, revivesOnStart } from "./todo-revive";
import { unmanagedRefusal } from "./unmanaged";
import { type RoundRecord, VERIFY_ADAPTERS, type VerifyKindAdapter } from "./verify-kinds";
import type { VerifyKind } from "./verify-rounds";
import { startRevivalMessage, wakePrompt } from "./wakes";
import { startErrorWords } from "./start-error";

/**
 * Starting sessions (AFK-548, AFK-800, AFK-2300), moved out of
 * `session-manager.ts` by AFK-5224 (SM7 of AFK-5132's plan): an
 * exploration's, a role's or a pass's, a Verify round, a client's docs
 * session, a Do on its todo, with the revive a Start on a parked card makes,
 * and the adoption of a runner that outlived the last server. Above
 * `session-revives.ts` and `session-launcher.ts`, so the ready sweep and the
 * routes import this rather than the manager.
 */

export class SessionStarts {
  private get live(): Map<string, LiveSessionFace> {
    return liveSessions.live;
  }
  private get personWaitMs(): number {
    return sessionLauncher.personWaitMs;
  }
  private setLive(session: LiveSessionFace): void {
    liveSessions.set(session);
  }
  private liveSession(...args: Parameters<SessionLauncher["liveSession"]>): LiveSessionFace {
    return sessionLauncher.liveSession(...args);
  }
  private launch(...args: Parameters<SessionLauncher["launch"]>): Promise<LiveSessionFace> {
    return sessionLauncher.launch(...args);
  }
  private doRefusal(...args: Parameters<DoClaims["doRefusal"]>): string | null {
    return doClaims.doRefusal(...args);
  }
  private dosOn(todoId: string): Promise<HarnessSession[]> {
    return doClaims.dosOn(todoId);
  }
  private reach(...args: Parameters<ReachRun["reach"]>): Promise<ReachResult> {
    return reachRun.reach(...args);
  }
  private reclaimRouteSoon(...args: Parameters<ReachRun["reclaimRouteSoon"]>): void {
    reachRun.reclaimRouteSoon(...args);
  }
  private takeLeaving(sessionId: string): Promise<void> {
    return sessionRevives.takeLeaving(sessionId);
  }
  private reviving(sessionId: string): boolean {
    return sessionRevives.reviving(sessionId);
  }
  private relaunchFor(record: HarnessSession): () => Promise<SessionSpec> {
    return sessionRevives.relaunchFor(record);
  }
  private parkedDoOf(todoId: string): Promise<HarnessSession | undefined> {
    return owedAnswers.parkedDoOf(todoId);
  }
  private owedAnswersFor(...args: Parameters<OwedAnswers["owedAnswersFor"]>): ReturnType<OwedAnswers["owedAnswersFor"]> {
    return owedAnswers.owedAnswersFor(...args);
  }
  private untellOnFailure<T>(owed: Untellable[], send: () => Promise<T>): Promise<T> {
    return owedAnswers.untellOnFailure(owed, send);
  }
  private untellIfStartFails(...args: Parameters<OwedAnswers["untellIfStartFails"]>): ReturnType<OwedAnswers["untellIfStartFails"]> {
    return owedAnswers.untellIfStartFails(...args);
  }
  private deliverHeldTo(session: LiveSessionFace): ReturnType<HeldAnswers["deliverHeldTo"]> {
    return heldAnswers.deliverHeldTo(session);
  }
  private watchHeld(...args: Parameters<HeldAnswers["watchHeld"]>): ReturnType<HeldAnswers["watchHeld"]> {
    return heldAnswers.watchHeld(...args);
  }
  private deliverOriginAnswers(...args: Parameters<AnswerDelivery["deliverOriginAnswers"]>): ReturnType<AnswerDelivery["deliverOriginAnswers"]> {
    return answerDelivery.deliverOriginAnswers(...args);
  }

  // Every start method closes over record.attachId, never the raw caller id:
  // the app links todos by ref (/todos/TODO-31), createSession normalises for
  // storage, and a spec built from the raw ref hands the MCP servers a string
  // that fails every comparison against stored uuids (docs ownership) while
  // ref-normalising tools quietly work — the hardest-to-spot failure shape
  // this codebase has produced.
  async startProductSession(
    productId: string,
    firstPrompt: UserInput,
    model?: string,
    effort?: EffortLevel | null,
    job: AltitudeJob = "explore",
    // A platform wake (`wakeRole`, AFK-341) supplies its own dated title,
    // the same reason a codebase pass supplies none at all — neither
    // is asked to rename itself, and both would otherwise be named
    // identically to every session before them.
    titleOverride?: string,
    /** Run once the row exists and before its spec is built: a Verify claims its round here (AFK-1746), so its spec can read it. */
    born?: (record: HarnessSession) => Promise<void>,
  ): Promise<LiveSessionFace> {
    assertSessionsWired("Starting a session");
    await refuseOnKillSwitch("Starting a session");
    const record = await createSession(
      "product",
      productId,
      // A pass is started from a prefilled prompt, so the prompt's opening
      // would name every pass in the product's history identically — and it
      // is never asked to rename itself. The platform writes its date
      // instead (AFK-191).
      titleOverride ?? JOB_PROFILE[job].title?.() ?? titleFromPrompt(firstPrompt.text),
      // Marked for every job but `explore` (AFK-336): the row is what a
      // revival reads its rung off, and an unmarked product row already
      // reads as an exploration.
      job === "explore" ? undefined : job,
      // Whoever typed its first words owns it (AFK-1040); a role's wake
      // types none, so a role's own session starts unowned.
      firstPrompt.speaker ?? null,
    );
    await born?.(record);
    return await this.launch(
      record,
      () => specFor(record, firstPrompt.text),
      firstPrompt,
      { model, effort, job },
    );
  }

  /**
   * Start a click op's driver (AFK-10220): a product session of job
   * `click_op` on the click op's product, in the cell that serves its
   * client and on that client's engine, its first prompt the click op as the
   * store holds it. Its row is written on the run before its spec is built,
   * so the spec reads where it goes; a start that never comes up ends the
   * run, saying why. Returns the session's id.
   */
  async startClickOpDriver(todo: { ref: string; productId: string }, runId: string, prompt: string): Promise<string> {
    const { setClickOpRunSession, updateClickOpRun } = await import("./store/bound/click-op-runs");
    const session = await this.startProductSession(todo.productId, { text: prompt, attachments: [], wake: {} }, undefined, undefined, "click_op", `Click op driver · ${todo.ref}`, async (record) => {
      await setClickOpRunSession(runId, record.id);
    });
    session.ifStartFails(async (why) => {
      await updateClickOpRun(runId, { state: "lost", why: `afk's browser didn't start: ${await startErrorWords(why)}`, ended: true });
    });
    return session.id;
  }

  /**
   * Start a Verify round of any kind (AFK-2008): a fresh, unattended product
   * session titled by its kind, told what to read. Its start writes the kind
   * on the row and claims the round before the spec is built, so the spec
   * reads it; a start whose process never comes up undoes the claim as its
   * kind says (`VerifyKindAdapter.undo`). Where it is admitted is the
   * caller's, as its kind says (`admission`): the ready sweep, inside the
   * cell's ceiling, for a Do's change; at once for a plan or a range. Null
   * once it is under way, or why it can't be; the kill switch refuses it as
   * it refuses every start.
   */
  async startVerifyRound<K extends VerifyKind>(kind: K, round: RoundRecord[K]): Promise<string | null> {
    const adapter = VERIFY_ADAPTERS[kind] as unknown as VerifyKindAdapter<K>;
    const brief = await adapter.brief(round);
    if (typeof brief === "string") return brief;
    const prompt: UserInput = { text: wakePrompt(brief.task, false), attachments: [], wake: {} };
    const session = await this.startProductSession(round.productId, prompt, undefined, undefined, "verify", brief.title, async (record) => {
      await setSessionVerifyKind(record.id, kind);
      if (!(await adapter.claim(round, record.id))) throw new Error(`${brief.title} is no longer queued`);
    });
    session.ifStartFails(async (why) => await adapter.release(round, session.id, await failedStartWords(session.id, why)));
    return null;
  }

  /**
   * Start a Do on one todo — the one job a todo has. The prompt is the
   * platform's, not a human's: the todo is already the whole assignment and
   * the preamble has already spoken it, so there is nothing for a composer
   * to add.
   *
   * The mode goes on the row because it has to outlive this call: `relaunchFor`
   * rebuilds a resumed session's spec from the row alone.
   *
   * **Do puts its todo on Activity** — it is what Start runs — which is the one
   * thing here that reaches past the session: a sitting that grills, builds,
   * lands and closes is work in flight by any reading, and the board's claim is
   * to be the complete answer to what is. Marking before `createSession` so the
   * row is born onto a card rather than joining one a moment later. Which
   * column that card sits in is worked out from who it waits on (AFK-573),
   * so nothing about it is written here.
   */
  async startTodoSession(
    todoId: string,
    model?: string,
    mode: TodoSessionMode = "do",
    effort?: EffortLevel | null,
    // The ready sweep's start (AFK-548): one whose process never comes up
    // goes back in the Ready queue under the mark it used up. A human's
    // Start is there to see the failure, so it stays on the board, and it
    // forgets an earlier failure's backoff — the human changed the facts.
    // `by`: the person who pressed Start, named to a Do it revives (AFK-2300).
    // `retry`: the sweep starting again a Do on Activity whose fresh start
    // never came up (AFK-4262), which stays on the board if it fails again.
    // `fresh`: ⋯'s Start a fresh Do (AFK-11146), which revives nothing.
    // `ifUnresumed`: the press read Revive, and is told where its Do
    // couldn't be resumed after all and a fresh one started instead, which
    // `despiteNeeds` lets past unmet needs.
    opts: { fromSweep?: boolean; retry?: boolean; by?: Actor | null; fresh?: boolean; ifUnresumed?: () => void; despiteNeeds?: boolean } = {},
  ): Promise<LiveSessionFace> {
    // Refused before anything is claimed or written (AFK-1062).
    assertSessionsWired("Starting a Do");
    await refuseOnKillSwitch("Starting a Do");
    // A product afk doesn't manage has no Dos (AFK-2647): refused before a
    // revive too, so a parked card on one never comes back to life.
    // Read once, and handed down (AFK-5394): again only after a revive that
    // came to nothing, which may have taken a Do on its way out.
    let todo = await getTodo(todoId);
    const productOfTodo = todo ? await getProduct(todo.productId) : null;
    const unmanaged = productOfTodo ? unmanagedRefusal(productOfTodo, "starts work on its todos") : null;
    if (unmanaged) throw new DoRefused(unmanaged);
    // Start on a todo on Activity revives its newest Do (AFK-2300,
    // AFK-11146), history and all, wherever it can be resumed, whatever
    // ended it, rather than taking the todo over with a fresh one. Before
    // the claim below: `revive` checks and claims for itself, and would read
    // this start's claim as another Do starting. A todo with no Do to resume
    // starts fresh, as ⋯'s Start a fresh Do does. The sweep never starts a
    // parked card (`startable`).
    if (mode === "do" && !opts.fromSweep && todo && (await this.revivesHere(todo))) {
      const revived = opts.fresh ? await this.takeLeavingOn(todo) : await this.reviveOnStart(todo, opts.by ?? null);
      if (revived) return revived;
      if (!opts.fresh) todo = await getTodo(todoId);
    }
    // A press that read Revive and revived nothing, whether its Do couldn't
    // be resumed or the todo had left Activity since the page read it,
    // starts fresh saying so, and never past unmet needs the person didn't
    // choose to start past (`despiteNeeds`).
    const unresumed = !!todo && !!opts.ifUnresumed && (await this.unresumedStart(todo, opts.despiteNeeds === true));
    // Claimed before the first await and released once the session is in
    // the live map (AFK-654). On Postgres each store call below is a round
    // trip, and a human's Start and a sweep tick on one Ready todo would
    // otherwise both get through to `launch` and run two Dos. The claim is
    // on `globalThis` (AFK-800): the sweep runs in instrumentation's copy of
    // this module and Start in a route's, and a claim each copy kept for
    // itself let AFK-637, AFK-771 and AFK-800 each start twice in one moment.
    if (!todo) throw new Error(`no todo with id ${todoId}`);
    const key = todo.id;
    if (startingTodos.has(key)) throw new DoRefused(`a Do is already starting on ${todo.ref}`);
    startingTodos.add(key);
    try {
      const session = await this.startTodoSessionNow(todo, model, mode, effort, { ...opts, unresumed });
      if (unresumed) opts.ifUnresumed?.();
      return session;
    } finally {
      startingTodos.delete(key);
    }
  }

  /**
   * Whether a person's Start on this todo reaches its newest Do (AFK-11146):
   * open and on Activity, and, off a parked card, with no Do live or coming
   * back after a restart, which the start below refuses as it always has.
   */
  private async revivesHere(todo: Todo): Promise<boolean> {
    if (!revivesOnStart(todo)) return false;
    return isParkedCard(todo) || this.doRefusal(todo, await this.dosOn(todo.id), null) === null;
  }

  /**
   * ⋯'s Start a fresh Do (AFK-11146), which revives nothing: the todo's Do
   * on its way out is taken first, as a revive takes it. Always null.
   */
  private async takeLeavingOn(todo: Todo): Promise<null> {
    const parked = await this.parkedDoOf(todo.id);
    if (parked) await this.takeLeaving(parked.id).catch((e: Error) => { throw new DoRefused(e.message); });
    return null;
  }

  /**
   * A press that read Revive revived nothing (AFK-11146): true, so the
   * fresh Do it starts says why, unless the todo's needs are unmet and the
   * person didn't choose to start past them, which is refused.
   */
  private async unresumedStart(todo: Todo, despiteNeeds: boolean): Promise<true> {
    const unmet = despiteNeeds ? [] : unmetNeeds((await needsOf(todo.id)).needs);
    if (unmet.length > 0) throw new DoRefused(`The parked Do couldn't be resumed, and ${todo.ref} needs ${sayNeeds(unmet)} done first`);
    return true;
  }

  /**
   * Revive the Do parked on this todo because a person pressed Revive on it
   * (AFK-2300, AFK-11146): `reviveRest`'s reach — what it is owed first, its
   * wait cleared and put back if the process never comes up — telling it who
   * pressed Revive, why it stopped where no wait or rest says, and what it
   * still needs. Whatever ended it: afk's park, a restart, or a person's End,
   * since Revive is their later act, as their message would be. Null where
   * there is no Do to resume, and the caller starts a fresh one.
   */
  private async reviveOnStart(todo: Todo, by: Actor | null): Promise<LiveSessionFace | null> {
    // Its Do on its way out, its process outliving its finish (AFK-2366), is
    // taken first, so Start revives it rather than finding it live.
    // A refusal is the person's to read (AFK-4709): nothing has started.
    const parked = await this.parkedDoOf(todo.id);
    if (parked) await this.takeLeaving(parked.id).catch((e: Error) => { throw new DoRefused(e.message); });
    const told = await this.startRevivalOf(todo, by);
    // One compacting before its rest (AFK-5687) is still in its process:
    // Start stops the compaction and ends the rest, and it is told there,
    // behind the compaction it stopped, with no revive in a fresh pod.
    const compacting = parked ? this.live.get(parked.id) : undefined;
    if (compacting?.compactingBeforeRest) {
      await compacting.stopRestCompaction(by);
      await setTodoRest(BY_PLATFORM, todo.id, null);
      await compacting.sendPlatformMessage(told.message, told.event);
      return compacting;
    }
    const reached = await this.reach(
      { doOf: todo },
      async () => [told],
      { ifLive: "leave", standIn: "none", byHand: "revive", needs: "resumable", owedFirst: true, clearsWait: true, adoptWithinMs: this.personWaitMs },
    );
    if ("woke" in reached) return reached.woke;
    if ("live" in reached) return reached.live;
    return null;
  }

  /**
   * What a Do revived by a person's Revive is told (AFK-2300, AFK-11146):
   * who pressed it, what it still needs, cut for the Do before the reach
   * claims its wait (AFK-4540), and, where no wait or rest says why it
   * stopped, what ended it.
   */
  private async startRevivalOf(todo: Todo, by: Actor | null) {
    const unmet = await endsForDo(todo, unmetNeeds((await needsOf(todo.id)).needs));
    const newest = !todo.waitOn && !todo.restAt ? (await newestDoEnds([todo.id]))[todo.id] : undefined;
    return {
      message: startRevivalMessage(todo, by?.name ?? null, unmet, reviveOf(todo, newest, false)),
      event: {
        type: "start_revived",
        payload: { todo: todo.ref, ...(by ? { person: by } : {}), ...(todo.waitOn ? { wait: todo.waitOn } : {}) },
      },
    };
  }

  private async startTodoSessionNow(
    todo: Todo,
    model: string | undefined,
    mode: TodoSessionMode,
    effort: EffortLevel | null | undefined,
    opts: { fromSweep?: boolean; retry?: boolean; by?: Actor | null; unresumed?: boolean },
  ): Promise<LiveSessionFace> {
    const todoId = todo.id;
    // The route refuses a hold with a 409 and the sweep never picks one; this
    // is the floor beneath both, for any caller that forgets (AFK-525).
    const hold = holdRefusal(todo);
    if (hold) throw new Error(hold);
    // One Do on a todo at a time (AFK-800), whoever presses Start: a Do
    // that is live or coming back after a restart refuses a second. One
    // parked or resting that `startTodoSession` could not revive (AFK-2300)
    // is taken over, and never comes back beside this one.
    const dos = await this.dosOn(todo.id);
    const refused = this.doRefusal(todo, dos, null);
    if (refused) throw new DoRefused(refused);
    // Nor on a subscription that doesn't serve its owner (AFK-1053): the
    // route and the sweep check first, and this is the floor beneath them.
    const accountHeld = await todoAccountHold(todo);
    if (accountHeld) throw new DoRefused(`${todo.ref} ${accountHeld}`);
    const job = TODO_MODES[mode];
    // Only where there is one to forget: the todo was read for this start.
    if (!opts.fromSweep && todo.startFailedAt !== null) await clearStartFailure(todoId);
    // The sweep's start is afk's, a pressed Start the person's (AFK-3142).
    await putOnActivity(opts.fromSweep ? BY_PLATFORM : byPersonIf(opts.by), todoId);
    // The Do this one follows, whose last life may have gone before it read what it was told (AFK-9958).
    const before = dos.at(-1);
    const record = await createSession(
      "todo",
      todoId,
      `${job.titlePrefix} ${todo.ref}: ${todo.title}`,
      mode,
    );
    // The store's claim on the todo's Do (AFK-1066), the floor beneath the
    // guards above, which see only this server: on a hub whose leader is
    // changing hands, two servers can both get this far, and only one row
    // wins the claim. The loser's row never ran, so it ends here.
    const holder = await claimDo(todo.id, record.id);
    if (holder) {
      await recordSessionStatus(record.id, "ended");
      throw new DoRefused(`${todo.ref} already has a live Do (session ${holder}) — message it rather than starting another`);
    }
    // The lane this start takes its turn in, kept for the pace (AFK-2245): a
    // read that fails leaves none, and the pace reads the todo's row instead.
    // A person's press answers without it (AFK-5394): its reads of the order
    // are no wait of theirs, so they run behind the request. The sweep's
    // start keeps the lane before the next start, as its record reads it.
    if (mode === "do") {
      const lane = async () => {
        const at = await (await import("./order-read")).laneAtStart(todo);
        if (at) await recordStartLane(record.id, at);
      };
      const kept = opts.fromSweep ? lane() : outsideRequest(() => outsideCount(lane));
      const logged = kept.catch((e: unknown) => log.error("session-manager", `could not record the lane of ${todo.ref}'s start`, e));
      if (opts.fromSweep) await logged;
    }
    // A retry of a start the restart took before it came up (AFK-3841)
    // opens its transcript with the reason, ahead of the session's own lines.
    if (opts.retry && todo.startFailedWhy === LOST_START_LINE) await appendSessionEvent(record.id, "start_lost", {});
    // And a pressed Revive whose Do couldn't be resumed (AFK-11146) with that.
    if (opts.unresumed) await appendSessionEvent(record.id, "start_unresumed", { todo: todo.ref });
    // The opening line is the platform's, never typed, so it never carries
    // attachments, and is marked as a wake so it never reads as a person's
    // words (AFK-7380).
    const session = await this.launch(
      record,
      () => specFor(record),
      { text: job.firstPrompt(todo.ref), wake: {} },
      {
        model,
        effort,
        // The channel a per-job default arrives by.
        job: mode,
      },
    );
    // A sweep's start that never comes up goes back where the order had it,
    // with no stop's hold (AFK-1184): a failed spawn holds nothing, and the
    // sweep starts it again once the backoff has run. A retry of a start on
    // Activity stays there, its failure counted on the backoff (AFK-4262).
    if (opts.fromSweep && !opts.retry) {
      session.ifStartFails(async () => await requeueStart(BY_PLATFORM, todo.id));
    }
    // A fresh Do is the same Do to the user (AFK-588), so it hears what an
    // earlier one was owed (AFK-625) — behind its opening line, where
    // `start` holds platform messages, so it knows its todo first. Start
    // has just cleared the stamp the sweep would have told them on.
    if (before) await owedAnswers.untellUnheard(todo.id, before.id);
    const owed = await this.owedAnswersFor(todo, session.id);
    await this.untellOnFailure(owed, async () => {
      for (const a of owed) await session.sendPlatformMessage(a.message, a.event, undefined, a.toldIn);
    });
    for (const a of owed) this.untellIfStartFails(session, a);
    return session;
  }

  async startClientDocsSession(
    clientId: string,
    firstPrompt: UserInput,
    model?: string,
    effort?: EffortLevel | null,
  ): Promise<LiveSessionFace> {
    assertSessionsWired("Starting a session");
    await refuseOnKillSwitch("Starting a session");
    const record = await createSession("client", clientId, titleFromPrompt(firstPrompt.text), undefined, firstPrompt.speaker ?? null);
    return await this.launch(record, () => specFor(record), firstPrompt, {
      model,
      effort,
      job: "explore",
    });
  }

  /**
   * Start a filed conversation's reader (AFK-14297): a client session of
   * job `conversation`, titled as its reading wake is, owned by nobody since
   * it asks nobody anything. It is named the conversation's reader before
   * its spec is built, where its reader is still `from`, so two presses of
   * Read it again start one; a start that loses that race, or never comes
   * up, leaves the conversation reading Not read yet. Returns the session's
   * id, or null where another reader took it first.
   */
  async startConversationReader(conversation: { id: string; clientId: string; title: string; firstMessage: string }, from: string | null): Promise<string | null> {
    assertSessionsWired("Starting a session");
    await refuseOnKillSwitch("Starting a session");
    const { setConversationReader } = await import("./store/bound/teams");
    const record = await createSession("client", conversation.clientId, conversation.title, "conversation", null);
    if (!(await setConversationReader(conversation.id, record.id, from))) {
      await recordSessionStatus(record.id, "ended");
      return null;
    }
    const session = await this.launch(record, () => specFor(record), { text: conversation.firstMessage, attachments: [], wake: {} }, { job: "conversation" });
    return session.id;
  }

  /**
   * Start a team's tidy before its next conversation (AFK-14298): a client
   * session of job `conversation` in its tidying mode, titled as its wake
   * is, owned by nobody since it asks nobody anything. It is named the
   * team's tidier for the date claimed before its spec is built; a start
   * that finds the claim moved on ends at once. Returns the session's id,
   * or null where the claim was no longer this one.
   */
  async startTidier(t: { teamId: string; clientId: string; team: string; for: string }): Promise<string | null> {
    assertSessionsWired("Starting a session");
    await refuseOnKillSwitch("Starting a session");
    const { setTidier } = await import("./store/bound/teams");
    const { tidyFirstMessage, tidyTitle } = await import("./conversation-words");
    const record = await createSession("client", t.clientId, tidyTitle(t), "conversation", null);
    if (!(await setTidier(t.teamId, record.id, t.for))) {
      await recordSessionStatus(record.id, "ended");
      return null;
    }
    const session = await this.launch(record, () => specFor(record), { text: tidyFirstMessage(t), attachments: [], wake: {} }, { job: "conversation" });
    return session.id;
  }

  /**
   * Start afk's writing of a team request from a person's words (AFK-14300):
   * a client session of job `conversation` in its filing mode, titled as its
   * wake is, owned by nobody since it asks nobody anything. `claim` names it
   * the Ask's writer before its spec is built; a start whose claim no longer
   * holds, since the Ask closed meanwhile, ends at once. Returns the
   * session's id, or null where the claim didn't hold.
   */
  async startRequestFiler(f: { askId: string; team: { id: string; name: string }; clientId: string; person: string; words: string }, claim: (sessionId: string) => Promise<boolean>): Promise<string | null> {
    assertSessionsWired("Starting a session");
    await refuseOnKillSwitch("Starting a session");
    const { filingFirstMessage, filingTitle } = await import("./conversation-words");
    const ask = await getTodo(f.askId);
    const record = await createSession("client", f.clientId, filingTitle(f.team.name), "conversation", null);
    if (!ask || !(await claim(record.id))) {
      await recordSessionStatus(record.id, "ended");
      return null;
    }
    const session = await this.launch(record, () => specFor(record), { text: filingFirstMessage({ team: f.team.name, ask: ask.ref, person: f.person, words: f.words }), attachments: [], wake: {} }, { job: "conversation" });
    return session.id;
  }

  /**
   * Whether the newest Do on this todo is a fresh start that never came up
   * and nothing else will bring back (AFK-4262): it has no resume handle,
   * nothing is live, starting or awaiting adoption on the todo, and no person
   * ended it. The sweep starts such a todo again once its backoff has run.
   */
  async freshStartNeverUp(todoId: string): Promise<boolean> {
    const todo = await getTodo(todoId);
    if (!todo || todo.state !== "open" || todo.onActivityAt === null || todo.stoppedAt !== null) return false;
    const dos = await this.dosOn(todoId);
    const newest = dos.at(-1);
    if (!newest || newest.cliSessionId || this.reviving(newest.id)) return false;
    if (startingTodos.has(todo.id) || this.doRefusal(todo, dos, null) !== null) return false;
    return freshStartJudged(todo, newest, (await sessionEndedSince(newest.id, newest.createdAt))?.by);
  }


  /**
   * A runner nobody here knows (AFK-659): a session the last server started,
   * still running after it went. Adopted into a fresh live session on the
   * same row, with the spec a revive would build — or refused, where the
   * row is gone or a live session here already holds it, which sends the
   * runner away.
   */
  async adopt(sessionId: string, link: RunnerLink, busy: boolean): Promise<boolean> {
    // Thrown, never false, which would send the runner away for good (AFK-5772).
    assertSessionsWired("Adopting a session's runner");
    // Its hello came through, so the route to this server is up (AFK-5764).
    routeHeard();
    const record = await getSession(sessionId);
    if (!record) return false;
    const todoDo = record.altitude === "todo" && record.mode === "do";
    const dos = todoDo ? await this.dosOn(record.attachId) : [];
    const todo = todoDo ? await getTodo(record.attachId) : null;
    const hold = await routeHoldOf(record.id);
    const existing = this.live.get(sessionId);
    if (existing && existing.status !== "ended" && existing.status !== "error") return false;
    // A runner that outlived a restart under the kill switch is sent away,
    // which shuts it down (AFK-1062).
    const stopped = await killSwitchRefusal("Adopting a session's runner");
    if (stopped) {
      log.error("session-manager", `refused to adopt session ${sessionId}'s runner: ${stopped}`);
      void appendSessionEvent(sessionId, "do_refused", { why: stopped }).catch(() => {});
      return false;
    }
    // Two runners on one todo come back from a restart (AFK-800): the first
    // adopted is its Do, and the second is sent away, which shuts it down.
    // Judged with no await before the session goes live, so two hellos
    // cannot both get through.
    const refused = todo ? this.doRefusal(todo, dos, sessionId, { adopting: true }) : null;
    if (refused) {
      log.error("session-manager", `refused to adopt session ${sessionId}'s runner: ${refused}`);
      void appendSessionEvent(sessionId, "do_refused", { why: refused }).catch(() => {});
      return false;
    }
    const session = this.liveSession(record.id, this.relaunchFor(record));
    session.bornAs(record);
    // Before it is live here, so no tick counts a route's origin against
    // the caps in between (AFK-673).
    session.wokenByRoute = hold.wokenByRoute;
    this.setLive(session);
    void session.adopt(link, busy, hold.askingTodos.length > 0);
    await this.deliverHeldTo(session);
    // What the last server handed it is watched again (AFK-4494), so it
    // settles at this session's rest as it would have there.
    if ((await heldQuestionsDeliveredTo(session.id)).length > 0) this.watchHeld(session);
    // An answer the last server held for this turn's end went with it
    // (AFK-3613), but the store still holds it untold: told once the session
    // is up, now where it is idle and at its turn end where it is mid-turn.
    if (!todoDo) {
      void session.startOutcome
        .then(async (outcome) => outcome.up && (await this.deliverOriginAnswers(record.id)))
        .catch((e) => log.error("session-manager", `could not tell adopted session ${record.id} its answers`, e));
    }
    // What the last server claimed told and its runner never received
    // (AFK-10649) is told again, once the session is up here.
    void session.startOutcome
      .then((outcome) => outcome.up && watchUnreceived(session, link, () => this.tellAgain(record, todo)))
      .catch((e) => log.error("session-manager", `could not watch what adopted session ${record.id} never received`, e));
    this.reclaimRouteSoon(session, hold);
    return true;
  }

  /**
   * Tell an adopted session again what its runner never received
   * (AFK-10649), by the path a tell to a live session takes: a Do hears
   * what it is owed, as any reach that tells it does; another session its
   * answers and what its holders settled.
   */
  private async tellAgain(record: HarnessSession, todo: Todo | null): Promise<void> {
    if (todo) {
      await this.reach({ doOf: todo, record }, async () => [], {
        ifLive: "tell",
        standIn: "none",
        byHand: "refuse",
        needs: "handle",
        offActivity: "parked",
        parked: "leave",
        owedFirst: true,
        key: "told-again",
      });
      return;
    }
    await this.deliverOriginAnswers(record.id);
    await answerDelivery.deliverSessionHeldAnswers(record.id);
  }

}

export const sessionStarts = new SessionStarts();
