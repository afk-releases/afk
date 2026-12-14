/**
 * The hooks a launch spec hands a session's harness (AFK-5218, moved out of
 * `session-manager.ts`): where its questions route, what it stores off-turn,
 * and the cards it parks on.
 */
import type { ApproveUpstreamCard } from "./upstream/card";
import type { ApproveDeliveryCard, ApprovePolicy, ApproveToolCard, Channels, DoSessionHooks, PolicyProposal, RequestCommand, RequestCommandCall, SessionHooks, TodosInFlight } from "./session-channels";
import { liveSessions } from "./live-sessions";
import { livePresence } from "./live-presence";
import { calledByCommand } from "./call-via";
import type { HeldRole, SessionSpec } from "./session-spec";
import { sessionStoredCards } from "./session-stored-cards";
import { heldAnswers } from "./held-answers";
import { questionRoutes } from "./question-routes";
// Moved to question-routes.ts by AFK-5221, and named here for queued branches.
export { roleTakesQuestions } from "./question-routes";
import { sessionFactory } from "./session-factories";
import type { RoleJob } from "./domain/jobs";
import type { Product } from "./domain/products";
import { isLiveStatus, isQuestionKind, isRoleJob, OPS_POLICY_TITLE, QUALITY_REGISTER_TITLE, QUESTION_KIND_ROLE } from "./domain/sessions";
import { getProduct, getTodo, listProducts, todosByIds } from "./store/bound/products";
import { getSession, originForwardedKinds, sessionsByIds, todoHasEventOf } from "./store/bound/sessions";
import { isPlatformProduct } from "./history/reach";
import { QUESTION_EVENTS } from "./plan-hold";
import { isRoleAsker, namesADoc, type AcrossTarget, type Asker } from "./route-policy";
import { listDocsFor } from "./store/bound/docs";
import { heldQuestionsFor, heldQuestionsOfSession } from "./store/bound/deferred-questions";
import { holderOf } from "./owed-answers";
import type { DeferredQuestion } from "./domain/cards";
import type { AskQuestions, AskQuestionSpec, AskQuestionsInput } from "./question-types";
import { askeeOf, personNamed } from "./owners";
import { scopeOfSession } from "./scope-of";
import type { QuestionImages } from "./asset-ingest";
import { clientStoreCheck, storeCheck } from "./store-check";
import type { Forwarded } from "./grill";
import { roleJobsOf } from "./asker";
import { rolesTakingQuestions } from "./architect";
import { askableProducts } from "./reach";
import { ROLE_COPY } from "./role-copy";
import { DECLARED_TOOL_CARD, DELIVERY_TOOL, OPS_POLICY_TOOL, REPO_GUARDS_CARD, UPSTREAM_ISSUE_CARD } from "./transcript";
import { parkOfGoneLife } from "./lost-calls";

/**
 * Which of a product's todos have a session running on them, resolved at the
 * moment `list_todos` asks rather than when the surface was built.
 *
 * The manager's view and not the stored one, for the reason `withLiveStatus`
 * gives: a row is a lagging record, so the table alone would report every
 * todo ever started as in flight. Both halves of the board's own derivation
 * are here — the todo-altitude filter and the liveness — because a marker
 * that disagreed with the pill beside it would be worse than no marker.
 *
 * The product arrives per call rather than being closed over, because
 * `list_todos` may now be asked for a list this session is not working
 * (AFK-143). Answering that one from the session's own product would mark
 * nothing on it, and "nothing live here" is exactly the kind of quietly wrong
 * marker the paragraph above rules out.
 */
export function todosInFlight(): TodosInFlight {
  // The live map says which sessions are live, and their rows which todo
  // each is on (AFK-721): a product's whole session history was read here to
  // find the handful that are.
  return async (productId) => {
    const live = liveSessions.listLive().filter((s) => isLiveStatus(s.status));
    const rows = await sessionsByIds(live.map((s) => s.id));
    const on = [...rows.values()].filter((s) => s.altitude === "todo").map((s) => s.attachId);
    const todos = await todosByIds(on);
    return new Set(on.filter((id) => todos.get(id)?.productId === productId));
  };
}

