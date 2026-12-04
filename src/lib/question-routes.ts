import { log } from "./log";
import { holdQuestion, originForwardedQuestions } from "./store/bound/deferred-questions";
import { getProduct, getTodo } from "./store/bound/products";
import { recordAfkRead } from "./store/bound/reach";
import { answersKept, getSession, listSessionsFor, originForwardedBy, routeHolder, routesUnsettled } from "./store/bound/sessions";
import { recordClassifierSpend } from "./store/bound/spend";
import { accountAtLevel } from "./session-pick";
import { adoptionSettled } from "./adoption-grace";
import { HELD_FOR_ORIGIN, type DesignPin } from "./domain/cards";
import { backstopRest, isLiveStatus, isRoleJob } from "./domain/sessions";
import { wakeTitle, type PlatformText } from "./wakes";
import { sayWithQuestionHolds } from "./role-holds";
import type { DeferredQuestion } from "./domain/cards";
import type { RoleJob } from "./domain/jobs";
import type { HarnessSession, QuestionKind, WakeJob, WakeOwner } from "./domain/sessions";
import { QUESTION_KIND_MODEL, classifyQuestionKind } from "./question-kind";
import { NOBODY, reached, unreachable, type AcrossTarget, type PassedOn, type Reach } from "./route-policy";
import { routedNames } from "./origin-settle";
import type { AskQuestionSpec } from "./question-types";
import type { QuestionImages } from "./asset-ingest";
import { parseDesignLink } from "./design-ref";
import type { Origin } from "./grill";
import { liveSessions } from "./live-sessions";
import { liveRoles } from "./role-sessions";
import { roleWakes, startJobSession, type RoleWakes } from "./role-wakes";
import { GO_AHEAD_CHECK } from "./grill";
import { GO_AHEAD_EFFORT, batchPaths, goAheadTitle } from "./go-ahead-check";
import { ownEffortSet } from "./model-dials";
import { appendSessionEvent } from "./store/bound/sessions";
import { run } from "./run-command";
import { mainRefOf } from "./main-ref";
import type { LiveSessionFace } from "./live-session-face";
import { JOB_PROFILE, answersAsFiler, filerStandIn } from "./job-profiles";
import {
  goAheadBatchMessage,
  routedQuestionsMessage,
  roleRoutedQuestionsMessage,
  askedRoleMessage,
  roleRoutedLooseEndMessage,
  subjectFilerMessage,
} from "./preambles";
import { callerFor } from "./reach";
import { ROLE_COPY } from "./role-copy";
import { rolesTakingQuestions } from "./architect";
import type { Product } from "./domain/products";
import type { Todo } from "./domain/todos";
import { originRef } from "./session-rows";
import type { HeldRole } from "./session-spec";
import { reachRun, type ReachResult, type ReachRun } from "./reach-run";
import { waitsOnAsker } from "./route-loops";
import { sinceWrittenBy } from "./since-written";
import { handClickOps } from "./click-ops-switch";
import { filedByRole } from "./filed-by-role";

/**
 * Where a session's questions are put (AFK-5221, SM4 of AFK-5132's plan):
 * to the session that filed a Do's todo, to a standing role here or on
 * another product, to the product manager for a loose end, or held for a
 * role that could not be reached. Below the manager, so a launch spec's
 * route hooks call this rather than `session-manager.ts`; each reaches its
 * holder through `reach-run.ts`.
 */

/**
 * What a row held for a role on `holderProduct` records as `heldOn`
 * (AFK-2383, AFK-3605): that product, where it is another product's role.
 */
export function heldOnFor(holderProduct: string, heldFor: RoleJob | typeof HELD_FOR_ORIGIN, productId: string): string | null {
  return heldFor !== HELD_FOR_ORIGIN && holderProduct !== productId ? holderProduct : null;
}

/** A question's pinned design, as `askQuestions` wrote it onto the spec (AFK-848), for its stored row. */
function specPin(design: string | undefined): DesignPin | null {
  const link = parseDesignLink(design);
  return link?.version && link.board ? { id: link.id, version: link.version, board: link.board } : null;
}

/** A question's options as its stored row keeps them: label, description and recommendation, nothing else. */
export function storedOptions(q: AskQuestionSpec): DeferredQuestion["options"] {
  return q.options.map((o) => ({
    label: o.label,
    ...(o.description ? { description: o.description } : {}),
    ...(o.recommended ? { recommended: true } : {}),
  }));
}

/** What every stored or held row copies from the question as asked: its words, options and pictures. */
export function storedFields(q: AskQuestionSpec, images: QuestionImages) {
  return {
    question: q.question,
    header: q.header ?? null,
    multiSelect: !!q.multiSelect,
    options: storedOptions(q),
    canvasUrl: q.canvas_url ?? null,
    design: specPin(q.design),
    image: images.get(q.question) ?? null,
    hand: q.hand ?? null,
    // A routed command (AFK-7220): a held row keeps it for the ops manager.
    command: q.command ?? null,
  };
}

/** Whether a role on this product takes the questions routed to it (AFK-2427): `rolesTakingQuestions`' one answer. */
export async function roleTakesQuestions(product: Product, job: RoleJob): Promise<boolean> {
  return (await rolesTakingQuestions(product)).includes(job);
}

/**
 * How many times a holder may end without settling a Do's question before
 * it goes to the user rather than to that holder again (AFK-11024).
 */
