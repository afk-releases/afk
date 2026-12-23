/**
 * The rest verdict.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { LiveSession } from "@/lib/live-session";
import { ADOPTED_VIEWERS_BACK_MS, CLOSE_NUDGE_HOLD_MS, FINISH_HOLD_MS, WAITING_CEILING_MS } from "@/lib/rest-holds";
import { reachRun } from "@/lib/reach-run";
import { INBOX_STUCK_COOL_MS } from "@/lib/domain/activity";
import { explorationPlace, restReadFor, ROLE_WARM_MS, UNJUDGED_LINE, WORDLESS_LINE } from "@/lib/domain/sessions";
import { liveRoles, ROLE_WARM_CONTEXT } from "@/lib/role-sessions";
import { markSittingBriefed } from "@/lib/store/bound/decks";
import { explorationStandings, markSessionLimited, sessionWarmth } from "@/lib/store/bound/sessions";
import { BY_PLATFORM } from "@/lib/domain/todos";
import { arrive } from "@/lib/here-now";
import { lastRest } from "@/lib/store/bound/sessions";
import { addSlide, answerSlide, createDeck, createDeck as createDeckForTest, addSlide as addSlideForTest, finishAssembly as finishAssemblyForTest } from "@/lib/store/bound/decks";
import { createProduct, getTodo, setTodoWait } from "@/lib/store/bound/products";
import { createDoc } from "@/lib/store/bound/docs";
import { appendSessionEvent, createSession, getSession } from "@/lib/store/bound/sessions";
import { listSpend, spendTotal } from "@/lib/store/bound/spend";
import { setSettingQuietly } from "@/lib/store/bound/settings";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { notifySessionBlocked } from "@/lib/push";
import { isLiveStatus, needsYou, type RestState } from "@/lib/domain/sessions";
import { BY_HUMAN } from "@/lib/domain/todos";
import { classifyRest, classifyPeerTurn, guardAll, REST_MODEL, SETTLE_MS as REST_SETTLE_MS } from "./rest-verdict";
import { exploresOn, idlesOn } from "./session-turn-ends";
import type { SessionJob } from "@/lib/domain/jobs";
import { platformText } from "./platform-text";
import { notifySessionWaiting, notifyProviderStop } from "@/lib/push";
import {
  restCalls,
  waitingCalls,
  initMessage,
  resultMessage,
  ScriptedCli,
  testSpec,
  makeSession,
  drain,
  streamOn,
  until,
  eventTypes,
  payloads,
} from "./session-manager-testing";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));
const storeOut = vi.hoisted(() => ({ reads: false, findings: false }));
vi.mock("./store/bound/sessions", async (real) => {
  const db = await real<typeof import("./store/bound/sessions")>();
  return {
    ...db,
    getSession: async (...args: Parameters<typeof db.getSession>) => {
      if (storeOut.reads) throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
      return await db.getSession(...args);
    },
    holdsTakenFinding: async (...args: Parameters<typeof db.holdsTakenFinding>) => {
      if (storeOut.findings) throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
      return await db.holdsTakenFinding(...args);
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
 * Why a session stopped (AFK-267).
 *
 * `idle` says a turn ended and nothing more, and four unrelated situations
 * end one. The classifier is what tells them apart; what is asserted here is
 * everything around it — what it is shown, when it is asked, when it is *not*
 * asked, and what the platform records — because the judgement itself is
 * scored against the log by `scripts/replay-rest-verdict.ts` and cannot be
 * scored here.
 *
 * Nothing acts on a verdict yet but the waiting push's wording. That is the
 * shadow this todo ships in, and the last test in this block is the whole of
 * what a verdict currently changes.
 */