/**
 * Where a session's questions go, and the transports its hops run on
 * (AFK-1105): one builder for every spec, which the tests wire too, so what
 * they route through is what production runs.
 *
 * - **A Do** goes to its todo's filer first (AFK-178), then a role (AFK-339),
 *   classifying an unmarked head (`question-kind.ts`), and holds for a role
 *   that is on but unreachable (AFK-555); its loose ends get the product
 *   manager's look (AFK-343).
 * - **An exploration or a pass** (`attended`) puts a question marked with a
 *   kind to that kind's role where it is on, in one hop: consent to act to
 *   the ops manager (AFK-824, `CARD_CONSENT_OPS_RULE`), and every other kind
 *   since AFK-3126; an unmarked one stays its own and is never classified.
 * - **A role** puts a question marked with another role's kind to that role
 *   (AFK-595), one hop; one whose `subject` is a todo an exploration filed
 *   goes to that exploration first (AFK-8175), as a Do's goes to its filer.
 *
 * Any of them may put a batch to another product's role (AFK-595). The seat
 * is read here, once: `creator_session_id` is fixed at filing, and a role
 * switched on mid-session reaches the next revival, not this turn.
 */
export function routeHooks(
  sessionId: string,
  product: Product,
  asker: Asker,
  todo?: { id: string; creatorSessionId: string | null },
  /** The roles that take questions here (`rolesTakingQuestions`); the product's on roles where not given. */
  takes: readonly RoleJob[] = product.rolesOn,
): Pick<SessionSpec, "route" | "reach" | "resolveAcross" | "holdForRole" | "holdWith" | "holdsOnlyByCommand" | "stillHeld" | "heldBy" | "liftsPlanHold"> {
  const across = {
    across: async (questions: AskQuestionSpec[], target: AcrossTarget) => await questionRoutes.routeAcross(sessionId, target, questions),
    jobOf: async (id: string) => await roleJobOn(id, product.id),
  };
  const resolve = async (questions: AskQuestionSpec[]) => await resolveAcross(product.id, questions);
  if (asker === "do" && todo) {
    return {
      route: { asker, rolesOn: [...takes], origin: !!todo.creatorSessionId },
      reach: {
        ...across,
        origin: async (questions, passedOn) => await questionRoutes.routeToOrigin(sessionId, todo.id, questions, passedOn),
        role: async (job, questions, passedOn) => await questionRoutes.routeBatchToRole(sessionId, todo.id, job, { questions, passedOn }),
        // The go-ahead check (AFK-10942): afk's own product alone, until a
        // replay of another product's go-aheads passes.
        ...(isPlatformProduct(product) ? { goAhead: async (questions: AskQuestionSpec[]) => await questionRoutes.routeToGoAhead(sessionId, todo.id, questions) } : {}),
        looseEnd: async (findings) => await questionRoutes.routeLooseEndToProductManager(sessionId, todo.id, findings),
        classify: async (head) => await questionRoutes.classifyKind(product.id, head),
        passedBy: async (questions) => await questionRoutes.originPassedBy(todo.id, questions),
        forwardedKinds: async () => await originForwardedKinds(sessionId),
        unanswered: async (questions) => await questionRoutes.unansweredBy(todo.id, questions),
        // A filer that is the role already holds its own document's questions (AFK-7439).
        ownDoc: async (head, job) =>
          !(todo.creatorSessionId && (await roleJobOn(todo.creatorSessionId, product.id)) === job) &&
          namesADoc(head.question, await listDocsFor({ productId: product.id, roleJob: job })),
      },
      resolveAcross: resolve,
      // The batch that lifts the plan hold is the first on the todo (AFK-9117), as the hold reads it.
      ...(isPlatformProduct(product) ? { liftsPlanHold: async () => !(await todoHasEventOf(todo.id, QUESTION_EVENTS)) } : {}),
      // A Do parks on any route left past its bound, marked or not (AFK-589):
      // never the hold a session on no todo keeps for afk-tool (AFK-7627),
      // which `productSpec` spreads beneath this.
      holdsOnlyByCommand: false,
      stillHeld: async (questions: string[]) => openOf(await heldQuestionsFor(todo.id), questions),
      heldBy: async (question: string) => await heldByOf(await heldQuestionsFor(todo.id), question),
      // A role that is on but couldn't be reached is waited for (AFK-555).
      ...(product.rolesOn.length > 0
        ? {
            holdForRole: async (questions: AskQuestionSpec[], job: RoleJob, images: QuestionImages, on?: string, origin?: boolean) =>
              await questionRoutes.holdForRole(sessionId, todo.id, questions, job, images, on, origin),
          }
        : {}),
    };
  }
  return {
    route: { asker, rolesOn: [...takes], origin: false },
    reach: {
      ...across,
      role: async (job, questions) =>
        await questionRoutes.routeFromRole(sessionId, asker === "attended" || asker === "do" ? null : asker, job, questions),
      // A role's question about a todo an exploration filed goes to that
      // exploration first (AFK-8175), past a document the role owns.
      ...(isRoleAsker(asker)
        ? {
            subjectFiled: async (questions: AskQuestionSpec[]) => !!(await questionRoutes.subjectFiler(product.id, questions)),
            origin: async (questions: AskQuestionSpec[]) => await questionRoutes.routeToSubjectFiler(sessionId, asker, questions),
            ownDoc: async (head: AskQuestionSpec, job: RoleJob) =>
              namesADoc(head.question, await listDocsFor({ productId: product.id, roleJob: job })),
          }
        : {}),
    },
    resolveAcross: resolve,
    // A batch a call through afk-tool asked is held for the role it went to
    // at once, keyed on this session (AFK-7627): a shell call can't wait on
    // the route. Any other waits on it as it always has.
    holdWith: async (questions: AskQuestionSpec[], holderId: string, images: QuestionImages) =>
      await heldAnswers.holdForSession(sessionId, product.id, questions, holderId, images),
    holdsOnlyByCommand: true,
    stillHeld: async (questions: string[]) => openOf(await heldQuestionsOfSession(sessionId), questions),
    heldBy: async (question: string) => await heldByOf(await heldQuestionsOfSession(sessionId), question),
  };
}