export const UNANSWERED_ENDS = 2;

/**
 * How far back those routes are read: a day. The trade they end takes a
 * round a minute or so, and a day of routes is a few hundred rows of one
 * type (417 on the board's busiest day to 27 Nov 2026), where a todo's
 * whole life could be the table's every route.
 */
const UNANSWERED_WINDOW_MS = 24 * 60 * 60 * 1000;

export class QuestionRoutes {
  private get live(): Map<string, LiveSessionFace> {
    return liveSessions.live;
  }
  private listLive(): ReturnType<typeof liveSessions.listLive> {
    return liveSessions.listLive();
  }
  private adoptionSettles(): Promise<void> {
    return roleWakes.adoptionSettles();
  }
  private standInFor(filer: HarnessSession, reached: HarnessSession, message: PlatformText): Promise<PlatformText> {
    return liveRoles.standInFor(filer, reached, message);
  }
  private wakeHeld(owner: WakeOwner, job: WakeJob): ReturnType<RoleWakes["wakeHeld"]> {
    return roleWakes.wakeHeld(owner, job);
  }
  private reach(...args: Parameters<ReachRun["reach"]>): Promise<ReachResult> {
    return reachRun.reach(...args);
  }
  private watchRoute(origin: LiveSessionFace, doSessionId: string): void {
    reachRun.watchRoute(origin, doSessionId);
  }

  /**
   * Put a Do session's parked questions to the session that filed its todo
   * (AFK-178), and say which one took them — or null, and the card parks on the
   * user. That is an exploration, a codebase pass (AFK-284), or since
   * AFK-249 a Do or Chat that found the work on the way, whether or not its
   * own todo is still open (AFK-11253): each holds what the body does not,
   * and the route wakes it. Only an origin that is dead with no resume
   * handle is refused, and a Verify (AFK-1892), which files a failed range's
   * fix todos but answers nothing: the tech lead hears its todo's questions
   * in its place (`filerStandIn`, `routeToStandIn`).
   *
   * A pass was excluded until AFK-284, on the reading that it files findings
   * for the user to judge. It files nothing without that judgement: it grills
   * each candidate on a card and files only what the user accepts, so by the
   * time a todo exists it holds the agreed shape and its reasoning, as an
   * exploration does.
   *
   * A live origin hears them as a platform message wherever its conversation
   * is. A dead one is revived with them and remembers which Do woke it, so the
   * platform can end it again once nothing it was woken for is left — unless
   * it was a standing role whose job is live on the same owner now, which
   * hears them instead (`reach`, AFK-449), or a role session gone cold,
   * whose role is started fresh to hear them (`reach`, AFK-700).
   */
  async routeToOrigin(doSessionId: string, todoId: string, questions: AskQuestionSpec[], passedOn?: PassedOn): Promise<Reach> {
    const todo = await getTodo(todoId);
    if (!todo?.creatorSessionId) return NOBODY;
    // What the origin sent on, or rested on, while it was held for it
    // (AFK-589) goes on past it when asked again, as a live forward does —
    // and so does a live forward itself once an adoption has cleared the
    // grill that kept it (AFK-4388), read back off the Do's own log.
    const [held, live] = await Promise.all([originForwardedQuestions(todo.id), originForwardedBy(doSessionId)]);
    if (questions.some((q) => held.has(q.question) || live.has(q.question))) return NOBODY;
    const filer = await getSession(todo.creatorSessionId);
    // A Verify that filed it answers nothing (AFK-1892): its stand-in role
    // hears the batch as the filer's route, or, where that role is off, the
    // next rung does.
    if (filer && filerStandIn(filer)) return await this.routeToStandIn(doSessionId, todo, filer, questions);
    if (!filer || !answersAsFiler(filer)) return NOBODY;
    // A batch of nothing but findings says so (AFK-1593), as the product
    // manager's does: the origin's row reads "Weighing a loose end".
    const looseEnd = questions.length > 0 && questions.every((q) => q.loose_end);
    const event = {
      type: "questions_routed",
      // Marked as the filer's route (AFK-9211), so an answer it keeps while
      // the Do is away comes back as the filer's, not the role rung's.
      payload: { todo: todo.ref, ...routedNames(questions), filer: true, ...(looseEnd ? { looseEnd: true } : {}) },
    };
    // An origin that wrote the todo hears what changed in it since
    // (AFK-10918): it answers from its own words otherwise.
    const sinceWritten = async (to: HarnessSession) =>
      to.altitude !== "todo" && questions.some((q) => q.loose_end) ? await sinceWrittenBy(todo, to.id) : undefined;
    const originMessage = async (filerRecord: HarnessSession, to: HarnessSession) =>
      await this.standInFor(filerRecord, to, routedQuestionsMessage({
        todo: { ref: todo.ref, title: todo.title },
        questions,
        filer: to.altitude === "todo",
        productManager: to.job === "product_manager",
        sinceWritten: await sinceWritten(to),
        ...(await handClickOps(questions, todo.productId)),
        ...(passedOn ? { passedOn } : {}),
      }));
    const filedAsOf = (record: HarnessSession) =>
      record.altitude === "product" && record.job && isRoleJob(record.job) ? ROLE_COPY[record.job].self : undefined;
    // Asked again after a restart, it stays with the filer, or the stand-in
    // of its role, already working it (AFK-4499), whatever context it holds.
    const kept = await this.keptRoute(doSessionId, todo.ref, questions, (s) =>
      s.id === filer.id ||
      (filer.altitude === "product" && isRoleJob(filer.job) && s.altitude === "product" && s.attachId === filer.attachId && s.job === filer.job),
    );
    if (kept) {
      await this.keepRoute(kept, doSessionId, event.payload.questions, async () => ({ message: await originMessage(filer, kept.record), event }));
      const ref = await originRef(kept.record);
      const filedAs = filedAsOf(kept.record);
      return reached({ sessionId: kept.record.id, ref, label: ref ?? kept.record.title, ...(filedAs ? { filedAs } : {}) }, kept.at);
    }
    let record = filer;
    let result: ReachResult;
    try {
      result = await this.reach(
        { session: filer },
        async (to) => {
          record = to.record;
          return [{ message: await originMessage(filer, to.record), event }];
        },
        {
          ifLive: "tell",
          standIn: "warmOrFresh",
          byHand: "revive",
          needs: "handle",
          route: { askerId: doSessionId },
          title: wakeTitle(`Questions from ${todo.ref}`),
        },
      );
    } catch (e) {
      // An origin that cannot be reached falls to the next rung.
      log.error("session-manager", `could not reach ${todo.ref}'s origin`, e);
      return unreachable();
    }
    if ("gone" in result) return NOBODY;
    // Read again: a revival mints a ref for a row born before refs.
    const ref = await originRef(await getSession(record.id));
    // A role that filed this todo (AFK-344): its forward comes back to the
    // Do rather than reaching the user as written for it (AFK-665).
    const filedAs = filedAsOf(record);
    return reached({ sessionId: record.id, ref, label: ref ?? record.title, ...(filedAs ? { filedAs } : {}) });
  }