describe("the rest verdict", function restVerdict() {
  let n = 0;
  // The hold is ten minutes, so the tests that reach it run on a fake clock.
  // Left on, it strands every `until` in the tests after them.
  afterEach(() => vi.useRealTimers());

  beforeEach(() => {
    vi.mocked(classifyRest).mockClear();
    vi.mocked(classifyRest).mockResolvedValue(null);
    vi.mocked(notifySessionWaiting).mockClear();
  });

  /** A turn that says something — the classifier skips a silent one. */
  function said(text: string, tools: { name: string; input?: unknown }[] = []): SDKMessage {
    return {
      type: "assistant",
      session_id: "cli-1",
      message: {
        role: "assistant",
        content: [
          ...tools.map((t) => ({ type: "tool_use", id: t.name, name: t.name, input: t.input ?? {} })),
          { type: "text", text },
        ],
      },
    } as unknown as SDKMessage;
  }

  function tasksMessage(tasks: Record<string, unknown>[]): SDKMessage {
    return {
      type: "system",
      subtype: "background_tasks_changed",
      session_id: "cli-1",
      tasks,
    } as unknown as SDKMessage;
  }

  /** A session run up to a turn-end, with the classifier's input in hand. */
  async function restedOn(
    cli: ScriptedCli,
    session: LiveSession,
    text = "All landed. Shall I close it?",
    tools: { name: string; input?: unknown }[] = [],
  ) {
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(said(text, tools));
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(await until(() => restCalls().length === 1)).toBe(true);
    return restCalls()[0][0];
  }

  /**
   * What asking cost, on the spend ledger (AFK-319).
   *
   * The classifier itself is mocked here — this is the wiring and not the
   * arithmetic, which `store/spend.test.ts` pins against a real store. What
   * this asserts is the part only the caller can get wrong: that the session
   * is turned into a *product* at the moment of writing, and that the todo it
   * was resting on is charged nothing. `RESOLVED` derives a todo from any row
   * naming a todo-altitude session, so a row carrying `session_id` would pass
   * every other test in this file and quietly add the platform's overhead to
   * the todo pane's figure.
   */
  it("charges what asking cost to the product, and never to the todo", async () => {
    const product = await createProduct(`A resting product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "A thing", BY_HUMAN);
    const record = await createSession("todo", todo.id, "Do");
    const cli = new ScriptedCli();
    const session = new LiveSession(record.id, async () => testSpec(), { query: cli.fn });
    vi.mocked(classifyRest).mockImplementation(async (_turn, model, _rubric, onSpend) => {
      await onSpend?.({
        model: model ?? "haiku",
        cumUsd: 0.0041,
        modelUsage: { "claude-haiku-4-5": { outputTokens: 34, costUSD: 0.0041 } },
      });
      return { state: "needs_you", line: "asks whether to close it" };
    });
    await session.start({ text: "go" });
    await restedOn(cli, session);
    expect(await until(async () => (await listSpend({ source: "classifier" })).length === 1)).toBe(true);

    const [row] = await listSpend({ source: "classifier" });
    // The model comes from the classifier's own constant, not a second copy
    // of it here — the label is what the Other tab groups by.
    expect(row.label).toBe(`rest-verdict · ${REST_MODEL}`);
    expect(row.costUsd).toBeCloseTo(0.0041);
    expect(row.outputTokens).toBe(34);
    expect(row.productId).toBe(product.id);
    expect(row.sessionId).toBeNull();
    expect(row.todoId).toBeNull();
    // Which is the whole point: the product's week carries it, the todo does
    // not, and neither does the session's own figure.
    expect((await spendTotal({ productId: product.id })).costUsd).toBeCloseTo(0.0041);
    expect((await spendTotal({ todoId: todo.id })).costUsd).toBe(0);
    expect((await spendTotal({ sessionId: record.id })).costUsd).toBe(0);
  });

  it("shows the classifier the turn: what opened it, what it did, what it said", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await session.start({ text: "please carry on" });

    const turn = await restedOn(cli, session, "Done — shall I file it?", [
      { name: "Bash", input: { description: "run the suite" } },
      { name: "mcp__harness__add_todo", input: { title: "a loose end" } },
    ]);

    expect(turn.user).toBe("please carry on");
    expect(turn.text).toBe("Done — shall I file it?");
    expect(turn.tools).toEqual([
      { name: "Bash", description: "run the suite" },
      { name: "mcp__harness__add_todo", description: "a loose end" },
    ]);
    expect(turn.kind).toBe("explore/product");
  });

  /*
   * A turn that said nothing is a dead start or an interrupt. There is
   * nothing to read, so the classifier would be guessing off the tool list —
   * and `needs_you`, which is what silence reads as today, is the right
   * answer without paying for a spawn to reach it.
   */
  it("does not ask about a turn that said nothing", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await session.start({ text: "go" });

    cli.push(initMessage("cli-1"));
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(restCalls()).toHaveLength(0);
  });

  /*
   * A subagent's words are not the session's. An `Agent` call that signs off
   * inside its own context would otherwise be read as the session signing
   * off, which is the difference between `finished` and a turn still running.
   */
  it("ignores what a subagent said inside a tool call", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);

    cli.push(said("the session speaking"));
    cli.push({
      ...(said("a subagent signing off") as unknown as Record<string, unknown>),
      parent_tool_use_id: "toolu_1",
    } as unknown as SDKMessage);
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 1)).toBe(true);

    expect(restCalls()[0][0].text).toBe("the session speaking");
  });

  /*
   * `background_tasks_changed` is a level, not a pair of bookends: the SDK
   * says to replace the set rather than pair starts against completions, so a
   * message that never arrives cannot wedge a task here forever.
   */
  it("replaces the live task set rather than accumulating it", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);

    cli.push(tasksMessage([{ task_id: "a", task_type: "local_bash", description: "npm test" }]));
    cli.push(tasksMessage([{ task_id: "b", task_type: "local_agent", description: "review" }]));
    cli.push(said("waiting on the review"));
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 1)).toBe(true);

    expect(restCalls()[0][0].tasks).toEqual([
      { taskType: "local_agent", description: "review", ambient: undefined },
    ]);
  });

  /*
   * AFK-3842: a subagent's task names its parent, and the rule that reads a
   * watcher for a person needs to know it; a scripted CLI's turn declares its
   * own verdict on its `result`, which the classifier judges in the model's place.
   */
  it("keeps whose task it is, and hands on the verdict a scripted turn declared", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);

    cli.push(tasksMessage([
      { task_id: "a1", task_type: "local_agent", description: "Reword UI strings" },
      { task_id: "b1", task_type: "local_bash", description: "npx vitest run src/components/ApprovalsCards.test.tsx", parent_task_id: "a1" },
    ]));
    cli.push(said("Waiting on the tests."));
    cli.push({ ...resultMessage(), afk_rest: { state: "waiting", line: "tests" } } as unknown as SDKMessage);
    expect(await until(() => restCalls().length === 1)).toBe(true);

    expect(restCalls()[0][0].tasks).toEqual([
      { taskType: "local_agent", description: "Reword UI strings", ambient: undefined },
      { taskType: "local_bash", description: "npx vitest run src/components/ApprovalsCards.test.tsx", ambient: undefined, subagent: true },
    ]);
    expect(restCalls()[0][0].scripted).toEqual({ state: "waiting", line: "tests" });
  });

  /*
   * AFK-7135: `guardOwnWord` takes a session at its word only in a turn
   * nobody typed into, so the classifier is told whose turn ended.
   */
  it("tells the classifier whether a person was in the turn that ended", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(said("I don't need you: AFK-6597 is already in your Inbox."));
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 1)).toBe(true);
    expect(restCalls()[0][0].usersTurn).toBe(false);

    session.presence.acted();
    await session.sendPlatformMessage(platformText("go on"), { type: "test_nudge", payload: {} });
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(said("I don't need you: AFK-6597 is already in your Inbox."));
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 2)).toBe(true);
    expect(restCalls()[1][0].usersTurn).toBe(true);
  });

  /*
   * AFK-391: the demo sweep settles an assembly left quiet past a grace, so
   * the clock must start only when the session is idle with nothing of its
   * own still working, and stop the moment either changes.
   */
  it("is quiet from the moment it is idle with no real task live, and not before", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    expect(session.quietSince).toBeNull();

    cli.push(tasksMessage([{ task_id: "a", task_type: "local_bash", description: "rehearse" }]));
    cli.push(said("rehearsing"));
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(session.quietSince).toBeNull(); // waiting on itself

    const before = Date.now();
    cli.push(tasksMessage([]));
    expect(await until(() => session.quietSince !== null)).toBe(true);
    expect(session.quietSince!).toBeGreaterThanOrEqual(before);
  });

  /*
   * The level is per-process and nothing is emitted at startup — the SDK says
   * so plainly. Without this reset a revived session is told a watcher is
   * running that died with the CLI before it, and `waiting` is exactly the
   * verdict a phantom task lets through.
   */
  it("forgets the task set when a CLI process starts", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1", "/tmp/cc-socks/1.sock"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(tasksMessage([{ task_id: "a", task_type: "local_bash", description: "npm test" }]));
    cli.push(said("one"));
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 1)).toBe(true);
    expect(restCalls()[0][0].tasks).toHaveLength(1);

    cli.push(initMessage("cli-2", "/tmp/cc-socks/2.sock"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(said("two"));
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 2)).toBe(true);
    expect(restCalls()[1][0].tasks).toEqual([]);
  });

  /*
   * AFK-1176: the CLI sends `init` at the start of every turn, not only when
   * its process starts, and the task level is never re-announced to a turn
   * that did not change it. A peer's message waking the session must not
   * wipe the tasks its last turn left running.
   */
  it("keeps the task set across a new turn of the same CLI process", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1", "/tmp/cc-socks/1.sock"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(tasksMessage([{ task_id: "a", task_type: "local_bash", description: "poll the tier" }]));
    cli.push(said("one"));
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 1)).toBe(true);

    cli.push(initMessage("cli-1", "/tmp/cc-socks/1.sock"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(said("two"));
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 2)).toBe(true);
    expect(restCalls()[1][0].tasks).toEqual([
      { taskType: "local_bash", description: "poll the tier", ambient: undefined },
    ]);
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(session.quietSince).toBeNull(); // still waiting on itself
  });

  /*
   * AFK-9520: Claude Code's `init` in a cell pod names no socket, so the
   * runner stamps the process it spawned on each one. A peer's message
   * carrying a turn during a background run then keeps the run live, and the
   * Do rests on it rather than reading as stalled.
   */
  it("keeps the task set across a peer's turn where only the runner's stamp names the process", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1", undefined, "spawn-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(tasksMessage([{ task_id: "a", task_type: "local_bash", description: "ten loaded runs" }]));
    cli.push(said("running them in the background"));
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 1)).toBe(true);
    expect(await until(() => session.status === "idle")).toBe(true);

    // The peer's message wakes the same process.
    cli.push(initMessage("cli-1", undefined, "spawn-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(said("noted; still waiting on the runs"));
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 2)).toBe(true);
    expect(restCalls()[1][0].tasks).toEqual([
      { taskType: "local_bash", description: "ten loaded runs", ambient: undefined },
    ]);
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(session.liveTasks).toHaveLength(1);
    expect(session.quietSince).toBeNull(); // still waiting on itself
  });

  it("forgets the task set when the runner spawns a new CLI, by its stamp", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1", undefined, "spawn-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(tasksMessage([{ task_id: "a", task_type: "local_bash", description: "npm test" }]));
    cli.push(said("one"));
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 1)).toBe(true);

    cli.push(initMessage("cli-1", undefined, "spawn-2"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(said("two"));
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 2)).toBe(true);
    expect(restCalls()[1][0].tasks).toEqual([]);
    expect(session.liveTasks).toEqual([]);
  });

  /*
   * AFK-1176, after a restart: the runner's CLI keeps its background tasks
   * and announces them again only when they change, so the server that
   * adopts it starts from what the last one was told, and the next turn of
   * that same process keeps them.
   */
  it("counts the tasks an adopted CLI still has running", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1", "/tmp/cc-socks/1.sock"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(tasksMessage([{ task_id: "a", task_type: "local_bash", description: "poll the tier" }]));
    cli.push(said("polling"));
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 1)).toBe(true);
    await drain();

    // The restart: a server with none of the last one's memory adopts the runner.
    const next = new ScriptedCli();
    let q: Record<string, unknown> | null = null;
    const link = new Proxy({} as Record<string, unknown>, {
      get(_, key) {
        if (key === "bind" || key === "close") return () => {};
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
    expect(adopted.quietSince).toBeNull(); // waiting on itself, not quiet

    next.push(initMessage("cli-1", "/tmp/cc-socks/1.sock"));
    next.push(said("still polling"));
    next.push(resultMessage());
    expect(await until(() => restCalls().length === 2)).toBe(true);
    expect(restCalls()[1][0].tasks).toEqual([
      { taskType: "local_bash", description: "poll the tier", ambient: undefined },
    ]);
  });

  /*
   * Zero-second gaps are common in the log: a queued peer message, a
   * ScheduleWakeup, a background task landing. Eighty-one of 590 self-started
   * turns began within a second of going idle, and not one of them is a rest.
   */
  it("cancels the call when the session starts another turn inside the settle", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(said("one moment"));
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);

    // The CLI wakes itself before the settle is up.
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(restCalls()).toHaveLength(0);
  });

  /*
   * AFK-482: `finish_assembly` settles mid-turn, and a `/compact` queued
   * there would run before the sign-off is judged and drop its verdict. So
   * the rest records its verdict first and compacts after — once per deck.
   */
  it("compacts a deck finish_assembly settled only after the sign-off's verdict, and once", async () => {
    const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
      .__harnessLiveSessions;
    const product = await createProduct(`Finished assembly ${Math.random().toString(36).slice(2)}`);
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli, { attachId: product.id });
    live.set(id, session);
    const deck = await createDeckForTest(product.id, { sessionId: id });
    await addSlideForTest(deck.id, { kind: "note", title: "x", line: "y" });
    vi.mocked(classifyRest).mockResolvedValue({ state: "needs_you", line: "bring your phone" });
    await session.start({ text: "assemble" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    await finishAssemblyForTest(id);
    cli.push(said("The deck is ready. **Only you**: bring your phone."));
    cli.push(resultMessage());

    expect(await until(async () => (await payloads(id, "assembly_compacted")).length === 1)).toBe(true);
    expect((await payloads(id, "rest")).map((r) => r.state)).toEqual(["needs_you"]);
    const types = await eventTypes(id);
    expect(types.indexOf("rest")).toBeLessThan(types.indexOf("assembly_compacted"));
    expect((await payloads(id, "assembly_compacted"))[0].deck).toBe(deck.id);

    // The compaction's own turn, then another rest: nothing compacts again.
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    await session.sendUserMessage("one more thing");
    cli.push(said("Done."));
    cli.push(resultMessage());
    expect(await until(async () => (await payloads(id, "rest")).length === 2)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(await payloads(id, "assembly_compacted")).toHaveLength(1);
    live.delete(id);
    cli.close();
  });

  /*
   * The verdict describes a rest, so the turn that ends the rest ends the
   * verdict — otherwise the bell reads a sentence about a session that has
   * moved on.
   */
  it("forgets the verdict the moment the next turn begins", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    vi.mocked(classifyRest).mockResolvedValue({ state: "finished", line: "landed AFK-1" });
    await session.start({ text: "go" });
    await restedOn(cli, session);

    expect(await until(() => session.restVerdict?.state === "finished")).toBe(true);
    await session.sendUserMessage("one more thing");
    expect(session.restVerdict).toBeNull();
  });

  /*
   * A verdict that lands after the session has already started another turn
   * is about a rest that is over. The settle catches the common case; this is
   * the one where the call was already out.
   */
  it("drops a verdict that arrives after the session has moved on", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    let land: (v: { state: "finished"; line: string }) => void = () => {};
    vi.mocked(classifyRest).mockReturnValue(
      new Promise((resolve) => {
        land = resolve as typeof land;
      }) as ReturnType<typeof classifyRest>,
    );
    await session.start({ text: "go" });
    await restedOn(cli, session);

    await session.sendUserMessage("actually, carry on");
    expect(session.status).toBe("running");
    land({ state: "finished", line: "landed AFK-1" });
    await new Promise((r) => setTimeout(r, 20));

    expect(session.restVerdict).toBeNull();
    expect(await eventTypes(id)).not.toContain("rest");
  });

  /**
   * The shadow record. Nothing reads these two fields — they are what lets
   * `scripts/replay-rest-verdict.ts` score the one rule the 470-turn replay
   * never tested: whether `finished` on a Do that never called `close_todo`
   * should read `stalled`. The rubric cannot see a todo; the caller can.
   */
  it("records the verdict with what the rubric could not see", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    vi.mocked(classifyRest).mockResolvedValue({
      state: "needs_you",
      line: "asks whether to close it",
      said: "waiting",
    });
    await session.start({ text: "go" });

    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(
      tasksMessage([
        { task_id: "a", task_type: "local_bash", description: "npm test" },
        { task_id: "b", task_type: "monitor_ws", description: "live updates", ambient: true },
      ]),
    );
    cli.push(said("All landed. Shall I close it?"));
    cli.push(resultMessage());
    expect(await until(async () => (await payloads(id, "rest")).length === 1)).toBe(true);

    const rest = (await payloads(id, "rest"))[0];
    expect(rest.state).toBe("needs_you");
    expect(rest.line).toBe("asks whether to close it");
    expect(rest.said).toBe("waiting");
    expect(rest.endSession).toBe(false);
    // Not a todo session, so there is no todo to be open or closed.
    expect(rest.todoOpen).toBeNull();
    expect(rest.wokenByRoute).toBe(false);
    expect(rest.realTasks).toBe(1);
    expect(rest.ambientTasks).toBe(1);
  });

  /* -------------------------------------------------------------------------
   * The one fact the rubric cannot see (AFK-292)
   *
   * `guardFinished` demotes a Do that says it has finished on a todo it never
   * closed, and everything it can know comes through `TurnEnd.todoOpen`. What
   * is asserted here is what the caller *tells* it — the stored state, and the
   * two cases where the caller says the question does not apply — because the
   * demotion itself is `rest-verdict.test.ts`'s and the judgement behind it is
   * the replay's.
   * ---------------------------------------------------------------------- */

  /** A Do on a real open todo, which is what the guard is about. */
  async function makeDo(cli: ScriptedCli) {
    const product = await createProduct(`A Do product ${Math.random().toString(36).slice(2)}`, {
      clientId: PERSONAL_CLIENT_ID,
    });
    const todo = await createTodo(product.id, "The work", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do");
    return {
      todo,
      id: row.id,
      session: new LiveSession(row.id, async () => testSpec(), { query: cli.fn }),
    };
  }

  it("tells the classifier a Do's todo is still open", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeDo(cli);
    await session.start({ text: "go" });
    const turn = await restedOn(cli, session, "Landed on main. Ready for your push.");

    expect(turn.todoOpen).toBe(true);
    // The other half of what the guard matches on, and the half nothing else
    // pins: a row created the ordinary way must read as exactly `do/todo`, or
    // the rule is off and no surface says so.
    expect(turn.kind).toBe("do/todo");
  });

  /*
   * AFK-508. A Do parked on `wait_for` has a wake the platform holds, and
   * `guard` believes its `waiting` only if the caller says so.
   */
  it("tells the classifier when the Do's todo holds a named wake", async () => {
    const cli = new ScriptedCli();
    const { todo, session } = await makeDo(cli);
    await setTodoWait(BY_PLATFORM, todo.id, {
      on: { kind: "health", url: "https://dev.example.com/health", commit: "c6fffe4" },
      why: "the deploy",
    });
    await session.start({ text: "go" });
    expect((await restedOn(cli, session, "Parked on the health check.")).namedWake).toBe(true);
  });

  it("tells it there is none on a Do that named no wake", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeDo(cli);
    await session.start({ text: "go" });
    expect((await restedOn(cli, session, "Working on it.")).namedWake).toBe(false);
  });

  /*
   * The other half, and the reason the rule is safe: a Do that did the write
   * with the outcome on it is believed, and its card goes quiet as it does
   * today.
   */
  it("tells it the todo is closed once it has been closed", async () => {
    const cli = new ScriptedCli();
    const { todo, session } = await makeDo(cli);
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    await session.start({ text: "go" });
    // In a turn the user started: in one afk started, a Do on a closed todo
    // ends at its rest (AFK-892), and a session ending tells it nothing.
    session.markUserPresent();
    expect((await restedOn(cli, session, "Closed AFK-1 as done.")).todoOpen).toBe(false);
  });

  /*
   * A session parking or releasing its todo has stopped on the user's own
   * word, so the todo being open says only that it was parked — and the
   * verdict lands on a row nothing will draw. Null keeps that out of the
   * record AFK-291 scores.
   */
  it("says the question does not apply to a Do on its way out", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeDo(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(
      said("AFK-1 is parked behind AFK-2 and back under your hand.", [
        { name: "mcp__harness__end_session", input: {} },
      ]),
    );
    session.endAfterTurn();
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 1)).toBe(true);

    expect(restCalls()[0][0].todoOpen).toBeNull();
  });

  /*
   * A Do the platform woke to answer another session's card is at rest on
   * somebody else's question, not on its own todo — the same carve-out
   * `holdThenEnd` makes, arriving from the other side. In the log this is the
   * commonest shape a Do's `finished` takes: "still here if that session has
   * more".
   */
  it("says it does not apply to a Do the platform woke to answer a card", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeDo(cli);
    // A verdict rather than the block's null, because what is asserted below
    // is the record, and a null verdict writes none.
    vi.mocked(classifyRest).mockResolvedValue({ state: "finished", line: "answered three" });
    await session.start({ text: "go" });
    // After the opening message, which clears it: the flag is set by `revive`
    // on a session the platform woke, and a session the user started is not
    // one of those.
    session.wokenByRoute = true;
    expect((await restedOn(cli, session, "Answered their three questions.")).todoOpen).toBeNull();
    expect(await until(async () => (await payloads(id, "rest")).length === 1)).toBe(true);
    // The record keeps both: the todo really is open, and this is why the
    // guard left it alone.
    expect((await payloads(id, "rest"))[0].todoOpen).toBe(true);
    expect((await payloads(id, "rest"))[0].wokenByRoute).toBe(true);
  });

  /*
   * And a word from the user takes it back: `sendUserMessage` clears
   * `wokenByRoute`, because an origin you are talking to is yours again
   * (AFK-178) — so the rule applies to it from that turn on.
   */
  it("applies again once the user speaks to a woken Do", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeDo(cli);
    await session.start({ text: "go" });
    session.wokenByRoute = true;
    await restedOn(cli, session, "Answered their three questions.");

    await session.sendUserMessage("carry on with your own todo then");
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(said("Landed on main. Ready for your push."));
    cli.push(resultMessage());
    expect(await until(() => restCalls().length === 2)).toBe(true);

    expect(restCalls()[1][0].todoOpen).toBe(true);
  });

  /*
   * The largest stratum in the log is a session that declared itself
   * finished, and every "declared finished, classified needs_you" case
   * AFK-260 read by hand was one ending itself with an ask still open. Those
   * rows are what Part C is judged on, so the classifier must reach them —
   * and it does, because it is its own CLI spawn and the `rest` event is an
   * insert that does not mind that the row now says `ended`.
   */
  it("classifies the turn a session ends itself in, and records the declaration", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    vi.mocked(classifyRest).mockResolvedValue({ state: "finished", line: "filed four todos" });
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);

    cli.push(said("Four candidates are waiting on your word.", [
      { name: "mcp__harness__end_session", input: {} },
    ]));
    session.endAfterTurn();
    cli.push(resultMessage());
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    expect(await until(async () => (await payloads(id, "rest")).length === 1)).toBe(true);

    expect((await payloads(id, "rest"))[0].endSession).toBe(true);
    // The verdict lands behind the ending, which is what a closing stream
    // costs and all it costs.
    expect((await eventTypes(id)).lastIndexOf("rest")).toBeGreaterThan(
      (await eventTypes(id)).lastIndexOf("status"),
    );
    // And the declaration is never shown to the classifier, which would be
    // handing it its own answer.
    expect(restCalls()[0][0].tools.map((t) => t.name)).toContain(
      "mcp__harness__end_session",
    );
  });

  /*
   * AFK-407. A Do resting on the clock asked to finish so the platform could
   * revive it at an hour. Nothing about that is a turn-end to judge, and the
   * live check's verdict on one read `stalled`.
   */
  it("does not classify the turn a Do rests on the clock in", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeDo(cli);
    vi.mocked(classifyRest).mockResolvedValue({ state: "stalled", line: "stopped mid-operation" });
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);

    cli.push(said("Resting until the 11:00 assembly.", [
      { name: "mcp__harness__rest_until", input: { at: "2026-09-24T11:00:00Z", why: "the assembly", for: "verifying" } },
    ]));
    session.endAfterTurn();
    cli.push(resultMessage());
    expect(await until(() => cli.promptStreamEnded)).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(restCalls()).toHaveLength(0);
    expect(await payloads(id, "rest")).toHaveLength(0);
  });

  /**
   * What the push reads, and when it reads it.
   *
   * The verdict is asked for when the grace is up rather than when the push
   * is scheduled — the classifier is still out at that moment, and p90 is 16s
   * against a 20s grace. A verdict that has not landed by then answers null,
   * and null is what the old wording and today's buzz both hang off.
   */
  it("hands the waiting push a verdict it reads late, and nothing when there is none", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    let land: (v: { state: "needs_you"; line: string }) => void = () => {};
    vi.mocked(classifyRest).mockReturnValue(
      new Promise((resolve) => {
        land = resolve as typeof land;
      }) as ReturnType<typeof classifyRest>,
    );
    await session.start({ text: "go" });
    await restedOn(cli, session);

    const rest = waitingCalls()[0][2]!;
    expect(rest()).toBeNull();

    land({ state: "needs_you", line: "asks whether to file the four candidates" });
    expect(await until(() => session.restVerdict !== null)).toBe(true);
    expect(rest()).toEqual({
      state: "needs_you",
      line: "asks whether to file the four candidates",
      read: false,
    });
  });

  /**
   * *Read* is a viewer, and a viewer is an open transcript stream (AFK-266).
   *
   * Two ways in, because a report is equally read whether you opened the pane
   * to see it arrive or opened it afterwards: the viewer count at the moment
   * the verdict lands, and the first `addViewer` after. Only `finished` acts
   * on it — a delivery you have seen is no longer news — but it is tracked
   * for every state, because which state it is is not this class's business.
   */
  it("marks a verdict read by the viewer that arrives after it", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    vi.mocked(classifyRest).mockResolvedValue({ state: "finished", line: "pushed to main" });
    await session.start({ text: "go" });
    await restedOn(cli, session);
    expect(await until(() => session.rest !== null)).toBe(true);

    expect(session.rest).toEqual({ state: "finished", line: "pushed to main", read: false });
    const release = session.addViewer();
    expect(session.rest?.read).toBe(true);
    // And it stays read once they look away: the news has been seen.
    release();
    expect(session.rest?.read).toBe(true);
  });

  it("marks a verdict read when it lands under a viewer already watching", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    vi.mocked(classifyRest).mockResolvedValue({ state: "finished", line: "pushed to main" });
    await session.start({ text: "go" });
    session.addViewer();
    await restedOn(cli, session);
    expect(await until(() => session.rest !== null)).toBe(true);

    expect(session.rest?.read).toBe(true);
  });

  /* Per person (AFK-1132): one addressee opening a finished report leaves
     it news to another, on their card and their push, and the row keeps who
     read it for a server that adopts the runner. */
  /* AFK-3107: a rest that lands under a page nobody is using is unread by
     its person, and the first input after, which reopens the stream
     unmarked, reads it. */
  it("leaves a verdict unread under an idle page, and reads it on the page's first input", async () => {
    const { signInPerson } = await import("./store/bound/people");
    const ada = await signInPerson({ issuer: "https://idp.example", subject: `ada-${crypto.randomUUID()}`, name: "Ada" });
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    const map = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
    map.set(id, session);
    try {
      vi.mocked(classifyRest).mockResolvedValue({ state: "finished", line: "pushed to main" });
      await session.start({ text: "go" });
      const idle = await streamOn(id, { idle: true, personId: ada.id });
      await restedOn(cli, session);
      expect(await until(() => session.rest !== null)).toBe(true);
      expect(restReadFor(session.rest!, ada.id)).toBe(false);

      const using = await streamOn(id, { personId: ada.id });
      await idle();
      expect(restReadFor(session.rest!, ada.id)).toBe(true);
      await using();
    } finally {
      map.delete(id);
    }
  });

  it("marks a verdict read by the person who looked, and nobody else", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    vi.mocked(classifyRest).mockResolvedValue({ state: "finished", line: "pushed to main" });
    await session.start({ text: "go" });
    await restedOn(cli, session);
    expect(await until(() => session.rest !== null)).toBe(true);

    session.addViewer("p-sam")();
    expect(session.rest).toEqual({ state: "finished", line: "pushed to main", read: true, readBy: ["p-sam"] });
    expect(restReadFor(session.rest!, "p-sam")).toBe(true);
    expect(restReadFor(session.rest!, "p-jo")).toBe(false);
    session.addViewer("p-jo")();
    expect(session.rest?.readBy).toEqual(["p-sam", "p-jo"]);
    expect(await until(async () => (await lastRest(session.id))?.readBy?.length === 2)).toBe(true);
    expect(await lastRest(session.id)).toMatchObject({ state: "finished", read: true, readBy: ["p-sam", "p-jo"] });
  });

  it("marks a verdict read by each person watching as it lands", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    vi.mocked(classifyRest).mockResolvedValue({ state: "finished", line: "pushed to main" });
    await session.start({ text: "go" });
    const leave = arrive(session.id, { id: "p-sam", name: "Sam Okafor" });
    session.addViewer("p-sam");
    await restedOn(cli, session);
    expect(await until(() => session.rest !== null)).toBe(true);
    leave();

    expect(session.rest?.readBy).toEqual(["p-sam"]);
    expect(restReadFor(session.rest!, "p-jo")).toBe(false);
  });

  /**
   * A verdict describes a rest, so the next turn takes both it and the fact
   * that anyone read it: a session that has moved has nothing outstanding to
   * have been read, and carrying `read` into the next verdict would silence a
   * sign-off nobody has seen.
   */
  it("forgets that a verdict was read when the next turn begins", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    vi.mocked(classifyRest).mockResolvedValue({ state: "finished", line: "pushed to main" });
    await session.start({ text: "go" });
    await restedOn(cli, session);
    expect(await until(() => session.rest !== null)).toBe(true);
    session.addViewer()();
    expect(session.rest?.read).toBe(true);

    await session.sendUserMessage("carry on");
    expect(await until(() => session.status === "running")).toBe(true);
    expect(session.rest).toBeNull();
    cli.push(said("And that one too.", []));
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(await until(() => session.rest !== null)).toBe(true);
    expect(session.rest?.read).toBe(false);
  });

  /* -------------------------------------------------------------------------
   * The platform ends a finished session (AFK-265, ADR 0033)
   * ---------------------------------------------------------------------- */

  /**
   * Fake timers from the moment the turn ends, because the hold is ten
   * minutes and everything before it — the settle, the mocked classifier —
   * resolves inside a tick. `until` sleeps on a real timer, so nothing below
   * may use it once the clock is fake.
   */
  async function finishedAndHeld(
    cli: ScriptedCli,
    session: LiveSession,
    verdict: { state: RestState; line: string; said?: RestState } = {
      state: "finished",
      line: "landed AFK-1, suite green",
    },
  ) {
    vi.mocked(classifyRest).mockResolvedValue(verdict);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    cli.push(said("Landed AFK-1. The suite is green and main carries it."));
    cli.push(resultMessage());
    // Idle, then the settle, then the verdict — and the hold armed behind it.
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.restVerdict?.state).toBe(verdict.state);
  }

  /**
   * The whole of this todo in one test. An exploration that says it has
   * delivered is ended by the platform — not because it called anything, but
   * because a model read the end of its turn and said so.
   *
   * The hold is what the `finished` card and its push live in (AFK-266), and
   * what makes a wrong verdict nearly free: of the exploration turn-ends in
   * the log that read `finished` and then started another turn unasked, the
   * median idle was 2.9 minutes, so ten minutes never reaches most of them.
   */
  it("ends an exploration that has finished, once the hold is up", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await finishedAndHeld(cli, session);

    // Not before. The card reads `finished, unread` for the whole of this.
    await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS - 1_000);
    expect(cli.promptStreamEnded).toBe(false);
    expect(session.status).toBe("idle");

    await vi.advanceTimersByTimeAsync(2_000);
    expect(cli.promptStreamEnded).toBe(true);
    // Recorded as the platform's doing, so the transcript says who ended it.
    expect(await payloads(id, "session_ended")).toEqual([{ by: "finished" }]);
  });

  /**
   * A Do is untouched, and this is the guard that keeps it so. `close_todo`
   * is a write with an outcome, and its *absence* is what the ready sweep
   * reads as a halt — so a Do that merely sounded finished must stay alive
   * and keep reading as it does today.
   */
  it("never ends a Do, however finished it sounds", async () => {
    const product = await createProduct(`Finished ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "The work", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    await finishedAndHeld(cli, session);

    await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS * 2);
    expect(cli.promptStreamEnded).toBe(false);
    expect(session.status).toBe("idle");
    expect(await payloads(row.id, "session_ended")).toEqual([]);
    // An ordinary `finished` — never demoted by `guardFinished`, so `said` is
    // absent — is not the shape AFK-432's nudge arms on either.
    expect(await payloads(row.id, "close_nudged")).toEqual([]);
  });

  /* -------------------------------------------------------------------------
   * A `waiting` rest has a ceiling (AFK-569)
   * ---------------------------------------------------------------------- */

  /** A session resting `waiting`, on a real task or none, on a fake clock from the turn's end. */
  async function waitingOn(cli: ScriptedCli, session: LiveSession, task = true, userPresent = false) {
    vi.mocked(classifyRest).mockResolvedValue({ state: "waiting", line: "Watching CI run 42" });
    await session.start({ text: "go" });
    if (userPresent) session.markUserPresent();
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    if (task) cli.push(tasksMessage([{ task_id: "a", task_type: "local_bash", description: "gh run watch 42" }]));
    vi.useFakeTimers();
    cli.push(said("Watching CI run 42; I'll pick it up when it reports."));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.restVerdict?.state).toBe("waiting");
    vi.mocked(notifySessionWaiting).mockClear();
  }

  /**
   * A Do past its first hour on the task (AFK-13477): told once, with no
   * lift and no park, and back to rest on the same task after its reply.
   */
  async function toldAndStillWaiting(cli: ScriptedCli, session: LiveSession, id: string, ref: string) {
    await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS + 60_000);
    expect(await payloads(id, "ceiling_told")).toEqual([{ todo: ref }]);
    expect(await payloads(id, "session_ended")).toEqual([]);
    expect((await payloads(id, "rest")).some((r) => r.ceiling)).toBe(false);
    expect(session.status).toBe("running");
    cli.push(said("The run is still going; leaving it to finish."));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.restVerdict?.state).toBe("waiting");
  }

  /**
   * The whole of AFK-569: a task that hangs never wakes the session, so after
   * an hour afk stops believing `waiting` and says it needs you, keeping the
   * model's line behind "Still waiting after an hour".
   */
  it("turns a `waiting` rest into needs you once the ceiling is up, and pushes", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await waitingOn(cli, session);

    await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS - 60_000);
    expect(session.restVerdict?.state).toBe("waiting");

    await vi.advanceTimersByTimeAsync(120_000);
    expect(session.restVerdict).toEqual({
      state: "needs_you",
      line: "Still waiting after an hour: Watching CI run 42",
      said: "waiting",
    });
    const rests = await payloads(id, "rest");
    expect(rests.at(-1)).toMatchObject({ state: "needs_you", said: "waiting", ceiling: true, realTasks: 1 });
    expect(notifySessionWaiting).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifySessionWaiting).mock.calls[0][2]?.()).toMatchObject({ state: "needs_you" });
  });

  /**
   * AFK-14267: a session that isn't a Do, waiting on its task until a time
   * its message names 80 minutes out, is not lifted at the hour, and is
   * lifted ten minutes past that time, saying so.
   */
  it("lifts a `waiting` rest past the end its message named, not at the hour", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    vi.mocked(classifyRest).mockResolvedValue({ state: "waiting", line: "Background wait until the window closes" });
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(tasksMessage([{ task_id: "a", task_type: "local_bash", description: "Wait until the window closes" }]));
    vi.useFakeTimers();
    const end = new Date(Math.ceil((Date.now() + 80 * 60_000) / 60_000) * 60_000).toISOString().slice(11, 16);
    cli.push(said(`The wait is running in the background. When it finishes at about ${end} UTC, I'll start the drill.`));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.restVerdict?.state).toBe("waiting");

    await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS + 60_000);
    expect(session.restVerdict?.state).toBe("waiting");
    expect((await payloads(id, "rest")).some((r) => r.ceiling)).toBe(false);

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(session.restVerdict).toEqual({ state: "needs_you", line: `Still waiting past ${end} UTC: Background wait until the window closes`, said: "waiting" });
  });

  it("cancels the ceiling when a turn begins inside it", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await waitingOn(cli, session);

    await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS / 2);
    cli.push(initMessage("cli-1"));
    await vi.advanceTimersByTimeAsync(0);
    expect(session.status).toBe("running");

    await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS * 2);
    expect((await payloads(id, "rest")).some((r) => r.ceiling)).toBe(false);
  });

  it("arms no ceiling on a `waiting` with no real task live", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await waitingOn(cli, session, false);

    await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS * 2);
    expect(session.restVerdict?.state).toBe("waiting");
    expect((await payloads(id, "rest")).some((r) => r.ceiling)).toBe(false);
  });

  /**
   * The restart: the last server's clock dies with it, and a new one adopts
   * the runner (AFK-1136). Only that timer is cleared, since
   * `vi.clearAllTimers` also puts the fake clock back to where it began.
   */
  async function adoptedAfterRestart(last: LiveSession) {
    last.turnEnds.atRest.dispose();
    const id = last.id;
    const next = new ScriptedCli();
    let q: Record<string, unknown> | null = null;
    const link = new Proxy({} as Record<string, unknown>, {
      get(_, key) {
        if (key === "bind" || key === "close") return () => {};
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
    vi.mocked(notifySessionWaiting).mockClear();
    return adopted;
  }

  /*
   * AFK-1136: the runner outlives an install (AFK-659), and so does a hung
   * task, so the clock must too. Adopted 40 minutes into the hour, the
   * ceiling fires 20 minutes later, not an hour after the install.
   */
  it("re-arms the ceiling on adopt for what is left of the hour", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await waitingOn(cli, session);
    await drain();

    await vi.advanceTimersByTimeAsync(40 * 60_000);
    const adopted = await adoptedAfterRestart(session);
    expect(adopted.restVerdict?.state).toBe("waiting");

    await vi.advanceTimersByTimeAsync(19 * 60_000);
    expect(adopted.restVerdict?.state).toBe("waiting");
    expect((await payloads(id, "rest")).some((r) => r.ceiling)).toBe(false);

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(adopted.restVerdict).toEqual({
      state: "needs_you",
      line: "Still waiting after an hour: Watching CI run 42",
      said: "waiting",
    });
    const rests = await payloads(id, "rest");
    expect(rests.filter((r) => r.ceiling)).toHaveLength(1);
    expect(rests.at(-1)).toMatchObject({ state: "needs_you", said: "waiting", ceiling: true, realTasks: 1 });
    expect(rests.at(-1)?.waitedMs).toBeGreaterThanOrEqual(WAITING_CEILING_MS);
    expect(notifySessionWaiting).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifySessionWaiting).mock.calls[0][2]?.()).toMatchObject({ state: "needs_you" });
  });

  it("fires the ceiling at once on a session adopted past the hour", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await waitingOn(cli, session);
    await drain();

    vi.setSystemTime(Date.now() + WAITING_CEILING_MS * 2);
    const adopted = await adoptedAfterRestart(session);
    await vi.advanceTimersByTimeAsync(0);
    expect(adopted.restVerdict?.state).toBe("needs_you");
    expect((await payloads(id, "rest")).at(-1)).toMatchObject({ ceiling: true, said: "waiting" });
  });

  it("arms no ceiling on adopt where the session's `waiting` had no real task", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await waitingOn(cli, session, false);
    await drain();

    const adopted = await adoptedAfterRestart(session);
    await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS * 2);
    expect(adopted.restVerdict?.state).toBe("waiting");
    expect((await payloads(id, "rest")).some((r) => r.ceiling)).toBe(false);
  });

  /* -------------------------------------------------------------------------
   * The platform nudges a Do that sounds finished but has not closed
   * (AFK-432, the backstop to AFK-433's skill fix)
   * ---------------------------------------------------------------------- */

  /**
   * The whole of AFK-432 in one test: `guardFinished`'s demotion is mocked
   * directly, the same way the block above mocks `classifyRest` rather than
   * re-testing the guard itself (that is `rest-verdict.test.ts`'s job) — what
   * is asserted here is what the caller does with `said: "finished"`.
   */
  it("nudges a Do that sounds finished while its todo is still open, once the hold is up", async () => {
    const cli = new ScriptedCli();
    const { id, todo, session } = await makeDo(cli);
    await finishedAndHeld(cli, session, {
      state: "needs_you",
      line: "landed on main, ready for your push",
      said: "finished",
    });

    // Not before. Same shape as the ending hold: nothing happens until the
    // hold is up, whatever it is counting down to.
    await vi.advanceTimersByTimeAsync(CLOSE_NUDGE_HOLD_MS - 1_000);
    expect(await payloads(id, "close_nudged")).toEqual([]);
    expect(session.status).toBe("idle");
    // The ask nudge stands aside for it (AFK-803): one nudge, the better question.
    expect(await payloads(id, "ask_nudged")).toEqual([]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(await payloads(id, "close_nudged")).toEqual([{ todo: todo.ref }]);
    // `sendPlatformMessage` starts a turn, the same as a typed reply would —
    // this is what lets the Do answer without the user having asked anything.
    expect(session.status).toBe("running");
  });

  /* -------------------------------------------------------------------------
   * Before a session's "asking you" reaches the Inbox, afk asks it first
   * (AFK-803)
   * ---------------------------------------------------------------------- */

  const ASKING: { state: RestState; line: string } = { state: "needs_you", line: "SHOP-688: add UptimeRobot monitors and paste read-only key" };

  /**
   * The whole of AFK-803: a rest that reads as asking, in a turn the user did
   * not start, is held off the Inbox while afk asks first, once the cool-down
   * is out; and a session that still ends on asking is not asked again.
   */
  it("asks a session that reads as asking you, once, after the cool-down", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await finishedAndHeld(cli, session, ASKING);
    expect(session.asksFirst).toBe(true);

    await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS - REST_SETTLE_MS - 1_000);
    expect(await payloads(id, "ask_nudged")).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await payloads(id, "ask_nudged")).toEqual([{}]);
    expect(session.status).toBe("running");

    // It ignores the nudge and ends on asking again: listed, never asked twice.
    cli.push(said("As I said, SHOP-688 is waiting on you."));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.status).toBe("idle");
    expect(session.rest?.state).toBe("needs_you");
    expect(session.asksFirst).toBe(false);
    await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 3);
    expect(await payloads(id, "ask_nudged")).toEqual([{}]);
  });

  /*
   * AFK-9961: an exploration that waits on afk's own work, read as asking by
   * the model every turn, as the rubric's lean once read it. Its answer to
   * the one nudge stands through a peer's turn and a tell's turn after it,
   * so it is nudged once; and a rest with no verdict is never nudged.
   */
  async function explorationOn(cli: ScriptedCli, text: string) {
    const product = await createProduct(`Waiting exploration ${Math.random().toString(36).slice(2)}`);
    const row = await createSession("product", product.id, "Repeated nudges");
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    cli.push(said(text));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    return { id: row.id, session };
  }

  async function turnSaying(cli: ScriptedCli, session: LiveSession, text: string, by?: () => Promise<void>) {
    if (by) await by();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.status).toBe("running");
    cli.push(said(text));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.status).toBe("idle");
  }

  it("nudges an exploration once across status turns after it answered that it doesn't need you", async () => {
    const MODEL = { state: "needs_you", line: "Waits on AFK-2's Do" } as const;
    vi.mocked(classifyRest).mockImplementation(async (turn) => guardAll(MODEL, turn));
    const cli = new ScriptedCli();
    const { id, session } = await explorationOn(cli, "AFK-1 landed as 9faf4ec; waiting on AFK-2's Do.");
    expect(session.restVerdict).toEqual(MODEL);
    await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS);
    expect(await payloads(id, "ask_nudged")).toEqual([{}]);
    await turnSaying(cli, session, "I don't need you: I'm waiting on AFK-2's Do, which tells me when it lands.");
    expect(session.restVerdict).toEqual({ ...MODEL, state: "waiting", said: "needs_you" });

    // A peer's message, then a tell, each starting a turn that only reports.
    await turnSaying(cli, session, "AFK-2 landed as 1a2b3c4; waiting on its delivery to hub.", () => session.receivePeerMessage("afk/do/AFK-2", "AFK-2 landed as 1a2b3c4"));
    await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 2);
    await turnSaying(cli, session, "The delivery to hub is under way; waiting on it.", () =>
      session.sendPlatformMessage(platformText("AFK-2's delivery started"), { type: "test_tell", payload: {} }),
    );
    expect(session.restVerdict).toEqual({ ...MODEL, state: "waiting", said: "needs_you" });
    expect(restCalls().at(-1)?.[0]).toMatchObject({ reportsBack: true, answered: true });
    await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 3);
    expect(await payloads(id, "ask_nudged")).toEqual([{}]);
    expect(session.asksFirst).toBe(false);

    // A turn that asks the person something new is nudged afresh.
    await turnSaying(cli, session, "AFK-2 is live. Should AFK-3 go before AFK-4?", () =>
      session.sendPlatformMessage(platformText("AFK-2's delivery finished"), { type: "test_tell", payload: {} }),
    );
    expect(session.restVerdict).toEqual(MODEL);
    await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS + 1_000);
    expect(await payloads(id, "ask_nudged")).toEqual([{}, {}]);
  });

  it("judges the nudge's answer as any rest, so an ask in it without a question mark stays asking and is listed", async () => {
    const MODEL = { state: "needs_you", line: "Wants a sign-off on AFK-5's design" } as const;
    vi.mocked(classifyRest).mockImplementation(async (turn) => guardAll(MODEL, turn));
    const cli = new ScriptedCli();
    const { id, session } = await explorationOn(cli, "AFK-1 landed as 9faf4ec; waiting on AFK-2's Do.");
    await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS);
    expect(await payloads(id, "ask_nudged")).toEqual([{}]);
    await turnSaying(cli, session, "AFK-2 is held: the design on AFK-5 wants your sign-off on the card before its Do can start.");
    expect(session.restVerdict).toEqual(MODEL);
    expect(restCalls().at(-1)?.[0]).toMatchObject({ answered: false });
    expect(session.asksFirst).toBe(false);
    await turnSaying(cli, session, "AFK-2 is still held on that sign-off.", () =>
      session.sendPlatformMessage(platformText("AFK-2's Do parked"), { type: "test_tell", payload: {} }),
    );
    expect(session.restVerdict).toEqual(MODEL);
    await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS + 1_000);
    expect(await payloads(id, "ask_nudged")).toEqual([{}, {}]);
  });

  // Resting `stalled` (AFK-10855), which the nudge skips once its cool-down is out.
  it("never nudges a rest whose verdict call failed, and lists it stalled once the cool-down is out", async () => {
    vi.mocked(classifyRest).mockResolvedValue(null);
    const cli = new ScriptedCli();
    const { id, session } = await explorationOn(cli, "AFK-1 landed as 9faf4ec; waiting on AFK-2's Do.");
    expect(session.restVerdict).toEqual({ state: "stalled", line: UNJUDGED_LINE });
    expect(session.asksFirst).toBe(true);
    await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 3);
    expect(await payloads(id, "ask_nudged")).toEqual([]);
    expect(session.status).toBe("idle");
    expect(session.asksFirst).toBe(false);
    expect(needsYou(session.status, session.rest, 0)).toBe(true);
  });

  /* -------------------------------------------------------------------------
   * A Do resting where only the user moves it gives its slot back (AFK-892)
   * ---------------------------------------------------------------------- */

  const STALLED: { state: RestState; line: string } = { state: "stalled", line: "Deferred AFK-771 to another session" };

  /** Its CLI exits once its input closes, as the real one does, and the row reads ended. */
  async function parkedAndGone(cli: ScriptedCli, session: LiveSession, id: string) {
    expect(cli.promptStreamEnded).toBe(true);
    cli.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.status).toBe("ended");
    expect(isLiveStatus((await getSession(id))!.status)).toBe(false);
  }

  it("parks a stalled Do once the hold is up, and it leaves the live count", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeDo(cli);
    await finishedAndHeld(cli, session, STALLED);

    await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS - REST_SETTLE_MS - 1_000);
    expect(cli.promptStreamEnded).toBe(false);
    expect(isLiveStatus((await getSession(id))!.status)).toBe(true);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", parked: "stalled" }]);
    await parkedAndGone(cli, session, id);
  });

  /*
   * AFK-3840: a Do still asking after the ask nudge, whose todo holds no
   * wait or rest, is told once that nothing will wake it before afk parks
   * it, and parked at the rest after its answer, a restart between them
   * included.
   */
  it("tells a Do nothing will wake it before parking it as still asking", async () => {
    const cli = new ScriptedCli();
    const { id, todo, session } = await makeDo(cli);
    await finishedAndHeld(cli, session, ASKING);
    await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS);
    expect(await payloads(id, "ask_nudged")).toEqual([{}]);
    cli.push(said("I don't need the user for anything new."));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.status).toBe("idle");

    await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS + 1_000);
    expect(await payloads(id, "no_wake_told")).toEqual([{ todo: todo.ref }]);
    expect(await payloads(id, "session_ended")).toEqual([]);
    expect(session.status).toBe("running");

    cli.push(said("Still waiting on AFK-2, as I said."));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.status).toBe("idle");
    const adopted = await adoptedAfterRestart(session);
    await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS + 1_000);
    expect(await payloads(id, "no_wake_told")).toEqual([{ todo: todo.ref }]);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", parked: "asking" }]);
    expect(adopted.status).not.toBe("running");
  });

  /*
   * AFK-2973: a Do resting `waiting` on a task that hangs held its slot
   * until a person noticed, since the ceiling only told them. Now the
   * ceiling parks it, and its slot is free for the next queued Verify.
   */
  it("parks a Do the ceiling lifts on a real task an hour after telling it, and it leaves the live count", async () => {
    const cli = new ScriptedCli();
    const { id, session, todo } = await makeDo(cli);
    await waitingOn(cli, session);
    await toldAndStillWaiting(cli, session, id, todo.ref);

    await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS - 60_000);
    expect(cli.promptStreamEnded).toBe(false);
    expect(isLiveStatus((await getSession(id))!.status)).toBe(true);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(await payloads(id, "ceiling_told")).toEqual([{ todo: todo.ref }]);
    expect((await payloads(id, "rest")).at(-1)).toMatchObject({ state: "needs_you", said: "waiting", ceiling: true, realTasks: 1 });
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", parked: "waiting" }]);
    await parkedAndGone(cli, session, id);
  });

  /*
   * AFK-10914: a Do the ceiling would park while its own sandbox copy is
   * queued is parked on that copy instead, which keeps the copy and wakes
   * it once the copy is ready: no `parked` end for the Inbox to list.
   */
  it("parks a Do the ceiling lifts on its own sandbox copy where it holds one queued or being made", async () => {
    const cli = new ScriptedCli();
    const { id, todo, session } = await makeDo(cli);
    const kind = { group: "afk-tw-afk-5-kind", product: todo.productId, ref: todo.ref, holder: `session:${id}`, sha: "0".repeat(40), name: "kind", nodes: "one", state: "queued", step: "queued", output: "", requestedAt: "2026-11-26T01:00:00.000Z" };
    const ahead = { ...kind, group: "afk-tw-afk-6-kind", ref: "AFK-6", holder: "session:other", requestedAt: "2026-11-26T00:00:00.000Z" };
    // Its second copy, asked later, is not the one it waits on.
    const second = { ...kind, group: "afk-tw-afk-5-copy2", name: "copy2", state: "making", requestedAt: "2026-11-26T02:00:00.000Z" };
    await setSettingQuietly("full_copies", JSON.stringify({ [kind.group]: kind, [ahead.group]: ahead, [second.group]: second }));
    try {
      await waitingOn(cli, session);
      await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS + 60_000);
      expect(await payloads(id, "session_ended")).toEqual([]);
      expect((await getTodo(todo.id))!.waitOn).toEqual({ kind: "copy", group: kind.group, name: "kind", state: "queued", place: 2 });
      await parkedAndGone(cli, session, id);
    } finally {
      await setSettingQuietly("full_copies", "{}");
    }
  });

  /*
   * AFK-11117: one holding only a ready copy rests on the clock beside it,
   * which keeps the copy and the run inside it, and revives it in half an
   * hour: no `parked` end for the Inbox to list.
   */
  it("rests a Do the ceiling lifts on the clock where it holds a ready sandbox copy", async () => {
    const cli = new ScriptedCli();
    const { id, todo, session } = await makeDo(cli);
    const kind = { group: "afk-tw-afk-5-kind", product: todo.productId, ref: todo.ref, holder: `session:${id}`, sha: "0".repeat(40), name: "kind", nodes: "one", state: "ready", step: "ready", output: "", requestedAt: "2026-11-26T01:00:00.000Z", madeAt: "2026-11-26T01:40:00.000Z" };
    // A Verify's ready copy on the same todo is not the Do's.
    const verify = { ...kind, group: "afk-tw-afk-5-kindv", name: "kindv", holder: "session:verify" };
    await setSettingQuietly("full_copies", JSON.stringify({ [kind.group]: kind, [verify.group]: verify }));
    try {
      await waitingOn(cli, session);
      await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS + 60_000);
      expect(await payloads(id, "session_ended")).toEqual([]);
      const rested = (await getTodo(todo.id))!;
      expect(rested.waitOn).toBeNull();
      expect(rested.restFor).toBe("proving");
      expect(rested.restWhy).toMatch(/ready sandbox copy and the run in it kept/);
      // Half an hour from the ceiling, which the minute advanced past it lies within.
      expect(Date.parse(rested.restAt!) - Date.now()).toBeGreaterThan(28 * 60_000);
      expect(Date.parse(rested.restAt!) - Date.now()).toBeLessThanOrEqual(30 * 60_000);
      await parkedAndGone(cli, session, id);
    } finally {
      await setSettingQuietly("full_copies", "{}");
    }
  });

  /*
   * AFK-7028: a park that leaves document edits ahead of main says so, on
   * its event for the Inbox's card and on its todo, once.
   */
  it("records what a ceiling park leaves ahead of main, and names it on the todo", async () => {
    const cli = new ScriptedCli();
    const { id, session, todo } = await makeDo(cli);
    const doc = await createDoc({ productId: todo.productId }, "Testing", "A new e2e helper.", "", id);
    await waitingOn(cli, session);
    await toldAndStillWaiting(cli, session, id, todo.ref);

    await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS + 60_000);
    const ahead = { branches: [], docs: [{ id: doc.id, title: "Testing", version: 1 }], moreDocs: 0 };
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", parked: "waiting", ahead }]);
    const body = (await getTodo(todo.id))!.body;
    expect(body).toContain("**Parked by afk** ");
    expect(body).toContain("no branch on afk's remote carries a change for them: Testing (v1).");
    await parkedAndGone(cli, session, id);
  });

  it("parks no Do the ceiling lifts in a turn the user started", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeDo(cli);
    await waitingOn(cli, session, true, true);

    await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS + 60_000);
    expect((await payloads(id, "rest")).at(-1)).toMatchObject({ ceiling: true });
    expect(await payloads(id, "session_ended")).toEqual([]);
    expect(cli.promptStreamEnded).toBe(false);
  });

  /*
   * And across a restart: `adopt` re-arms the ceiling for what is left, and
   * it parks then, the telling read back from the log (AFK-13477) so the Do
   * is not told twice.
   */
  it("parks an adopted Do for what is left of the ceiling after the telling", async () => {
    const cli = new ScriptedCli();
    const { id, session, todo } = await makeDo(cli);
    await waitingOn(cli, session);
    await toldAndStillWaiting(cli, session, id, todo.ref);
    await drain();

    await vi.advanceTimersByTimeAsync(40 * 60_000);
    const adopted = await adoptedAfterRestart(session);
    await vi.advanceTimersByTimeAsync(19 * 60_000);
    expect(await payloads(id, "session_ended")).toEqual([]);

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(await payloads(id, "ceiling_told")).toEqual([{ todo: todo.ref }]);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", parked: "waiting" }]);
    expect(adopted.restVerdict).toMatchObject({ state: "needs_you", said: "waiting" });
  });

  /* One adopted before any telling is told, as a live one is (AFK-13477). */
  it("tells an adopted Do the ceiling never told", async () => {
    const cli = new ScriptedCli();
    const { id, session, todo } = await makeDo(cli);
    await waitingOn(cli, session);
    await drain();

    await vi.advanceTimersByTimeAsync(40 * 60_000);
    await adoptedAfterRestart(session);
    await vi.advanceTimersByTimeAsync(21 * 60_000);
    expect(await payloads(id, "ceiling_told")).toEqual([{ todo: todo.ref }]);
    expect(await payloads(id, "session_ended")).toEqual([]);
  });

  /* AFK-804 ends a live Do the moment its todo closes; this is the rest that
     close missed, such as a Do revived onto a todo already closed. */
  it("ends a Do whose todo is already closed as soon as its turn rests", async () => {
    const cli = new ScriptedCli();
    const { id, todo, session } = await makeDo(cli);
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    vi.mocked(classifyRest).mockResolvedValue(STALLED);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    cli.push(said("Deferred AFK-1 to another session already in progress on it."));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(0);
    expect(await payloads(id, "session_ended")).toEqual([
      { by: "closed", todo: todo.ref, outcome: "done", closedBy: null, closer: "someone else" },
    ]);
    await parkedAndGone(cli, session, id);
  });

  /**
   * AFK-1955: the guard AFK-380 gave a product manager waiting on a sitting
   * went with the recurring deck. A kick-off is self-serve: every input on
   * the stage is stored first and wakes a product manager where none is
   * live (`sitting.ts`), so one ends on a `finished` verdict as any other
   * role does, an unanswered slide or not.
   */
  it("ends a product manager on a finished verdict even with a slide on its deck unanswered", async () => {
    const product = await createProduct(`Sitting ${Math.random().toString(36).slice(2)}`);
    const deck = await createDeck(product.id);
    await addSlide(deck.id, { kind: "roadmap", title: "Next", line: "Bookings, then ticketing" });
    const row = await createSession("product", product.id, "Sitting", "product_manager");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    await finishedAndHeld(cli, session);

    await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(row.id, "session_ended")).toEqual([{ by: "finished" }]);
  });

  /**
   * And with nothing left unanswered, the same.
   */
  it("ends a product manager once its deck has nothing left unanswered", async () => {
    const product = await createProduct(`Sitting ${Math.random().toString(36).slice(2)}`);
    const deck = await createDeck(product.id);
    const slide = await addSlide(deck.id, { kind: "roadmap", title: "Next", line: "Bookings, then ticketing" });
    await answerSlide(slide.id, "accepted", null);
    const row = await createSession("product", product.id, "Sitting", "product_manager");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    await finishedAndHeld(cli, session);

    await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(row.id, "session_ended")).toEqual([{ by: "finished" }]);
  });

  /**
   * The guard AFK-281 asked for. An origin answering a Do's routed questions
   * rests between batches, and those rests run to minutes — so a hold alone
   * would end it in exactly the gap it exists to answer through, and every
   * refill would pay a revive. `revivedBy` is the state signal, and AFK-265
   * made it a Set on every origin so it answers for one the platform never
   * woke as well as one it did.
   */
  it("never ends one a Do is still asking", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await finishedAndHeld(cli, session);
    // After the turn, because the user's own opening message clears the set:
    // an origin the user is talking to is theirs again (AFK-178). The guard
    // is read when the hold fires, which is where a route's hold belongs.
    session.revivedBy.add("a-do-session");

    await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS * 2);
    expect(cli.promptStreamEnded).toBe(false);
    expect(await payloads(id, "session_ended")).toEqual([]);

    // Out of the set alone it is not released: the hold that already fired
    // is spent, and only the manager's release arms another (below).
    session.revivedBy.delete("a-do-session");
    await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS);
    expect(cli.promptStreamEnded).toBe(false);
  });

  /*
   * AFK-1088's third path. The hold fired while a Do still asked and armed
   * nothing again, and a session the route did not wake is not
   * `endIfReleased`'s to end, so a client's Do sat `finished` for days. The last Do
   * letting go arms a whole hold from then.
   */
  it("ends one resting finished a hold after the last Do asking lets go", async () => {
    const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
      .__harnessLiveSessions;
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    live.set(id, session);
    try {
      await finishedAndHeld(cli, session);
      session.revivedBy.add("a-do-session");
      await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS * 2);
      expect(cli.promptStreamEnded).toBe(false);

      reachRun.releaseOrigins("a-do-session");
      await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS - 1_000);
      expect(cli.promptStreamEnded).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(cli.promptStreamEnded).toBe(true);
      expect(await payloads(id, "session_ended")).toEqual([{ by: "finished" }]);
    } finally {
      live.delete(id);
    }
  });

  /* The other three verdicts end nothing. `needs_you` and `stalled` are the
     two that read *needs you* on every surface (AFK-266), and `waiting` is a
     session that will wake itself — ending any of them is the failure this
     epic exists to stop, arriving from the other side. */
  /**
   * A turn beginning inside the hold cancels it, and the cancellation is
   * `clearRest`'s — every way a turn can begin passes through
   * `setStatus("running")`. This is the case the log says is commonest: the
   * median exploration that read `finished` and woke again did so in under
   * three minutes.
   */
  it("cancels the hold when the session starts another turn inside it", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await finishedAndHeld(cli, session);

    await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS / 2);
    cli.push(initMessage("cli-1"));
    await vi.advanceTimersByTimeAsync(0);
    expect(session.status).toBe("running");
    expect(session.restVerdict).toBeNull();

    await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS * 2);
    expect(cli.promptStreamEnded).toBe(false);
    expect(await payloads(id, "session_ended")).toEqual([]);
  });


  /* -------------------------------------------------------------------------
   * A role session idle on a rest nothing of its own ends is ended (AFK-8246)
   * ---------------------------------------------------------------------- */

  /**
   * An ops manager on a product of its own, run to a rest on a fake clock,
   * its last turn reporting `tokens` of context.
   */
  async function roleAtRest(verdict: { state: RestState; line: string }, tokens = 90_000) {
    const product = await createProduct(`Idle role ${Math.random().toString(36).slice(2)}`);
    const row = await createSession("product", product.id, "Ops", "ops_manager");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    vi.mocked(classifyRest).mockResolvedValue(verdict);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    const turn = said("Waiting on AFK-7909's Do to message Laurence.") as unknown as { message: Record<string, unknown> };
    turn.message.usage = { input_tokens: tokens };
    cli.push(turn as unknown as SDKMessage);
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.restVerdict?.state).toBe(verdict.state);
    return { product, id: row.id, cli, session };
  }

  const IDLE_WAITING = { state: "waiting", line: "Waiting on AFK-7909's Do to message Laurence" } as const;

  /*
   * The whole of AFK-8246, on a session past `ROLE_WARM_CONTEXT`, which a
   * wake or a tell that asks for one hearing for the role passes over.
   */
  it("ends an ops manager past the warm context an hour after it rests waiting on nothing", async () => {
    const { product, id, cli, session } = await roleAtRest(IDLE_WAITING, ROLE_WARM_CONTEXT + 190_000);
    expect((await sessionWarmth(id)).contextTokens).toBeGreaterThan(ROLE_WARM_CONTEXT);
    expect(await liveRoles.hearsForRole(session, product.id, "ops_manager")).toBe(false);

    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS - 60_000);
    expect(cli.promptStreamEnded).toBe(false);
    expect(session.status).toBe("idle");

    await vi.advanceTimersByTimeAsync(120_000);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true }]);
  });

  /*
   * AFK-11533: a Do or a Verify waiting for room on a cell that can't grow
   * ends such a session at once, where the idle hold would end it in time,
   * and its transcript names the work it made room for.
   */
  it("ends a role idle on nothing at once to make room, naming the work", async () => {
    const { id, cli, session } = await roleAtRest(IDLE_WAITING);
    expect(await session.endForRoom({ ref: "AFK-12", job: "do" })).toBe(true);
    await drain();
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true, roomFor: { ref: "AFK-12", job: "do" } }]);
  });

  it.each([
    { name: "a viewer on it", verdict: IDLE_WAITING, viewer: true },
    { name: "a rest on a person", verdict: { state: "needs_you", line: "Which cell should it use?" } as const, viewer: false },
  ])("spares a role with $name from an end for room", async ({ verdict, viewer }) => {
    const { id, cli, session } = await roleAtRest(verdict);
    if (viewer) session.addViewer();
    expect(await session.endForRoom({ ref: "AFK-12", job: "verify" })).toBe(false);
    await drain();
    expect(cli.promptStreamEnded).toBe(false);
    expect(await payloads(id, "session_ended")).toEqual([]);
  });

  it("ends one resting stalled an hour after the rest", async () => {
    const { id, cli } = await roleAtRest({ state: "stalled", line: "stopped mid-plan" });
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS + 1_000);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true }]);
  });

  /*
   * AFK-10855: a role's turn that said something and whose verdict came
   * back with none, as a Kiro delivery lead's did on 26 Nov 2026, rests
   * `stalled`, carried, so the idle hold ends it an hour on; a viewer
   * keeps it. A Do's null verdict still reads as asking.
   */
  it("ends a role an hour after a turn whose rest verdict came back with none", async () => {
    const product = await createProduct(`Unjudged role ${Math.random().toString(36).slice(2)}`);
    const row = await createSession("product", product.id, "Delivery", "delivery_lead");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    vi.mocked(classifyRest).mockResolvedValue(null);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    cli.push(said("Ordered upkeep; nothing else is mine today."));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(restCalls()).toHaveLength(1);
    expect(session.restVerdict).toEqual({ state: "stalled", line: UNJUDGED_LINE });
    expect((await payloads(row.id, "rest")).map((r) => [r.startedBy, r.carried])).toEqual([["unjudged", true]]);
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS - 60_000);
    expect(cli.promptStreamEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(row.id, "session_ended")).toEqual([{ by: "afk", idle: true }]);
  });

  it("keeps a role whose rest verdict came back with none while a viewer is on it, and leaves a Do's unrested", async () => {
    const product = await createProduct(`Unjudged viewed ${Math.random().toString(36).slice(2)}`);
    const row = await createSession("product", product.id, "Delivery", "delivery_lead");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    vi.mocked(classifyRest).mockResolvedValue(null);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    const leave = session.addViewer();
    cli.push(said("Ordered upkeep."));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.restVerdict).toEqual({ state: "stalled", line: UNJUDGED_LINE });
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS + 60_000);
    expect(cli.promptStreamEnded).toBe(false);
    leave();
    vi.useRealTimers();

    const doCli = new ScriptedCli();
    const { id, session: done } = await makeDo(doCli);
    await done.start({ text: "go" });
    doCli.push(initMessage("cli-1"));
    doCli.push(said("Working on it."));
    doCli.push(resultMessage());
    expect(await until(() => done.status === "idle")).toBe(true);
    await new Promise((r) => setTimeout(r, REST_SETTLE_MS + 60));
    expect(done.restVerdict).toBeNull();
    expect(await payloads(id, "rest")).toEqual([]);
  });

  /*
   * AFK-9176: a role's turn that ended before it said anything, as a
   * Security lead's did on a usage limit no stamp caught on 18 Nov 2026,
   * rests `stalled` on its own line, carried with no classifier asked, so
   * the idle hold ends it an hour on, past the warm context too, where no
   * wake weighs it.
   */
  async function roleWordless(tokens: number, opts: { compacted?: boolean } = {}) {
    const product = await createProduct(`Wordless role ${Math.random().toString(36).slice(2)}`);
    const row = await createSession("product", product.id, "Ops", "ops_manager");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    // A tool call and no word, carrying the context's size.
    if (tokens) cli.push({ type: "assistant", session_id: "cli-1", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }], usage: { input_tokens: tokens } } } as unknown as SDKMessage);
    if (opts.compacted) cli.push({ type: "system", subtype: "compact_boundary", session_id: "cli-1", compact_metadata: { pre_tokens: 90_000, post_tokens: 9_000 } } as unknown as SDKMessage);
    await vi.advanceTimersByTimeAsync(5);
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.status).toBe("idle");
    return { product, id: row.id, cli, session };
  }

  /*
   * AFK-9269: a turn that compacted on the way said nothing either, and
   * where it began on no rest, as a process's first turn does, it has
   * none to carry, so it rests `stalled` the same way.
   */
  it.each([
    { name: "within the warm context", tokens: 0, compacted: false },
    { name: "past the warm context", tokens: ROLE_WARM_CONTEXT + 190_000, compacted: false },
    { name: "within the warm context, having compacted", tokens: 0, compacted: true },
    { name: "past the warm context, having compacted", tokens: ROLE_WARM_CONTEXT + 190_000, compacted: true },
  ])("ends a role an hour after a turn that said nothing, $name", async ({ tokens, compacted }) => {
    const { id, cli, session } = await roleWordless(tokens, { compacted });
    if (tokens) expect((await sessionWarmth(id)).contextTokens).toBeGreaterThan(ROLE_WARM_CONTEXT);
    expect(session.restVerdict).toEqual({ state: "stalled", line: WORDLESS_LINE });
    expect(await lastRest(id)).toMatchObject({ state: "stalled", line: WORDLESS_LINE });
    expect((await payloads(id, "rest")).map((r) => r.startedBy)).toEqual(["wordless"]);
    expect(restCalls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS - 60_000);
    expect(cli.promptStreamEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true }]);
  });

  it("carries the rest a compacted turn that said nothing began on, a Do's as a role's", async () => {
    const { id, cli, session } = await roleWordless(0);
    expect(session.restVerdict).toEqual({ state: "stalled", line: WORDLESS_LINE });

    // A compaction after that stands on the stalled rest, carried rather than written afresh, so the idle hold still ends it.
    await session.sendUserMessage("a tell");
    cli.push({ type: "system", subtype: "compact_boundary", session_id: "cli-1", compact_metadata: { pre_tokens: 9_000, post_tokens: 3_000 } } as unknown as SDKMessage);
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.restVerdict).toEqual({ state: "stalled", line: WORDLESS_LINE });
    expect((await payloads(id, "rest")).map((r) => r.startedBy)).toEqual(["wordless", "compacted"]);
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS + 1_000);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true }]);
    vi.useRealTimers();

    const product = await createProduct(`A wordless Do ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "A thing", BY_HUMAN);
    const record = await createSession("todo", todo.id, "Do");
    const doCli = new ScriptedCli();
    const done = new LiveSession(record.id, async () => testSpec(), { query: doCli.fn });
    await done.start({ text: "go" });
    doCli.push(initMessage("cli-1"));
    doCli.push(resultMessage());
    expect(await until(() => done.status === "idle")).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    // A Do's rests `stalled` too (AFK-9959).
    expect(done.restVerdict).toEqual({ state: "stalled", line: WORDLESS_LINE });
    // And one that compacted on the way stands on it.
    await done.sendUserMessage("go on");
    doCli.push({ type: "system", subtype: "compact_boundary", session_id: "cli-1", compact_metadata: { pre_tokens: 9_000, post_tokens: 3_000 } } as unknown as SDKMessage);
    doCli.push(resultMessage());
    expect(await until(() => done.status === "idle")).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(done.restVerdict).toEqual({ state: "stalled", line: WORDLESS_LINE });
    expect((await payloads(record.id, "rest")).map((r) => r.startedBy)).toEqual(["wordless", "compacted"]);
  });

  /*
   * AFK-9959: a Do whose engine failed every turn without a word, as a Kiro
   * seat past its monthly limit did on 18 Nov 2026, was nudged to ask
   * properly after each, and a peer's message every few minutes started a
   * fresh round. Resting `stalled`, it is never nudged, and the park ends it
   * `FINISH_HOLD_MS` after the first wordless rest, however many peers'
   * turns come between; a turn that says something starts the clock again.
   */
  async function wordlessTurn(cli: ScriptedCli, session: LiveSession, by: () => Promise<void>) {
    await by();
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.status).toBe("idle");
    expect(session.restVerdict).toEqual({ state: "stalled", line: WORDLESS_LINE });
  }

  it("parks a Do after three wordless turns, counting from the first, with no ask nudge", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeDo(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.restVerdict).toEqual({ state: "stalled", line: WORDLESS_LINE });
    const first = Date.now();
    for (const from of ["afk/do/AFK-1", "afk/do/AFK-2"]) {
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      await wordlessTurn(cli, session, () => session.receivePeerMessage(from, `${from} lands now: src/lib/x.ts`));
    }
    expect(restCalls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(first + FINISH_HOLD_MS - Date.now() - 1_000);
    expect(cli.promptStreamEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await payloads(id, "ask_nudged")).toEqual([]);
    expect(await payloads(id, "no_wake_told")).toEqual([]);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", parked: "stalled" }]);
    await parkedAndGone(cli, session, id);
  });

  it("counts a Do's park afresh from a wordless turn after one that said something", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeDo(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.restVerdict).toEqual({ state: "stalled", line: WORDLESS_LINE });
    const first = Date.now();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    // A peer's turn that says something carries the rest it stood on, and starts the park's clock again.
    await session.receivePeerMessage("afk/do/AFK-1", "AFK-1 lands now");
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(said("Noted, nothing of mine meets it."));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    await wordlessTurn(cli, session, () => session.receivePeerMessage("afk/do/AFK-2", "AFK-2 lands now"));
    const restarted = Date.now() - REST_SETTLE_MS - 5;
    // Past where the first wordless rest's park would have fallen, and the worded turn's, still live.
    await vi.advanceTimersByTimeAsync(restarted + FINISH_HOLD_MS - Date.now() - 1_000);
    expect(Date.now()).toBeGreaterThan(first + FINISH_HOLD_MS);
    expect(cli.promptStreamEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await payloads(id, "ask_nudged")).toEqual([]);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", parked: "stalled" }]);
  });

  /*
   * AFK-13478: a wordless stall says the last turn said nothing, so a peer's
   * turn that said something is judged rather than carrying it. A Do back
   * from a restart without a word, then running its suite between peers'
   * plans, read "ended before it said anything" in the Inbox until one came.
   */
  it("judges a peer's turn that said something over a wordless stall, rather than carrying the stall", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeDo(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.restVerdict).toEqual({ state: "stalled", line: WORDLESS_LINE });
    vi.mocked(classifyRest).mockResolvedValue({ state: "waiting", line: "the suite is still running" });

    await session.receivePeerMessage("afk/do/AFK-1", "AFK-1 plan: src/lib/x.ts");
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(said("The suite is still running; AFK-1's files don't meet mine."));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(restCalls()).toHaveLength(1);
    expect(restCalls()[0][0].peer).toMatchObject({ from: "afk/do/AFK-1" });
    expect(session.restVerdict).toEqual({ state: "waiting", line: "the suite is still running" });
    const rests = await payloads(id, "rest");
    expect(rests.at(-1)).toMatchObject({ state: "waiting", startedBy: "peer", from: "afk/do/AFK-1" });
    expect(rests.at(-1)).not.toHaveProperty("carried");
  });

  /*
   * A role left with no rest by such a turn before the turn end gave it one
   * is given it at its adoption, and the hold the adoption arms ends it,
   * whether or not the turn compacted (AFK-9269); and one left with none by
   * a turn that said something, whose verdict never landed, rests on
   * `UNJUDGED_LINE` and is ended the same way (AFK-10855).
   */
  it.each([
    { name: "said nothing", events: [] as Record<string, unknown>[], line: WORDLESS_LINE },
    { name: "said something", events: [{ type: "assistant", session_id: "cli-1", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "Blocked." }] } }], line: UNJUDGED_LINE },
    { name: "only compacted", events: [{ type: "system", subtype: "compact_boundary", session_id: "cli-1" }], line: WORDLESS_LINE },
  ])("at adoption, rests stalled a role with no rest whose last turn $name", async ({ events, line }) => {
    const product = await createProduct(`Adopted wordless ${Math.random().toString(36).slice(2)}`);
    const row = await createSession("product", product.id, "Security", "ops_manager");
    // A turn before it that compacted, which is that turn's and not the last one's.
    await appendSessionEvent(row.id, "sdk", { type: "system", subtype: "compact_boundary", session_id: "cli-1" });
    await appendSessionEvent(row.id, "sdk", { type: "result", subtype: "success", session_id: "cli-1" });
    await appendSessionEvent(row.id, "status", { status: "idle" });
    await appendSessionEvent(row.id, "status", { status: "running" });
    for (const e of events) await appendSessionEvent(row.id, "sdk", e);
    await appendSessionEvent(row.id, "sdk", { type: "result", subtype: "error_during_execution", is_error: true, session_id: "cli-1" });
    await appendSessionEvent(row.id, "status", { status: "idle" });
    vi.useFakeTimers();
    const adopted = await adoptedAfterRestart(new LiveSession(row.id, async () => testSpec(), { query: new ScriptedCli().fn }));
    expect(adopted.restVerdict).toEqual({ state: "stalled", line });
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS + ADOPTED_VIEWERS_BACK_MS + 1_000);
    expect(await payloads(row.id, "session_ended")).toEqual([{ by: "afk", idle: true }]);
  });

  it("at adoption, rests stalled a Do whose last turn said nothing, and the park ends it (AFK-9959)", async () => {
    const product = await createProduct(`Adopted wordless Do ${Math.random().toString(36).slice(2)}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "The work", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do");
    await appendSessionEvent(row.id, "status", { status: "running" });
    await appendSessionEvent(row.id, "sdk", { type: "result", subtype: "error_during_execution", is_error: true, session_id: "cli-1" });
    await appendSessionEvent(row.id, "status", { status: "idle" });
    vi.useFakeTimers();
    const adopted = await adoptedAfterRestart(new LiveSession(row.id, async () => testSpec(), { query: new ScriptedCli().fn }));
    expect(adopted.restVerdict).toEqual({ state: "stalled", line: WORDLESS_LINE });
    await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS + ADOPTED_VIEWERS_BACK_MS + 1_000);
    expect(await payloads(row.id, "ask_nudged")).toEqual([]);
    expect(await payloads(row.id, "session_ended")).toEqual([{ by: "afk", parked: "stalled" }]);
  });

  it("at adoption, leaves a role whose compacted turn carried the rest it began on with that rest", async () => {
    const product = await createProduct(`Adopted carried ${Math.random().toString(36).slice(2)}`);
    const row = await createSession("product", product.id, "Security", "ops_manager");
    await appendSessionEvent(row.id, "status", { status: "running" });
    await appendSessionEvent(row.id, "sdk", { type: "system", subtype: "compact_boundary", session_id: "cli-1" });
    await appendSessionEvent(row.id, "sdk", { type: "result", subtype: "success", session_id: "cli-1" });
    await appendSessionEvent(row.id, "status", { status: "idle" });
    await appendSessionEvent(row.id, "rest", { state: "waiting", line: "Waiting on AFK-1's build", carried: true, startedBy: "compacted" });
    vi.useFakeTimers();
    const adopted = await adoptedAfterRestart(new LiveSession(row.id, async () => testSpec(), { query: new ScriptedCli().fn }));
    expect(adopted.restVerdict).toMatchObject({ state: "waiting", line: "Waiting on AFK-1's build" });
    expect((await payloads(row.id, "rest")).map((r) => r.startedBy)).toEqual(["compacted"]);
  });

  /*
   * AFK-8272: an exploration at product altitude idle on such a rest ends
   * the same way, and the end is not a person's, so it keeps its place.
   */
  it("ends an exploration an hour after it rests waiting on nothing, leaving its standing", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await waitingOn(cli, session, false);
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS - 60_000);
    expect(cli.promptStreamEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true }]);
    const [standing] = await explorationStandings({ ids: [id] });
    expect(standing.endedByYou).toBe(false);
  });

  it("ends an exploration resting stalled an hour after the rest", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    vi.mocked(classifyRest).mockResolvedValue({ state: "stalled", line: "stopped mid-plan" });
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    cli.push(said("I stopped here."));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.restVerdict?.state).toBe("stalled");
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS + 1_000);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true }]);
    const [standing] = await explorationStandings({ ids: [id] });
    expect(explorationPlace(standing, 0)).toBe("open");
  });

  it("spares an exploration with a viewer on it, and asks again an hour on", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await waitingOn(cli, session, false);
    session.addViewer();
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS * 1.5);
    expect(cli.promptStreamEnded).toBe(false);
    expect(await payloads(id, "session_ended")).toEqual([]);
    expect(session.turnEnds.atRest.armed("idle")).toBe(true);
  });

  /*
   * AFK-14835: a client's exploration is ended as a product's is. Main never
   * ended one, since nothing saved a peer's message for its next turn; a
   * peer's message now is (`peerReaderOf`), so the old expectation went.
   * The guard reads it as reporting back, as it reads a product's: at main
   * its `waiting` rest on no task was lifted to `needs_you`, so it never
   * rested `waiting` at all. A client's conversation reader stays out.
   */
  async function atClient(cli: ScriptedCli) {
    const record = await createSession("client", PERSONAL_CLIENT_ID, "a client exploration");
    return { id: record.id, session: new LiveSession(record.id, async () => testSpec(), { query: cli.fn }) };
  }

  it("ends a client's exploration an hour after it rests waiting on nothing, its verdict left standing", async () => {
    vi.mocked(classifyRest).mockImplementation(async (turn) => guardAll({ state: "waiting", line: "Waiting on AFK-2's Do" }, turn));
    const cli = new ScriptedCli();
    const { id, session } = await atClient(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    cli.push(said("Filed AFK-2; waiting on its Do."));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(restCalls().at(-1)?.[0]).toMatchObject({ reportsBack: true });
    expect(session.restVerdict).toEqual({ state: "waiting", line: "Waiting on AFK-2's Do" });
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS - 60_000);
    expect(cli.promptStreamEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true }]);
  });

  it.each([
    { name: "said nothing", text: null, line: WORDLESS_LINE },
    { name: "whose verdict came back with none", text: "Filed AFK-2.", line: UNJUDGED_LINE },
  ])("rests a client's exploration stalled on a turn that $name, and ends it an hour on", async ({ text, line }) => {
    vi.mocked(classifyRest).mockResolvedValue(null);
    const cli = new ScriptedCli();
    const { id, session } = await atClient(cli);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    if (text) cli.push(said(text));
    else cli.push({ type: "assistant", session_id: "cli-1", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }] } } as unknown as SDKMessage);
    await vi.advanceTimersByTimeAsync(5);
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.restVerdict).toEqual({ state: "stalled", line });
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS + 60_000);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true }]);
  });

  it("leaves a client's conversation reader out, as a role's session asking stays out of the asking end", () => {
    const at = (altitude: "product" | "client", job: SessionJob) => ({ altitude, attachId: "x", job, mode: null });
    expect([idlesOn(at("client", "explore")), exploresOn(at("client", "explore"))]).toEqual([true, true]);
    expect([idlesOn(at("client", "conversation")), exploresOn(at("client", "conversation"))]).toEqual([false, false]);
    expect([idlesOn(at("product", "ops_manager")), exploresOn(at("product", "ops_manager"))]).toEqual([true, false]);
  });

  /* AFK-14833: afk may end a client's exploration to make room on its cell, though the idle hold leaves it, and spares it as it spares one on a product. */
  it.each([
    { name: "a landing's check", roomFor: { ref: null, job: "check" } },
    { name: "a Do", roomFor: { ref: "AFK-12", job: "do" } },
  ])("ends a client's exploration idle on nothing at once to make room for $name", async ({ roomFor }) => {
    const cli = new ScriptedCli();
    const record = await createSession("client", PERSONAL_CLIENT_ID, "a client exploration");
    const session = new LiveSession(record.id, async () => testSpec(), { query: cli.fn });
    await waitingOn(cli, session, false);
    expect(await session.mayEndForRoom()).toBe(true);
    expect(await session.endForRoom(roomFor)).toBe(true);
    await drain();
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(record.id, "session_ended")).toEqual([{ by: "afk", idle: true, roomFor }]);
  });

  it.each([
    { name: "a viewer on it", spare: (session: LiveSession) => void session.addViewer(), task: false },
    { name: "a Do asking it", spare: (session: LiveSession) => void session.revivedBy.add("do-1"), task: false },
    { name: "a real task", spare: () => {}, task: true },
  ])("spares a client's exploration with $name from an end for room", async ({ spare, task }) => {
    const cli = new ScriptedCli();
    const record = await createSession("client", PERSONAL_CLIENT_ID, "a client exploration");
    const session = new LiveSession(record.id, async () => testSpec(), { query: cli.fn });
    await waitingOn(cli, session, task);
    spare(session);
    expect(await session.endForRoom({ ref: null, job: "check" })).toBe(false);
    await drain();
    expect(cli.promptStreamEnded).toBe(false);
    expect(await payloads(record.id, "session_ended")).toEqual([]);
  });

  it("ends a client's exploration asking a person to make room, marked asking", async () => {
    const { id, cli, session } = await askingAtRest({ altitude: "client", attachId: PERSONAL_CLIENT_ID });
    expect(await session.endForRoom({ ref: null, job: "check" })).toBe(true);
    await drain();
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true, asking: true, roomFor: { ref: null, job: "check" } }]);
  });

  /*
   * What of its own holds a role up is read when the hold fires, and spares
   * it for another hour: a usage window, the sitting it presents, a viewer,
   * and a read of what holds it that fails.
   */
  it.each([
    { name: "under a usage window", hold: async (id: string) => markSessionLimited(id, "acct-1", new Date(Date.now() + 3 * ROLE_WARM_MS).toISOString()) },
    {
      name: "presenting the product's open sitting",
      hold: async (id: string, productId: string) => markSittingBriefed((await createDeck(productId)).id, id),
    },
    { name: "with a viewer on it", hold: async (_id: string, _p: string, session: LiveSession) => void session.addViewer() },
    { name: "whose taken findings fail to read", hold: async () => void (storeOut.findings = true) },
  ])("spares one $name, and asks again an hour on", async ({ hold }) => {
    const { product, id, cli, session } = await roleAtRest(IDLE_WAITING);
    try {
      await hold(id, product.id, session);
      await vi.advanceTimersByTimeAsync(ROLE_WARM_MS * 1.5);
      expect(cli.promptStreamEnded).toBe(false);
      expect(await payloads(id, "session_ended")).toEqual([]);
      expect(session.turnEnds.atRest.armed("idle")).toBe(true);
    } finally {
      storeOut.findings = false;
    }
  });

  /*
   * A session that came to such a rest before the install carrying the hold
   * is adopted by a server that arms it from that rest, so it ends at once.
   */
  it("ends one adopted past the hour once viewers could be back", async () => {
    const { id, session } = await roleAtRest(IDLE_WAITING, ROLE_WARM_CONTEXT + 190_000);
    await drain();
    vi.setSystemTime(Date.now() + ROLE_WARM_MS * 6);
    const adopted = await adoptedAfterRestart(session);
    await vi.advanceTimersByTimeAsync(ADOPTED_VIEWERS_BACK_MS - 1_000);
    expect(await payloads(id, "session_ended")).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(adopted.turnEnds.atRest.armed("idle")).toBe(false);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true }]);
  });

  /*
   * AFK-8272: an exploration that rested so before the install, adopted
   * past the hour, is spared by a person whose page reconnects inside the
   * adoption's window, and ends once nobody is back.
   */
  it.each([
    { name: "ends an exploration adopted past the hour with nobody back", viewer: false },
    { name: "spares an exploration adopted past the hour whose viewer is back inside the window", viewer: true },
  ])("$name", async ({ viewer }) => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await waitingOn(cli, session, false);
    await drain();
    vi.setSystemTime(Date.now() + ROLE_WARM_MS * 6);
    const adopted = await adoptedAfterRestart(session);
    await vi.advanceTimersByTimeAsync(ADOPTED_VIEWERS_BACK_MS / 2);
    if (viewer) adopted.addViewer();
    await vi.advanceTimersByTimeAsync(ADOPTED_VIEWERS_BACK_MS);
    expect(await payloads(id, "session_ended")).toEqual(viewer ? [] : [{ by: "afk", idle: true }]);
    expect(adopted.turnEnds.atRest.armed("idle")).toBe(viewer);
  });

  /**
   * A session run to a rest that asks a person (AFK-13839), with that person
   * in the turn so afk's ask nudge stays out of it: an exploration at product
   * altitude unless `at` names another row.
   */
  async function askingAtRest(at?: { altitude: "product" | "client"; attachId: string; job?: Parameters<typeof createSession>[3] }) {
    const cli = new ScriptedCli();
    const record = at ? await createSession(at.altitude, at.attachId, "asking", at.job) : null;
    const { id, session } = record ? { id: record.id, session: new LiveSession(record.id, async () => testSpec(), { query: cli.fn }) } : await makeSession(cli);
    vi.mocked(classifyRest).mockResolvedValue({ state: "needs_you", line: "Which of the two layouts?" });
    await session.start({ text: "go" });
    session.markUserPresent();
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    cli.push(said("Which of the two layouts do you want, A or B?"));
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.restVerdict?.state).toBe("needs_you");
    return { id, cli, session };
  }

  /*
   * AFK-13839: an exploration asking a person is ended an hour after the
   * rest, marked asking, and stays in Open waiting on you, so a reply
   * revives it.
   */
  it("ends an exploration an hour after it rests asking a person, leaving it in Open", async () => {
    const { id, cli } = await askingAtRest();
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS - 60_000);
    expect(cli.promptStreamEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true, asking: true }]);
    const [standing] = await explorationStandings({ ids: [id] });
    expect(standing.endedByYou).toBe(false);
    expect(explorationPlace(standing, 0)).toBe("open");
  });

  it("spares an exploration asking with a viewer on it, and asks again an hour on", async () => {
    const { id, cli, session } = await askingAtRest();
    session.addViewer();
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS * 1.5);
    expect(cli.promptStreamEnded).toBe(false);
    expect(await payloads(id, "session_ended")).toEqual([]);
    expect(session.turnEnds.atRest.armed("idle")).toBe(true);
  });

  it("never ends a role's session asking a person", async () => {
    const product = await createProduct(`Asking role ${Math.random().toString(36).slice(2)}`);
    const { id, cli, session } = await askingAtRest({ altitude: "product", attachId: product.id, job: "ops_manager" });
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS * 3);
    expect(cli.promptStreamEnded).toBe(false);
    expect(await payloads(id, "session_ended")).toEqual([]);
    expect(session.turnEnds.atRest.armed("idle")).toBe(false);
  });

  /*
   * AFK-14835: a client's exploration asking a person is ended as a
   * product's is, an hour on, marked asking, and spared by a viewer. Main
   * never ended one, which the old case here held.
   */
  it("ends a client's exploration an hour after it rests asking a person", async () => {
    const { id, cli } = await askingAtRest({ altitude: "client", attachId: PERSONAL_CLIENT_ID });
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS - 60_000);
    expect(cli.promptStreamEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true, asking: true }]);
  });

  it("spares a client's exploration asking with a viewer on it, and asks again an hour on", async () => {
    const { id, cli, session } = await askingAtRest({ altitude: "client", attachId: PERSONAL_CLIENT_ID });
    session.addViewer();
    await vi.advanceTimersByTimeAsync(ROLE_WARM_MS * 1.5);
    expect(cli.promptStreamEnded).toBe(false);
    expect(await payloads(id, "session_ended")).toEqual([]);
    expect(session.turnEnds.atRest.armed("idle")).toBe(true);
  });

  /*
   * What `idleHeld` reads spares a client's exploration as it spares a
   * product's; a client has no sitting, so none is read for it.
   */
  it("spares a client's exploration whose taken findings fail to read, and asks again an hour on", async () => {
    const { id, cli, session } = await askingAtRest({ altitude: "client", attachId: PERSONAL_CLIENT_ID });
    try {
      storeOut.findings = true;
      await vi.advanceTimersByTimeAsync(ROLE_WARM_MS * 1.5);
      expect(cli.promptStreamEnded).toBe(false);
      expect(await payloads(id, "session_ended")).toEqual([]);
      expect(session.turnEnds.atRest.armed("idle")).toBe(true);
    } finally {
      storeOut.findings = false;
    }
  });

  it("ends a client's exploration asking at once to make room, marked asking", async () => {
    const { id, cli, session } = await askingAtRest({ altitude: "client", attachId: PERSONAL_CLIENT_ID });
    expect(await session.endForRoom({ ref: "AFK-12", job: "do" })).toBe(true);
    await drain();
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true, asking: true, roomFor: { ref: "AFK-12", job: "do" } }]);
  });

  it("ends an exploration asking at once to make room, marked asking", async () => {
    const { id, cli, session } = await askingAtRest();
    expect(await session.endForRoom({ ref: "AFK-12", job: "do" })).toBe(true);
    await drain();
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true, asking: true, roomFor: { ref: "AFK-12", job: "do" } }]);
  });

  it("never ends a role asking to make room", async () => {
    const product = await createProduct(`Asking role for room ${Math.random().toString(36).slice(2)}`);
    const { id, session } = await askingAtRest({ altitude: "product", attachId: product.id, job: "ops_manager" });
    expect(await session.endForRoom({ ref: "AFK-12", job: "do" })).toBe(false);
    expect(await payloads(id, "session_ended")).toEqual([]);
  });

  it("ends an exploration adopted asking past the hour once viewers could be back", async () => {
    const { id, session } = await askingAtRest();
    await drain();
    vi.setSystemTime(Date.now() + ROLE_WARM_MS * 6);
    const adopted = await adoptedAfterRestart(session);
    await vi.advanceTimersByTimeAsync(ADOPTED_VIEWERS_BACK_MS - 1_000);
    expect(await payloads(id, "session_ended")).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(adopted.turnEnds.atRest.armed("idle")).toBe(false);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", idle: true, asking: true }]);
  });
});