/** Which of `questions` the open held rows still hold (AFK-10633). */
function openOf(rows: { question: string }[], questions: string[]): Set<string> {
  const open = new Set(rows.map((r) => r.question));
  return new Set(questions.filter((q) => open.has(q)));
}

/**
 * Who holds `question` among the open held rows (AFK-13163), as the hold
 * that wrote them named it: with a holder session, `the` role or the
 * origin's ref, as `holdWith` says it; waiting for a role, the role, and
 * another product's by name, as `holdForRole` says it. With it, every open
 * question held for the same holder.
 */
async function heldByOf(
  rows: DeferredQuestion[],
  question: string,
): Promise<{ who: HeldRole; questions: string[]; stale: boolean } | null> {
  const row = rows.find((r) => r.question === question);
  if (!row) return null;
  const stale = !!row.deliveredTo;
  const { label, origin } = await holderOf(row);
  const product = !stale && row.heldOn ? (await getProduct(row.heldOn))?.name : undefined;
  const same = rows.filter((r) => r.heldFor === row.heldFor && r.heldOn === row.heldOn && r.deliveredTo === row.deliveredTo);
  return {
    who: { role: stale && !origin ? `the ${label}` : label, ...(product ? { product } : {}) },
    questions: same.map((r) => r.question),
    stale,
  };
}

/** The hooks `storeHooks` builds: every spec that can store a card carries all of them. */
export const STORE_HOOKS = ["storeQuestions", "checkStore", "deferCommand", "deferCard", "takeCard"] as const;