  /**
   * A Do's batch on a todo a Verify filed, put to the role that stands in
   * for it (AFK-11253): the tech lead, reached as `routeToRole` reaches a
   * role, but as the todo's filer — the route marked `filer`, and the
   * reached origin `filedAs` the role — so what it sends on goes on as a
   * filer's forward does, to the role its kind names and then the user,
   * never back to it. The skips ahead of the filer rung (a question marked
   * ops, a hand-over, a head naming a document a role owns) stand, since
   * `nextHop` reads them before this runs. Nobody where the role is off,
   * and unreachable where nothing could be put in front of it: the role
   * rung goes on from there.
   */
  private async routeToStandIn(doSessionId: string, todo: Todo, filer: HarnessSession, questions: AskQuestionSpec[]): Promise<Reach> {
    const job = filerStandIn(filer);
    if (!job) return NOBODY;
    const product = await getProduct(todo.productId);
    if (!product || !(await roleTakesQuestions(product, job))) return NOBODY;
    const message = roleRoutedQuestionsMessage({
      todo: { ref: todo.ref, title: todo.title },
      questions,
      role: ROLE_COPY[job].self,
      inPlaceOf: filer.title,
      ...(await handClickOps(questions, todo.productId)),
    });
    const event = {
      type: "questions_routed",
      // The filer's route (AFK-9211), so an answer kept while the Do is away comes back as the filer's.
      payload: { todo: todo.ref, ...routedNames(questions), asker: doSessionId, filer: true },
    };
    try {
      const role = await this.reachRole(product.id, job, doSessionId, `Questions from ${todo.ref}`, message, event);
      return reached({ ...role.origin, filedAs: ROLE_COPY[role.job].self }, role.since);
    } catch (e) {
      log.error("session-manager", `could not reach ${product.name}'s ${job} in place of ${todo.ref}'s Verify`, e);
      return unreachable();
    }
  }

  /**
   * The role that filed this todo and sent one of these on, or rested on it
   * unsettled, while it was held for it (AFK-4718): asked again, the batch
   * goes past it (`routeToOrigin`), and the role rung passes it by. Null
   * where none did, or the origin that did is no role.
   */
  async originPassedBy(todoId: string, questions: AskQuestionSpec[]): Promise<RoleJob | null> {
    const held = await originForwardedQuestions(todoId);
    for (const q of questions) {
      const job = held.get(q.question);
      if (job) return job;
    }
    return null;
  }

  /**
   * Who has ended twice without settling the head of a Do's batch
   * (AFK-11024), as the card names it, or null: two routes of it in the
   * last day, read from the store, to the same holder that nothing on the
   * todo's sessions' logs has taken off since, and none of that holder's
   * sessions live now. A
   * holder is a role by its product and job, whichever of its sessions
   * heard it, or the todo's filer where that is no role (`holderOf`). A Do preempted by
   * the role it asked is revived with a fresh grill, so no rest of the role
   * settles what its last life routed, and its new life would route it again.
   */
  async unansweredBy(todoId: string, questions: AskQuestionSpec[]): Promise<string | null> {
    const todo = await getTodo(todoId);
    const head = questions[0]?.question;
    if (!todo || !head) return null;
    const askers = await listSessionsFor("todo", todo.id);
    if (askers.length === 0) return null;
    const dayAgo = new Date(Date.now() - UNANSWERED_WINDOW_MS).toISOString();
    const since = [askers.map((r) => r.createdAt).sort()[0], dayAgo].sort()[1];
    const routes = await routesUnsettled(askers.map((r) => r.id), since, todo.ref, head);
    if (routes.length < UNANSWERED_ENDS) return null;
    const holders = new Map<string, { name: string; ids: string[] }>();
    for (const id of new Set(routes.map((r) => r.sessionId))) {
      const row = await getSession(id);
      const holder = !row ? null : await this.holderOf(row, todo);
      if (!holder) continue;
      const was = holders.get(holder.key);
      holders.set(holder.key, { name: holder.name, ids: [...(was?.ids ?? []), id] });
    }
    for (const { name, ids } of holders.values()) {
      if (routes.filter((r) => ids.includes(r.sessionId)).length < UNANSWERED_ENDS) continue;
      // One of its sessions still up may yet answer: the route stays with it.
      if (ids.some((id) => isLiveStatus(this.live.get(id)?.status ?? "ended"))) continue;
      return name;
    }
    return null;
  }

