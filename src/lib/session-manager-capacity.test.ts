/**
 * Peer relay, drafted loose ends, and capacity: a cell's pause, money,
 * usage windows, cancels and the hub's Claude slot.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { platformText } from "./platform-text";
import { findingTell } from "./findings";
import { recordLimitReading } from "@/lib/store/bound/limit-readings";
import { setPace } from "@/lib/store/bound/roadmap";
import { recordSpend } from "@/lib/store/bound/spend";
import { invalidatePaceSpend } from "./pace-read";
import { moneyWait } from "./money-wait";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasSimulator, keptDevices, registerSimulator } from "./simulators";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { filerReach } from "@/lib/filer-reach";
import { heldAnswers } from "@/lib/held-answers";
import { LiveSession, PAUSE_REST } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { owedAnswers } from "@/lib/owed-answers";
import { sessionAccounts } from "@/lib/session-accounts";
import { PERSON_WAIT_MS, sessionLauncher } from "@/lib/session-launcher";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives, STILL_LEAVING } from "@/lib/session-revives";
import { sessionStarts } from "@/lib/session-starts";
import { roleWakes, STUCK_START_MS } from "@/lib/role-wakes";
import { POST as postMessage } from "@/app/api/sessions/[id]/message/route";
import { POST as postStart } from "@/app/api/todos/[id]/sessions/route";
import { reached } from "@/lib/route-policy";
import type { BoardFlag } from "@/lib/domain/delivery-chains";
import type { RoleJob } from "@/lib/domain/jobs";
import { checkBoardSize, type BoardSizeWorld } from "./board-size";
import { DRAFTED_TODO_CARD } from "@/lib/transcript";
import { todoSessionsFor } from "@/lib/todo-maps";
import { cardState, columnFor } from "@/lib/activity";
import { readPools } from "@/lib/pool-read";
import { createAccount, markProviderStop, clearProviderStop, defaultAccount, clearUsageLimit } from "@/lib/store/bound/accounts";
import { addCell, reportCell } from "@/lib/store/bound/cells";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { heldQuestionsFor, getDeferredQuestion } from "@/lib/store/bound/deferred-questions";
import { createEpic } from "@/lib/store/bound/epics";
import { latestReading } from "@/lib/store/bound/limit-readings";
import { createMacJob, updateMacJob, macJobsOfSession } from "@/lib/store/bound/macs";
import { setPool } from "@/lib/store/bound/pools";
import { createProduct, setProductRole, setTodoOnActivity, setTodoWait, setTodoRest, getTodo } from "@/lib/store/bound/products";
import { createSession, appendSessionEvent, getSession, setSessionCliId, listSessionEvents, sessionSpawnAccount, listLimitedSessions } from "@/lib/store/bound/sessions";
import { deleteSetting, getSetting, setSetting } from "@/lib/store/bound/settings";
import { LOST_TELLS, sweepLostTells } from "./lost-tells-sweep";
import { withStamp } from "./told-stamp";
import { listSpend } from "@/lib/store/bound/spend";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { storedCards, withdrawUnwaitedCards } from "@/lib/deferred-questions";
import { answerStoredCard } from "@/lib/stored-card-answers";
import { validateAskQuestions, validateOriginAnswers } from "@/lib/tools/questions";
import type { AskQuestionSpec } from "@/lib/question-types";
import { unmetNeeds } from "@/lib/needs";
import { setTodoNeeds, needsOf } from "@/lib/store/bound/needs";
import { listTodosForProduct } from "@/lib/store/bound/products";
import { listSessionsFor } from "@/lib/store/bound/sessions";
import { notifySessionBlocked } from "@/lib/push";
import { LOCAL_CELL_ID, localCell, pauseCell, pausedRestLine, resumeCell, resumedRestLine } from "@/lib/capacity";
import { ROLE_WORDS_SETTLE_MS, sweepRoleWords, tellRole } from "@/lib/role-words";
import { roleWordsDue, saveRoleWords } from "@/lib/store/bound/do-messages";
import { getEgressSuggestion, noteEgressSuggestion } from "@/lib/store/bound/egress";
import { askToJudge } from "@/lib/gateway/suggestions";
import { guardrailSweep, guardrailVerdict, holdKey } from "@/lib/guardrails/hold";
import { getGuardrailHold } from "@/lib/store/bound/guardrail-holds";
import { createDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { SECURITY_STANDARD_TITLE } from "@/lib/domain/sessions";
import { readOpenBao, resetOpenBaoWatchForTests } from "./openbao-watch";
import { setOpenBaoFetchForTests } from "./openbao";
import { mkdtempSync, writeFileSync } from "node:fs";
import { REVIVE_HOLD_KEY, ReviveHeld, settleAfterCarry, type ReviveHold } from "./revive-hold";
import { tmpdir } from "node:os";
import path from "node:path";
import { isLiveStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { classifyRest, classifyPeerTurn } from "./rest-verdict";
import { notifySessionWaiting, notifyProviderStop } from "@/lib/push";
import {
  initMessage,
  resultMessage,
  building,
  apiErrorTurn,
  ScriptedCli,
  testSpec,
  doSeat,
  makeSession,
  until,
  eventTypes,
  payloads,
  running,
  boardClaims,
} from "./session-manager-testing";
import { roleStartBackoffsRunForTests } from "./role-start-failures";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));
const storeOut = vi.hoisted(() => ({ reads: false }));
vi.mock("./store/bound/sessions", async (real) => {
  const db = await real<typeof import("./store/bound/sessions")>();
  return {
    ...db,
    getSession: async (...args: Parameters<typeof db.getSession>) => {
      if (storeOut.reads) throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
      return await db.getSession(...args);
    },
  };
});
vi.mock("./rest-verdict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rest-verdict")>()),
  SETTLE_MS: 20,
  classifyRest: vi.fn(async () => null),
  classifyPeerTurn: vi.fn(async () => null),
}));


/**
 * AFK-961. In a cell each session is a pod of its own, so the CLI's
 * registry there holds only itself: ListAgents named nobody and SendMessage
 * reached nobody. The hub answers a pod's hooks, so its relay adds the hub's
 * other live sessions of the sender's client to ListAgents, and delivers a
 * SendMessage into the one it names.
 */
describe("afk's peer relay for sessions in pods", () => {
  const map = () => (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
  const added: string[] = [];
  afterEach(() => {
    for (const id of added.splice(0)) map().delete(id);
  });

  async function aLiveSession(attachId: string, name: string, pod: boolean) {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli, { attachId, specFactory: async () => ({ ...testSpec(), name }) });
    await running(cli, session);
    vi.spyOn(session, "inPod").mockReturnValue(pod);
    map().set(id, session);
    added.push(id);
    return { id, session, cli };
  }

  const pre = (tool_name: string, tool_input: unknown) =>
    ({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "tu-1", cwd: "/tmp", session_id: "s-1", transcript_path: "" }) as never;
  const hookOf = (cli: ScriptedCli, matcher: string) => cli.options.hooks!.PreToolUse!.find((m) => m.matcher === matcher)!;
  const outOf = (out: unknown) =>
    (out as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string } })
      .hookSpecificOutput;

  it("lists a peer in another pod, delivers a message to it, and carries its reply back", async () => {
    const product = await createProduct(`A relayed product ${Math.random().toString(36).slice(2)}`, { clientId: PERSONAL_CLIENT_ID });
    const other = await createProduct(`Another client's product ${Math.random().toString(36).slice(2)}`, {
      clientId: (await createClient(`Elsewhere ${Math.random().toString(36).slice(2)}`)).id,
    });
    const a = await aLiveSession(product.id, `${product.slug}/do/A-1`, true);
    const b = await aLiveSession(product.id, `${product.slug}/explore/A-2`, true);
    await aLiveSession(other.id, `${other.slug}/do/B-1`, true);
    b.cli.push({ type: "result", subtype: "success", is_error: false, result: "", session_id: "cli-1", total_cost_usd: 0, num_turns: 1, duration_ms: 1, duration_api_ms: 1, usage: {}, modelUsage: {}, permission_denials: [], uuid: "u" } as never);
    expect(await until(() => b.session.status === "idle")).toBe(true);

    const listed = outOf(await hookOf(a.cli, "^ListAgents$").hooks[0](pre("ListAgents", {}), "tu-1", { signal: new AbortController().signal }));
    expect(listed?.additionalContext).toContain(`- ${product.slug}/explore/A-2 — idle`);
    expect(listed?.additionalContext).not.toContain(other.slug);

    const sent = outOf(
      await hookOf(a.cli, "SendMessage").hooks[0](
        pre("SendMessage", { to: `${product.slug}/explore/A-2`, message: "Touching session-manager.ts: clear?" }),
        "tu-1",
        { signal: new AbortController().signal },
      ),
    );
    expect(sent?.permissionDecision).toBe("deny");
    expect(sent?.permissionDecisionReason).toMatch(/^Delivered — not an error/);
    expect(
      await until(() => b.cli.prompts.some((p) => p.includes(`<cross-session-message from="${product.slug}/do/A-1">`) && p.includes("Touching session-manager.ts: clear?"))),
    ).toBe(true);
    // Its turn is the peer's, as one the CLI delivered is.
    expect(await b.session.wokenBy()).toBe(`${product.slug}/do/A-1`);

    const reply = outOf(
      await hookOf(b.cli, "SendMessage").hooks[0](
        pre("SendMessage", { to: `${product.slug}/do/A-1`, message: "Clear." }),
        "tu-1",
        { signal: new AbortController().signal },
      ),
    );
    expect(reply?.permissionDecisionReason).toMatch(/^Delivered/);
    expect(await until(() => a.cli.prompts.some((p) => p.includes("Clear.")))).toBe(true);

    // Another client's session is out of reach, and the pod's sender hears so.
    const refused = outOf(
      await hookOf(a.cli, "SendMessage").hooks[0](pre("SendMessage", { to: `${other.slug}/do/B-1`, message: "hi" }), "tu-1", {
        signal: new AbortController().signal,
      }),
    );
    expect(refused?.permissionDecisionReason).toMatch(/^Not delivered/);
  });

  it("leaves two sessions on one Mac to the CLI's own list and delivery", async () => {
    const product = await createProduct(`A Mac product ${Math.random().toString(36).slice(2)}`, { clientId: PERSONAL_CLIENT_ID });
    const a = await aLiveSession(product.id, `${product.slug}/do/M-1`, false);
    await aLiveSession(product.id, `${product.slug}/do/M-2`, false);
    const signal = new AbortController().signal;
    expect(await hookOf(a.cli, "^ListAgents$").hooks[0](pre("ListAgents", {}), "tu-1", { signal })).toEqual({ continue: true });
    expect(
      await hookOf(a.cli, "SendMessage").hooks[0](pre("SendMessage", { to: `${product.slug}/do/M-2`, message: "hi" }), "tu-1", { signal }),
    ).toEqual({ continue: true });
  });
});

/**
 * AFK-1162. A loose end that only asks whether to file a todo is handed off
 * as a draft, and the Do closes at landing: nothing it needs waits on an
 * Inbox answer that cannot change what landed. The origin still sees a drawn
 * todo's first, after the close. Since AFK-1578 a draft nobody settles is
 * filed as written, unplaced, and only one naming another product reaches
 * the user, whose Accept files it with no Do revived.
 */