/**
 * What a session stores when it would card a user who is not in its turn
 * (AFK-1633): one builder for every spec, as `routeHooks` is, which the
 * tests wire too. `owner` is an origin's product — an exploration, a pass
 * or a role, whose stores are the session's own — or a Do's todo, whose
 * stores are the todo's.
 *
 * - **`storeQuestions`** stores a batch as a card in the Inbox (AFK-528, on
 *   every product since AFK-588), and **`checkStore`** hands the asker what
 *   it would meet there first (AFK-1574).
 * - **`deferCommand`** stores a command handed over off-turn (AFK-890), and
 *   **`deferCard`** a delivery's or a production action's card (AFK-891); **`takeCard`** takes back an answered one.
 *
 * What differs by job — `cardRefusal`, the Do's
 * `parkOnSitting` — stays in its builder.
 */
export function storeHooks(
  sessionId: string,
  owner: string | { id: string; productId: string },
): Pick<SessionSpec, (typeof STORE_HOOKS)[number]> {
  const productId = typeof owner === "string" ? owner : owner.productId;
  const shared = {
    checkStore: async (questions: AskQuestionSpec[]) =>
      livePresence.askeePresent(sessionId, askeeOf(questions)) ? null : await storeCheck(productId, sessionId, questions),
  };
  if (typeof owner !== "string") {
    return {
      ...shared,
      storeQuestions: async (questions: AskQuestionSpec[], forwarded: Forwarded[], images: QuestionImages) =>
        await sessionStoredCards.storeQuestions(sessionId, owner.id, questions, forwarded, images),
      deferCommand: async (input: RequestCommandCall) => await sessionStoredCards.deferCommand(sessionId, owner.id, input),
      deferCard: async (tool: string, proposal: Record<string, unknown>) => await sessionStoredCards.deferCard(sessionId, owner.id, tool, proposal),
      takeCard: async (tool: string, proposal: Record<string, unknown>) => await sessionStoredCards.takeStoredCard(sessionId, owner.id, tool, proposal),
    };
  }
  return {
    ...shared,
    storeQuestions: async (questions: AskQuestionSpec[], forwarded: Forwarded[], images: QuestionImages) =>
      await sessionStoredCards.storeOriginQuestions(sessionId, productId, questions, images, forwarded),
    deferCommand: async (input: RequestCommandCall) => await sessionStoredCards.deferOriginCommand(sessionId, productId, input),
    deferCard: async (tool: string, proposal: Record<string, unknown>) => await sessionStoredCards.deferOriginCard(sessionId, productId, tool, proposal),
    takeCard: async (tool: string, proposal: Record<string, unknown>) => {
      // A role's earlier sessions' cards are its own (AFK-2784): one asker, as `sameAsker` decides.
      const row = await getSession(sessionId);
      const jobs = row?.altitude === "product" && row.attachId === productId ? roleJobsOf(row.job) : [];
      return await sessionStoredCards.takeStoredCard(sessionId, null, tool, proposal, jobs.length ? { productId, jobs } : null);
    },
  };
}

/**
 * What a client session stores when it would card a user who is not in its
 * turn (AFK-8606): its questions, checked first, as a product session's
 * are, naming its client. Its surface hands over no command and proposes
 * no card, so it carries neither of those hooks.
 */
export function clientStoreHooks(sessionId: string, clientId: string): Pick<SessionSpec, "storeQuestions" | "checkStore"> {
  return {
    checkStore: async (questions: AskQuestionSpec[]) =>
      livePresence.askeePresent(sessionId, askeeOf(questions)) ? null : await clientStoreCheck(clientId, sessionId, questions),
    storeQuestions: async (questions: AskQuestionSpec[], _forwarded: Forwarded[], images: QuestionImages) =>
      await sessionStoredCards.storeClientQuestions(sessionId, clientId, questions, images),
  };
}

/** The role job `sessionId` holds on this product, if any (AFK-392, AFK-692): another product's same job is a different role. */
async function roleJobOn(sessionId: string, productId: string): Promise<RoleJob | null> {
  const row = await getSession(sessionId);
  return row && row.altitude === "product" && row.attachId === productId && isRoleJob(row.job) ? row.job : null;
}