  /**
   * The holder a route's session counts for in `unansweredBy`: a role by
   * its product and job, its own product's or the one a route across
   * reached (AFK-11083), named by that product where it is another; else
   * the todo's filer; else none.
   */
  private async holderOf(row: HarnessSession, todo: Todo): Promise<{ key: string; name: string } | null> {
    if (row.altitude === "product" && isRoleJob(row.job)) {
      const self = ROLE_COPY[row.job].self;
      if (row.attachId === todo.productId) return { key: `${row.attachId}/${row.job}`, name: `the ${self}` };
      const product = await getProduct(row.attachId);
      return { key: `${row.attachId}/${row.job}`, name: `${product?.name ?? "another product"}'s ${self}` };
    }
    if (row.id !== todo.creatorSessionId) return null;
    return { key: `filer/${row.id}`, name: (await originRef(row)) ?? row.title };
  }

  /**
   * The route's third reader (AFK-339): a Do's batch put to the role the
   * route policy chose for it (`roleFor` in `route-policy.ts` — the Do's
   * mark, else the classifier, else the product manager), with what the
   * origin passed over or forwarded, or the whole routable batch where there
   * is no origin at all.
   *
   * **Which session.** The most recently started session on this product
   * whose row already says this job (AFK-336 marks every role job but
   * `explore` on its row) — a role is disposable, a fresh session per wake,
   * so there is no "the" session for a job beyond the latest one, exactly the
   * row a human starting one by hand from the product page leaves behind.
   * Where an older row of the job is the one live, it is that one
   * (`reach`, AFK-449): reviving the newest beside it would put two up
   * at once. Where none is live, the newest is revived only while it is
   * warm — stopped within the hour, holding under 250k tokens (`roleWarm`,
   * AFK-700) — and otherwise the role is started fresh with the batch, as
   * it is where no session of the job has ever run (`reachRole`, AFK-556)
   * rather than carding the user: a role switched on is reachable whether
   * or not anything has woken it yet. Where the newest left no resume
   * handle — its spawn failed — that row is launched again (AFK-560).
   *
   * **Couldn't reach it.** Where that revival or first start throws, this is
   * unreachable with the job, and the Do holds the batch for the role rather
   * than carding the user (AFK-555): its options are moves only the role can
   * make. A role reached that dies before it rests is the same case, caught
   * by `settleRoutesTo`.
   */
  async routeToRole(doSessionId: string, todoId: string, job: RoleJob, questions: AskQuestionSpec[]): Promise<Reach> {
    return await this.routeBatchToRole(doSessionId, todoId, job, { questions });
  }

  /** `routeToRole` with what afk's go-ahead check said of the batch, where it passed it on (AFK-10942). */
  async routeBatchToRole(doSessionId: string, todoId: string, job: RoleJob, batch: { questions: AskQuestionSpec[]; passedOn?: PassedOn }): Promise<Reach> {
    const { questions, passedOn } = batch;
    const todo = await getTodo(todoId);
    if (!todo || questions.length === 0) return NOBODY;
    const product = await getProduct(todo.productId);
    if (!product || !(await roleTakesQuestions(product, job))) return NOBODY;
    const message = roleRoutedQuestionsMessage({
      todo: { ref: todo.ref, title: todo.title },
      questions,
      role: ROLE_COPY[job].self,
      ops: job === "ops_manager",
      filed: await filedByRole(todo, job, product.id),
      ...(await handClickOps(questions, todo.productId)),
      ...(passedOn ? { passedOn } : {}),
    });
    // The asker rides on the route (AFK-7275), so credential_reach can tell
    // a Do on this todo asked from a todo named in its words.
    const event = {
      type: "questions_routed",
      payload: { todo: todo.ref, ...routedNames(questions), asker: doSessionId },
    };
    try {
      const role = await this.reachRole(product.id, job, doSessionId, `Questions from ${todo.ref}`, message, event);
      return reached({ ...role.origin, role: ROLE_COPY[role.job].self }, role.since);
    } catch (e) {
      // On, but nothing could be put in front of it: the Do holds the batch
      // for it rather than carding the user (AFK-555).
      log.error("session-manager", `could not reach ${product.name}'s ${job} for ${todo.ref}'s questions`, e);
      return unreachable(job);
    }
  }