describe("a drafted loose end", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const FINDING = {
    // Written for an origin, as AFK-962's was (AFK-1282): the card the user sees asks only what Accept answers.
    question: "The import sweep re-reads every row each tick, for the plan's author to weigh. Is it yours, or already filed?",
    header: "Import sweep",
    options: [{ label: "File it", recommended: true }, { label: "Leave it" }],
    loose_end: true,
    draft: { title: "The import sweep reads only what changed", body: "It re-reads every row each tick." },
  };
  let n = 0;
  let spawned: ScriptedCli[];
  const realFactory = sessionManager.liveSession;
  beforeEach(() => {
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
  });
  afterEach(() => {
    sessionManager.liveSession = realFactory;
    vi.useRealTimers();
  });

  /** A Do on a todo, filed by a live exploration where `drawn` (or a live session of `originJob`), by hand otherwise, and a todo that needs it. */
  async function aDo({ drawn = false, offered = true, originJob = undefined as "tech_lead" | undefined } = {}) {
    const product = await createProduct(`Drafts ${++n} ${Math.random().toString(36).slice(2)}`, { clientId: PERSONAL_CLIENT_ID });
    let origin: { row: Awaited<ReturnType<typeof createSession>>; cli: ScriptedCli; session: LiveSession; ref: string } | null = null;
    if (drawn) {
      const row = await createSession("product", product.id, "Explore", originJob);
      await setSessionCliId(row.id, `cli-${row.id}`);
      const cli = new ScriptedCli();
      const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
      live.set(row.id, session);
      await running(cli, session);
      origin = { row, cli, session, ref: (await getSession(row.id))!.ref! };
    }
    const todo = await createTodo(
      product.id,
      "Landed work",
      origin ? { creator: "agent", sessionId: origin.row.id } : { creator: "human" },
    );
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const dependant = await createTodo(product.id, "Needs the landed work", { creator: "human" });
    await setTodoNeeds(BY_PLATFORM, dependant.id, [todo.id]);
    const askerRow = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(askerRow.id, `cli-${askerRow.id}`);
    const askerCli = new ScriptedCli();
    const asker = new LiveSession(
      askerRow.id,
      async () => ({
        ...testSpec(),
        ...(origin
          ? { route: doSeat(), reach: { origin: async () => reached({ sessionId: origin.row.id, ref: origin.ref, label: origin.ref }) } }
          : {}),
        ...(offered
          ? { handOffDrafts: async (qs: AskQuestionSpec[]) => await filerReach.handOffDrafts(askerRow.id, todo.id, qs) }
          : {}),
      }),
      { query: askerCli.fn },
    );
    live.set(askerRow.id, asker);
    await running(askerCli, asker);
    return { product, origin, todo, dependant, askerRow, asker, askerCli };
  }

  /** The Do hands it off, closes, and ends. */
  async function handedOffAndClosed(env: Awaited<ReturnType<typeof aDo>>, finding: object | object[] = FINDING) {
    const result = JSON.parse(await env.asker.askQuestions({ questions: [finding].flat() } as never));
    await setTodoState(BY_PLATFORM, env.todo.id, "closed", "done");
    env.askerCli.push(resultMessage());
    env.askerCli.close();
    expect(await until(() => !isLiveStatus(env.asker.status))).toBe(true);
    live.delete(env.askerRow.id);
    return result;
  }

  const cardsOf = async (todoId: string) => (await storedCards()).filter((q) => q.todoId === todoId);

  /** A draft naming another product, the one still put to the user (AFK-1578). */
  async function elsewhere() {
    const other = await createProduct(`Elsewhere ${++n} ${Math.random().toString(36).slice(2)}`, { clientId: PERSONAL_CLIENT_ID });
    return { other, finding: { ...FINDING, draft: { ...FINDING.draft, product_id: other.id } } };
  }

  it("returns at once and files the draft unplaced, with no card, where nobody drew the todo (AFK-1578)", async () => {
    const env = await aDo();
    const result = await handedOffAndClosed(env);
    expect(result.handedOff).toEqual([{ question: FINDING.question, title: FINDING.draft.title }]);
    expect(result.to).toBe("filed");
    expect(result.note).toContain("Say in your closing body which loose ends you handed off");
    // Nothing parks it, and the todo that needs it is free to start.
    expect((await getTodo(env.todo.id))!.waitOn).toBeNull();
    expect(await getTodo(env.dependant.id)).toMatchObject({ state: "open" });
    expect(unmetNeeds((await needsOf(env.dependant.id)).needs)).toEqual([]);
    // Filed as written by the Do that drafted it, and no card reaches the user.
    expect(await cardsOf(env.todo.id)).toEqual([]);
    const filed = (await getTodo((await listTodosForProduct(env.product.id)).find((t) => t.title === FINDING.draft.title)!.id))!;
    expect(filed).toMatchObject({ creator: "agent", creatorSessionId: env.askerRow.id, epicId: null });
    expect(filed.body).toMatch(new RegExp(`^Filed by ${env.todo.ref} from a loose end it handed off, .*\\.\\n\\nIt re-reads every row each tick\\.$`));
    expect((await getTodo(env.todo.id))!.body).toContain(`nobody drew this todo to settle it, filed as ${filed.ref}.`);
    expect(await payloads(env.askerRow.id, "loose_ends_handed_off")).toEqual([
      { drafts: [{ question: FINDING.question, title: FINDING.draft.title }], to: "filed" },
    ]);
    expect(spawned).toHaveLength(0);
  });

  it("puts a draft naming another product in the Inbox, where nobody drew the todo", async () => {
    const env = await aDo();
    const { other, finding } = await elsewhere();
    await handedOffAndClosed(env, finding);
    expect((await listTodosForProduct(other.id)).some((t) => t.title === FINDING.draft.title)).toBe(false);
    // The card outlives the close: the sweep leaves it, and the Inbox lists it.
    await withdrawUnwaitedCards();
    const [card] = await cardsOf(env.todo.id);
    expect(card).toMatchObject({
      question: `${env.todo.ref} found this. File it as a todo on ${other.name}?`,
      options: [{ label: "Accept" }, { label: "Decline" }],
    });
    expect(card.card).toMatchObject({
      tool: DRAFTED_TODO_CARD,
      proposal: {
        title: FINDING.draft.title,
        from: env.todo.ref,
        product: other.name,
        finding: "The import sweep re-reads every row each tick, for the plan's author to weigh.",
      },
    });
  });

  it("files the draft on the user's Accept, with no Do revived, and says so on both todos", async () => {
    const env = await aDo();
    const { other, finding } = await elsewhere();
    await handedOffAndClosed(env, finding);
    const [card] = await cardsOf(env.todo.id);
    expect(await answerStoredCard(card.id, ["Accept"], null)).not.toBeNull();
    const filed = (await getTodo((await listTodosForProduct(other.id)).find((t) => t.title === FINDING.draft.title)!.id))!;
    expect(filed).toMatchObject({ creator: "agent", creatorSessionId: env.askerRow.id });
    expect(filed.body).toMatch(new RegExp(`^Filed by ${env.todo.ref} on the user's Accept, .*\\.\\n\\nIt re-reads every row each tick\\.$`));
    expect((await getTodo(env.todo.id))!.body).toContain(`the user accepted it, filed as ${filed.ref}.`);
    expect(await cardsOf(env.todo.id)).toEqual([]);
    expect((await getDeferredQuestion(card.id))!.cardUsedAt).not.toBeNull();
    expect(spawned).toHaveLength(0);
    expect(liveSessions.get(env.askerRow.id)).toBeUndefined();
  });

  it("files nothing on a Decline, and writes the reason into the closed todo", async () => {
    const env = await aDo();
    const { other, finding } = await elsewhere();
    await handedOffAndClosed(env, finding);
    const [card] = await cardsOf(env.todo.id);
    await answerStoredCard(card.id, ["Decline"], "the sweep is being retired");
    expect((await listTodosForProduct(other.id)).some((t) => t.title === FINDING.draft.title)).toBe(false);
    expect((await getTodo(env.todo.id))!.body).toContain("the user declined it: the sweep is being retired. Nothing was filed.");
    expect(spawned).toHaveLength(0);
  });

  it("goes to the drawn origin first, which hears the draft, and its home is written into the closed body", async () => {
    const env = await aDo({ drawn: true });
    const result = await handedOffAndClosed(env);
    const origin = env.origin!;
    expect(result.to).toBe(origin.ref);
    expect(await until(() => origin.cli.prompts.some((p) => p.includes("comes from a Do that has already closed")))).toBe(true);
    expect((await heldQuestionsFor(env.todo.id)).map((q) => [q.heldFor, q.deliveredTo])).toEqual([["origin", origin.row.id]]);
    // Held for the origin, not the user, and nothing parks the closed Do on it.
    expect(await cardsOf(env.todo.id)).toEqual([]);
    expect(await heldAnswers.heldWait(env.todo.id)).toBeNull();

    await heldAnswers.answerFromOrigin(origin.row.id, env.todo.ref, [
      { question: "Import sweep", other: "AFK-77 retires the sweep", why: "the plan replaces it" },
    ]);
    expect((await getTodo(env.todo.id))!.body).toContain(`${origin.ref} says it already has a home: AFK-77 retires the sweep (the plan replaces it). Nothing was filed.`);
    expect(await cardsOf(env.todo.id)).toEqual([]);
    expect(await owedAnswers.owesAnswers(env.todo.id)).toBe(false);
    expect(spawned).toHaveLength(0);
    live.delete(origin.row.id);
  });

  it("records a taken finding on the closed todo", async () => {
    const env = await aDo({ drawn: true });
    await handedOffAndClosed(env);
    const origin = env.origin!;
    expect(await until(async () => (await heldQuestionsFor(env.todo.id)).length === 1)).toBe(true);
    await heldAnswers.answerFromOrigin(origin.row.id, env.todo.ref, [
      { question: "Import sweep", mine: true, why: "it changes the plan's ordering" },
    ]);
    expect((await getTodo(env.todo.id))!.body).toContain(
      `${origin.ref} took it over (\`mine now\`) (it changes the plan's ordering): filing, declining or asking about it is now ${origin.ref}'s, and read_todo ${origin.ref} lists what it filed.`,
    );
    expect(await cardsOf(env.todo.id)).toEqual([]);
    live.delete(origin.row.id);
  });

  it("never says nothing was filed for a taken finding its taker then files (AFK-8716)", async () => {
    const env = await aDo({ drawn: true });
    await handedOffAndClosed(env);
    const origin = env.origin!;
    expect(await until(async () => (await heldQuestionsFor(env.todo.id)).length === 1)).toBe(true);
    await heldAnswers.answerFromOrigin(origin.row.id, env.todo.ref, [{ question: "Import sweep", mine: true, why: "it changes the plan's ordering" }]);
    const filed = await createTodo(env.product.id, FINDING.draft.title, { creator: "agent", sessionId: origin.row.id });
    const body = (await getTodo(env.todo.id))!.body;
    expect(body).toContain(`now ${origin.ref}'s, and read_todo ${origin.ref} lists what it filed.`);
    expect(body).not.toMatch(/nothing was filed/i);
    expect((await getTodo(filed.id))!.creatorSessionId).toBe(origin.row.id);
    live.delete(origin.row.id);
  });

  it("files the draft on not mine, with the origin's line and no card (AFK-1578)", async () => {
    const env = await aDo({ drawn: true });
    await handedOffAndClosed(env);
    const origin = env.origin!;
    expect(await until(async () => (await heldQuestionsFor(env.todo.id)).length === 1)).toBe(true);
    await heldAnswers.answerFromOrigin(origin.row.id, env.todo.ref, [
      { question: "Import sweep", forward: true, why: "not about the plan" },
    ]);
    expect(await cardsOf(env.todo.id)).toEqual([]);
    const filed = (await getTodo((await listTodosForProduct(env.product.id)).find((t) => t.title === FINDING.draft.title)!.id))!;
    expect(filed.body).toMatch(new RegExp(`^Filed by ${env.todo.ref} after ${origin.ref} sent it on \\(not about the plan\\), `));
    expect((await getTodo(env.todo.id))!.body).toContain(`after ${origin.ref} sent it on (not about the plan), filed as ${filed.ref}.`);
    // The Do's line says what became of it (AFK-11193).
    expect((await payloads(env.askerRow.id, "origin_forwarded")).at(-1)).toMatchObject({ held: true, draft: { filed: filed.ref } });
    expect(spawned).toHaveLength(0);
    live.delete(origin.row.id);
  });

  it("puts a draft naming another product in the Inbox on not mine, with the origin's line", async () => {
    const env = await aDo({ drawn: true });
    const { other, finding } = await elsewhere();
    await handedOffAndClosed(env, finding);
    const origin = env.origin!;
    expect(await until(async () => (await heldQuestionsFor(env.todo.id)).length === 1)).toBe(true);
    await heldAnswers.answerFromOrigin(origin.row.id, env.todo.ref, [
      { question: "Import sweep", forward: true, why: "not about the plan" },
    ]);
    const [card] = await cardsOf(env.todo.id);
    // Framed for the user as the straight route is (AFK-1282), though the origin heard the Do's own words.
    expect(card).toMatchObject({
      question: `${env.todo.ref} found this. File it as a todo on ${other.name}?`,
      forwardedBy: origin.ref,
      why: "not about the plan",
    });
    expect(card.card).toMatchObject({
      tool: DRAFTED_TODO_CARD,
      proposal: { title: FINDING.draft.title, finding: "The import sweep re-reads every row each tick, for the plan's author to weigh." },
    });
    expect((await payloads(env.askerRow.id, "origin_forwarded")).at(-1)).toMatchObject({ held: true, draft: { inbox: true } });
    await answerStoredCard(card.id, ["Accept"], null);
    expect((await listTodosForProduct(other.id)).some((t) => t.title === FINDING.draft.title)).toBe(true);
    expect(spawned).toHaveLength(0);
    live.delete(origin.row.id);
  });

  /* AFK-11193: what afk writes for the Do's line, beside the answered forward above. */
  it("files a draft its origin left unanswered, and says so on the Do's line", async () => {
    const env = await aDo({ drawn: true });
    const unplaced = { ...FINDING, options: [{ label: "File it" }, { label: "Leave it" }] };
    const LATER = {
      ...unplaced,
      question: "The export sweep re-reads every row too, for the plan's author to weigh. Is it yours, or already filed?",
      header: "Export sweep",
      draft: { title: "The export sweep reads only what changed", body: "It re-reads every row too." },
    };
    await handedOffAndClosed(env, [unplaced, LATER]);
    const origin = env.origin!;
    expect(await until(async () => (await heldQuestionsFor(env.todo.id)).length === 2)).toBe(true);
    await heldAnswers.answerFromOrigin(origin.row.id, env.todo.ref, [{ question: "Import sweep", forward: true, why: "not about the plan" }]);
    const filed = (await listTodosForProduct(env.product.id)).find((t) => t.title === LATER.draft.title)!;
    const sent = (await payloads(env.askerRow.id, "origin_forwarded")) as { questions: string[] }[];
    expect(sent.find((p) => p.questions[0] === LATER.question)).toMatchObject({
      held: true,
      draft: { filed: filed.ref },
      why: expect.stringContaining("did not answer it"),
    });
    live.delete(origin.row.id);
  });

  it("marks a draft filed below upkeep's floor on the Do's line", async () => {
    const env = await aDo({ drawn: true });
    await setProductRole(env.product.id, "delivery_lead", true);
    await handedOffAndClosed(env, { ...FINDING, draft: { ...FINDING.draft, tier: 6 } });
    const origin = env.origin!;
    expect(await until(async () => (await heldQuestionsFor(env.todo.id)).length === 1)).toBe(true);
    await heldAnswers.answerFromOrigin(origin.row.id, env.todo.ref, [{ question: "Import sweep", forward: true, why: "a tidy" }]);
    const filed = (await getTodo((await listTodosForProduct(env.product.id)).find((t) => t.title === FINDING.draft.title)!.id))!;
    expect(filed.state).toBe("closed");
    expect((await payloads(env.askerRow.id, "origin_forwarded")).at(-1)).toMatchObject({ held: true, draft: { filed: filed.ref, floor: true } });
    live.delete(origin.row.id);
  });

  /** The origin forwards the held draft naming `epic`, which files it (AFK-1337, AFK-1578). */
  async function forwardedInto(env: Awaited<ReturnType<typeof aDo>>, epic?: string | null) {
    const origin = env.origin!;
    expect(await until(async () => (await heldQuestionsFor(env.todo.id)).length === 1)).toBe(true);
    await heldAnswers.answerFromOrigin(origin.row.id, env.todo.ref, [
      { question: "Import sweep", forward: true, epic, why: "a todo of its own in the deliverable" },
    ]);
    expect(await cardsOf(env.todo.id)).toEqual([]);
    live.delete(origin.row.id);
    const filed = (await listTodosForProduct(env.product.id)).find((t) => t.title === FINDING.draft.title)!;
    return { filed: (await getTodo(filed.id))! };
  }

  it("files a draft with no epic into the epic its origin's forward names (AFK-1337)", async () => {
    const env = await aDo({ drawn: true });
    const epic = await createEpic({ productId: env.product.id, title: "Faster imports", creatorSessionId: env.origin!.row.id });
    await handedOffAndClosed(env);
    const { filed } = await forwardedInto(env, epic.ref);
    expect(filed.epicId).toBe(epic.id);
  });

  /* AFK-2929: a draft carries no epic of its Do's, so a forward with none files it into upkeep. */
  it("drops the epic a Do names on its draft, and files into upkeep on a forward with none (AFK-2929)", async () => {
    const env = await aDo({ drawn: true });
    const guessed = await createEpic({ productId: env.product.id, title: "Guessed", creatorSessionId: env.origin!.row.id });
    await handedOffAndClosed(env, { ...FINDING, draft: { ...FINDING.draft, epic: guessed.ref } });
    expect((await heldQuestionsFor(env.todo.id))[0].card!.proposal).toMatchObject({ epic: null, epicTitle: null });
    const { filed } = await forwardedInto(env, null);
    expect(filed.epicId).toBeNull();

    const quiet = await aDo({ drawn: true });
    await handedOffAndClosed(quiet);
    const out = await forwardedInto(quiet);
    expect(out.filed.epicId).toBeNull();
  });

  /* D2 of AFK-2908's plan: only an exploration or the product manager names an epic on a forward. */
  it("refuses a role origin's forward naming an epic, with nothing applied, and files its re-sent forward into upkeep (AFK-2929)", async () => {
    const env = await aDo({ drawn: true, originJob: "tech_lead" });
    const epic = await createEpic({ productId: env.product.id, title: "Theirs", creatorSessionId: null });
    await handedOffAndClosed(env);
    const origin = env.origin!;
    expect(await until(async () => (await heldQuestionsFor(env.todo.id)).length === 1)).toBe(true);
    await expect(
      heldAnswers.answerFromOrigin(origin.row.id, env.todo.ref, [
        { question: "Import sweep", forward: true, epic: epic.ref, why: "part of that work" },
      ]),
    ).rejects.toThrow(/only an exploration or the product manager puts a todo into an epic.*Nothing in this call was applied/);
    expect(await heldQuestionsFor(env.todo.id)).toHaveLength(1);
    const { filed } = await forwardedInto(env);
    expect(filed.epicId).toBeNull();
  });

  it("refuses an epic on an answer, on no draft, or naming no epic, with nothing applied (AFK-1337)", async () => {
    expect(() => validateOriginAnswers([{ question: "q", other: "AFK-77", epic: "AFK-1", why: "w" }])).toThrow(/only with `forward: true`/);
    const env = await aDo({ drawn: true });
    await handedOffAndClosed(env);
    const origin = env.origin!;
    expect(await until(async () => (await heldQuestionsFor(env.todo.id)).length === 1)).toBe(true);
    await expect(
      heldAnswers.answerFromOrigin(origin.row.id, env.todo.ref, [
        { question: "Import sweep", forward: true, epic: "AFK-999999", why: "w" },
      ]),
    ).rejects.toThrow(/no epic AFK-999999.*Nothing in this call was applied/);
    expect(await heldQuestionsFor(env.todo.id)).toHaveLength(1);
    expect(await cardsOf(env.todo.id)).toEqual([]);
    live.delete(origin.row.id);
  });

  it("files the draft when the origin rests without settling it (AFK-1578)", async () => {
    const env = await aDo({ drawn: true });
    await handedOffAndClosed(env);
    const origin = env.origin!;
    expect(await until(async () => (await heldQuestionsFor(env.todo.id)).length === 1)).toBe(true);
    vi.useFakeTimers();
    origin.cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    expect(await until(async () => (await listTodosForProduct(env.product.id)).some((t) => t.title === FINDING.draft.title))).toBe(true);
    expect(await cardsOf(env.todo.id)).toEqual([]);
    expect((await getTodo(env.todo.id))!.body).toContain("sent it on (it stopped without settling it), filed as");
    // Backstopped into upkeep (AFK-2929).
    expect((await listTodosForProduct(env.product.id)).find((t) => t.title === FINDING.draft.title)!.epicId ?? null).toBeNull();
    live.delete(origin.row.id);
  });

  it("is refused where the product manager's route stands, and beside a question that waits", async () => {
    const off = await aDo({ offered: false });
    await expect(off.asker.askQuestions({ questions: [FINDING] } as never)).rejects.toThrow(/product manager/);
    const env = await aDo();
    const work = { question: "Which scope?", header: "Scope", options: [{ label: "Narrow", recommended: true }, { label: "Wide" }] };
    expect(() => validateAskQuestions({ questions: [work, FINDING] } as never)).toThrow(/mixes drafted loose ends/);
    expect(() => validateAskQuestions({ questions: [{ ...FINDING, loose_end: false }] } as never)).toThrow(/not marked loose_end/);
    expect(() => validateAskQuestions({ questions: [{ ...FINDING, for_user: true }] } as never)).toThrow(/beside for_user/);
    // Two drafts, neither recommending anything, are one call: nothing is premised on either.
    const second = { ...FINDING, question: "Another finding?", options: [{ label: "File it" }, { label: "Leave it" }] };
    expect(() => validateAskQuestions({ questions: [{ ...second, question: "First?" }, second] } as never)).not.toThrow();
    expect(await cardsOf(env.todo.id)).toEqual([]);
  });
});