/**
 * Which role on another product a batch names (AFK-595), read off its head
 * as `kind` is — one batch, one target. Null where no question names a
 * product, or the one named is the asker's own, which routes as ever.
 * Throws the refusal the session reads where the batch names two products,
 * names one past its head, names one that does not exist or is outside the
 * asker's reach (`askableProducts`), carries no
 * `kind` on its head, or names a product with no role on to take that kind
 * — its own role, or failing that its product manager, as a Do's route
 * falls back.
 */
export async function resolveAcross(askerProductId: string, questions: AskQuestionSpec[]): Promise<AcrossTarget | null> {
  const named = [...new Set(questions.flatMap((q) => (q.product ? [q.product] : [])))];
  if (named.length === 0) return null;
  if (named.length > 1) {
    throw new Error(`this batch names ${named.length} products (${named.join(", ")}) — one batch goes to one role, so ask each product in a call of its own`);
  }
  const head = questions[0];
  if (!head.product) {
    throw new Error(`question 1 names no product but a later one names ${named[0]} — the head question sets where a batch goes, so name the product on it`);
  }
  // Only a product within the asker's reach is found (AFK-2426), so one
  // outside it is refused in the words an unknown one is, and a name never
  // confirms another client's product.
  const wanted = head.product.trim();
  const askable = await askableProducts(askerProductId);
  const within = (p: Product | null | undefined) => (p && (!askable || askable.has(p.id)) ? p : undefined);
  const product =
    within(await getProduct(wanted)) ??
    (await listProducts()).find((p) => within(p) && p.name.toLowerCase() === wanted.toLowerCase());
  if (!product) throw new Error(`no product ${JSON.stringify(wanted)} — list_products gives each product's id and name`);
  if (product.id === askerProductId) return null;
  if (!isQuestionKind(head.kind)) {
    throw new Error(`question 1 names ${product.name} but no kind — say which of its roles it is for with kind (product, ux, verification, ops, security or architecture)`);
  }
  const own = QUESTION_KIND_ROLE[head.kind];
  const takes = await rolesTakingQuestions(product);
  const job = takes.includes(own)
    ? own
    : takes.includes("product_manager")
      ? "product_manager"
      : null;
  if (!job) {
    throw new Error(`${product.name} has no ${ROLE_COPY[own].self} or product manager switched on, so nothing there can answer a ${head.kind} question — nothing was asked`);
  }
  return { productId: product.id, job };
}

/**
 * The hand every session's MCP surface holds on the session itself: how it
 * finishes. An exploration holds this alone (AFK-175).
 *
 * Resolved through the manager at call time rather than capturing the
 * object: a spec is built before the session's first turn and outlives
 * revivals, while the LiveSession behind the id is replaced by every one of
 * them (`resume` builds a new object under the same row). The id is the
 * stable thing.
 */
export function sessionHooks(sessionId: string): SessionHooks {
  return {
    // Any session may have filed a todo whose Do asks it (AFK-178, AFK-249),
    // a Do or Chat that found the work included, and since AFK-284 a pass.
    answerQuestions: (todo, items) => heldAnswers.answerFromOrigin(sessionId, todo, items),
    // The go-ahead check's pass-on (AFK-10942): served to its job alone.
    passOn: (todo, reading) => heldAnswers.passOnFromCheck(sessionId, todo, reading),
    // A filer answers the Delivery lead about its own todo (AFK-1189).
    answerStale: async (todo, answer, line) => await sessionFactory("answerStale")(sessionId, todo, answer, line),
    // Where a finding wake's words last reached it, for add_todo's count (AFK-4688).
    rollUpSince: () => liveSessions.get(sessionId)?.rollUpSince ?? null,
  };
}

/**
 * The hands a Do session's MCP surface holds on the session itself: the
 * answering every session has, its finish, which only a Do can reach
 * (AFK-101), and the mark that it holds its todo's card — which is what lets
 * it rest there (AFK-574).
 */
