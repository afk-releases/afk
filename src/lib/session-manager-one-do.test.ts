/**
 * One Do on a todo at a time, and closing a todo ends its live Do.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334, AFK-7066). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { BY_PLATFORM } from "./domain/todos";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queue } from "./order-testing";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { peerMessages } from "@/lib/peer-messages";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives } from "@/lib/session-revives";
import { sessionStarts } from "@/lib/session-starts";
import { DoRefused } from "@/lib/reach-run";
import { untoldDoMessagesFor } from "@/lib/store/bound/do-messages";
import { createProduct, setTodoOnActivity, setTodoWait, getTodo, getProduct } from "@/lib/store/bound/products";
import { createSession, appendSessionEvent, getSession, setSessionCliId, listSessionsFor } from "@/lib/store/bound/sessions";
import { fileHold, createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { claimDo } from "@/lib/store/bound/leases";
import { recordSessionStatus } from "@/lib/store/bound/sessions";
import { liveTodoSessions } from "@/lib/ready";
import { sideDoorTools } from "@/lib/tools/side-door";
import { closeDone } from "@/lib/ask-close";
import { PATCH as patchTodo } from "@/app/api/todos/[id]/route";
import { POST as bulkTodos } from "@/app/api/todos/bulk/route";
import { spareForAdoption } from "./session-boot-sweep";
import { routeHeard } from "@/lib/adoption-grace";
import { BY_HUMAN } from "@/lib/domain/todos";
import {
  initMessage,
  resultMessage,
  ScriptedCli,
  testSpec,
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
 * AFK-800. AFK-637, AFK-771 and AFK-800 itself each had two Dos at once,
 * their rows written within 130 ms: a freed slot set off two ready-sweep
 * ticks, or a tick and a Start, in separate bundles — each with its own copy
 * of this module, and of the claim AFK-654 put on it. One Do runs on a todo
 * at a time now, however it would come up: a start, a revive, an adoption.
 */