/**
 * A cell's pause reaching its Dos (AFK-1188): at `turn` a Do is told to push
 * its branch and rests once its turns run out; at `now` its turn stops and
 * it rests at once. Either way it rests due now with the pause as its line,
 * for the sweep to hold until Resume. A role's scheduled wake waits too.
 */
describe("a cell's pause", () => {
  const noActs = { liveDosIn: async () => [], restAfterTurn: async () => {}, restNow: async () => {} };

  const realFactory = sessionManager.liveSession;
  const settle = { ...PAUSE_REST };
  beforeEach(() => {
    Object.assign(PAUSE_REST, { settleMs: 20 });
    sessionManager.liveSession = (id) => new LiveSession(id, async () => testSpec(), { query: new ScriptedCli().fn });
  });

  afterEach(async () => {
    Object.assign(PAUSE_REST, settle);
    sessionManager.liveSession = realFactory;
    await resumeCell(LOCAL_CELL_ID);
  });

  async function aRunningDo() {
    const product = await createProduct(`Paused Do ${Math.random()}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "work", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do", "do");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    await session.start({ text: "do it" });
    cli.push(initMessage("cli-paused"));
    expect(await until(async () => Boolean((await getSession(row.id))?.cliSessionId))).toBe(true);
    return { todo, cli, session };
  }

  it("stops the turn now and rests the Do where it is", async () => {
    const { todo, cli, session } = await aRunningDo();
    await session.restForPause("M5", true);
    expect(cli.interrupts).toBe(1);
    cli.push(resultMessage());
    // The CLI exits when its input ends.
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    const rested = (await getTodo(todo.id))!;
    expect(rested.restWhy).toBe("M5 is paused");
    expect(rested.restFor).toBe("blocked");
  });

  it("says the cell has resumed where it resumed before the Do came to rest (AFK-14619)", async () => {
    const name = (await localCell())!.name;
    await pauseCell(LOCAL_CELL_ID, "turn", null, noActs);
    const paused = await aRunningDo();
    await setTodoOnActivity(BY_PLATFORM, paused.todo.id, true);
    await paused.session.restForPause(name, true);
    paused.cli.push(resultMessage());
    expect((await getTodo(paused.todo.id))!.restWhy).toBe(pausedRestLine(name));

    await resumeCell(LOCAL_CELL_ID);
    const { todo, cli, session } = await aRunningDo();
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await session.restForPause(name, true);
    cli.push(resultMessage());
    expect(await getTodo(todo.id)).toMatchObject({ restWhy: resumedRestLine(name), restFor: "blocked" });
  });

  it("tells the Do to push its branch, and rests it once its turns run out", async () => {
    const { todo, cli, session } = await aRunningDo();
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    await session.restForPause("M5", false);
    expect(await until(() => cli.prompts.some((p) => p.includes("push your branch")))).toBe(true);
    expect((await getTodo(todo.id))!.restWhy).toBeNull();
    cli.push(resultMessage());
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    expect((await getTodo(todo.id))!.restWhy).toBe("M5 is paused");
  });

  it("holds a role's scheduled wake at the stronger two, and never a wake on an event", async () => {
    const product = await createProduct(`Paused role ${Math.random()}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "tech_lead", true);
    await pauseCell(LOCAL_CELL_ID, "turn", null, noActs);
    const held = await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "tech_lead",
      { label: "Thing", task: platformText("Use a skill."), attended: false, scheduled: true },
    );
    expect(held).toEqual({ ok: false, reason: "paused" });
    await resumeCell(LOCAL_CELL_ID);
    await pauseCell(LOCAL_CELL_ID, "todos", null, noActs);
    const woke = await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "tech_lead",
      { label: "Thing", task: platformText("Use a skill."), attended: false, scheduled: true },
    );
    expect(woke.ok).toBe(true);
    if (woke.ok && woke.sessionId) await liveSessions.get(woke.sessionId)?.endByHand();
  });
});

/**
 * Scheduled manager work waits when money is tight (AFK-1948): a wake marked
 * `waitsForMoney` is refused while its product's last 24 hours have spent
 * its pace, or its client's meter guard holds, and starts once money allows.
 * An unmarked wake (Run now, a routed question's) never meets it.
 */
describe("a role's wake waiting for money (AFK-1948)", () => {
  const scheduledPass = { label: "Codebase pass", task: platformText("Use a skill."), attended: false, scheduled: true, waitsForMoney: true };

  async function spentProduct(pace: number) {
    const product = await createProduct(`Money ${Math.random()}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "tech_lead", true);
    await setPace(product.id, pace);
    // An exploration's spend on no todo spends from the pace (AFK-1946).
    const s = await createSession("product", product.id, "Explore");
    // A week at the pace (AFK-3595).
    await recordSpend({ source: "session", costUsd: 7 * pace, sessionId: s.id, at: new Date().toISOString() });
    invalidatePaceSpend();
    return product;
  }

  async function end(r: Awaited<ReturnType<typeof roleWakes.wakeRole>>) {
    if (r.ok && r.sessionId) await liveSessions.get(r.sessionId)?.endByHand();
  }

  it("holds a due scheduled pass while the last 7 days have spent a week at the pace, and starts it once money allows", async () => {
    const product = await spentProduct(20);
    const owner = { altitude: "product" as const, id: product.id };
    expect(await moneyWait(product.id)).toBe("the last 7 days spent $140, a week at $20 a day");
    expect(await roleWakes.wakeRole(owner, "tech_lead", scheduledPass)).toEqual({
      ok: false,
      reason: "money",
      why: "the last 7 days spent $140, a week at $20 a day",
    });
    await setPace(product.id, 500);
    invalidatePaceSpend();
    const woke = await roleWakes.wakeRole(owner, "tech_lead", scheduledPass);
    expect(woke.ok).toBe(true);
    await end(woke);
  });

  it("never holds a person's Run now under the same spent pace", async () => {
    const product = await spentProduct(20);
    const woke = await roleWakes.wakeRole({ altitude: "product", id: product.id }, "tech_lead", {
      label: "Codebase pass",
      task: platformText("Use a skill."),
      attended: true,
    });
    expect(woke.ok).toBe(true);
    await end(woke);
  });

  it("never holds a routed question's wake under the same spent pace", async () => {
    const product = await spentProduct(20);
    const r = await roleWakes.tell(
      { roleOf: { productId: product.id, job: "tech_lead" } },
      async () => ({ message: platformText("A question from a Do."), event: { type: "questions_routed", payload: { todo: "AFK-1" } } }),
      { ifAway: "wake", wake: { label: "Questions", attended: false } },
    );
    expect("woke" in r).toBe(true);
    if ("woke" in r && r.woke) await liveSessions.get(r.woke)?.endByHand();
  });

  it("holds a due scheduled pass while its client's meter guard holds, and starts it once the week catches up", async () => {
    const n = Math.random();
    const client = await createClient(`Metered ${n}`);
    const account = await createAccount(`Metered ${n}`, `/tokens/metered-${n}.token`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`Metered ${n}`, { clientId: client.id });
    await setProductRole(product.id, "tech_lead", true);
    const owner = { altitude: "product" as const, id: product.id };
    const resetsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    // Three days from its reset an even week reads 57%: 80% is 23 points ahead.
    await recordLimitReading({ accountId: account.id, window: "seven_day", resetsAt, utilization: 0.8 });
    expect(await roleWakes.wakeRole(owner, "tech_lead", scheduledPass)).toEqual({
      ok: false,
      reason: "money",
      why: `${client.name}'s subscription is 23 points ahead of its week`,
    });
    await recordLimitReading({ accountId: account.id, window: "seven_day", resetsAt, utilization: 0.5 });
    const woke = await roleWakes.wakeRole(owner, "tech_lead", scheduledPass);
    expect(woke.ok).toBe(true);
    await end(woke);
  });
});

/**
 * A subscription's usage window (AFK-1230): the turn that meets it stamps
 * the account until the reset its readings name and marks the session. A Do
 * rests on its todo until then, unjudged; anything else waits live on a
 * verdict the platform writes, so neither reads as asking you.
 */