  /**
   * The go-ahead check (AFK-10942): a session of job `go_ahead`, started
   * fresh on the batch that lifts a Do's plan hold, which answers it as the
   * filer would or passes it on. Its wake names the todo
   * (`questions_routed`), which charges its turns to the todo as a
   * manager's answer is (AFK-1945), and carries the paths the batch is
   * about, whose rules its spec quotes. The route is watched as an origin's
   * is, so a check that ends without settling passes the batch on.
   * Unreachable where it could not start, and the batch climbs on.
   */
  async routeToGoAhead(doSessionId: string, todoId: string, questions: AskQuestionSpec[]): Promise<Reach> {
    const todo = await getTodo(todoId);
    if (!todo || questions.length === 0) return NOBODY;
    const product = await getProduct(todo.productId);
    if (!product) return NOBODY;
    try {
      const paths = batchPaths(questions, await mainFiles(product));
      const payload = { todo: todo.ref, ...routedNames(questions), asker: doSessionId, check: true, paths };
      const session = await startJobSession(
        product.id,
        { text: goAheadBatchMessage({ todo: { ref: todo.ref, title: todo.title }, questions }), attachments: [], wake: {} },
        "go_ahead",
        {
          title: goAheadTitle(todo.ref),
          ...((await ownEffortSet("go_ahead", { productId: product.id })) ? {} : { effort: GO_AHEAD_EFFORT }),
          born: async (record) => void (await appendSessionEvent(record.id, "questions_routed", payload)),
        },
      );
      reachRun.watchRoute(session, doSessionId);
      return reached({ sessionId: session.id, ref: null, label: GO_AHEAD_CHECK, check: true });
    } catch (e) {
      log.error("session-manager", `afk's go-ahead check couldn't start for ${todo.ref}'s questions`, e);
      return unreachable();
    }
  }

  /**
   * An unmarked question's kind (`question-kind.ts`), on the account of the
   * client its product is on (AFK-428), with the classifier's spend recorded.
   * Null where the classifier could not say: the route then goes to the
   * product manager, which forwards what is not its own (grilled 2026-09-22).
   * Asked only once a Do's batch reaches the role rung, since it is a CLI
   * spawn.
   */
  async classifyKind(productId: string, head: AskQuestionSpec): Promise<QuestionKind | null> {
    const product = await getProduct(productId);
    if (!product) return null;
    // The pick at its product (AFK-2754): none, and it can't say.
    const account = await accountAtLevel({ kind: "product", id: product.id }, { model: QUESTION_KIND_MODEL });
    if (!account) return null;
    return await classifyQuestionKind(
      head.question,
      head.options.map((o) => ({ label: o.label })),
      product,
      undefined,
      async (cost) => {
        await recordClassifierSpend({
          classifier: "question-kind",
          model: cost.model,
          productId: product.id,
          accountId: account.id,
          cumUsd: cost.cumUsd,
          modelUsage: cost.modelUsage,
        });
      },
      account,
    );
  }

  /**
   * A batch from an attended session or a role, put to the role the route
   * policy chose for it: a role's marked with a kind another role on its
   * product answers (AFK-595, `roleRouteJob`) — the product manager asking
   * its ops manager, kind ops, which its information-slide rule tells it
   * to — and an exploration's or a pass's (no `askerJob`), marked with any
   * kind whose role is on (`attendedRouteJob`): consent to act to the ops
   * manager (AFK-824), every other kind since AFK-3126. `reachRole`, as a Do's route, so a role switched on but
   * never run has its first session started with the batch. Unreachable
   * where it could not be reached: no hold is written for either, and the
   * batch falls to its own rule for the user — an exploration's or a pass's
   * card says so where it was the ops manager.
   */
  async routeFromRole(askerId: string, askerJob: RoleJob | null, job: RoleJob, questions: AskQuestionSpec[]): Promise<Reach> {
    const asker = await getSession(askerId);
    const product = asker?.altitude === "product" ? await getProduct(asker.attachId) : undefined;
    if (!asker || !product || !(await roleTakesQuestions(product, job))) return NOBODY;
    const ref = await originRef(asker) ?? asker.title;
    const message = askedRoleMessage({
      ref,
      who: askerJob
        ? `This product's ${ROLE_COPY[askerJob].self}`
        : `${JOB_PROFILE[asker.job].family === "pass" ? "The pass" : "The exploration"} ${JSON.stringify(asker.title)},`,
      questions,
      role: ROLE_COPY[job].self,
      ops: job === "ops_manager",
      ...(await handClickOps(questions, product.id)),
    });
    const event = { type: "questions_routed", payload: { todo: ref, ...routedNames(questions) } };
    try {
      const role = await this.reachRole(product.id, job, askerId, `Questions from ${ref}`, message, event);
      return reached({ ...role.origin, role: ROLE_COPY[role.job].self }, role.since);
    } catch (e) {
      log.error("session-manager", `could not reach ${product.name}'s ${job} for ${ref}'s questions`, e);
      return unreachable(job);
    }
  }

  /**
   * The exploration that filed the todo a role's batch is about (AFK-8175),
   * or null where the batch goes as it did before: the head names that todo
   * as its `subject`, no question names another, the todo is on the role's
   * own product, and the exploration still hears as its filer. A todo a part
   * of afk, a role, a Verify, a Do or a Chat filed is never one.
   */
  async subjectFiler(productId: string, questions: AskQuestionSpec[]): Promise<{ todo: Todo; filer: HarnessSession } | null> {
    const ref = questions[0]?.subject?.ref?.trim();
    if (!ref || questions.some((q) => q.subject?.ref && q.subject.ref.trim().toUpperCase() !== ref.toUpperCase())) return null;
    const todo = await getTodo(ref);
    if (!todo || todo.productId !== productId || !todo.creatorSessionId) return null;
    const filer = await getSession(todo.creatorSessionId);
    if (!filer || JOB_PROFILE[filer.job].family !== "explore" || !answersAsFiler(filer)) return null;
    return { todo, filer };
  }