export function doSessionHooks(sessionId: string): DoSessionHooks {
  return {
    ...sessionHooks(sessionId),
    // A call whose runner has gone parks no life (AFK-14080): its words end the one now holding the id once they reach it.
    finish: () => {
      if (parkOfGoneLife()) return;
      liveSessions.get(sessionId)?.endAfterTurn();
    },
    speaker: () => liveSessions.get(sessionId)?.turn.person ?? null,
    holdsCard: true,
  };
}

/**
 * Every channel a product session's harness is built with (AFK-1110): its
 * hooks, and the cards and waits it parks on. A Do's carries `approvePolicy`
 * for the Quality register alone (AFK-1743): the write gate keeps every other
 * signed document to its own role.
 */
export function productChannels(sessionId: string, hooks: SessionHooks | DoSessionHooks): Channels {
  return {
    hooks,
    inFlight: todosInFlight(),
    ask: askQuestionsHook(sessionId),
    command: requestCommandHook(sessionId),
    approvePolicy: approvePolicyHook(sessionId),
    approveTool: approveToolHook(sessionId),
    approveDelivery: approveDeliveryHook(sessionId),
    approveUpstream: approveUpstreamHook(sessionId),
  };
}

/**
 * How `ask_questions` blocks on a human: park the call on the session behind
 * the id. Resolved at call time for the reason `sessionHooks` gives —
 * the id is the stable thing — and on every surface, not just a todo's,
 * because any session may be told to grill.
 */
export function askQuestionsHook(sessionId: string): AskQuestions {
  return async (input) => {
    const session = liveSessions.get(sessionId);
    if (!session) throw new Error("session is not live");
    return await session.askQuestions(await withAskee(sessionId, input));
  };
}

/**
 * A batch with the person its `to` names resolved (AFK-13842), among those
 * who steer at the session's scope, so the card, the store and the answer
 * gate all read one person. A name that resolves to nobody there is
 * refused with the line `personNamed` gives, before anything is asked.
 */
async function withAskee(sessionId: string, input: AskQuestionsInput): Promise<AskQuestionsInput> {
  const name = input.questions.find((q) => q.to)?.to;
  if (!name) return input;
  const scope = (await scopeOfSession(sessionId)) ?? { kind: "all" as const };
  const named = await personNamed(name, scope);
  if ("error" in named) throw new Error(named.error);
  return { ...input, questions: input.questions.map((q) => ({ ...q, toPerson: named.person })) };
}

/**
 * How `request_command` blocks on a human (AFK-276), by the same reasoning as
 * `askQuestionsHook` above: the tool lives on the MCP surface, the parking
 * lives on the session, and the id is what survives between them.
 */
function requestCommandHook(sessionId: string): RequestCommand {
  return (input) => {
    const session = liveSessions.get(sessionId);
    if (!session) throw new Error("session is not live");
    return session.requestCommand(input);
  };
}

/**
 * How a write to the Ops policy blocks on the user (AFK-437): a card on the
 * session's permission slot, parked under `OPS_POLICY_TOOL` so
 * the card draws the policy change rather than the doc tool's input. Every
 * product spec carries it, but only an ops manager's surface ever calls it.
 */
function approvePolicyHook(sessionId: string): ApprovePolicy {
  return async (proposal) => {
    const session = liveSessions.get(sessionId);
    if (!session) throw new Error("session is not live");
    const refusal = await policyCardRefusal(sessionId, proposal.action, proposal.document);
    if (refusal) throw new Error(refusal);
    return session.approveProposal(OPS_POLICY_TOOL, proposal);
  };
}

/**
 * Why a policy write may not park on the card here (AFK-526, adr/0046 as
 * amended), or null where it may. An amendment is accepted in the Inbox, on
 * every product since AFK-687 (I5 of AFK-683's plan): on 9 Oct the ops
 * manager's write for AFK-646 parked on a card in its own session's memory
 * from 22:24 to 07:33, holding AFK-656's question behind it, and nothing the
 * user saw named AFK-646. So the card is refused unless the user is in this
 * session's conversation, where it interrupts nothing. A first draft never
 * reaches a card: `create_doc` files it in the Inbox as an amendment that
 * creates its document (AFK-3547), whoever is in the conversation.
 */