describe("a subscription's usage window", () => {
  const reset = Math.floor(Date.now() / 1000) + 3 * 3600;
  const limitEvent = {
    type: "rate_limit_event",
    session_id: "cli-limit",
    rate_limit_info: {
      status: "rejected",
      resetsAt: reset,
      unifiedWindows: { five_hour: { utilization: 1, resetsAt: reset }, seven_day: { utilization: 0.4, resetsAt: reset + 86_400 } },
    },
  } as unknown as SDKMessage;

  afterEach(async () => {
    await clearUsageLimit((await defaultAccount()).id);
  });

  async function started(altitude: "todo" | "product") {
    const product = await createProduct(`Limited ${Math.random()}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "work", BY_HUMAN);
    const row = altitude === "todo" ? await createSession("todo", todo.id, "Do", "do") : await createSession("product", product.id, "Look");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    await session.start({ text: "do it" });
    cli.push(initMessage("cli-limit"));
    expect(await until(async () => Boolean((await getSession(row.id))?.cliSessionId))).toBe(true);
    return { todo, row, cli, session };
  }

  it("rests a Do on its todo until the reset, stamps its account and marks it", async () => {
    const { todo, row, cli } = await started("todo");
    cli.push(limitEvent);
    for (const m of apiErrorTurn("rate_limit", 429)) cli.push(m);
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    const rested = (await getTodo(todo.id))!;
    expect(Date.parse(rested.restAt!)).toBe(reset * 1000);
    expect(rested.restFor).toBe("blocked");
    expect(rested.restWhy).toMatch(/^waits on .+'s usage window, until /);
    const account = await defaultAccount();
    expect(Date.parse(account.usageLimit!.until)).toBe(reset * 1000);
    const marked = (await listLimitedSessions()).find((s) => s.id === row.id);
    expect(marked?.limitedAccountId).toBe(account.id);
    expect(await payloads(row.id, "retry_scheduled")).toEqual([]);
    expect((await payloads(row.id, "account_limited")).map((p) => p.until)).toEqual([new Date(reset * 1000).toISOString()]);
  });

  // AFK-7651: AFK-7230's Do had its mark and its account's stamp lifted 0.6 s after its limit, by a result of no turns.
  it("keeps the stamp and the mark through a result of no turns after the limit", async () => {
    const { row, cli } = await started("todo");
    cli.push(limitEvent);
    for (const m of apiErrorTurn("rate_limit", 429)) cli.push(m);
    cli.push({ type: "result", subtype: "success", is_error: false, num_turns: 0, session_id: "cli-limit" } as unknown as SDKMessage);
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    expect((await defaultAccount()).usageLimit).not.toBeNull();
    expect((await listLimitedSessions()).some((s) => s.id === row.id)).toBe(true);
  });

  it("leaves anything else live, waiting on the window, until a turn runs again", async () => {
    const { row, cli, session } = await started("product");
    cli.push(limitEvent);
    for (const m of apiErrorTurn("rate_limit", 429)) cli.push(m);
    expect(await until(() => session.status === "idle" && session.rest !== null)).toBe(true);
    expect(session.rest).toMatchObject({ state: "waiting", line: expect.stringMatching(/usage window, until /) });
    expect(cli.promptStreamEnded).toBe(false);
    expect((await listLimitedSessions()).some((s) => s.id === row.id)).toBe(true);
    // A turn that runs says the window has room: the stamp and the mark lift.
    await session.sendUserMessage("try again");
    cli.push(resultMessage());
    expect(await until(async () => (await defaultAccount()).usageLimit === null)).toBe(true);
    expect((await listLimitedSessions()).some((s) => s.id === row.id)).toBe(false);
    await session.end();
  });

  /** Its Mac leases, as a Mac would hold them: leased, undispatched. */
  async function leases(sessionId: string, opts: { inView?: boolean } = {}) {
    const lease = async (kind: "simulator" | "printer" | "till", needs: Record<string, string>, result?: Record<string, unknown>) => {
      const job = await createMacJob({ kind, sessionId, todoRef: null, label: kind, needs, spec: {} });
      return (await updateMacJob(job.id, { state: "leased", ...(result ? { result } : {}) }))!;
    };
    const sims = [];
    for (const [udid, name] of [
      ["AE3A57C0-5DD6-4706-840B-38B9CD0E0B1C", "iPhone 16"],
      ["5B1F0C2E-8D3A-4C7E-9F21-6A0D4E8B3C17", "iPad Pro"],
    ]) {
      const sim = await lease("simulator", {}, { udid, name });
      if (opts.inView !== false) registerSimulator(sessionId, { leaseId: sim.id, udid, name, size: { w: 393, h: 852 } });
      sims.push(sim);
    }
    await lease("printer", { printer: "Office Laser" });
    await lease("till", { till: "Front Till" });
    return sims;
  }

  it("gives back a live waiter's simulator, kept, its printers and tills, and tells its next turn (AFK-2072)", async () => {
    const { row, cli, session } = await started("product");
    const sims = await leases(row.id);
    cli.push(limitEvent);
    for (const m of apiErrorTurn("rate_limit", 429)) cli.push(m);
    const held = async () => (await macJobsOfSession(row.id)).filter((j) => j.state !== "released" && j.state !== "cancelled");
    expect(await until(async () => session.rest !== null && (await held()).length === 0)).toBe(true);
    expect(cli.promptStreamEnded).toBe(false);
    expect(hasSimulator(row.id)).toBe(false);
    // Kept, every one, so its next idb or simctl call leases the same devices again.
    expect(keptDevices(await macJobsOfSession(row.id)).map((j) => j.id)).toEqual(sims.map((j) => j.id));
    expect(await payloads(row.id, "macs_given_back")).toEqual([{ simulator: true, printers: ["Office Laser"], tills: ["Front Till"] }]);
    const said = () => cli.contents.map((blocks) => JSON.stringify(blocks)).filter((b) => b.includes("open_printer"));
    await session.sendUserMessage("try again");
    expect(await until(() => said().length === 1)).toBe(true);
    expect(said()[0]).toContain("next idb or simctl call leases them all again");
    expect(said()[0]).toContain("Front Till");
    expect(cli.prompts.at(-1)).toContain("try again");
    // Said once.
    cli.push(resultMessage());
    await session.sendUserMessage("and again");
    expect(await until(() => cli.prompts.some((p) => p.includes("and again")))).toBe(true);
    expect(said()).toHaveLength(1);
    await session.end();
  });

  it("says its simulators went back where this process never opened them, as after a restart", async () => {
    const { row, cli, session } = await started("product");
    await leases(row.id, { inView: false });
    expect(hasSimulator(row.id)).toBe(false);
    cli.push(limitEvent);
    for (const m of apiErrorTurn("rate_limit", 429)) cli.push(m);
    expect(await until(async () => (await payloads(row.id, "macs_given_back")).length === 1)).toBe(true);
    expect((await payloads(row.id, "macs_given_back"))[0]).toMatchObject({ simulator: true });
    expect(await until(async () => (await macJobsOfSession(row.id)).every((j) => j.state === "released"))).toBe(true);
    await session.end();
  });

  it("leaves a Do's limit rest as it was: its process ends, and that gives its leases back", async () => {
    const { row, cli } = await started("todo");
    await leases(row.id);
    cli.push(limitEvent);
    for (const m of apiErrorTurn("rate_limit", 429)) cli.push(m);
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    expect(await payloads(row.id, "macs_given_back")).toEqual([]);
    // The CLI exits on its closed input, and the session's ending gives them back.
    cli.close();
    expect(await until(async () => (await macJobsOfSession(row.id)).every((j) => j.state === "released"))).toBe(true);
  });
});

/*
 * AFK-1497: Claude Code cancels a call on its own and tells the session the
 * user declined it. The session hears at once that nobody did — unless afk
 * itself interrupted that turn, for a person's Stop, a cell's pause `now`
 * or a reap — and each one is recorded as a `phantom_cancel`.
 */
describe("Claude Code's own cancels", () => {
  const SENTENCE =
    "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";

  function cancelled(id: string, text = SENTENCE, kind = "cancelled"): SDKMessage {
    return {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", content: text, is_error: true, tool_use_id: id }] },
      parent_tool_use_id: null,
      session_id: "cli-1",
      timestamp: "2026-10-18T15:05:09.861Z",
      tool_result_meta: [{ id, non_execution_kind: kind }],
    } as unknown as SDKMessage;
  }

  const corrected = (cli: ScriptedCli) => cli.prompts.some((p) => p.includes("Nobody declined"));

  it("tells the session nobody declined, naming the call, and records it", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    cli.push(building({ name: "Bash", input: { command: "date -u +%T" } }));
    cli.push(cancelled("tu-Bash"));
    expect(await until(() => corrected(cli))).toBe(true);
    expect(cli.prompts.find((p) => p.includes("Nobody declined"))).toContain("your `Bash` call at 15:05:09 UTC");
    const [event] = await payloads(id, "phantom_cancel");
    expect(event).toMatchObject({ tools: ["Bash"], toolUseIds: ["tu-Bash"], at: "2026-10-18T15:05:09.861Z" });
  });

  it("says nothing in a turn a person's Stop interrupted, and corrects the next turn's", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    cli.push(building({ name: "Bash", input: { command: "sleep 60" } }));
    await session.interrupt();
    cli.push(cancelled("tu-Bash"));
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(corrected(cli)).toBe(false);
    expect(await eventTypes(id)).not.toContain("phantom_cancel");
    // The mark is the interrupted turn's alone.
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(building({ name: "Read", input: { file_path: "/tmp/x" } }));
    cli.push(cancelled("tu-Read"));
    expect(await until(() => corrected(cli))).toBe(true);
  });

  it("leaves a person's No, Esc and the cancels that already say nobody refused it", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    cli.push(building({ name: "Bash", input: { command: "ls" } }));
    cli.push(cancelled("tu-Bash", "User rejected tool use", "user-rejected"));
    cli.push(cancelled("tu-Bash", "[Request interrupted by user for tool use]", "interrupted"));
    cli.push(
      cancelled(
        "tu-Bash",
        "[Tool call not completed: an approval request expired with no answer, so the action awaiting approval did not run. Nobody refused it, so this is not the user's decision; ask again if it is still needed.]",
      ),
    );
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(corrected(cli)).toBe(false);
    expect(await eventTypes(id)).not.toContain("phantom_cancel");
  });

  it("says nothing to a Do whose cell paused it now", async () => {
    const product = await createProduct(`Phantom pause ${Math.random()}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "work", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do", "do");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    await session.start({ text: "do it" });
    cli.push(initMessage("cli-phantom"));
    expect(await until(async () => Boolean((await getSession(row.id))?.cliSessionId))).toBe(true);
    cli.push(building({ name: "Bash", input: { command: "sleep 60" } }));
    await session.restForPause("M5", true);
    cli.push(cancelled("tu-Bash"));
    cli.push(resultMessage());
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    expect(corrected(cli)).toBe(false);
    expect(await eventTypes(row.id)).not.toContain("phantom_cancel");
  });
});

/*
 * AFK-2366: AFK-1621's background loops kept its CLI up past its
 * `rest_until`, so the Do stayed live and idle, read as needing you, was
 * never revived at its hour, and refused Laurence's message with its rest
 * already gone.
 */