describe("one Do on a todo at a time", () => {
  let n = 0;
  let spawned: ScriptedCli[];
  const realFactory = sessionManager.liveSession;
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;

  function scripted(id: string): LiveSession {
    const cli = new ScriptedCli();
    spawned.push(cli);
    return new LiveSession(id, async () => testSpec(), {
      query: (params) => {
        const q = cli.fn(params);
        cli.push(initMessage(`cli-${id}`));
        return q;
      },
    });
  }

  beforeEach(() => {
    spawned = [];
    sessionManager.liveSession = (id) => scripted(id);
  });

  afterEach(async () => {
    sessionManager.liveSession = realFactory;
    spareForAdoption([]);
  });

  async function aTodo() {
    const product = await createProduct(`One Do ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    return await createTodo(product.id, "Work", BY_HUMAN);
  }

  async function dosOn(todoId: string) {
    return (await listSessionsFor("todo", todoId)).filter((s) => s.mode === "do");
  }

  function liveDosOn(rows: { id: string }[]) {
    return rows.filter((r) => {
      const s = live.get(r.id);
      return s && s.status !== "ended" && s.status !== "error";
    });
  }

  /** A Do on the todo that has ended, as a parked card's has, with a resume handle. */
  async function aParkedDoOn(todoId: string) {
    await setTodoOnActivity(BY_PLATFORM, todoId, true);
    const row = await createSession("todo", todoId, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    // Its row reads ended, as an ended session's does, so the store's claim
    // (AFK-1066) sees it gone.
    await recordSessionStatus(row.id, "ended");
    return row;
  }

  it("starts one Do when the sweep's copy of the manager and a route's start the same todo at once", async () => {
    const todo = await aTodo();
    await queue([todo.id]);
    // The route's copy: a second load of the module, as a separate bundle
    // holds one, sharing only what is on `globalThis`.
    vi.resetModules();
    const other = (await import("@/lib/session-manager")).sessionManager;
    other.liveSession = (id) => scripted(id);
    const otherStarts = (await import("@/lib/session-starts")).sessionStarts;
    const outcomes = await Promise.allSettled([
      sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { fromSweep: true }),
      otherStarts.startTodoSession(todo.id, undefined, "do"),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const refused = outcomes.find((o) => o.status === "rejected") as PromiseRejectedResult;
    expect((refused.reason as Error).message).toMatch(new RegExp(`^a Do is already starting on ${todo.ref}$`));
    expect(await dosOn(todo.id)).toHaveLength(1);
  });

  it("refuses a Start while the todo's Do is live, saying which session it is", async () => {
    const todo = await aTodo();
    const first = await sessionStarts.startTodoSession(todo.id, undefined, "do");
    const second = sessionStarts.startTodoSession(todo.id, undefined, "do");
    await expect(second).rejects.toBeInstanceOf(DoRefused);
    await expect(second).rejects.toThrow(`${todo.ref} already has a live Do (session ${first.id})`);
    expect(await dosOn(todo.id)).toHaveLength(1);
  });

  it("refuses a Start while the todo's Do is coming back after a restart", async () => {
    const todo = await aTodo();
    const parked = await aParkedDoOn(todo.id);
    spareForAdoption([parked.id]);
    routeHeard();
    await expect(sessionStarts.startTodoSession(todo.id, undefined, "do")).rejects.toThrow(
      `${todo.ref}'s Do (session ${parked.id}) is coming back after a restart`,
    );
    expect(await dosOn(todo.id)).toHaveLength(1);
  });

  it("brings up one Do when a revive of the parked one races a fresh Start", async () => {
    const todo = await aTodo();
    const parked = await aParkedDoOn(todo.id);
    await Promise.allSettled([
      sessionRevives.resume(parked.id, { text: "Carry on" }),
      sessionStarts.startTodoSession(todo.id, undefined, "do"),
    ]);
    expect(liveDosOn(await dosOn(todo.id))).toHaveLength(1);
  });

  it("takes a parked Do over on Start a fresh Do, and never revives the old one beside it", async () => {
    const todo = await aTodo();
    const parked = await aParkedDoOn(todo.id);
    // Start a fresh Do (AFK-11146): a plain Start revives the parked Do.
    const fresh = await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { fresh: true });
    // Not by the user's message, nor a peer's: the CLI's own send reaches the live one.
    await expect(sessionRevives.resume(parked.id, { text: "Are you there?" })).rejects.toBeInstanceOf(DoRefused);
    const name = `${(await getProduct(todo.productId))!.slug}/do/${todo.ref}`;
    expect(await peerMessages.deliverToParked("x/role/X-1", name, "hi")).toBe(false);
    // Nor once the new one has ended too: it took the todo over.
    spawned.at(-1)!.close();
    expect(await until(() => fresh.status === "ended")).toBe(true);
    await expect(sessionRevives.resume(parked.id, { text: "Are you there?" })).rejects.toThrow(
      `session ${parked.id} is not ${todo.ref}'s Do any more — session ${fresh.id} took it over`,
    );
    expect(liveDosOn(await dosOn(todo.id))).toHaveLength(0);
  });

  /**
   * AFK-1066: a Do another server runs, which this one's live map and boot
   * know nothing of, as on a hub whose leader is changing hands. Only the
   * store's claim sees it.
   */
  async function anotherServersDoOn(todoId: string) {
    const row = await createSession("todo", todoId, "Do", "do");
    await recordSessionStatus(row.id, "running");
    expect(await claimDo(todoId, row.id)).toBeNull();
    return row;
  }

  it("refuses a Start while another server's Do on the todo is live, by the store's claim (AFK-1066)", async () => {
    const todo = await aTodo();
    const theirs = await anotherServersDoOn(todo.id);
    await expect(sessionStarts.startTodoSession(todo.id, undefined, "do")).rejects.toThrow(
      `${todo.ref} already has a live Do (session ${theirs.id})`,
    );
    expect(spawned).toHaveLength(0);
    // The refused start's row never ran, and reads ended rather than live.
    const rows = await dosOn(todo.id);
    expect(rows.filter((r) => r.id !== theirs.id).map((r) => r.status)).toEqual(["ended"]);
  });

  it("refuses a revive while another server's Do holds the todo, and lets it once that Do ends (AFK-1066)", async () => {
    const todo = await aTodo();
    const theirs = await anotherServersDoOn(todo.id);
    const parked = await aParkedDoOn(todo.id);
    await expect(sessionRevives.resume(parked.id, { text: "Carry on" })).rejects.toThrow(
      `${todo.ref} already has a live Do (session ${theirs.id})`,
    );
    await recordSessionStatus(theirs.id, "ended");
    await sessionRevives.resume(parked.id, { text: "Carry on" });
    expect(liveDosOn(await dosOn(todo.id)).map((r) => r.id)).toEqual([parked.id]);
  });

  it("leaves a parked Do's wait standing where a peer's message cannot revive it (AFK-1104)", async () => {
    const todo = await aTodo();
    const theirs = await anotherServersDoOn(todo.id);
    await aParkedDoOn(todo.id);
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: "the other half" });
    const before = (await getTodo(todo.id))!;
    const name = `${(await getProduct(todo.productId))!.slug}/do/${todo.ref}`;
    // Refused before anything is saved: the store's claim names another
    // server's live Do (AFK-1649), and the CLI's own send reaches that one.
    expect(theirs.id).toBeTruthy();
    expect(await peerMessages.deliverToParked("x/role/X-1", name, "Done my half.")).toBe(false);
    expect(await untoldDoMessagesFor(todo.id)).toEqual([]);
    expect(spawned).toHaveLength(0);
    expect(await getTodo(todo.id)).toMatchObject({ waitOn: before.waitOn, restWhy: "the other half" });
  });

  it("sends away a runner whose todo already has a live Do, as after a revive", async () => {
    const todo = await aTodo();
    const stray = await aParkedDoOn(todo.id);
    const current = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(current.id, `cli-${current.id}`);
    await appendSessionEvent(current.id, "session_ended", { by: "finished" });
    await sessionRevives.resume(current.id, { text: "Carry on" });
    expect(await sessionStarts.adopt(stray.id, {} as never, false)).toBe(false);
    expect(await eventTypes(stray.id)).toContain("do_refused");
    expect(liveDosOn(await dosOn(todo.id)).map((r) => r.id)).toEqual([current.id]);
  });
});