  /**
   * A role's batch about a todo an exploration filed, put to that
   * exploration first (AFK-8175), as `routeToOrigin` puts a Do's: told
   * where it is live, revived where it has ended, a person's End included.
   * It answers naming the role's own ref, as a role asked by another role
   * does (`routeFromRole`), so its answer reaches the role the same way.
   * Nobody where the batch is no such todo's (`subjectFiler`), and
   * unreachable where the reach throws: the role rung goes on from there.
   */
  async routeToSubjectFiler(askerId: string, askerJob: RoleJob, questions: AskQuestionSpec[]): Promise<Reach> {
    const asker = await getSession(askerId);
    if (!asker || asker.altitude !== "product") return NOBODY;
    const found = await this.subjectFiler(asker.attachId, questions);
    if (!found) return NOBODY;
    const { todo, filer } = found;
    const ref = (await originRef(asker)) ?? asker.title;
    const message = subjectFilerMessage({
      ref,
      role: ROLE_COPY[askerJob].self,
      todo: { ref: todo.ref, title: todo.title },
      questions,
    });
    const event = { type: "questions_routed", payload: { todo: ref, ...routedNames(questions), subject: todo.ref } };
    // Asked again after a restart, it stays with the exploration already working it (AFK-4499).
    const kept = await this.keptRoute(askerId, ref, questions, (s) => s.id === filer.id);
    if (kept) {
      await this.keepRoute(kept, askerId, event.payload.questions, async () => ({ message, event }));
      const keptRef = await originRef(kept.record);
      return reached({ sessionId: kept.record.id, ref: keptRef, label: keptRef ?? kept.record.title }, kept.at);
    }
    let record = filer;
    let result: ReachResult;
    try {
      result = await this.reach(
        { session: filer },
        async (to) => {
          record = to.record;
          return [{ message, event }];
        },
        {
          ifLive: "tell",
          standIn: "warmOrFresh",
          byHand: "revive",
          needs: "handle",
          route: { askerId },
          title: wakeTitle(`Questions from ${ref}`),
        },
      );
    } catch (e) {
      log.error("session-manager", `could not reach ${todo.ref}'s filer for ${ref}'s questions`, e);
      return unreachable();
    }
    if ("gone" in result) return NOBODY;
    // Read again: a revival mints a ref for a row born before refs.
    const filerRef = await originRef(await getSession(record.id));
    return reached({ sessionId: record.id, ref: filerRef, label: filerRef ?? record.title });
  }

  /**
   * A batch put to a role on another product (AFK-595), from any session:
   * `resolveAcross` named it, and this reaches it as `routeToRole` reaches
   * one at home — `reachRole`, so a role never run is started with the
   * batch. The role is told who asks and from where, that it acts only on
   * its own product, and to answer naming the asker's ref: its todo's for a
   * Do, its own for a session above a todo. Unreachable where the role
   * could not be reached. An ask of afk's own session's on another client's
   * product is logged for that client (AFK-2426).
   */
  async routeAcross(askerId: string, target: AcrossTarget, questions: AskQuestionSpec[]): Promise<Reach> {
    const asker = await getSession(askerId);
    const product = await getProduct(target.productId);
    if (!asker || !product || !(await roleTakesQuestions(product, target.job))) return NOBODY;
    const todo = asker.altitude === "todo" ? await getTodo(asker.attachId) : undefined;
    const ref = await originRef(asker) ?? asker.title;
    const home = await getProduct(todo?.productId ?? (asker.altitude === "product" ? asker.attachId : ""));
    const who = todo
      ? `Its Do session, working ${todo.ref} ${JSON.stringify(todo.title)},`
      : isRoleJob(asker.job)
        ? `Its ${ROLE_COPY[asker.job].self}`
        : `The session ${JSON.stringify(asker.title)}`;
    const message = askedRoleMessage({
      ref,
      who,
      questions,
      role: ROLE_COPY[target.job].self,
      fromProduct: home?.name ?? "another product",
      ops: target.job === "ops_manager",
      ...(await handClickOps(questions, home?.id)),
    });
    const event = {
      type: "questions_routed",
      payload: { todo: ref, ...routedNames(questions), ...(home ? { from: home.name } : {}) },
    };
    // Only afk's own sessions ask another client's roles (AFK-2426), and
    // each such ask goes in that client's log, as afk's reads do.
    const caller = await callerFor(askerId);
    if (caller.kind === "session" && caller.platform && caller.clientId !== product.clientId) {
      await recordAfkRead({
        sessionId: askerId,
        clientId: product.clientId,
        kind: "read",
        what: `Asked ${product.name}'s ${ROLE_COPY[target.job].self}`,
        detail: questions.map((q) => q.question).join("\n\n"),
      });
    }
    try {
      const role = await this.reachRole(product.id, target.job, askerId, `Questions from ${ref}`, message, event);
      return reached({ ...role.origin, role: ROLE_COPY[role.job].self, product: product.name }, role.since);
    } catch (e) {
      // It falls to this session's own rule for the user at once.
      log.error("session-manager", `${askerId}'s questions could not reach ${product.name}'s ${target.job}`, e);
      return unreachable(target.job);
    }
  }