describe("a session whose process outlives its finish", () => {
  const realFactory = sessionManager.liveSession;
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
  let spawned: ScriptedCli[] = [];
  beforeEach(() => {
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), {
        query: (params) => {
          const q = cli.fn(params);
          cli.push(initMessage(`cli-${id}`));
          return q;
        },
      });
    };
  });
  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  const AT = "2026-10-24T09:45:00.000Z";

  /** A Do on Activity that has called `rest_until` and ended its turn, its CLI still up. */
  async function aLingeringDo(opts: { finishGraceMs?: number; takeWaitMs?: number } = {}) {
    const product = await createProduct(`A lingering product ${Math.random().toString(36).slice(2)}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Watch the release proof", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn, ...opts });
    live.set(row.id, session);
    await running(cli, session);
    await setSessionCliId(row.id, `cli-${row.id}`);
    await setTodoRest(BY_PLATFORM, todo.id, { at: AT, why: "the release proof", for: "proving" });
    session.endAfterTurn();
    cli.push(resultMessage());
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    return { product, todo, row, cli, session };
  }

  it("takes the process once the grace is up, and the sweep's revive brings it back at its hour", async () => {
    const { todo, row, cli, session } = await aLingeringDo({ finishGraceMs: 50 });
    // Its input has closed and the stream is still up: the CLI didn't exit.
    expect(session.leaving).toBe(true);
    expect(isLiveStatus(session.status)).toBe(true);

    expect(await until(() => session.status === "ended")).toBe(true);
    expect(cli.closes).toBe(1);
    expect(await payloads(row.id, "process_taken")).toEqual([{ why: "lingered" }]);
    // Its rest stands, so the sweep's revive at the hour finds it.
    expect((await getTodo(todo.id))!.restAt).toBe(AT);
    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(await until(() => spawned.length === 1)).toBe(true);
    expect(liveSessions.get(row.id)).not.toBe(session);
  });

  it("reads its rest on the card until it goes, never Needs you, and not in the Inbox", async () => {
    const { todo, row, session } = await aLingeringDo();
    const rows = [(await getSession(row.id))!];
    const summaries = await todoSessionsFor([todo], rows);
    expect(summaries[todo.ref]).toBeUndefined();
    const listed = (await getTodo(todo.id))!;
    expect(cardState(listed, null)).toBe("parked");
    expect(columnFor(listed, null)).not.toBe("needs_you");
    // Where the session were read as it stands, idle with no verdict, it would be.
    expect(columnFor(listed, { status: session.status, rest: null, asks: 0 })).toBe("needs_you");
    await session.endByHand();
  });

  it("revives with a person's message, taking the process, and clears the rest only then", async () => {
    const { todo, row, cli, session } = await aLingeringDo();
    const revived = await sessionRevives.resume(row.id, { text: "How's the proof going?" });
    expect(cli.closes).toBe(1);
    expect(session.status).toBe("ended");
    expect(revived).not.toBe(session);
    expect(await until(() => spawned[0]?.prompts.includes("How's the proof going?") ?? false)).toBe(true);
    expect(await payloads(row.id, "process_taken")).toEqual([{ why: "spoken" }]);
    expect((await getTodo(todo.id))!.restAt).toBeNull();
    await revived.endByHand();
  });

  it("revives on Start, taking the process first", async () => {
    const { row, cli, session } = await aLingeringDo();
    const revived = await sessionStarts.startTodoSession((await getSession(row.id))!.attachId);
    expect(cli.closes).toBe(1);
    expect(session.status).toBe("ended");
    expect(revived.id).toBe(row.id);
    expect(revived).not.toBe(session);
    expect(await until(() => spawned.length === 1)).toBe(true);
    await revived.endByHand();
  });

  it("refuses a message where the process won't go, and leaves the rest as it was", async () => {
    const { todo, row, cli, session } = await aLingeringDo({ takeWaitMs: 50 });
    cli.closeIgnored = true;
    await expect(sessionRevives.resume(row.id, { text: "Are you there?" })).rejects.toThrow(STILL_LEAVING);
    expect(spawned).toEqual([]);
    expect((await getTodo(todo.id))!).toMatchObject({ restAt: AT, restWhy: "the release proof" });
    expect(JSON.stringify(await payloads(row.id, "user_input"))).not.toContain("Are you there?");
    await session.endByHand();
  });

  /*
   * AFK-4709: a person's message or Start on a Do whose process will never
   * go answers inside the door's cut, 15 s on a hub, in words, with nothing
   * sent or started, rather than waiting the take out.
   */
  describe("a process that never goes, under a person's request (AFK-4709)", () => {
    const realWait = sessionLauncher.personWaitMs;
    beforeEach(() => {
      sessionLauncher.personWaitMs = 200;
    });
    afterEach(() => {
      sessionLauncher.personWaitMs = realWait;
    });

    it("bounds the wait well inside the door's cut", () => {
      expect(PERSON_WAIT_MS).toBeLessThanOrEqual(10_000);
      expect(realWait).toBe(PERSON_WAIT_MS);
    });

    it("answers a message in words inside the cut, sending nothing", async () => {
      const { todo, row, cli, session } = await aLingeringDo();
      cli.closeIgnored = true;
      const began = Date.now();
      const res = await postMessage(
        new Request(`http://x/api/sessions/${row.id}/message`, { method: "POST", body: JSON.stringify({ text: "Are you there?" }) }),
        { params: Promise.resolve({ id: row.id }) },
      );
      expect(Date.now() - began).toBeLessThan(15_000);
      expect(res.status).toBe(410);
      expect(await res.json()).toEqual({ error: STILL_LEAVING });
      expect(spawned).toEqual([]);
      expect((await getTodo(todo.id))!).toMatchObject({ restAt: AT, restWhy: "the release proof" });
      expect(JSON.stringify(await payloads(row.id, "user_input"))).not.toContain("Are you there?");
      await session.endByHand();
    });

    it("answers a Start in words inside the cut, starting nothing", async () => {
      const { todo, row, cli, session } = await aLingeringDo();
      cli.closeIgnored = true;
      const began = Date.now();
      const res = await postStart(
        new Request(`http://x/api/todos/${todo.ref}/sessions`, { method: "POST", body: "{}" }),
        { params: Promise.resolve({ id: todo.ref }) },
      );
      expect(Date.now() - began).toBeLessThan(15_000);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: STILL_LEAVING });
      expect(spawned).toEqual([]);
      expect((await listSessionsFor("todo", todo.id)).map((s) => s.id)).toEqual([row.id]);
      expect((await getTodo(todo.id))!).toMatchObject({ restAt: AT, restWhy: "the release proof" });
      await session.endByHand();
    });

    it("still revives with a message and on Start where the process goes in time", async () => {
      const spoken = await aLingeringDo();
      const res = await postMessage(
        new Request(`http://x/api/sessions/${spoken.row.id}/message`, { method: "POST", body: JSON.stringify({ text: "How's it going?" }) }),
        { params: Promise.resolve({ id: spoken.row.id }) },
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, revived: false });
      expect(await until(() => spawned[0]?.prompts.includes("How's it going?") ?? false)).toBe(true);
      await liveSessions.get(spoken.row.id)!.endByHand();

      const started = await aLingeringDo();
      const res2 = await postStart(
        new Request(`http://x/api/todos/${started.todo.ref}/sessions`, { method: "POST", body: "{}" }),
        { params: Promise.resolve({ id: started.todo.ref }) },
      );
      expect(res2.status).toBe(201);
      expect(await res2.json()).toEqual({ id: started.row.id });
      expect(started.session.status).toBe("ended");
      await liveSessions.get(started.row.id)!.endByHand();
    });
  });

  it("puts the rest back where a message to an ended Do is refused for any other reason", async () => {
    const product = await createProduct(`A refused product ${Math.random().toString(36).slice(2)}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Watch the release proof", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    // No conversation recorded, so nothing can resume it.
    const row = await createSession("todo", todo.id, "Do", "do");
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    await setTodoRest(BY_PLATFORM, todo.id, { at: AT, why: "the release proof", for: "proving" });
    await expect(sessionRevives.resume(row.id, { text: "Are you there?" })).rejects.toThrow(/cannot be resumed/);
    expect((await getTodo(todo.id))!).toMatchObject({ restAt: AT, restWhy: "the release proof" });
  });

  it("takes the process at once where a restart adopts a runner whose input had ended", async () => {
    const { id } = await makeSession(new ScriptedCli());
    const next = new ScriptedCli();
    let q: Record<string, unknown> | null = null;
    const link = new Proxy({} as Record<string, unknown>, {
      get(_, key) {
        if (key === "inputEnded") return true;
        if (key === "bind") return () => {};
        if (key === "forward") {
          return (prompt: unknown) => {
            q = next.fn({ prompt, options: {} } as never) as unknown as Record<string, unknown>;
          };
        }
        const value = q?.[key as string];
        return typeof value === "function" ? value.bind(q) : value;
      },
    });
    const adopted = new LiveSession(id, async () => testSpec(), { query: next.fn });
    await adopted.adopt(link as never, false);
    expect(await until(() => adopted.status === "ended")).toBe(true);
    expect(next.closes).toBe(1);
    expect(await payloads(id, "process_taken")).toEqual([{ why: "lingered" }]);
  });
});

/*
 * AFK-2569: `tell` wakes a role that is away, and the wake answers before
 * its session is up. Where that start fails, what the caller did on `woke`
 * is put back: `untell` runs, and `settled` hears `start-failed` after the
 * `woke` it heard first, so each caller's sweep tries again.
 */
describe("a role woken through tell whose start fails (AFK-2569)", () => {
  let n = 0;
  let spawnFails: boolean;
  let spawned: ScriptedCli[];
  const realFactory = sessionManager.liveSession;
  beforeEach(() => {
    spawned = [];
    spawnFails = true;
    sessionManager.liveSession = (id) => {
      if (spawnFails) {
        return new LiveSession(id, async () => testSpec(), {
          query: () => {
            throw new Error("its runner did not say hello within 60s");
          },
        });
      }
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
  });
  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  async function aProduct(job: RoleJob) {
    const product = await createProduct(`A failed wake ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    return await setProductRole(product.id, job, true);
  }

  const words = (text: string) => async () => ({ message: platformText(text), event: { type: "failed_wake", payload: {} } });
  const far = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

  it("puts back what `say` claimed, and `settled` hears the start failed after it heard the wake", async () => {
    const product = await aProduct("ops_manager");
    const heard: string[] = [];
    let untold = 0;
    const r = await roleWakes.tell({ roleOf: { productId: product.id, job: "ops_manager" } }, words("Claimed for the wake."), {
      ifAway: "wake",
      wake: { label: "Claimed", attended: false },
      untell: async () => {
        untold++;
      },
      settled: async (s) => void heard.push("refused" in s ? `refused ${s.refused}` : Object.keys(s)[0]),
    });
    expect(r).toEqual({ woke: expect.any(String) });
    expect(await until(() => heard.length === 2)).toBe(true);
    expect(heard).toEqual(["woke", "refused start-failed"]);
    expect(untold).toBe(1);
  });

  /* AFK-4905: words told to a session still starting are put back too, should that start fail. */
  it("puts back what was told to a session still starting, and `settled` hears the start failed", async () => {
    const product = await aProduct("ops_manager");
    let fail!: () => void;
    const failing = new Promise<void>((res) => (fail = res));
    // Its spec waits until the case lets it fail, so the session is still starting when it is told.
    sessionManager.liveSession = (id) =>
      new LiveSession(id, async () => {
        await failing;
        throw new Error("its runner did not say hello within 60s");
      }, { query: new ScriptedCli().fn });
    const first = await roleWakes.tell({ roleOf: { productId: product.id, job: "ops_manager" } }, words("Woke it."), {
      ifAway: "wake",
      wake: { label: "Woke", attended: false },
    });
    expect(first).toEqual({ woke: expect.any(String) });
    const heard: string[] = [];
    let untold = 0;
    const second = await roleWakes.tell({ roleOf: { productId: product.id, job: "ops_manager" } }, words("Told it while it started."), {
      ifAway: "wake",
      wake: { label: "Told", attended: false },
      untell: async () => {
        untold++;
      },
      settled: async (s) => void heard.push("refused" in s ? `refused ${s.refused}` : Object.keys(s)[0]),
    });
    expect(second).toMatchObject({ told: { id: (first as { woke: string }).woke } });
    fail();
    expect(await until(() => heard.length === 2)).toBe(true);
    expect(heard).toEqual(["told", "refused start-failed"]);
    expect(untold).toBe(1);
  });

  /*
   * AFK-7392: a role session stuck starting, as the ops manager on afk was
   * from 23:02 on 15 Nov 2026 on a pod no node could take, is no longer the
   * live session of its role: the next words wake the role, that wake
   * replaces it with a fresh session, and what it was told is put back, so
   * its caller's next tick tells the fresh one.
   */
  it("replaces a role session stuck starting with a fresh one, and what was told to it reaches the fresh one", async () => {
    const product = await aProduct("ops_manager");
    // The first start never comes up; the next is a session that does.
    sessionManager.liveSession = (id) => {
      sessionManager.liveSession = (next) => {
        const cli = new ScriptedCli();
        spawned.push(cli);
        return new LiveSession(next, async () => testSpec(), { query: cli.fn });
      };
      return new LiveSession(id, () => new Promise<never>(() => {}), { query: new ScriptedCli().fn });
    };
    const first = await roleWakes.tell({ roleOf: { productId: product.id, job: "ops_manager" } }, words("Woke it."), {
      ifAway: "wake",
      wake: { label: "Woke", attended: false },
    });
    const stuck = liveSessions.get((first as { woke: string }).woke)!;
    expect(stuck.status).toBe("starting");
    const heard: string[] = [];
    let untold = 0;
    const tell = async (text: string) =>
      await roleWakes.tell({ roleOf: { productId: product.id, job: "ops_manager" } }, words(text), {
        ifAway: "wake",
        hearsForRole: true,
        wake: { label: "Promote", attended: false },
        untell: async () => void untold++,
        settled: async (s) => void heard.push("refused" in s ? `refused ${s.refused}` : Object.keys(s)[0]),
      });

    // Starting within a start's time, it is still the role's live session.
    stuck.statusSince = Date.now() - STUCK_START_MS + 60_000;
    expect(await tell("Promote devsquad-cell-fence@12dd0b4.")).toMatchObject({ told: { id: stuck.id } });
    expect(spawned).toHaveLength(0);

    // Past it, the next words wake the role, and the wake replaces it.
    stuck.statusSince = Date.now() - STUCK_START_MS;
    const again = await tell("Prepare devsquad-cell-fence@12dd0b4.");
    expect(again).toEqual({ woke: expect.any(String) });
    const fresh = (again as { woke: string }).woke;
    expect(fresh).not.toBe(stuck.id);
    expect(await until(() => stuck.status === "ended")).toBe(true);
    expect(await stuck.startOutcome).toEqual({ up: false, why: expect.stringMatching(/^it was still starting after 20 min/) });
    expect((await listSessionEvents(stuck.id)).filter((e) => e.type === "session_ended").map((e) => e.payload)).toEqual([{ by: "replaced" }]);
    // The promote told to the stuck session is put back, so its caller says it again.
    expect(await until(() => heard.length === 3)).toBe(true);
    expect(heard[0]).toBe("told");
    expect(heard.slice(1).sort()).toEqual(["refused start-failed", "woke"]);
    expect(untold).toBe(1);

    // And said again, it reaches the fresh session.
    expect(await until(() => spawned.length === 1)).toBe(true);
    spawned[0].push(initMessage("cli-fresh"));
    expect(await liveSessions.get(fresh)!.startOutcome).toEqual({ up: true });
    expect(await tell("Promote devsquad-cell-fence@12dd0b4.")).toMatchObject({ told: { id: fresh } });
    expect(await until(() => spawned[0].prompts.some((p) => p.includes("Promote devsquad-cell-fence@12dd0b4.")))).toBe(true);
  });

  it("has Run now replace a role session stuck starting, but no wake one owing a taken finding (AFK-7392)", async () => {
    const product = await aProduct("tech_lead");
    const owner = { altitude: "product" as const, id: product.id };
    const stuckLead = async () => {
      const row = await createSession("product", product.id, "Tech lead", "tech_lead");
      const session = new LiveSession(row.id, () => new Promise<never>(() => {}), { query: new ScriptedCli().fn });
      liveSessions.live.set(row.id, session);
      session.statusSince = Date.now() - STUCK_START_MS;
      return session;
    };
    spawnFails = false;
    const task = platformText("Use the afk:design skill.");

    const owing = await stuckLead();
    await appendSessionEvent(owing.id, "finding_taken", { todo: "AFK-1", questions: ["a finding"] });
    expect(await roleWakes.wakeRole(owner, "tech_lead", { label: "Thing", task, attended: false })).toMatchObject({ ok: false, reason: "already-live" });
    expect(owing.status).toBe("starting");
    await appendSessionEvent(owing.id, "finding_discharged", { tool: "mcp__harness__add_todo" });

    const result = await roleWakes.wakeRole(owner, "tech_lead", { label: "Thing", task, attended: true });
    expect(result).toEqual({ ok: true, sessionId: expect.any(String) });
    expect(await until(() => owing.status === "ended")).toBe(true);
    expect(spawned).toHaveLength(1);
  });

  /*
   * AFK-7977: a role session that rests `stalled`, as the Delivery lead on
   * afk did from 13:59 on 17 Nov 2026, holds nothing that ends it: the next
   * unattended wake replaces it with a fresh session, which hears the wake,
   * while Run now keeps it.
   */
  it("has an unattended wake replace a role session resting stalled, and Run now keep it", async () => {
    const product = await aProduct("tech_lead");
    const owner = { altitude: "product" as const, id: product.id };
    spawnFails = false;
    const first = await roleWakes.wakeRole(owner, "tech_lead", { label: "Route", task: platformText("Read the route."), attended: false });
    const stalled = liveSessions.get((first as { sessionId: string }).sessionId)!;
    spawned[0].push(initMessage("cli-1"));
    expect(await until(() => stalled.status === "running")).toBe(true);
    vi.mocked(classifyRest).mockResolvedValueOnce({ state: "stalled", line: "Blocked on AFK-1; no wake-up task" });
    spawned[0].push({ type: "assistant", session_id: "cli-1", message: { role: "assistant", content: [{ type: "text", text: "Blocked on AFK-1." }] } } as unknown as SDKMessage);
    spawned[0].push(resultMessage());
    expect(await until(() => stalled.status === "idle" && stalled.restVerdict?.state === "stalled")).toBe(true);

    const task = platformText("Read the route again.");
    expect(await roleWakes.wakeRole(owner, "tech_lead", { label: "Route", task, attended: true })).toMatchObject({ ok: false, reason: "already-live" });
    expect(spawned).toHaveLength(1);
    const again = await roleWakes.wakeRole(owner, "tech_lead", { label: "Route", task, attended: false });
    expect(again).toEqual({ ok: true, sessionId: expect.any(String) });
    expect(await until(() => stalled.status === "ended")).toBe(true);
    expect((await listSessionEvents(stalled.id)).filter((e) => e.type === "session_ended").map((e) => e.payload)).toEqual([{ by: "replaced" }]);
    expect(await until(() => spawned.length === 2 && spawned[1].prompts.some((p) => p.includes("Read the route again.")))).toBe(true);
  });

  /* AFK-4616: one already up when told never fails its start, so nothing is put back when it later ends. */
  it("puts nothing back for words told to a session already up, when it later ends", async () => {
    const product = await aProduct("ops_manager");
    spawnFails = false;
    const first = await roleWakes.tell({ roleOf: { productId: product.id, job: "ops_manager" } }, words("Woke it."), {
      ifAway: "wake",
      wake: { label: "Woke", attended: false },
    });
    const session = liveSessions.get((first as { woke: string }).woke)!;
    expect(await until(() => spawned.length === 1)).toBe(true);
    spawned[0].push(initMessage("cli-up"));
    expect(await session.startOutcome).toMatchObject({ up: true });
    const heard: string[] = [];
    let untold = 0;
    const second = await roleWakes.tell({ roleOf: { productId: product.id, job: "ops_manager" } }, words("Told it once it was up."), {
      ifAway: "wake",
      wake: { label: "Told", attended: false },
      untell: async () => {
        untold++;
      },
      settled: async (s) => void heard.push("refused" in s ? `refused ${s.refused}` : Object.keys(s)[0]),
    });
    expect(second).toMatchObject({ told: { id: session.id } });
    await session.endByHand();
    expect(await until(() => session.status === "ended")).toBe(true);
    await new Promise((res) => setTimeout(res, 20));
    expect(heard).toEqual(["told"]);
    expect(untold).toBe(0);
  });

  /* AFK-4616: as for a wake, a start that fails on an OpenBao outage puts back nothing told while it started. */
  it("puts nothing back for words told to a session still starting whose start fails on an OpenBao outage", async () => {
    const product = await aProduct("ops_manager");
    let fail!: () => void;
    const failing = new Promise<void>((res) => (fail = res));
    sessionManager.liveSession = (id) =>
      new LiveSession(id, async () => {
        await failing;
        throw new Error("OpenBao at http://127.0.0.1:8200 is sealed. Its unsealer unseals it within ten seconds.");
      }, { query: new ScriptedCli().fn });
    const first = await roleWakes.tell({ roleOf: { productId: product.id, job: "ops_manager" } }, words("Woke it."), {
      ifAway: "wake",
      wake: { label: "Woke", attended: false },
    });
    const session = liveSessions.get((first as { woke: string }).woke)!;
    const heard: string[] = [];
    let untold = 0;
    const second = await roleWakes.tell({ roleOf: { productId: product.id, job: "ops_manager" } }, words("Told it while it started."), {
      ifAway: "wake",
      wake: { label: "Told", attended: false },
      untell: async () => {
        untold++;
      },
      settled: async (s) => void heard.push("refused" in s ? `refused ${s.refused}` : Object.keys(s)[0]),
    });
    expect(second).toMatchObject({ told: { id: session.id } });
    fail();
    expect(await session.startOutcome).toMatchObject({ up: false });
    await new Promise((res) => setTimeout(res, 20));
    expect(heard).toEqual(["told"]);
    expect(untold).toBe(0);
    // The wake and the tell wait for OpenBao, which never comes back here.
    resetOpenBaoWatchForTests();
    roleWakes.forgetOpenBaoWaitsForTests();
  });

  /* AFK-4616: the guardrail hold's ask, told to a Security lead still starting, is unstamped when that start fails, and the sweep asks again. */
  it("asks again on the sweep a guardrail hold told to a starting Security lead whose start fails", async () => {
    const product = await aProduct("security_lead");
    await setSetting(holdKey(product.id), "on");
    const standard = await createDoc({ productId: product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## The fence\n\n- A read route at read.\n");
    await setDocAccepted(standard.id, true);
    const todo = await createTodo(product.id, "Refuse NotebookEdit in a shared checkout", { creator: "human" });
    let fail!: () => void;
    const failing = new Promise<void>((res) => (fail = res));
    const factory = sessionManager.liveSession;
    sessionManager.liveSession = (id) =>
      new LiveSession(id, async () => {
        await failing;
        throw new Error("its runner did not say hello within 20 min");
      }, { query: new ScriptedCli().fn });
    const first = await roleWakes.tell({ roleOf: { productId: product.id, job: "security_lead" } }, words("Woke it."), {
      ifAway: "wake",
      wake: { label: "Woke", attended: false },
    });
    const starting = (first as { woke: string }).woke;
    const verdict = await guardrailVerdict({
      product,
      repoName: "afk",
      ref: todo.ref,
      todoId: todo.id,
      sessionId: "writer",
      branch: "work",
      landingId: `landing-${n}`,
      what: "Refuse NotebookEdit in a shared checkout",
      paths: ["src/lib/guardrails/approval.ts"],
      manifest: async () => "paths:\n  - src/lib/guardrails/**\n",
      diffOf: async () => "diff --git a/src/lib/guardrails/approval.ts b/src/lib/guardrails/approval.ts\n@@ -10,3 +10,4 @@ x\n+const EDIT_TOOLS = 1;",
    });
    const holdId = (verdict as { hold: { id: string } }).hold.id;
    expect((await getGuardrailHold(holdId))!.judgeAskedAt).not.toBeNull();
    expect((await listSessionEvents(starting)).some((e) => e.type === "guardrail_task")).toBe(true);

    fail();
    expect(await until(async () => (await getGuardrailHold(holdId))!.judgeAskedAt === null)).toBe(true);
    sessionManager.liveSession = factory;
    spawnFails = false;
    roleStartBackoffsRunForTests();
    await guardrailSweep();
    expect((await getGuardrailHold(holdId))!.judgeAskedAt).not.toBeNull();
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes(`hold ${holdId}`))))).toBe(true);
    await deleteSetting(holdKey(product.id));
  });

  it("puts nothing back where the woken session comes up", async () => {
    const product = await aProduct("ops_manager");
    spawnFails = false;
    const heard: string[] = [];
    let untold = 0;
    const r = await roleWakes.tell({ roleOf: { productId: product.id, job: "ops_manager" } }, words("Heard once."), {
      ifAway: "wake",
      wake: { label: "Heard", attended: false },
      untell: async () => {
        untold++;
      },
      settled: async (s) => void heard.push(Object.keys(s)[0]),
    });
    const session = liveSessions.get((r as { woke: string }).woke)!;
    expect(await until(() => spawned.length === 1)).toBe(true);
    spawned[0].push(initMessage("cli-up"));
    expect(await session.startOutcome).toMatchObject({ up: true });
    await new Promise((res) => setTimeout(res, 20));
    expect(heard).toEqual(["woke"]);
    expect(untold).toBe(0);
  });

  /* AFK-1945: a cold wake records what it was told, as a told session does, so its turn's spend names what it served. */
  it("writes its words' event before the wake's first prompt, and marks that prompt the platform's", async () => {
    const product = await aProduct("ops_manager");
    spawnFails = false;
    const r = await roleWakes.tell(
      { roleOf: { productId: product.id, job: "ops_manager" } },
      async () => ({ message: platformText("Check these."), event: { type: "readiness_asked", payload: { todos: ["X-1"] } } }),
      { ifAway: "wake", wake: { label: "Readiness", attended: false } },
    );
    const id = (r as { woke: string }).woke;
    expect(await until(() => spawned.length === 1)).toBe(true);
    spawned[0].push(initMessage("cli-up"));
    expect(await liveSessions.get(id)!.startOutcome).toMatchObject({ up: true });
    const events = (await listSessionEvents(id)).filter((e) => e.type === "readiness_asked" || e.type === "user_input");
    expect(events.map((e) => e.type)).toEqual(["readiness_asked", "user_input"]);
    expect(events[1].payload).toMatchObject({ wake: true });
  });

  it("owes the role its saved words again, and the sweep tells them once a start comes up", async () => {
    const product = await aProduct("ops_manager");
    const text = `Words for a wake that never comes up ${n}.`;
    const r = await tellRole(
      { productId: product.id, job: "ops_manager" },
      `failed-wake-${n}`,
      { message: platformText(text), event: { type: "ask_sent_back", payload: {} } },
      { wakeLabel: "Owed words" },
    );
    expect(r).toEqual({ woke: expect.any(String) });
    expect(await until(async () => (await roleWordsDue(far(), far())).some((w) => w.productId === product.id && w.toldAt === null))).toBe(true);

    spawnFails = false;
    roleStartBackoffsRunForTests();
    expect(await sweepRoleWords(Date.now() + ROLE_WORDS_SETTLE_MS + 1)).toBeGreaterThanOrEqual(1);
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes(text))))).toBe(true);
    expect((await roleWordsDue(far(), far())).some((w) => w.productId === product.id)).toBe(false);
  });

  it("leaves newer words saved under the same key standing", async () => {
    const product = await aProduct("ops_manager");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // The wake's start is held, and fails, only once newer words are saved under its key.
    const real = sessionManager.liveSession;
    sessionManager.liveSession = (id, spec) => {
      const s = real(id, spec);
      const start = s.start.bind(s);
      s.start = async (...args: Parameters<typeof s.start>) => {
        await gate;
        return await start(...args);
      };
      return s;
    };
    const key = `failed-wake-key-${n}`;
    const say = (text: string) => ({ message: platformText(text), event: { type: "ask_sent_back" as const, payload: {} } });
    await tellRole({ productId: product.id, job: "ops_manager" }, key, say("The older words."), { wakeLabel: "Owed words" });
    await saveRoleWords({ productId: product.id, job: "ops_manager", key, message: platformText("The newer words."), event: { type: "ask_sent_back", payload: {} }, wakeLabel: "Owed words" });
    release();
    expect(await until(async () => (await roleWordsDue(far(), far())).some((w) => w.productId === product.id))).toBe(true);
    await new Promise((res) => setTimeout(res, 50));
    const owed = (await roleWordsDue(far(), far())).filter((w) => w.productId === product.id);
    expect(owed.map((w) => String(w.message))).toEqual(["The newer words."]);
  });

  it("tells the board-size reading's owner again on the next reading", async () => {
    const product = await aProduct("tech_lead");
    const flags: BoardFlag[] = [];
    const key = (f: Pick<BoardFlag, "count" | "real">) => `${f.count} ${f.real}`;
    const world: BoardSizeWorld = {
      counts: async () => ({ openTodos: 10 }),
      openBoardFlags: async () => flags.filter((f) => f.clearedAt === null),
      noteBoardFlag: async (f, at) => {
        if (!flags.some((g) => key(g) === key(f))) flags.push({ ...f, since: at, seenAt: at, clearedAt: null, wokenRole: null, wokenAt: null });
      },
      clearBoardFlags: async () => {},
      ...boardClaims(flags),
      afkProduct: async () => product,
      tell: findingTell(roleWakes, "board"),
    };
    const real = { openTodos: 5 };
    expect(await checkBoardSize(world, new Date(), real)).toEqual({ outgrown: 1, told: 1 });
    expect(await until(() => flags[0].wokenAt === null)).toBe(true);
    spawnFails = false;
    roleStartBackoffsRunForTests();
    expect(await checkBoardSize(world, new Date(), real)).toEqual({ outgrown: 1, told: 1 });
  });

  it("asks the Security lead about the egress suggestions again", async () => {
    const product = await aProduct("security_lead");
    const host = `failed-wake-${n}.example.com`;
    await noteEgressSuggestion({ productId: product.id, host, fetches: 5, days: 3, lastAt: new Date().toISOString() });
    // `askToJudge` imports the manager at its call, which after an earlier test's `vi.resetModules` is another instance.
    const { sessionManager: door } = await import("./session-manager");
    const was = door.liveSession;
    door.liveSession = sessionManager.liveSession;
    try {
      expect(await askToJudge(product.id)).toBe(true);
      expect((await getEgressSuggestion(product.id, host))!.askedAt).not.toBeNull();
      expect(await until(async () => (await getEgressSuggestion(product.id, host))!.askedAt === null)).toBe(true);
      spawnFails = false;
      roleStartBackoffsRunForTests();
      expect(await askToJudge(product.id)).toBe(true);
    } finally {
      door.liveSession = was;
    }
  });
});