export async function policyCardRefusal(
  sessionId: string,
  _action: PolicyProposal["action"],
  document: string = OPS_POLICY_TITLE,
): Promise<string | null> {
  const row = await getSession(sessionId);
  // A call through afk-tool can't hold any live card (AFK-7504), and this
  // one has no stored form, so it is refused on every session, a Do's too.
  const marked = calledByCommand();
  if (row?.altitude !== "product" && !marked) return null;
  if (livePresence.userPresent(sessionId)) return null;
  const why = (what: string) =>
    marked
      ? "a call through afk-tool can't hold the live card a signed document's change needs, so nothing was written."
      : `the user is not in this conversation, so ${what} is not put on a card here, and nothing was written.`;
  // The Quality register is amended in the Inbox by the tech lead's own
  // file_trust (AFK-2051). Any other session writes it only while the tech
  // lead is off (AFK-1743), and holds no file_trust for it, so its change
  // waits for the user's turn.
  if (document === QUALITY_REGISTER_TITLE && row?.job !== "tech_lead") {
    return marked
      ? `${why(`a ${document} change`)} Where this product's tech lead is on, hand it the exact wording as a loose end: it files it with file_trust, and the user's Accept in the Inbox writes it.`
      : `${why(`a ${document} change`)} Make it while the user is in this conversation, or, where this product's tech lead is on, hand the tech lead the exact wording as a loose end: it files it with file_trust, and the user's Accept in the Inbox writes it.`;
  }
  // The Security standard, the Quality register and the Balance standard
  // are amended in the Inbox too (AFK-1004, AFK-2051, AFK-2421): their
  // role's own file_trust and draft_amendment.
  if (document !== OPS_POLICY_TITLE) {
    return `${why(`a ${document} change`)} File it as a trust todo with file_trust (or redraft one with draft_amendment): the user's Inbox shows the exact edit, and their Accept there writes it.`;
  }
  return `${why("an Ops policy amendment")} File it as a trust todo with file_trust (or redraft one with draft_amendment): the user's Inbox shows the exact edit, and their Accept there writes it.`;
}

/**
 * How a delivery target's write, and a delivery the Ops policy reserves to
 * the user, block on them (AFK-636, ADR 0064): the same slot and verdict as
 * a declared tool's card, parked under `DELIVERY_TOOL`.
 */
function approveDeliveryHook(sessionId: string): ApproveDeliveryCard {
  return (card, wait) => {
    const session = liveSessions.get(sessionId);
    if (!session) throw new Error("session is not live");
    // A repo's loosened guards park on a slot of their own (AFK-2003).
    return session.approveProposal(card.kind === "repo-guards" ? REPO_GUARDS_CARD : DELIVERY_TOOL, card, wait);
  };
}

/**
 * How a declared tool's write, and a call using an "ask" argument, block on
 * the user (AFK-991): the same slot and verdict again, parked under
 * `DECLARED_TOOL_CARD`. Every product surface carries it — any session may
 * propose a tool, and only the user's yes writes it or lets the call run.
 */
function approveToolHook(sessionId: string): ApproveToolCard {
  return (card) => {
    const session = liveSessions.get(sessionId);
    if (!session) throw new Error("session is not live");
    return session.approveProposal(DECLARED_TOOL_CARD, card);
  };
}

/**
 * How an issue for a public tracker waits on a person (AFK-2655):
 * the same slot and verdict as a declared tool's card, parked under
 * `UPSTREAM_ISSUE_CARD`, which no approver group holds, so whoever steers
 * the session's work answers it.
 */
function approveUpstreamHook(sessionId: string): ApproveUpstreamCard {
  return (card) => {
    const session = liveSessions.get(sessionId);
    if (!session) throw new Error("session is not live");
    return session.approveProposal(UPSTREAM_ISSUE_CARD, card);
  };
}