/**
 * AFK-804: a Do outlived its todo. Another Do closed AFK-771 and the closed
 * card left Activity, but the second Do on it stayed live and idle, holding
 * one of afk's Do slots for eight hours. Every close now ends the todo's live
 * Dos, by every path there is, as the Do's own close always ended it: at
 * once when idle, after the turn's result when mid-turn.
 */
describe("closing a todo ends its live Do (AFK-804)", () => {
  const map = () => (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
  const cleanup: string[] = [];
  afterEach(() => {
    for (const id of cleanup.splice(0)) map().delete(id);
  });

  async function liveDo(todoId: string, opts: { midTurn?: boolean } = {}) {
    const cli = new ScriptedCli();
    const row = await createSession("todo", todoId, "Do", "do");
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    map().set(row.id, session);
    cleanup.push(row.id);
    await session.start({ text: "do the thing" });
    cli.push(initMessage("cli-1"));
    if (!opts.midTurn) {
      cli.push(resultMessage());
      expect(await until(() => session.status === "idle")).toBe(true);
    } else {
      expect(await until(() => session.status === "running")).toBe(true);
    }
    return { id: row.id, session, cli };
  }

  async function aTodo() {
    const product = await createProduct(`Close ends Do ${Math.random()}`);
    return { product, todo: await createTodo(product.id, "the work", BY_HUMAN) };
  }

  const closeTool = (tools: { name: string; run: (a: never) => unknown }[]) => tools.find((t) => t.name === "close_todo")!;

  type Close = (todo: { id: string; ref: string; productId: string }) => Promise<unknown>;
  // Who closed it, as the line names them: the closing session by its ref.
  const paths: [string, Close, string | RegExp][] = [
    [
      "another session's close_todo",
      async (todo) => {
        const other = await createSession("product", todo.productId, "an exploration");
        return await closeTool(sideDoorTools(todo.productId, other.id)).run({ todo_id: todo.ref } as never);
      },
      /^TODO-\d+$/,
    ],
    [
      "the todo pane",
      async (todo) =>
        await patchTodo(
          new Request(`http://x/api/todos/${todo.id}`, { method: "PATCH", body: JSON.stringify({ state: "closed" }) }),
          { params: Promise.resolve({ id: todo.id }) },
        ),
      "you",
    ],
    [
      "the bulk close",
      async (todo) =>
        await bulkTodos(
          new Request("http://x/api/todos/bulk", { method: "POST", body: JSON.stringify({ ids: [todo.id], state: "closed" }) }),
        ),
      "you",
    ],
  ];

  for (const [path, close, closer] of paths) {
    it(`ends an idle Do at once when ${path} closes its todo, and says who closed it`, async () => {
      const { todo } = await aTodo();
      const { id, session, cli } = await liveDo(todo.id);
      await close(todo);
      expect((await getTodo(todo.id))!.state).toBe("closed");
      expect(await until(() => cli.promptStreamEnded)).toBe(true);
      cli.close();
      expect(await until(() => session.status === "ended")).toBe(true);
      expect(await payloads(id, "session_ended")).toEqual([
        expect.objectContaining({ by: "closed", todo: todo.ref, outcome: "done", closer: expect.stringMatching(closer) }),
      ]);
      expect(await liveTodoSessions(liveSessions.listLive())).not.toContainEqual(expect.objectContaining({ sessionId: id }));
    });

    it(`ends a mid-turn Do only once its turn's result lands when ${path} closes its todo`, async () => {
      const { todo } = await aTodo();
      const { session, cli } = await liveDo(todo.id, { midTurn: true });
      await close(todo);
      expect(await until(() => cli.promptStreamEnded, 50)).toBe(false);
      expect(session.status).toBe("running");
      cli.push(resultMessage());
      expect(await until(() => cli.promptStreamEnded)).toBe(true);
    });
  }

  it("ends the Do on an ask its check closes", async () => {
    const { product, todo } = await aTodo();
    const hold = (await fileHold({
      productId: product.id,
      hold: "ask",
      title: "Stripe test key",
      body: "",
      action: "mint a key; write it to platform-secrets-prod as shop-stripe",
      check: { kind: "key_vault_secret", vault: "platform-secrets-prod", secret: "shop-stripe" },
      filedBy: { creator: "agent" },
      forTodos: [todo.ref],
    })).hold;
    const idle = await liveDo(hold.id);
    const closed = await closeDone(hold.ref, { world: { check: { run: async () => ({ passed: true }) }, lifted: () => {} } });
    expect(closed.closed).toBe(true);
    expect(await until(() => idle.cli.promptStreamEnded)).toBe(true);
    expect(await payloads(idle.id, "session_ended")).toEqual([expect.objectContaining({ by: "closed", closer: "its check" })]);
  });

  it("ends a Do woken only to answer", async () => {
    const { todo } = await aTodo();
    const { session, cli } = await liveDo(todo.id);
    session.wokenByRoute = true;
    await setTodoState(BY_PLATFORM, todo.id, "closed", "wont_do", "user");
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
  });

  it("leaves a Do closing its own todo to end as it always has, with no close line of its own", async () => {
    const { todo } = await aTodo();
    const { id, session, cli } = await liveDo(todo.id, { midTurn: true });
    // What the harness surface hands the side door: its own close finishes it.
    const tools = sideDoorTools(todo.productId, id, undefined, (t) => {
      if (t.id === todo.id) session.endAfterTurn();
    });
    await closeTool(tools).run({ todo_id: todo.ref } as never);
    expect(await until(() => cli.promptStreamEnded, 50)).toBe(false);
    cli.push(resultMessage());
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    expect(await eventTypes(id)).not.toContain("session_ended");
  });

  /* A Do the user stopped, left idle, then closed: the CLI's last result is
     the stopped turn's error, and its stream throws it as it ends. That is
     the end asked for, not a crash. */
  it("ends a stopped Do as ended, not as an error, when its todo is closed", async () => {
    const { todo } = await aTodo();
    const { id, session, cli } = await liveDo(todo.id);
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done", "user");
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    cli.fail(new Error("Claude Code returned an error result: [ede_diagnostic] result_type=user"));
    expect(await until(() => session.status === "ended")).toBe(true);
    expect((await getSession(id))!.status).toBe("ended");
    expect(await eventTypes(id)).not.toContain("error");
  });

  it("still reads a CLI that dies mid-turn while finishing as an error", async () => {
    const { todo } = await aTodo();
    const { session, cli } = await liveDo(todo.id, { midTurn: true });
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done", "user");
    cli.fail(new Error("process died"));
    expect(await until(() => session.status === "error")).toBe(true);
  });

  it("ends nothing on a reopen, nor a Do on another todo", async () => {
    const { todo } = await aTodo();
    const { todo: neighbour } = await aTodo();
    const { cli } = await liveDo(todo.id);
    await setTodoState(BY_PLATFORM, neighbour.id, "closed");
    await setTodoState(BY_PLATFORM, todo.id, "open");
    expect(await until(() => cli.promptStreamEnded, 50)).toBe(false);
  });
});