/*
 * AFK-5710: a role's words meet an OpenBao outage. Nothing is put back while
 * it is out, so no caller's sweep says them then; once it is back each wake
 * is woken again with its own words, and words told into a start that
 * failed are put back and told again, each once. Words that carry a stamp
 * are kept nowhere in the process: the lost-tells sweep puts the stamp back
 * once OpenBao is back, and the caller's next tick says them (AFK-6122).
 */
describe("a role's words across an OpenBao outage (AFK-5710)", () => {
  let n = 0;
  let out: boolean;
  let gate: Promise<void>;
  let spawned: ScriptedCli[];
  /** Each spawn's session id, beside `spawned`. */
  let spawnIds: string[];
  /** A start's failure other than an outage, while set. */
  let breaks: string | null;
  const realFactory = sessionManager.liveSession;
  const OUTAGE = "OpenBao at http://127.0.0.1:8200 is sealed. Its unsealer unseals it within ten seconds.";
  beforeEach(() => {
    resetOpenBaoWatchForTests();
    roleWakes.forgetOpenBaoWaitsForTests();
    spawned = [];
    spawnIds = [];
    out = true;
    breaks = null;
    gate = Promise.resolve();
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      spawnIds.push(id);
      return new LiveSession(
        id,
        async () => {
          if (breaks) throw new Error(breaks);
          if (!out) return testSpec();
          await gate;
          throw new Error(OUTAGE);
        },
        { query: cli.fn },
      );
    };
  });
  afterEach(() => {
    sessionManager.liveSession = realFactory;
    resetOpenBaoWatchForTests();
    roleWakes.forgetOpenBaoWaitsForTests();
  });

  async function aProduct(job: RoleJob) {
    const product = await createProduct(`An outage ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    return await setProductRole(product.id, job, true);
  }
  const words = (text: string) => ({ message: platformText(text), event: { type: "outage_words", payload: {} } });
  /** The spawns of this test's own product, never a session another test left starting. */
  async function ownSpawns(productId: string): Promise<ScriptedCli[]> {
    const own: ScriptedCli[] = [];
    for (const [i, id] of spawnIds.entries()) if ((await getSession(id))?.attachId === productId) own.push(spawned[i]);
    return own;
  }
  /** How many prompts across every spawn carry `text`. */
  const heardTimes = (text: string) => spawned.flatMap((c) => c.prompts).filter((p) => p.includes(text)).length;
  async function openBaoBack(): Promise<void> {
    out = false;
    setOpenBaoFetchForTests(async () => new Response(JSON.stringify({ initialized: true, sealed: false })));
    try {
      await readOpenBao(new Date(), { addr: "http://bao.test", scope: "board", key: "/nowhere" });
    } finally {
      setOpenBaoFetchForTests(null);
    }
  }
  /** The lost-tells sweep a tick past its grace, as the platform runs it. */
  const sweepAfterOutage = () => sweepLostTells(new Date(Date.now() + LOST_TELLS.graceMs + 60_000));
  /** Bring the newest spawn up, as its CLI's init does. */
  async function upNewest(): Promise<void> {
    expect(await until(() => spawned.length > 0 && spawned.at(-1)!.prompts.length > 0)).toBe(true);
    spawned.at(-1)!.push(initMessage(`cli-${n}`));
  }

  /** A caller that stamps on `told` or `woke` and clears only on start-failed, as `raiseOnce` and the starter wave do. */
  function stamper(productId: string, text: string) {
    const state = { stamped: false, settled: [] as string[] };
    const tell = () =>
      roleWakes.tell({ roleOf: { productId, job: "ops_manager" } }, async () => (state.stamped ? null : words(text)), {
        ifAway: "wake",
        wake: { label: "Stamped", attended: false },
        settled: async (s) => {
          if ("dropped" in s) return;
          state.settled.push("refused" in s ? `refused ${s.refused}` : Object.keys(s)[0]);
          if ("told" in s || "woke" in s) state.stamped = true;
          else if ("refused" in s && s.refused === "start-failed") state.stamped = false;
        },
      });
    return { state, tell };
  }
  /** A caller that claims in `say` and puts its claim back on `untell`, as `tellOnce`'s claimers do. */
  function claimer(productId: string, text: string) {
    const state = { claimed: false };
    const tell = () =>
      roleWakes.tell(
        { roleOf: { productId, job: "ops_manager" } },
        async () => {
          if (state.claimed) return null;
          state.claimed = true;
          return words(text);
        },
        { ifAway: "wake", wake: { label: "Claimed", attended: false }, untell: async () => void (state.claimed = false) },
      );
    return { state, tell };
  }

  it("tells words told into a start that failed on an outage again once OpenBao is back, once, and not while it is out", async () => {
    const product = await aProduct("ops_manager");
    let fail!: () => void;
    gate = new Promise<void>((res) => (fail = res));
    const woke = await roleWakes.tell({ roleOf: { productId: product.id, job: "ops_manager" } }, async () => words(`The wake ${n}.`), {
      ifAway: "wake",
      wake: { label: "Woke", attended: false },
    });
    const starting = liveSessions.get((woke as { woke: string }).woke)!;
    const stamped = stamper(product.id, `Stamped words ${n}.`);
    const claimed = claimer(product.id, `Claimed words ${n}.`);
    expect(await stamped.tell()).toMatchObject({ told: { id: starting.id } });
    expect(await claimed.tell()).toMatchObject({ told: { id: starting.id } });
    fail();
    expect(await starting.startOutcome).toMatchObject({ up: false });
    await new Promise((res) => setTimeout(res, 20));
    // Nothing is put back while OpenBao is out, so each caller's own tick says nothing.
    expect(stamped.state).toEqual({ stamped: true, settled: ["told"] });
    expect(claimed.state.claimed).toBe(true);
    expect(await stamped.tell()).toEqual({ dropped: "nothing to say" });
    expect(await claimed.tell()).toEqual({ dropped: "nothing to say" });
    expect(await ownSpawns(product.id)).toHaveLength(1);

    await openBaoBack();
    await upNewest();
    for (const text of [`The wake ${n}.`, `Stamped words ${n}.`, `Claimed words ${n}.`]) {
      expect(await until(() => heardTimes(text) === 1)).toBe(true);
    }
    expect(await ownSpawns(product.id)).toHaveLength(2);
    expect(await until(() => stamped.state.settled.length === 3)).toBe(true);
    expect(stamped.state).toEqual({ stamped: true, settled: ["told", "refused start-failed", "told"] });
    await new Promise((res) => setTimeout(res, 50));
    for (const text of [`The wake ${n}.`, `Stamped words ${n}.`, `Claimed words ${n}.`]) expect(heardTimes(text)).toBe(1);
  });

  it("wakes each of two wakes of one role that failed in one outage again with its own words", async () => {
    const product = await aProduct("ops_manager");
    const owner = { altitude: "product" as const, id: product.id };
    for (const text of [`First words ${n}.`, `Second words ${n}.`]) {
      const r = await roleWakes.wakeRole(owner, "ops_manager", { label: "Alert", task: platformText(text), attended: false });
      expect(r.ok).toBe(true);
      expect(await liveSessions.get((r as { sessionId: string }).sessionId)!.startOutcome).toMatchObject({ up: false });
    }
    expect(await ownSpawns(product.id)).toHaveLength(2);

    await openBaoBack();
    await upNewest();
    expect(await until(() => heardTimes(`First words ${n}.`) === 1 && heardTimes(`Second words ${n}.`) === 1)).toBe(true);
    // The second goes to the session the first woke, not to a third.
    expect(await ownSpawns(product.id)).toHaveLength(3);
    expect((await ownSpawns(product.id))[2].prompts.join("\n")).toContain(`Second words ${n}.`);
  });

  it("says a wake's own words once after an outage, never also through its caller's sweep", async () => {
    const product = await aProduct("ops_manager");
    const stamped = stamper(product.id, `Woken words ${n}.`);
    const woke = await stamped.tell();
    expect(woke).toEqual({ woke: expect.any(String) });
    expect(await liveSessions.get((woke as { woke: string }).woke)!.startOutcome).toMatchObject({ up: false });
    await new Promise((res) => setTimeout(res, 20));
    // Its stamp holds through the outage: the caller's own tick says nothing.
    expect(stamped.state).toEqual({ stamped: true, settled: ["woke"] });
    expect(await stamped.tell()).toEqual({ dropped: "nothing to say" });

    await openBaoBack();
    await upNewest();
    expect(await until(() => heardTimes(`Woken words ${n}.`) === 1)).toBe(true);
    expect(await stamped.tell()).toEqual({ dropped: "nothing to say" });
    await new Promise((res) => setTimeout(res, 50));
    expect(heardTimes(`Woken words ${n}.`)).toBe(1);
    expect(stamped.state.settled).toEqual(["woke"]);
  });

  it("asks a guardrail hold told into a Security lead's start that failed on an outage again once OpenBao is back, and not while it is out", async () => {
    const product = await aProduct("security_lead");
    await setSetting(holdKey(product.id), "on");
    const standard = await createDoc({ productId: product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## The fence\n\n- A read route at read.\n");
    await setDocAccepted(standard.id, true);
    const todo = await createTodo(product.id, "Refuse NotebookEdit in a shared checkout", { creator: "human" });
    let fail!: () => void;
    gate = new Promise<void>((res) => (fail = res));
    const first = await roleWakes.tell({ roleOf: { productId: product.id, job: "security_lead" } }, async () => words(`Woke the lead ${n}.`), {
      ifAway: "wake",
      wake: { label: "Woke", attended: false },
    });
    const starting = liveSessions.get((first as { woke: string }).woke)!;
    const verdict = await guardrailVerdict({
      product,
      repoName: "afk",
      ref: todo.ref,
      todoId: todo.id,
      sessionId: "writer",
      branch: "work",
      landingId: `outage-landing-${n}`,
      what: "Refuse NotebookEdit in a shared checkout",
      paths: ["src/lib/guardrails/approval.ts"],
      manifest: async () => "paths:\n  - src/lib/guardrails/**\n",
      diffOf: async () => "diff --git a/src/lib/guardrails/approval.ts b/src/lib/guardrails/approval.ts\n@@ -10,3 +10,4 @@ x\n+const EDIT_TOOLS = 1;",
    });
    const holdId = (verdict as { hold: { id: string } }).hold.id;
    expect((await listSessionEvents(starting.id)).some((e) => e.type === "guardrail_task")).toBe(true);
    fail();
    expect(await starting.startOutcome).toMatchObject({ up: false });
    await new Promise((res) => setTimeout(res, 20));
    expect((await getGuardrailHold(holdId))!.judgeAskedAt).not.toBeNull();
    await guardrailSweep();
    expect(await ownSpawns(product.id)).toHaveLength(1);

    await openBaoBack();
    await upNewest();
    // The ask carries its stamp, so the lost-tells sweep puts it back and the hold's sweep asks again (AFK-6122).
    await new Promise((res) => setTimeout(res, 20));
    expect(heardTimes(`hold ${holdId}`)).toBe(0);
    expect(await sweepAfterOutage()).toBeGreaterThanOrEqual(1);
    await guardrailSweep();
    expect(await until(() => heardTimes(`hold ${holdId}`) === 1)).toBe(true);
    expect((await getGuardrailHold(holdId))!.judgeAskedAt).not.toBeNull();
    await guardrailSweep();
    await new Promise((res) => setTimeout(res, 50));
    expect(heardTimes(`hold ${holdId}`)).toBe(1);
    await deleteSetting(holdKey(product.id));
  });
  /*
   * AFK-6122: words whose event carries a stamp, as every told-once teller's
   * does (`withStamp`). A setting stamp stands in for any: the teller sets
   * it on told or woken and deletes it on a failed start, as `raiseOnce` does.
   */
  describe("stamped words across an outage (AFK-6122)", () => {
    function stampedTeller(productId: string, text: string) {
      const key = `outage.stamp.${n}.${text}`;
      const heard: string[] = [];
      const tell = () =>
        roleWakes.tell(
          { roleOf: { productId, job: "ops_manager" } },
          async () => ((await getSetting(key)) ? null : { message: platformText(text), event: withStamp("record_drift", {}, { kind: "setting", key, value: "v1" }) }),
          {
            ifAway: "wake",
            wake: { label: "Stamped", attended: false },
            untell: async () => void heard.push("untell"),
            settled: async (r) => {
              if ("dropped" in r) return;
              heard.push("refused" in r ? `refused ${r.refused}` : Object.keys(r)[0]);
              if ("told" in r || "woke" in r) await setSetting(key, "v1");
              else if ("refused" in r && r.refused === "start-failed") await deleteSetting(key);
            },
          },
        );
      return { key, heard, tell, stamped: async () => (await getSetting(key)) === "v1" };
    }
    /** The first start fails on the outage. */
    async function wokeIntoOutage(t: ReturnType<typeof stampedTeller>) {
      const woke = await t.tell();
      expect(woke).toEqual({ woke: expect.any(String) });
      expect(await liveSessions.get((woke as { woke: string }).woke)!.startOutcome).toMatchObject({ up: false });
      await new Promise((res) => setTimeout(res, 20));
      expect(await t.stamped()).toBe(true);
    }

    it("puts the stamp back once OpenBao is back, and a tick refused paused says nothing until the pause lifts, then once", async () => {
      const product = await aProduct("ops_manager");
      const t = stampedTeller(product.id, `Paused words ${n}.`);
      await wokeIntoOutage(t);
      expect(await sweepAfterOutage()).toBe(0);
      expect(await t.tell()).toEqual({ dropped: "nothing to say" });

      await openBaoBack();
      await new Promise((res) => setTimeout(res, 50));
      expect(await ownSpawns(product.id)).toHaveLength(1);
      expect(await sweepAfterOutage()).toBe(1);
      expect(await t.stamped()).toBe(false);
      await setSetting(REVIVE_HOLD_KEY, JSON.stringify({ since: new Date().toISOString(), why: "a test restore", pending: true, uncarried: [] }));
      try {
        expect(await t.tell()).toEqual({ refused: "paused" });
      } finally {
        await deleteSetting(REVIVE_HOLD_KEY);
      }
      expect(await t.stamped()).toBe(false);
      expect(await t.tell()).toEqual({ woke: expect.any(String) });
      await upNewest();
      expect(await until(() => heardTimes(`Paused words ${n}.`) === 1)).toBe(true);
      expect(await t.tell()).toEqual({ dropped: "nothing to say" });
      expect(await sweepAfterOutage()).toBe(0);
      await new Promise((res) => setTimeout(res, 50));
      expect(heardTimes(`Paused words ${n}.`)).toBe(1);
    });

    it("runs the caller's own put-back once where the re-tell's start fails on something else, and its next tick says the words once", async () => {
      const product = await aProduct("ops_manager");
      const t = stampedTeller(product.id, `Broken words ${n}.`);
      await wokeIntoOutage(t);
      expect(t.heard).toEqual(["woke"]);
      await openBaoBack();
      expect(await sweepAfterOutage()).toBe(1);

      breaks = "its runner never said hello";
      const woke = await t.tell();
      expect(await liveSessions.get((woke as { woke: string }).woke)!.startOutcome).toMatchObject({ up: false });
      expect(await until(async () => !(await t.stamped()))).toBe(true);
      expect(t.heard).toEqual(["woke", "woke", "untell", "refused start-failed"]);
      breaks = null;
      roleStartBackoffsRunForTests();
      expect(await t.tell()).toEqual({ woke: expect.any(String) });
      await upNewest();
      expect(await until(() => heardTimes(`Broken words ${n}.`) === 1)).toBe(true);
      expect(await sweepAfterOutage()).toBe(0);
      expect(t.heard.filter((h) => h === "refused start-failed")).toHaveLength(1);
    });

    it("keeps a stamped wake and a stamped tell nowhere in the process, and each caller's tick says them once, one through a wake already under way", async () => {
      const product = await aProduct("ops_manager");
      let fail!: () => void;
      gate = new Promise<void>((res) => (fail = res));
      const a = stampedTeller(product.id, `Woken stamped ${n}.`);
      const b = stampedTeller(product.id, `Told stamped ${n}.`);
      const woke = await a.tell();
      const starting = liveSessions.get((woke as { woke: string }).woke)!;
      expect(await b.tell()).toMatchObject({ told: { id: starting.id } });
      fail();
      expect(await starting.startOutcome).toMatchObject({ up: false });
      await new Promise((res) => setTimeout(res, 20));
      expect([await a.stamped(), await b.stamped()]).toEqual([true, true]);

      await openBaoBack();
      await new Promise((res) => setTimeout(res, 50));
      // Nothing in the process says them once OpenBao is back.
      expect(await ownSpawns(product.id)).toHaveLength(1);
      expect(heardTimes(`Woken stamped ${n}.`) + heardTimes(`Told stamped ${n}.`)).toBe(0);
      expect(await sweepAfterOutage()).toBe(2);

      // Both tick at once: one wakes the role, the other meets that wake under way and is told to its session.
      const [ra, rb] = await Promise.all([a.tell(), b.tell()]);
      expect([ra, rb].filter((r) => "woke" in r)).toHaveLength(1);
      await upNewest();
      for (const text of [`Woken stamped ${n}.`, `Told stamped ${n}.`]) expect(await until(() => heardTimes(text) === 1)).toBe(true);
      expect(await ownSpawns(product.id)).toHaveLength(2);
      await new Promise((res) => setTimeout(res, 50));
      for (const text of [`Woken stamped ${n}.`, `Told stamped ${n}.`]) expect(heardTimes(text)).toBe(1);
    });

    it("says a stamped wake and a stamped tell once after a restart in the outage, and never again once heard", async () => {
      const product = await aProduct("ops_manager");
      let fail!: () => void;
      gate = new Promise<void>((res) => (fail = res));
      const a = stampedTeller(product.id, `Restart woken ${n}.`);
      const b = stampedTeller(product.id, `Restart told ${n}.`);
      const starting = liveSessions.get(((await a.tell()) as { woke: string }).woke)!;
      expect(await b.tell()).toMatchObject({ told: { id: starting.id } });
      fail();
      expect(await starting.startOutcome).toMatchObject({ up: false });
      await new Promise((res) => setTimeout(res, 20));
      // The restart: whatever the process kept goes.
      roleWakes.forgetOpenBaoWaitsForTests();
      resetOpenBaoWatchForTests();

      expect(await sweepAfterOutage()).toBe(0);
      await openBaoBack();
      expect(await sweepAfterOutage()).toBe(2);
      expect(await a.tell()).toEqual({ woke: expect.any(String) });
      await upNewest();
      expect(await b.tell()).toMatchObject({ told: expect.anything() });
      for (const text of [`Restart woken ${n}.`, `Restart told ${n}.`]) expect(await until(() => heardTimes(text) === 1)).toBe(true);
      // Heard: neither the sweep nor either tick says them again.
      expect(await sweepAfterOutage()).toBe(0);
      expect(await a.tell()).toEqual({ dropped: "nothing to say" });
      expect(await b.tell()).toEqual({ dropped: "nothing to say" });
      await new Promise((res) => setTimeout(res, 50));
      for (const text of [`Restart woken ${n}.`, `Restart told ${n}.`]) expect(heardTimes(text)).toBe(1);
    });
  });
});

/*
 * On a hub, one slot per client (AFK-2754, until AFK-2758): a cell's gateway
 * sends every session of a client out on the account its slot was written
 * from, so a pick that moves takes every live session with it, and until it
 * moves each session's readings and ledger rows carry the slot's account.
 */
describe("a hub client's one Claude slot", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
  let spawned: ScriptedCli[];
  const realFactory = sessionManager.liveSession;
  const hub = process.env.AFK_HUB;
  beforeEach(() => {
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
  });
  afterEach(async () => {
    sessionManager.liveSession = realFactory;
    if (hub === undefined) delete process.env.AFK_HUB;
    else process.env.AFK_HUB = hub;
    await deleteSetting("gateway_credentials");
  });
  let n = 0;
  // Paid accounts, which serve anyone: the holder rule (AFK-1053) is the spawn's own, not what's under test here.
  async function anAccount(name: string) {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-slot-"));
    writeFileSync(path.join(dir, "key.json"), JSON.stringify({ apiKey: "sk-ant-api03-test" }), { mode: 0o600 });
    return await createAccount(`${name} ${++n} ${Math.random()}`, path.join(dir, "key.json"), { provider: "anthropic" });
  }
  const slotKey = (clientId: string) => `${clientId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "x"}-claude`;
  const writeSlot = async (clientId: string, accountId: string) =>
    await setSetting("gateway_credentials", JSON.stringify({ [slotKey(clientId)]: { client: clientId, remoteKey: "k", property: "value", account: accountId, provider: "anthropic" } }));

  async function aClientOnTwo() {
    const a = await anAccount("Slot");
    const b = await anAccount("Next");
    const client = await createClient(`Hub client ${++n} ${Math.random()}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: a.id }, { accountId: b.id }]);
    const product = await createProduct(`Hub product ${n} ${Math.random()}`, { clientId: client.id });
    const row = await createSession("product", product.id, "Explore");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await session.start({ text: "go" });
    cli.push({ ...initMessage("cli-1"), apiKeySource: "apiKeyHelper", permissionMode: "bypassPermissions" } as SDKMessage);
    expect(await until(() => session.status === "running")).toBe(true);
    await setSessionCliId(row.id, `cli-${row.id}`);
    return { a, b, client, product, row, cli, session };
  }

  it("takes an idle session off the old account once its client's pick moves, and revives it on the new one", async () => {
    const { a, b, client, row, cli, session } = await aClientOnTwo();
    const was = session.runningAccountId;
    expect([a.id, b.id]).toContain(was);
    const old = was === a.id ? a : b;
    const next = was === a.id ? b : a;
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    process.env.AFK_HUB = "1";
    await writeSlot(client.id, old.id);
    // While the slot's account has room, nothing moves.
    expect(await sessionAccounts.moveOffOldPicks(await readPools())).toEqual([]);
    expect(session.runningAccountId).toBe(old.id);
    // Its provider stops it: the client's one pick moves, and the session goes with it.
    await markProviderStop(old.id, "spend limit reached");
    try {
      expect(await sessionAccounts.moveOffOldPicks(await readPools())).toEqual([row.id]);
      expect(isLiveStatus(session.status)).toBe(false);
      expect(await until(() => (live.get(row.id)?.runningAccountId ?? null) === next.id)).toBe(true);
      expect(await sessionSpawnAccount(row.id)).toBe(next.id);
      expect(await until(() => spawned.at(-1)?.prompts.some((p) => p.includes(`moved from ${old.name} to ${next.name}`)) ?? false)).toBe(true);
    } finally {
      await clearProviderStop(old.id);
      live.get(row.id)?.end();
    }
  });

  it("leaves a busy session to finish its turn, and takes it at the first move that finds it idle", async () => {
    const { a, b, client, row, cli, session } = await aClientOnTwo();
    const old = session.runningAccountId === a.id ? a : b;
    process.env.AFK_HUB = "1";
    await writeSlot(client.id, old.id);
    await markProviderStop(old.id, "spend limit reached");
    try {
      expect(session.status).toBe("running");
      expect(await sessionAccounts.moveOffOldPicks(await readPools())).toEqual([]);
      expect(session.runningAccountId).toBe(old.id);
      cli.push(resultMessage());
      expect(await until(() => session.status === "idle")).toBe(true);
      // A turn that ends well lifts the stop (AFK-840), so the stop is met again before the next move.
      await markProviderStop(old.id, "spend limit reached");
      expect(await sessionAccounts.moveOffOldPicks(await readPools())).toEqual([row.id]);
    } finally {
      await clearProviderStop(old.id);
      live.get(row.id)?.end();
    }
  });

  it("stamps a session's readings and ledger rows with the slot's account, never its spawn's", async () => {
    const { a, b, client, row, cli, session } = await aClientOnTwo();
    const spawnedOn = session.runningAccountId!;
    const slot = spawnedOn === a.id ? b : a;
    process.env.AFK_HUB = "1";
    await writeSlot(client.id, slot.id);
    const resets = Math.floor(Date.now() / 1000) + 3 * 3600;
    cli.push({
      type: "rate_limit_event",
      session_id: `cli-${row.id}`,
      rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: resets }, seven_day: { utilization: 0.3, resetsAt: resets + 86_400 } } },
    } as unknown as SDKMessage);
    cli.push({ ...resultMessage(), total_cost_usd: 0.05 } as SDKMessage);
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(await until(async () => (await listSpend({ sessionId: row.id })).length === 1)).toBe(true);
    expect((await listSpend({ sessionId: row.id })).map((r) => r.accountId)).toEqual([slot.id]);
    expect(await until(async () => (await latestReading("seven_day", slot.id))?.utilization === 0.3)).toBe(true);
    expect(await latestReading("seven_day", spawnedOn)).toBeNull();
    session.end();
  });

  /** The store failing to read one session's scope, every other read as it is (AFK-13269). */
  async function scopeUnreadFor(sessionId: string) {
    const scopeOf = await import("./scope-of");
    const real = scopeOf.scopeOfSession;
    return vi.spyOn(scopeOf, "scopeOfSession").mockImplementation(async (id: string) => {
      if (id === sessionId) throw new Error("the store went away");
      return await real(id);
    });
  }

  it("leaves a session whose scope can't be read where it is, and still moves the rest (AFK-13269)", async () => {
    const unread = await aClientOnTwo();
    const moving = await aClientOnTwo();
    const oldOf = (c: Awaited<ReturnType<typeof aClientOnTwo>>) => (c.session.runningAccountId === c.a.id ? c.a : c.b);
    for (const c of [unread, moving]) {
      c.cli.push(resultMessage());
      expect(await until(() => c.session.status === "idle")).toBe(true);
    }
    process.env.AFK_HUB = "1";
    await setSetting(
      "gateway_credentials",
      JSON.stringify(Object.fromEntries([unread, moving].map((c) => [slotKey(c.client.id), { client: c.client.id, remoteKey: "k", property: "value", account: oldOf(c).id, provider: "anthropic" }]))),
    );
    const was = unread.session.runningAccountId;
    for (const c of [unread, moving]) await markProviderStop(oldOf(c).id, "spend limit reached");
    const failing = await scopeUnreadFor(unread.row.id);
    try {
      expect(await sessionAccounts.moveOffOldPicks(await readPools())).toEqual([moving.row.id]);
      // Nor does a revive's own move take it, as `wakeAfterLimit` asks.
      expect(await sessionAccounts.offOldAccount(unread.row.id)).toBe(false);
      expect(unread.session.runningAccountId).toBe(was);
      expect(isLiveStatus(unread.session.status)).toBe(true);
    } finally {
      failing.mockRestore();
      for (const c of [unread, moving]) {
        await clearProviderStop(oldOf(c).id);
        live.get(c.row.id)?.end();
      }
    }
  });

  it("stamps the spawn's account while a session's scope can't be read, and reads it again at the next reading (AFK-13269)", async () => {
    const { a, b, client, row, session } = await aClientOnTwo();
    const spawnedOn = session.runningAccountId!;
    const slot = spawnedOn === a.id ? b : a;
    process.env.AFK_HUB = "1";
    await writeSlot(client.id, slot.id);
    const failing = await scopeUnreadFor(row.id);
    try {
      expect(await session.accounts.accountId()).toBe(spawnedOn);
    } finally {
      failing.mockRestore();
    }
    expect(await session.accounts.accountId()).toBe(slot.id);
    session.end();
  });

  it("lifts once the client's cell routes by account (AFK-2758): nobody is moved, and readings carry the spawn's account", async () => {
    const { a, b, client, row, cli, session } = await aClientOnTwo();
    const spawnedOn = session.runningAccountId!;
    const slot = spawnedOn === a.id ? b : a;
    const cell = await addCell(`cell-${Math.random().toString(36).slice(2, 8)}`, "Cell");
    await updateClient(client.id, { cellId: cell.id });
    await reportCell(cell.id, {
      name: "Cell",
      provider: null,
      cluster: null,
      poolType: null,
      sessionBudget: 2,
      chartVersion: null,
      agentVersion: null,
      architectures: [],
      environments: null,
      gatewayConfig: { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: new Date().toISOString(), accountSlots: true },
    });
    process.env.AFK_HUB = "1";
    await writeSlot(client.id, slot.id);
    const resets = Math.floor(Date.now() / 1000) + 3 * 3600;
    cli.push({
      type: "rate_limit_event",
      session_id: `cli-${row.id}`,
      rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: resets }, seven_day: { utilization: 0.4, resetsAt: resets + 86_400 } } },
    } as unknown as SDKMessage);
    cli.push({ ...resultMessage(), total_cost_usd: 0.05 } as SDKMessage);
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(await until(async () => (await listSpend({ sessionId: row.id })).length === 1)).toBe(true);
    expect((await listSpend({ sessionId: row.id })).map((r) => r.accountId)).toEqual([spawnedOn]);
    expect(await until(async () => (await latestReading("seven_day", spawnedOn))?.utilization === 0.4)).toBe(true);
    // Under the per-client rule the client's pick would stick to the slot's account and take this session there.
    expect(await sessionAccounts.moveOffOldPicks(await readPools())).toEqual([]);
    expect(session.runningAccountId).toBe(spawnedOn);
    session.end();
  });
});