  /**
   * A loose end its origin did not take (AFK-343, widening adr/0035's third
   * move), on exactly the findings its origin declined, forwarded, or came to
   * rest without settling. Always the product manager, never kind-classified
   * — a finding is the product manager's to weigh first regardless of what
   * kind the work around it carries. Nobody where it is off, and unreachable
   * where it could not be reached: the Do settles the finding `NOT_MINE`
   * either way, as adr/0035 always has (AFK-1116). One with no session to
   * revive has its first started with the finding (`reachRole`, AFK-556).
   * Its own move 3 forwarding back through here is the route policy's to
   * refuse (AFK-423): only this product's product manager has had this
   * product's look (AFK-692).
   */
  async routeLooseEndToProductManager(doSessionId: string, todoId: string, findings: AskQuestionSpec[]): Promise<Reach> {
    const todo = await getTodo(todoId);
    if (!todo || findings.length === 0) return NOBODY;
    const product = await getProduct(todo.productId);
    if (!product || !product.rolesOn.includes("product_manager")) return NOBODY;
    const message = roleRoutedLooseEndMessage({
      todo: { ref: todo.ref, title: todo.title },
      questions: findings,
      role: ROLE_COPY.product_manager.self,
    });
    const event = {
      type: "questions_routed",
      payload: { todo: todo.ref, ...routedNames(findings), looseEnd: true },
    };
    try {
      const role = await this.reachRole(product.id, "product_manager", doSessionId, `Loose ends from ${todo.ref}`, message, event);
      return reached({ ...role.origin, role: ROLE_COPY[role.job].self }, role.since);
    } catch (e) {
      log.error("session-manager", `${todo.ref}'s loose ends could not reach the product manager`, e);
      return unreachable("product_manager");
    }
  }

  /**
   * Put a routed batch to `job` on this product, whichever way it can be
   * reached — `routeToRole`'s and `routeLooseEndToProductManager`'s shared
   * tail. The newest row of the job, or the live one where that is an older
   * row (`reach`, AFK-449), hears it as a platform message; a dead one
   * is revived with it while it is warm (`roleWarm`, AFK-700), and one that
   * left no handle is launched again under its own row (AFK-560). Where the
   * newest is cold, or no session of the job has ever run, a fresh one is
   * started with it (AFK-556): unattended,
   * titled by `label` and the date as every wake is (`wakeTitle`), and
   * hearing the batch as its first
   * input, never as a prompt, since a prompt would read as the human
   * speaking. A role with no documents yet answers from what it has, and
   * forwards what it cannot.
   *
   * However it was reached, a role the route woke is put back exactly as a
   * revived origin is: `wokenByRoute`, the asker in `revivedBy`, watched by
   * `watchRoute`, and ended by `endIfReleased` once nothing holds it.
   *
   * A call asked again after a restart stays with the role session on this
   * product already working it (AFK-4499), whatever its job or context:
   * `job` is that session's, and `since` when the batch went to it.
   */
  async reachRole(
    productId: string,
    job: RoleJob,
    doSessionId: string,
    label: string,
    message: PlatformText,
    event: { type: string; payload: { todo: string; questions: string[]; asker?: string } },
  ): Promise<{ origin: Origin; job: RoleJob; since?: number }> {
    const kept = await this.keptRoute(doSessionId, event.payload.todo, event.payload.questions, (s) =>
      s.altitude === "product" && s.attachId === productId && isRoleJob(s.job),
    );
    if (kept) {
      await this.keepRoute(kept, doSessionId, event.payload.questions, async () => ({ message, event }));
      const ref = await originRef(kept.record);
      return {
        origin: { sessionId: kept.record.id, ref, label: ref ?? kept.record.title },
        job: kept.record.job as RoleJob,
        since: kept.at,
      };
    }
    // The role's holds for this Do's questions ride in front of them (AFK-11121), put back where the batch reaches nobody.
    const heard = (r: ReachResult) => "told" in r || "woke" in r || "held" in r;
    const reached = await sayWithQuestionHolds({ to: { productId, job }, askerId: doSessionId, todoRef: event.payload.todo, message, heard }, async (said) =>
      await this.reach({ roleOf: { productId, job } }, async () => [{ message: said, event }], {
        ifLive: "tell",
        standIn: "live",
        byHand: "revive",
        needs: "handle",
        route: { askerId: doSessionId },
        title: wakeTitle(label),
      }),
    );
    if (!("told" in reached) && !("woke" in reached) && !("held" in reached)) throw new Error(`${job} on ${productId} could not be reached`);
    const role = "told" in reached ? reached.told : "held" in reached ? reached.held : reached.woke;
    // Read again: a revival mints a ref for a row born before refs.
    const row = await getSession(role.id);
    const ref = await originRef(row);
    return { origin: { sessionId: role.id, ref, label: ref ?? row?.title ?? label }, job };
  }