/**
 * AFK-3342. A board restored from another's store holds every revive until
 * its sessions' transcripts are carried: a revive before then meets "No
 * conversation found" and forgets the handle for good (AFK-2212).
 */
describe("a restored board's held revives", () => {
  let n = 0;
  let spawned: ScriptedCli[];
  const realFactory = sessionManager.liveSession;

  beforeEach(() => {
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), {
        query: (params) => {
          const q = cli.fn(params);
          cli.push(initMessage(`cli-${id}`));
          return q;
        },
      });
    };
  });

  afterEach(async () => {
    sessionManager.liveSession = realFactory;
    await deleteSetting(REVIVE_HOLD_KEY);
  });

  const hold = (h: Partial<ReviveHold> = {}) =>
    setSetting(REVIVE_HOLD_KEY, JSON.stringify({ since: new Date().toISOString(), why: "a test restore", pending: true, uncarried: [], ...h }));

  /** A Do resting on its todo, due now, with a resume handle. */
  async function aRestingDo() {
    const product = await createProduct(`A restored product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Carry on", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
    return { product, todo, row };
  }

  it("revives nothing on any route while the carry is owed, and keeps each wait and handle", async () => {
    const { todo, row } = await aRestingDo();
    await hold();
    // A rest's wake, a person's message, a Start and a lost runner's revive.
    await expect(sessionRevives.reviveRest(todo.id)).rejects.toBeInstanceOf(ReviveHeld);
    await expect(sessionRevives.resume(row.id, { text: "Where are we?", attachments: [] })).rejects.toThrow(/transcripts aren't carried yet/);
    await expect(sessionStarts.startTodoSession(todo.id)).rejects.toBeInstanceOf(ReviveHeld);
    expect(await sessionRevives.reviveLost(row.id, "mid_turn")).toBe(false);
    expect(spawned).toEqual([]);
    expect((await getSession(row.id))!.cliSessionId).toBe(`cli-${row.id}`);
    expect((await getTodo(todo.id))!.waitOn).toMatchObject({ kind: "session" });
  });

  it("lets them go once the carry comes whole", async () => {
    const { todo, row } = await aRestingDo();
    await hold();
    // A carry cut short changes nothing.
    await settleAfterCarry({ complete: false, kept: [row.id], uncarried: [] });
    await expect(sessionRevives.reviveRest(todo.id)).rejects.toBeInstanceOf(ReviveHeld);
    expect(await settleAfterCarry({ complete: true, kept: [row.id], uncarried: [] })).toBeNull();
    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(spawned).toHaveLength(1);
  });

  it("keeps a session the carry couldn't keep held, and names why", async () => {
    const carried = await aRestingDo();
    const lost = await aRestingDo();
    await hold();
    await settleAfterCarry({ complete: true, kept: [carried.row.id], uncarried: [{ session: lost.row.id, why: "its bytes do not match its hash" }] });
    expect(await sessionRevives.reviveRest(carried.todo.id)).toBeNull();
    await expect(sessionRevives.reviveRest(lost.todo.id)).rejects.toThrow(/its transcript wasn't carried to this board: its bytes do not match its hash/);
    expect(spawned).toHaveLength(1);
    expect((await getSession(lost.row.id))!.cliSessionId).toBe(`cli-${lost.row.id}`);
  });
});