  /**
   * The live session here still working the head of a batch a Do asked again
   * after this server adopted it (AFK-4499), among those `among` admits: the
   * newest whose own `questions_routed` names the todo and holds the head's
   * text, with nothing on the Do's log taking it off since (`routeHolder`).
   * Waited for until adoption settles, so a holder whose runner is still on
   * its way back is found; one not adopted inside the grace is gone, and the
   * batch routes as it would. A Do revived after its runner was lost asks
   * again the same way (AFK-7438). Null for a Do neither adopted nor revived
   * so: its grill still knows where its questions are.
   */
  async keptRoute(
    askerId: string,
    todoRef: string,
    questions: readonly (string | AskQuestionSpec)[],
    among: (record: HarnessSession) => boolean,
  ): Promise<{ session: LiveSessionFace; record: HarnessSession; at: number } | null> {
    const head = questions[0];
    const text = typeof head === "string" ? head : head?.question;
    if (!text || !this.live.get(askerId)?.cameBack) return null;
    if (!adoptionSettled(this.listLive().map((s) => s.id))) await this.adoptionSettles();
    const candidates: string[] = [];
    for (const [id, session] of this.live) {
      if (id === askerId || !isLiveStatus(session.status)) continue;
      const record = await getSession(id);
      if (record && among(record)) candidates.push(id);
    }
    const held = await routeHolder(askerId, candidates, todoRef, text);
    if (!held) return null;
    // Never kept with a holder whose own open question waits on the asker
    // (AFK-10277): the batch routes afresh, and `reach` passes it over.
    if (waitsOnAsker(held.sessionId, askerId)) {
      log.info("route-loops", `keptRoute passed over ${held.sessionId} for ${askerId}'s questions: it waits on ${askerId}, so they route afresh`);
      return null;
    }
    const session = this.live.get(held.sessionId);
    const record = await getSession(held.sessionId);
    if (!session || !isLiveStatus(session.status) || !record) return null;
    return { session, record, at: held.at };
  }

  /**
   * Hold a kept route again (AFK-4499), as `reach` holds one it tells: the
   * asker in `revivedBy` and the route watched, so the holder's answer
   * applies and its rest still settles it. Nothing is said to a holder still
   * in its turn. One at rest is told again, itself, never a stand-in: the
   * input may have died with the last server, or its answer was refused
   * before the call was asked again, and left alone it would be settled as
   * having stopped without answering. Unless it answered while the asker was
   * away (AFK-7438): that answer is kept on the asker's log, and the call
   * parked on it applies it, so the holder is never asked twice.
   */
  async keepRoute(
    kept: { session: LiveSessionFace; at: number },
    askerId: string,
    questions: readonly string[],
    say: () => Promise<{ message: PlatformText; event: { type: string; payload: unknown } }>,
  ): Promise<void> {
    if (backstopRest(kept.session.status) && (await answersKept(askerId, kept.session.id, questions, kept.at)).length === 0) {
      const { message, event } = await say();
      await kept.session.sendPlatformMessage(message, event);
    }
    kept.session.revivedBy.add(askerId);
    this.watchRoute(kept.session, askerId);
  }

  /**
   * Hold a Do's batch for a role that is on but couldn't be reached
   * (AFK-555): one row per question, marked for that role, which the Do
   * parks on and the role's answer revives it from. Never the user's card,
   * and never the sitting's slide: on a client's Do the user answered moves only the
   * ops manager could make, and the Do took the pick for the role's. Returns
   * what the role is called; null where the todo has gone.
   *
   * Delivery is not tried here — the route just failed to reach the role.
   * The park sweep tries again (`deliverHeld`), and any session of the job
   * that starts meanwhile is handed it (`deliverHeldTo`).
   *
   * `on` is the product whose role the route reached (AFK-3605), recorded
   * as `heldOn` where it is not the todo's own, so the batch waits for that
   * product's role and never this one's. Its pool is read too: where every
   * account in it is held, the role could not have started, and the Do is
   * told when the first frees rather than that it couldn't be reached.
   *
   * `origin` where the role is the todo's filer, reached as its origin and
   * dead before it read the batch (AFK-5294): marked so (AFK-4718), what it
   * sends on goes past it when the Do asks again.
   */
  async holdForRole(
    doSessionId: string,
    todoId: string,
    questions: AskQuestionSpec[],
    job: RoleJob,
    images: QuestionImages = new Map(),
    on?: string,
    origin = false,
  ): Promise<HeldRole | null> {
    const todo = await getTodo(todoId);
    if (!todo || todo.state !== "open") return null;
    const heldOn = heldOnFor(on ?? todo.productId, job, todo.productId);
    for (const q of questions) {
      await holdQuestion({
        productId: todo.productId,
        todoId: todo.id,
        sessionId: doSessionId,
        ...storedFields(q, images),
        heldFor: job,
        heldOn,
        ...(origin ? { heldOrigin: true } : {}),
      });
    }
    const product = heldOn ? (await getProduct(heldOn))?.name : undefined;
    const pool = await this.wakeHeld({ altitude: "product", id: heldOn ?? todo.productId }, job);
    return {
      role: ROLE_COPY[job].self,
      ...(product ? { product } : {}),
      ...(pool ? { pool: { backAt: pool.backAt } } : {}),
    };
  }
}

export const questionRoutes = new QuestionRoutes();

/**
 * Every file of the product's `afk` repo at main (AFK-10942), which a bare
 * file name in a batch is matched against; none where it can't be read, and
 * only the paths the batch spells out count.
 */
async function mainFiles(product: Product): Promise<string[]> {
  const { bareOf } = await import("./delivery/verdicts");
  const git = await bareOf(product, "afk").catch(() => null);
  const main = git ? await mainRefOf(git) : null;
  const listed = main ? await run("git", ["ls-tree", "-r", "--name-only", main], git!) : null;
  return listed?.ok ? listed.stdout.split("\n").filter(Boolean) : [];
}
