/**
 * Screen control, revives, a card the CLI still waits on, and whose
 * presence keeps a card live.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334, AFK-7066). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { BY_PLATFORM } from "./domain/todos";
import { isLiveStatus } from "./domain/sessions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HANDED_BACK_NOTE, ensureScreen, hasControl, isWaiting, listScreens, registerScreen } from "./screens";
import { registerSimulator, stopSimulator } from "./simulators";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { peerMessages } from "@/lib/peer-messages";
import { noteOwner } from "@/lib/session-events";
import { sessionManager } from "@/lib/session-manager";
import { NOTHING_OWED, RUNNER_REVIVE, sessionRevives } from "@/lib/session-revives";
import { isReviving } from "@/lib/revives-in-flight";
import { answerDelivery } from "@/lib/answer-delivery";
import { CUT_OFF_CALL } from "@/lib/wakes";
import { defTool } from "@/lib/harness-tool";
import { toolSet } from "@/lib/mcp-rpc";
import { doSessionHooks } from "@/lib/session-hooks";
import { platformText } from "@/lib/platform-text";
import { answerDeferredQuestion, deferQuestion, holdQuestion, settleHeldQuestion, untoldHeldAnswersFor } from "@/lib/store/bound/deferred-questions";
import { sessionStarts } from "@/lib/session-starts";
import { LOST_REVIVE_WAIT, reachRun } from "@/lib/reach-run";
import { filerReach } from "@/lib/filer-reach";
import { questionRoutes } from "@/lib/question-routes";
import { Transcript } from "@/lib/transcript";
import { untoldDoMessagesFor } from "@/lib/store/bound/do-messages";
import { createProduct, setTodoOnActivity, setTodoWait, getTodo, getProduct, markWaitMet } from "@/lib/store/bound/products";
import { createSession, appendSessionEvent, getSession, setSessionCliId, setSessionRunner, setSessionStatus, listSessionEvents } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { claimDo } from "@/lib/store/bound/leases";
import { recordSessionStatus, sessionsDiedUnrevived } from "@/lib/store/bound/sessions";
import { liveTodoSessions } from "@/lib/ready";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { hashToken, RUNNER_WATCH, RunnerLink } from "./runner-link";
import { RUNNER_PROTOCOL, RUNNER_STOPPED_LINE } from "./runner-protocol";
import { movedLine as movedLineOf } from "./cells/moves";
import { notePressure } from "./cells/pressure";
import { noteDisk } from "./cells/disk-full";
import { diskEndLine } from "./cells/disk-words";
import { recordKillSwitch } from "./kill-switch";
import { createVerification, getVerification, startVerification } from "./store/bound/verifications";
import { recordVerify } from "./verify";
import { roundLost } from "./round-lost";
import { ROUND_GRACE } from "./verify-rounds";
import { reviveDiedBeforeRestart } from "./session-boot-sweep";
import { BY_HUMAN } from "@/lib/domain/todos";
import {
  initMessage,
  resultMessage,
  ScriptedCli,
  testSpec,
  makeSession,
  drain,
  until,
  eventTypes,
  payloads,
  factsOf,
  card,
  running,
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
// A stalled session's move (AFK-3602) as its cell would have heard it: no cell runs here, so the move is the end the hub makes of it.
vi.mock("./cells/sessions", async (real) => {
  const cells = await real<typeof import("./cells/sessions")>();
  return {
    ...cells,
    moveDiskFull: async (sessionId: string, words: string) => {
      const { sessionRevives: revives } = await import("@/lib/session-revives");
      const { movedLine } = await import("./cells/moves");
      const at = new Date().toISOString();
      const asksBytes = 2 * 1024 ** 3;
      await revives.podEnded({ key: `${sessionId}/disk_full/${at}`, session: sessionId, reason: "disk_full", at, limitBytes: null, message: words }, { sessionId, reason: "disk_full", message: words, asksBytes, never: null, line: movedLine("disk_full", words, asksBytes) });
      return true;
    },
    movePressured: async (sessionId: string, words: string) => {
      const { sessionRevives: revives } = await import("@/lib/session-revives");
      const { movedLine } = await import("./cells/moves");
      const at = new Date().toISOString();
      const asksBytes = 2.5 * 1024 ** 3;
      await revives.podEnded({ key: `${sessionId}/pressure/${at}`, session: sessionId, reason: "pressure", at, limitBytes: null, message: words }, { sessionId, reason: "pressure", message: words, asksBytes, never: null, line: movedLine("pressure", words, asksBytes) });
      return true;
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
 * The hold (AFK-613): while the user has control of a session's browser,
 * its `mcp__playwright__*` calls wait in a `PreToolUse` hook, and only Hand
 * back lets them go, telling the session however it is placed.
 */
describe("screen control", () => {
  function playwrightHook(cli: ScriptedCli) {
    const matcher = cli.options.hooks!.PreToolUse!.find((m) => m.matcher === "^mcp__playwright__")!;
    expect(matcher.timeout).toBeGreaterThanOrEqual(24 * 60 * 60);
    return (tool: string, signal = new AbortController().signal) =>
      matcher.hooks[0](
        { hook_event_name: "PreToolUse", tool_name: tool, tool_input: {}, tool_use_id: "tu-1" } as never,
        "tu-1",
        { signal },
      ) as Promise<{ continue?: boolean; hookSpecificOutput?: { additionalContext?: string } }>;
  }

  it("holds a browser call while the user has control, and Hand back releases it with the note", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    registerScreen(id, 1);
    const hook = playwrightHook(cli);

    // Watching: a call passes straight through, and is the session's last act.
    expect((await hook("mcp__playwright__browser_click")).hookSpecificOutput).toBeUndefined();

    expect(await session.takeScreenControl()).toBe(true);
    expect(hasControl(id)).toBe(true);
    let settled = false;
    const held = hook("mcp__playwright__browser_snapshot").then((out) => {
      settled = true;
      return out;
    });
    expect(await until(() => isWaiting(id))).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    expect(await eventTypes(id)).toContain("screen_waiting");

    expect(await session.handScreenBack()).toBe(true);
    expect((await held).hookSpecificOutput?.additionalContext).toBe(HANDED_BACK_NOTE);
    expect(await payloads(id, "screen_control")).toEqual([{ held: true }, { held: false }]);
    // Once is enough: the next call carries nothing.
    expect((await hook("mcp__playwright__browser_snapshot")).hookSpecificOutput).toBeUndefined();
  });

  it("owes the note to a session mid-turn with nothing held, and tells an idle one in the user's name", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    registerScreen(id, 1);
    const hook = playwrightHook(cli);

    await session.takeScreenControl();
    await session.handScreenBack();
    expect((await hook("mcp__playwright__browser_snapshot")).hookSpecificOutput?.additionalContext).toBe(HANDED_BACK_NOTE);

    await session.takeScreenControl();
    (session as unknown as { status: string }).status = "idle";
    await session.handScreenBack();
    expect(await until(() => cli.prompts.some((p) => p.includes("I've handed your screens back")))).toBe(true);
  });

  it("lets a held call go without the note when the session ends, and has no screen to take without one", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    const hook = playwrightHook(cli);
    expect(await session.takeScreenControl()).toBe(false);
    expect(await listScreens(id)).toEqual([]);

    registerScreen(id, 1);
    await session.takeScreenControl();
    const abort = new AbortController();
    const held = hook("mcp__playwright__browser_click", abort.signal);
    expect(await until(() => isWaiting(id))).toBe(true);
    abort.abort();
    expect((await held).hookSpecificOutput).toBeUndefined();
    expect(isWaiting(id)).toBe(false);
  });
  /** The same hold over a simulator (AFK-611): its `idb` and `simctl` calls go through Bash. */
  function bashHook(cli: ScriptedCli) {
    const matcher = cli.options.hooks!.PreToolUse!.find((m) => m.matcher === "^Bash$")!;
    expect(matcher.timeout).toBeGreaterThanOrEqual(24 * 60 * 60);
    return (command: string) =>
      matcher.hooks[0](
        { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: "tu-2" } as never,
        "tu-2",
        { signal: new AbortController().signal },
      ) as Promise<{ continue?: boolean; hookSpecificOutput?: { additionalContext?: string } }>;
  }

  it("holds the session's idb and simctl calls while the user has control, and nothing else in Bash", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    ensureScreen(id);
    registerSimulator(id, { udid: "AE3A57C0-5DD6-4706-840B-38B9CD0E0B1C", name: "iPhone 16", size: { w: 393, h: 852 } });
    const bash = bashHook(cli);

    expect((await bash("idb ui tap 120 640")).hookSpecificOutput).toBeUndefined();
    const sim = (await listScreens(id)).find((s) => s.kind === "simulator");
    expect(sim).toMatchObject({ name: "iPhone 16", lastAction: { verb: "tapped" } });

    expect(await session.takeScreenControl()).toBe(true);
    expect((await bash("pnpm test")).hookSpecificOutput).toBeUndefined();
    const held = bash(`xcrun simctl --set "$AFK_SIM_SET" io booted screenshot s.png`);
    expect(await until(() => isWaiting(id))).toBe(true);
    expect(await session.handScreenBack()).toBe(true);
    expect((await held).hookSpecificOutput?.additionalContext).toBe(HANDED_BACK_NOTE);
    await stopSimulator(id).catch(() => {});
  });

  it("lets an afk-tool call through, whatever its heredoc says of a simulator (AFK-7505)", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    ensureScreen(id);
    registerSimulator(id, { udid: "AE3A57C0-5DD6-4706-840B-38B9CD0E0B1C", name: "iPhone 16", size: { w: 393, h: 852 } });
    const bash = bashHook(cli);
    const says = "open -a Simulator\nxcrun simctl io booted screenshot s.png\nidb ui tap 1 2";
    // The same words as a command are refused, and held while the user has control.
    expect((await bash("open -a Simulator")).hookSpecificOutput).toMatchObject({ permissionDecision: "deny" });

    expect(await session.takeScreenControl()).toBe(true);
    const call = await bash(`afk-tool add_todo <<'JSON'\n${JSON.stringify({ title: "t", body: says })}\n${says}\nJSON`);
    expect(call.hookSpecificOutput).toBeUndefined();
    expect(isWaiting(id)).toBe(false);
    expect((await listScreens(id)).find((s) => s.kind === "simulator")?.lastAction).toBeNull();
    expect(await session.handScreenBack()).toBe(true);
    await stopSimulator(id).catch(() => {});
  });
});

/** The session each scripted CLI of {@link scriptedLives} was made for, by its id. */
const madeFor = new WeakMap<ScriptedCli, string>();

/** Has each session the manager starts run a scripted CLI of its own, kept in `clis`. */
function scriptedLives(clis: ScriptedCli[]): void {
  sessionManager.liveSession = (id) => {
    const cli = new ScriptedCli();
    madeFor.set(cli, id);
    clis.push(cli);
    return new LiveSession(id, async () => testSpec(), {
      query: (params) => {
        const q = cli.fn(params);
        cli.push(initMessage(`cli-${id}`));
        return q;
      },
    });
  };
}

/**
 * AFK-658. A session whose process went with work in hand — its runner died
 * across a release — is revived
 * at boot under its own row, told what happened, rather than marked error.
 */
describe("reviving a session whose process was lost", () => {
  let n = 0;
  const realFactory = sessionManager.liveSession;
  let clis: ScriptedCli[] = [];

  beforeEach(() => {
    clis = [];
    scriptedLives(clis);
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  async function aLostDo(mode: "do" | "chat" = "do") {
    const product = await createProduct(`A lost product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Build it", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do", mode);
    await setSessionCliId(row.id, `cli-${row.id}`);
    await setSessionStatus(row.id, "running");
    return { todo, row };
  }

  it("revives a mid-turn session on its own conversation, saying its turn was cut off", async () => {
    const { row } = await aLostDo();
    expect(await sessionRevives.reviveLost(row.id, "mid_turn")).toBe(true);
    expect(liveSessions.get(row.id)).toBeDefined();
    expect(await until(() => clis.some((c) => c.prompts.some((p) => p.includes("your last turn was cut off partway"))))).toBe(true);
    expect((await listSessionEvents(row.id)).some((e) => e.type === "runner_lost")).toBe(true);
    // Already live: a second sweep in the same process revives nothing.
    expect(await sessionRevives.reviveLost(row.id, "mid_turn")).toBe(false);
  });

  it("tells one that was waiting on a task that the task's wake will never come", async () => {
    const { row } = await aLostDo();
    await setSessionStatus(row.id, "idle");
    expect(await sessionRevives.reviveLost(row.id, "waiting_on_task")).toBe(true);
    expect(await until(() => clis.some((c) => c.prompts.some((p) => p.includes("its wake will never come"))))).toBe(true);
  });

  /* AFK-673: an origin the route woke, cut off mid-answer. Back, it is
     still only answering — no Do slot, and the put-back still owes it. */
  it("brings back an origin woken to answer as still only answering", async () => {
    const { row } = await aLostDo();
    await appendSessionEvent(row.id, "route_woken", {});
    await appendSessionEvent(row.id, "questions_routed", { todo: "NOPE-1", questions: ["Cap?"] });
    await appendSessionEvent(row.id, "status", { status: "starting" });
    await appendSessionEvent(row.id, "status", { status: "running" });
    expect(await sessionRevives.reviveLost(row.id, "mid_turn")).toBe(true);
    expect(liveSessions.get(row.id)!.wokenByRoute).toBe(true);
    expect(
      (await liveTodoSessions(liveSessions.listLive())).find((s) => s.sessionId === row.id)?.answering,
    ).toBe(true);
  });

  // AFK-3979: a hub's boot revives a Verify lost at a restart, and its round waits.
  it("keeps a Verify round through a boot's revive of its session", async () => {
    const { todo, row: doRow } = await aLostDo();
    const v = await createVerification({
      productId: todo.productId, todoId: todo.id, doSessionId: doRow.id, repoName: "app", branch: "a",
      headSha: "0".repeat(40), patchId: "p", messagesId: "m", round: 1, proof: "ran it", disputes: [], rulings: [],
    });
    const row = await createSession("product", todo.productId, "Verify", "verify");
    await setSessionCliId(row.id, `cli-${row.id}`);
    expect(await startVerification(v.id, row.id)).toBe(true);
    await setSessionStatus(row.id, "running");
    // Lost with the old process: not live here, its row still says it runs.
    expect(liveSessions.get(row.id)).toBeUndefined();
    expect(await roundLost((await getVerification(v.id))!, ROUND_GRACE.change)).toBe(false);
    expect(await sessionRevives.reviveLost(row.id, "mid_turn")).toBe(true);
    expect(await roundLost((await getVerification(v.id))!, ROUND_GRACE.change)).toBe(false);
    const r = await recordVerify(row.id, { verdict: "pass", findings: [] });
    expect(typeof r === "string" ? r : r.verification.state).toBe("passed");
  });

  it("refuses a retired job, which the sweep then ends as before", async () => {
    const { row } = await aLostDo("chat");
    expect(await sessionRevives.reviveLost(row.id, "mid_turn")).toBe(false);
    expect(liveSessions.get(row.id)).toBeUndefined();
  });
});

/**
 * A runner's process, alive until the test kills it (AFK-4048). One already
 * dead could be lost by the link's watcher before its adoption reached
 * `running`, which under the lander's load it sometimes was.
 */
const runnerProcesses = new Set<ReturnType<typeof spawn>>();
function aRunnerProcess() {
  const child = spawn("sleep", ["600"], { cwd: tmpdir(), stdio: "ignore" });
  runnerProcesses.add(child);
  return {
    pid: child.pid!,
    kill: async () => {
      runnerProcesses.delete(child);
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill();
      await exited;
    },
  };
}
afterEach(() => {
  for (const child of runnerProcesses) child.kill();
  runnerProcesses.clear();
});

/**
 * A clock the test steps (AFK-11802): `Date.now`, which a revive's move
 * window reads, runs on in real time from wherever the steps have put it, so
 * a case passes the window at a step rather than waiting it out. The store
 * stamps by the database's own clock, which no step moves, so a stored death
 * stays where it fell. `unstepClock` puts the real clock back.
 */
const steppedClock = { ahead: 0, restore: null as null | (() => void) };
function stepClock(ms: number): void {
  if (!steppedClock.restore) {
    const real = Date.now.bind(Date);
    const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + steppedClock.ahead);
    steppedClock.restore = () => spy.mockRestore();
  }
  steppedClock.ahead += ms;
}
function unstepClock(): void {
  steppedClock.restore?.();
  steppedClock.restore = null;
  steppedClock.ahead = 0;
}

/**
 * AFK-2837. A runner that died while the server ran — most often because the
 * store was out for over half an hour, so no hello was answered — takes its
 * session's turn with it. The session is revived under its own row once a
 * session can start again, and never against what a person did meanwhile.
 */
describe("reviving a session whose runner died while afk ran", function diedWhileAfkRan() {
  let n = 0;
  const realFactory = sessionManager.liveSession;
  const [timing, watch] = [{ ...RUNNER_REVIVE }, { ...RUNNER_WATCH }];
  let clis: ScriptedCli[] = [];

  beforeEach(() => {
    clis = [];
    Object.assign(RUNNER_REVIVE, { firstMs: 20, retryMs: 40, moveHeldMs: 1_000 });
    Object.assign(RUNNER_WATCH, { ms: 20 });
    scriptedLives(clis);
  });

  afterEach(() => {
    unstepClock();
    storeOut.reads = false;
    Object.assign(RUNNER_REVIVE, timing);
    Object.assign(RUNNER_WATCH, watch);
    sessionManager.liveSession = realFactory;
  });

  async function aDo() {
    const product = await createProduct(`A runner's product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Build it", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await setSessionStatus(row.id, "running");
    return { todo, row };
  }

  const revivals = async (id: string) => (await listSessionEvents(id)).filter((e) => e.type === "runner_lost").map((e) => ({ ...e, payload: factsOf(e.payload) }));
  const told = () => clis.some((c) => c.prompts.some((p) => p.includes("exited while afk kept running")));
  /** A session gone from this server's memory, as its pump leaves one whose runner died. */
  const gone = (id: string) => ({ id }) as LiveSession;

  it("revives a Do whose runner died mid-turn under its own row once the store answers, saying why", async () => {
    const { row } = await aDo();
    // A runner the server adopted mid-turn, whose process then goes.
    const runner = aRunnerProcess();
    const link = new RunnerLink(row.id, `token-${row.id}`, 0);
    await link.heard({ protocol: RUNNER_PROTOCOL, pid: runner.pid, port: 1, cliPid: null, seq: 0, busy: true });
    expect(await sessionStarts.adopt(row.id, link, true)).toBe(true);
    const dead = liveSessions.get(row.id)!;
    expect(await until(() => dead.status === "running")).toBe(true);

    storeOut.reads = true;
    await runner.kill();
    expect(await until(() => link.died && dead.status === "error")).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(told()).toBe(false);

    storeOut.reads = false;
    expect(await until(told, 5000)).toBe(true);
    const back = liveSessions.get(row.id)!;
    expect(back).not.toBe(dead);
    expect(back.id).toBe(row.id);
    expect((await revivals(row.id)).map((e) => e.payload)).toEqual([{ kind: "mid_turn", cause: "runner_died" }]);

    // Its runner dying again at once is left as it is.
    await sessionRevives.reviveDied(gone(row.id), "mid_turn");
    expect(await revivals(row.id)).toHaveLength(1);
  });

  it("leaves a session a person ended while it waited", async () => {
    const { row } = await aDo();
    storeOut.reads = true;
    const revive = sessionRevives.reviveDied(gone(row.id), "mid_turn");
    await new Promise((r) => setTimeout(r, 10));
    await appendSessionEvent(row.id, "session_ended", { by: "you" });
    storeOut.reads = false;
    await revive;
    expect(await revivals(row.id)).toHaveLength(0);
    expect(told()).toBe(false);
  });

  it("leaves a Do whose todo closed while it waited", async () => {
    const { todo, row } = await aDo();
    storeOut.reads = true;
    const revive = sessionRevives.reviveDied(gone(row.id), "waiting_on_task");
    await setTodoState(BY_PLATFORM, todo.id, "closed");
    storeOut.reads = false;
    await revive;
    expect(await revivals(row.id)).toHaveLength(0);
  });

  it("waits out the kill switch", async () => {
    const { row } = await aDo();
    await recordKillSwitch({ act: "engage", person: null, why: "a drill of AFK-2837" });
    const revive = sessionRevives.reviveDied(gone(row.id), "mid_turn");
    await new Promise((r) => setTimeout(r, 200));
    expect(await revivals(row.id)).toHaveLength(0);
    await recordKillSwitch({ act: "release", person: null, why: "a drill of AFK-2837" });
    await revive;
    expect(await revivals(row.id)).toHaveLength(1);
    expect(await until(told)).toBe(true);
  });

  // Moved by its cell (AFK-2624): its pod went, and why says what it asks.
  const moved = (sessionId: string, never: string | null = null) => ({
    sessionId,
    reason: "oom_killed" as const,
    message: null,
    asksBytes: 2.5 * 1024 ** 3,
    never,
    line: never ? `moved: OOM-killed at its limit · asks 2.5 GiB, and ${never}` : "moved: OOM-killed at its limit · back asking 2.5 GiB · the command that was running was lost",
  });
  const killed = (session: string) => ({ key: `u-${session}/oom_killed`, session, reason: "oom_killed" as const, at: new Date().toISOString(), limitBytes: 2 * 1024 ** 3, message: null });

  it("revives a moved Do, telling it what moved it and what it asks", async () => {
    const { row } = await aDo();
    await sessionRevives.podEnded(killed(row.id), moved(row.id));
    await sessionRevives.reviveDied(gone(row.id), "mid_turn");
    expect((await revivals(row.id)).map((e) => e.payload)).toEqual([{ kind: "mid_turn", cause: "moved", reason: "oom_killed", asksBytes: 2.5 * 1024 ** 3 }]);
    const events = await listSessionEvents(row.id);
    expect(events.find((e) => e.type === "pod_ended")?.payload).toMatchObject({ reason: "oom_killed", limitBytes: 2 * 1024 ** 3 });
    expect(events.find((e) => e.type === "cell_moved")?.payload).toEqual({ line: moved(row.id).line, reason: "oom_killed", message: null, asksBytes: 2.5 * 1024 ** 3, never: null });
    expect(await until(() => clis.some((c) => c.prompts.some((p) => p.includes("The pod your session ran in went (OOM-killed at its limit)") && p.includes("2.5 GiB"))))).toBe(true);
  });

  // A move by eviction (AFK-4728): the kubelet's words name the cause, and /tmp's cap where they name it.
  const tmpWords = 'Usage of EmptyDir volume "tmp" exceeds the limit "4Gi".';
  const memoryWords = "The node was low on resource: memory. Threshold quantity: 100Mi, available: 80Mi.";
  const evictedMove = (sessionId: string, message: string | null, asksBytes: number) => ({ sessionId, reason: "evicted" as const, message, asksBytes, never: null, line: movedLineOf("evicted", message, asksBytes) });
  const evictedEnd = (session: string, message: string | null) => ({ key: `u-${session}/evicted`, session, reason: "evicted" as const, at: new Date().toISOString(), limitBytes: 2 * 1024 ** 3, message });
  const tmpAdvice = "Its words name the `tmp` volume: /tmp is on your session's own disk";

  for (const [what, message, why, asks] of [
    ["the tmp volume", tmpWords, `evicted: ${tmpWords}`, 2 * 1024 ** 3],
    ["memory", memoryWords, "evicted for memory", 2.5 * 1024 ** 3],
    ["nothing, having no words", null, "evicted", 2.5 * 1024 ** 3],
  ] as const) {
    it(`loses a Do moved by an eviction naming ${what} saying why, and revives it saying so (AFK-4728)`, async () => {
      const { row } = await aDo();
      const runner = aRunnerProcess();
      const link = new RunnerLink(row.id, `token-${row.id}`, 0);
      await link.heard({ protocol: RUNNER_PROTOCOL, pid: runner.pid, port: 1, cliPid: null, seq: 0, busy: true });
      expect(await sessionStarts.adopt(row.id, link, true)).toBe(true);
      const dead = liveSessions.get(row.id)!;
      expect(await until(() => dead.status === "running")).toBe(true);

      await sessionRevives.podEnded(evictedEnd(row.id, message), evictedMove(row.id, message, asks));
      expect(link.died).toBe(true);
      const prompt = () => clis.flatMap((c) => c.prompts).find((p) => p.includes("The pod your session ran in went ("));
      expect(await until(() => prompt() !== undefined, 5000)).toBe(true);
      const events = await listSessionEvents(row.id);
      expect(events.find((e) => e.type === "cell_moved")?.payload).toEqual({ line: `moved: ${why} · back asking ${(asks / 1024 ** 3).toFixed(1)} GiB · the command that was running was lost`, reason: "evicted", message, asksBytes: asks, never: null });
      expect(events.filter((e) => e.type === "error").map((e) => (e.payload as { message: string }).message)).toEqual([`its pod went: ${why}`]);
      expect(prompt()).toContain(`The pod your session ran in went (${why}), so`);
      expect(prompt()).toContain(`requests ${(asks / 1024 ** 3).toFixed(1)} GiB of memory`);
      expect(prompt()!.includes(tmpAdvice)).toBe(what === "the tmp volume");
      expect((await revivals(row.id)).map((e) => e.payload)).toEqual([{ kind: "mid_turn", cause: "moved", reason: "evicted", asksBytes: asks, ...(message ? { message } : {}) }]);
    });
  }

  it("revives a Do whose runner went silent while its pod was stalled for memory as a move, asking more (AFK-3602)", async () => {
    const { row } = await aDo();
    notePressure(row.id, 80);
    await sessionRevives.reviveDied(gone(row.id), "mid_turn");
    const why = "stalled under memory pressure, full at 80% when its runner went silent";
    expect((await revivals(row.id)).map((e) => e.payload)).toEqual([{ kind: "mid_turn", cause: "moved", reason: "pressure", asksBytes: 2.5 * 1024 ** 3, message: "full at 80% when its runner went silent" }]);
    expect((await listSessionEvents(row.id)).find((e) => e.type === "cell_moved")?.payload).toMatchObject({ line: `moved: ${why} · back asking 2.5 GiB · the command that was running was lost`, reason: "pressure" });
    expect(await until(() => clis.some((c) => c.prompts.some((p) => p.includes(`The pod your session ran in went (${why})`))))).toBe(true);
  });

  // A full disk's last report (AFK-9717), kept as the hub keeps it, where the report itself moved nothing, as an admission cell does not.
  const quiet = { lastDiskEvent: async () => null, record: async () => {}, tell: async () => true, move: async () => false };
  const fullDisk = (parts: Record<string, number>) => ({
    sizeBytes: 16 * 1024 ** 3,
    freeBytes: 0.1 * 1024 ** 3,
    files: 1_048_576,
    freeFiles: 1_000_000,
    parts: Object.fromEntries(Object.entries(parts).map(([k, gib]) => [k, { bytes: gib * 1024 ** 3, files: 1000 }])),
  });

  it("revives a Do whose runner went silent with its own disk full as a move, where a new pod's empty /tmp frees enough (AFK-9717)", async () => {
    const { row } = await aDo();
    await noteDisk(row.id, "r1", fullDisk({ tmp: 10, scratch: 5 }), Date.now(), quiet);
    await sessionRevives.reviveDied(gone(row.id), "mid_turn");
    expect((await revivals(row.id)).map((e) => e.payload)).toEqual([{ kind: "mid_turn", cause: "moved", reason: "disk_full", asksBytes: 2 * 1024 ** 3, message: "it held /tmp 10.0 GiB, /afk-disk/scratch 5.0 GiB" }]);
    expect(await until(() => clis.some((c) => c.prompts.some((p) => p.includes("Your session's own disk, /afk-disk, filled, so the platform ended the pod") && p.includes("It held /tmp 10.0 GiB, /afk-disk/scratch 5.0 GiB.") && p.includes("The new pod's /tmp starts empty"))))).toBe(true);
  });

  it("leaves down a Do whose runner went silent with its own disk full where /tmp holds too little, saying what holds it (AFK-9717)", async () => {
    const { row } = await aDo();
    await noteDisk(row.id, "r1", fullDisk({ scratch: 14, tmp: 1 }), Date.now(), quiet);
    await sessionRevives.reviveDied(gone(row.id), "mid_turn");
    expect(await revivals(row.id)).toHaveLength(0);
    const errors = (await listSessionEvents(row.id)).filter((e) => e.type === "error").map((e) => (e.payload as { message: string }).message);
    expect(errors).toEqual([diskEndLine("/afk-disk/scratch 14.0 GiB, /tmp 1.0 GiB", false, true)]);
  });

  it("says why a session whose runner was lost with its own disk full stays down after the runner's error, out of a boot's revive (AFK-9898)", async () => {
    const product = await createProduct(`A full disk's conversation ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const row = await createSession("product", product.id, "A conversation");
    await setSessionCliId(row.id, `cli-${row.id}`);
    // The runner's pump recorded its loss, marked for a boot to revive, and the row reads error.
    await appendSessionEvent(row.id, "error", { message: "its runner died", lost: "mid_turn" });
    await setSessionStatus(row.id, "error");
    await noteDisk(row.id, "r1", fullDisk({ scratch: 15 }), Date.now(), quiet);
    await sessionRevives.reviveDied(gone(row.id), "mid_turn");
    expect(await revivals(row.id)).toHaveLength(0);
    const errors = (await listSessionEvents(row.id)).filter((e) => e.type === "error").map((e) => e.payload as { message: string; lost?: string });
    expect(errors.at(-1)).toEqual({ message: diskEndLine("/afk-disk/scratch 15.0 GiB") });
    expect(errors.at(-1)!.message).not.toContain("Start");
    expect((await getSession(row.id))!.status).toBe("error");
  });

  for (const [what, parts] of [
    ["frees enough, so it is revived", { tmp: 12 }],
    ["frees too little, so it ends saying what holds it", { scratch: 15 }],
  ] as const) {
    it(`reads a Do whose CLI ended in error with its own disk full from its last report: emptying /tmp ${what} (AFK-9717)`, async () => {
      const { row } = await aDo();
      const { link, live } = await adopted(row.id, true);
      await noteDisk(row.id, "r1", fullDisk(parts), Date.now(), quiet);
      void link.deliver([{ seq: 1, end: { error: "Claude Code process exited with code 1" } }]);
      expect(await until(() => live.status === "error")).toBe(true);
      if ("tmp" in parts) {
        expect(await until(async () => (await revivals(row.id)).length === 1, 5000)).toBe(true);
        expect((await revivals(row.id))[0].payload).toMatchObject({ kind: "mid_turn", cause: "moved", reason: "disk_full" });
      } else {
        await new Promise((r) => setTimeout(r, 200));
        expect(await revivals(row.id)).toHaveLength(0);
        const errors = (await listSessionEvents(row.id)).filter((e) => e.type === "error").map((e) => (e.payload as { message: string }).message);
        expect(errors).toEqual([diskEndLine("/afk-disk/scratch 15.0 GiB", false, true)]);
      }
    });
  }

  it("revives a Do whose runner went silent with its pressure low as it always did (AFK-3602)", async () => {
    const { row } = await aDo();
    notePressure(row.id, 20);
    await sessionRevives.reviveDied(gone(row.id), "mid_turn");
    expect((await revivals(row.id)).map((e) => (e.payload as { cause: string }).cause)).toEqual(["runner_died"]);
  });

  it("parks a moved Do no node can hold, its card saying why", async () => {
    const { todo, row } = await aDo();
    const never = "a do session needs 9216 MiB, more than local's whole budget (8192 MiB)";
    await sessionRevives.podEnded(killed(row.id), moved(row.id, never));
    await sessionRevives.reviveDied(gone(row.id), "mid_turn");
    expect(await revivals(row.id)).toHaveLength(0);
    expect((await getTodo(todo.id))?.restWhy).toBe(moved(row.id, never).line);
  });

  it("records a pod's end with no move as an event and nothing else", async () => {
    const { row } = await aDo();
    await sessionRevives.podEnded(killed(row.id), null);
    const events = await listSessionEvents(row.id);
    expect(events.filter((e) => e.type === "pod_ended")).toHaveLength(1);
    expect(events.filter((e) => e.type === "cell_moved")).toHaveLength(0);
  });

  // A pod end with no move, which is a stale one since every fresh end is a move (AFK-11053): recorded, and nothing else.
  it("records a pod end with no move as pod_ended alone, losing no runner and writing no admission cell's line (AFK-11053)", async () => {
    const { row } = await aDo();
    const runner = aRunnerProcess();
    const link = new RunnerLink(row.id, `token-${row.id}`, 0);
    await link.heard({ protocol: RUNNER_PROTOCOL, pid: runner.pid, port: 1, cliPid: null, seq: 0, busy: true });
    expect(await sessionStarts.adopt(row.id, link, true)).toBe(true);
    const dead = liveSessions.get(row.id)!;
    expect(await until(() => dead.status === "running")).toBe(true);

    const at = new Date().toISOString();
    await sessionRevives.podEnded({ key: `u-${row.id}/oom_killed`, session: row.id, reason: "oom_killed", at, limitBytes: 1.5 * 1024 ** 3, message: null }, null);
    await sessionRevives.podEnded({ key: `u-${row.id}/evicted`, session: row.id, reason: "evicted", at, limitBytes: null, message: "The node was low on resource: memory." }, null);
    expect(link.died).toBe(false);
    const events = await listSessionEvents(row.id);
    expect(events.filter((e) => e.type === "pod_ended").map((e) => (e.payload as { reason: string }).reason)).toEqual(["oom_killed", "evicted"]);
    expect(events.filter((e) => ["cell_oom", "cell_evicted", "cell_moved", "error"].includes(e.type))).toEqual([]);
  });

  // AFK-6664: a pod gone once its session had asked to end, or while it was
  // idle, took nothing in hand, so the session ends rather than erroring, and
  // what it waits on brings it back.
  const preemptedEnd = (session: string) => ({ key: `u-${session}/preempted`, session, reason: "preempted" as const, at: new Date().toISOString(), limitBytes: null, message: null });
  const preemptedMove = (sessionId: string) => ({ sessionId, reason: "preempted" as const, message: null, asksBytes: 2 * 1024 ** 3, never: null, line: movedLineOf("preempted", null, 2 * 1024 ** 3) });

  /** A session adopted on a runner of its own, `busy` mid-turn or idle. */
  async function adopted(id: string, busy: boolean) {
    const runner = aRunnerProcess();
    const link = new RunnerLink(id, `token-${id}`, 0);
    await link.heard({ protocol: RUNNER_PROTOCOL, pid: runner.pid, port: 1, cliPid: null, seq: 0, busy });
    expect(await sessionStarts.adopt(id, link, busy)).toBe(true);
    const live = liveSessions.get(id)!;
    expect(await until(() => live.status === (busy ? "running" : "idle"))).toBe(true);
    return { link, live, runner };
  }

  /** A Do parked on its Verify's round, as `wait_for` leaves it: the wait on its todo, and the turn that called it finishing. */
  async function aParkedDo() {
    const { todo, row } = await aDo();
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const v = await createVerification({
      productId: todo.productId, todoId: todo.id, doSessionId: row.id, repoName: "app", branch: "a",
      headSha: "0".repeat(40), patchId: "p", messagesId: "m", round: 1, proof: "ran it", disputes: [], rulings: [],
    });
    const wait = { kind: "verify" as const, verificationId: v.id, repo: "app", branch: "a", round: 1 };
    await setTodoWait(BY_PLATFORM, todo.id, { on: wait, why: "its Verify" });
    const { link, live } = await adopted(row.id, true);
    live.finishing = true;
    return { todo, row, link, live, wait };
  }

  for (const [what, end, move] of [
    ["preempted", preemptedEnd, preemptedMove],
    ["evicted", (id: string) => evictedEnd(id, null), (id: string) => evictedMove(id, null, 2.5 * 1024 ** 3)],
  ] as const) {
    it(`ends a Do whose pod is ${what} while it is parked on its Verify, and revives it when the round ends`, async () => {
      const { todo, row, link, live, wait } = await aParkedDo();
      await sessionRevives.podEnded(end(row.id), move(row.id));
      expect(link.died).toBe(true);
      expect(await until(() => live.status === "ended")).toBe(true);
      expect((await getSession(row.id))?.status).toBe("ended");
      const events = await listSessionEvents(row.id);
      expect(events.filter((e) => e.type === "error")).toEqual([]);
      const why = what === "preempted" ? "preempted for higher-priority work" : "evicted";
      const line = `its pod went: ${why}, after it had asked to end, so it ended as asked`;
      expect(events.find((e) => e.type === "pod_gone_at_rest")?.payload).toEqual({ line, at: "ending" });
      const lines = new Transcript();
      for (const e of events) lines.apply(e);
      expect(lines.items.some((i) => i.kind === "info" && i.text === line)).toBe(true);
      // Not brought back now: its wait is what revives it, and it stands.
      await new Promise((r) => setTimeout(r, 200));
      expect(await revivals(row.id)).toHaveLength(0);
      expect((await getTodo(todo.id))?.waitOn).toEqual(wait);

      // The round ends, so the wait is met, and the sweep's revive brings it back on its own conversation.
      await setTodoWait(BY_PLATFORM, todo.id, { on: { ...wait, outcome: "lapsed", said: "round 1 of your Verify ended without recording a verdict" }, why: "its Verify" });
      await markWaitMet(todo.id);
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      const back = liveSessions.get(row.id)!;
      expect(back).not.toBe(live);
      expect(await until(() => clis.some((c) => c.prompts.some((p) => p.includes("round 1 of your Verify ended without recording a verdict"))))).toBe(true);
    });
  }

  it("still revives a Do whose pod is preempted mid-turn, saying it moved (AFK-2624)", async () => {
    const { row } = await aDo();
    const { link } = await adopted(row.id, true);
    await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
    expect(link.died).toBe(true);
    expect(await until(async () => (await revivals(row.id)).length === 1, 5000)).toBe(true);
    expect((await revivals(row.id))[0].payload).toMatchObject({ kind: "mid_turn", cause: "moved", reason: "preempted" });
    expect((await listSessionEvents(row.id)).some((e) => e.type === "pod_gone_at_rest")).toBe(false);
  });

  /**
   * AFK-9521: a Kiro turn ends on a cancelled result once its runner's own
   * interrupt (AFK-2624) reaches kiro-cli, before the cell says its pod went.
   * The runner marks that result, so the session isn't at rest.
   */
  const cancelled = (stopped: string | null) => ({
    type: "result", subtype: "error_during_execution", is_error: true, num_turns: 3, stop_reason: "cancelled",
    result: "interrupted", session_id: "cli-1", total_cost_usd: 0, ...(stopped ? { afk_stopped: stopped } : {}),
  });

  /** A Do adopted on a runner whose deliveries its row takes, as a pod's runner's are. */
  async function delivering(id: string, busy: boolean) {
    await setSessionRunner(id, hashToken(`token-${id}`));
    return adopted(id, busy);
  }

  for (const runnerEnd of [false, true]) {
    it(`revives a Kiro Do whose pod is preempted mid-turn once its runner's interrupt ended the turn${runnerEnd ? ", its runner's stopped end first" : ""} (AFK-9521)`, async () => {
      const { row } = await aDo();
      const { link, live } = await delivering(row.id, true);
      await link.deliver([{ seq: 1, message: cancelled("SIGTERM") }]);
      expect(await until(async () => (await listSessionEvents(row.id)).some((e) => e.type === "sdk" && (e.payload as { type?: string }).type === "result"))).toBe(true);
      await new Promise((r) => setTimeout(r, 50));
      expect(live.status).toBe("running");
      if (runnerEnd) void link.deliver([{ seq: 2, end: { error: RUNNER_STOPPED_LINE, stopped: "SIGTERM" } }]);
      await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
      expect(link.died).toBe(true);
      expect(await until(async () => (await revivals(row.id)).length === 1, 5000)).toBe(true);
      expect((await revivals(row.id))[0].payload).toMatchObject({ kind: "mid_turn", cause: "moved", reason: "preempted" });
      expect((await listSessionEvents(row.id)).some((e) => e.type === "pod_gone_at_rest")).toBe(false);
      expect(await until(() => clis.some((c) => c.prompts.some((p) => p.includes("The pod your session ran in went (") && p.includes(CUT_OFF_CALL))))).toBe(true);
    });
  }

  /**
   * AFK-14080: a call to afk's own tools its pod's loss cut off runs on to
   * its end on the hub. The revive tells what it came to, a call that finishes
   * later is told as a message, and only a call the hub never finished keeps
   * CUT_OFF_CALL's words alone.
   */
  describe("what a call lost with its pod came to (AFK-14080)", () => {
    const ROUND = JSON.stringify({ waiting: true, on: { kind: "verify", repo: "app", branch: "a", round: 1 } });
    const RESTED = JSON.stringify({ resting: true, until: "2026-12-15T09:00:00.000Z" });
    const ENDED = JSON.stringify({ ended: true });

    /** The session's harness as one slow tool, `name`, answering `answer` once `release` is called, parking the session where `parks`. */
    function slowTool(link: RunnerLink, id: string, { name, answer, parks }: { name: string; answer: string; parks: boolean }) {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const tool = defTool(name, "a slow tool", {}, async () => {
        await gate;
        if (parks) doSessionHooks(id).finish();
        return answer;
      });
      (link as unknown as { callbacks: { mcp: Map<string, unknown> } }).callbacks.mcp.set("harness", toolSet("harness", [tool]));
      return release;
    }

    /** A call to `name` its runner asked for, whose request goes with the pod: its own signal aborted. */
    function lostCall(link: RunnerLink, name: string, callId = "call-1") {
      const asking = new AbortController();
      const answered = link.mcp("harness", { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: {} } }, callId, { asking: asking.signal });
      asking.abort();
      return answered;
    }

    const promptsOf = () => clis.flatMap((c) => c.prompts);
    const revivePrompt = () => promptsOf().find((p) => p.includes("The pod your session ran in went ("));
    /** A Do mid-turn whose slow call is out, and whose revive waits `ms` after its pod goes. */
    async function aDoWithCallOut(name: string, answer: string, parks: boolean, ms: number) {
      Object.assign(RUNNER_REVIVE, { firstMs: ms });
      const { todo, row } = await aDo();
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      const { link, live } = await adopted(row.id, true);
      const release = slowTool(link, row.id, { name, answer, parks });
      const answered = lostCall(link, name);
      await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
      expect(link.died).toBe(true);
      return { todo, row, link, live, release, answered };
    }

    it("tells a revive what a call the hub finished after the loss answered, and not that it never finished", async () => {
      const { row, release, answered } = await aDoWithCallOut("read_todo", "AFK-1 is open: build it", false, 300);
      release();
      expect(await answered).toMatchObject({ result: { content: [{ text: "AFK-1 is open: build it" }] } });
      expect(await until(() => revivePrompt() !== undefined, 5000)).toBe(true);
      const prompt = revivePrompt()!;
      expect(prompt).toContain("afk's server finished this call to its own tools after your session was lost, so it took effect whatever your transcript gives it, and you don't make it again.\n\nmcp__harness__read_todo answered:\nAFK-1 is open: build it\n\nThe rule that follows is for every other call. " + CUT_OFF_CALL);
      expect(prompt).not.toContain("still running");
      expect(liveSessions.get(row.id)?.finishing).toBe(false);
    });

    it("tells a revive a lost wait_for opened a Verify round, and ends its first turn", async () => {
      const { row, release, answered } = await aDoWithCallOut("wait_for", ROUND, true, 300);
      release();
      await answered;
      expect(await until(() => revivePrompt() !== undefined, 5000)).toBe(true);
      expect(revivePrompt()).toContain("mcp__harness__wait_for answered: It opened a Verify round, so your todo waits on its verdict: this session ends once this turn is over, and you are revived with the verdict. Don't ask for a Verify again.");
      expect(liveSessions.get(row.id)?.finishing).toBe(true);
    });

    for (const [tool, answer, words] of [
      ["wait_for", ROUND, "It opened a Verify round, so your todo waits on its verdict: this session ends once this turn is over, and you are revived with the verdict. Don't ask for a Verify again."],
      ["rest_until", RESTED, "It parked this session as it asked: this session ends once this turn is over, and you are revived when what it named comes."],
      ["end_session", ENDED, "It ended this session as it asked: this session ends once this turn is over."],
    ] as const) {
      it(`tells a revived Do what a lost ${tool} came to once the hub finishes it, then ends its turn`, async () => {
        const { todo, row, live, release, answered } = await aDoWithCallOut(tool, answer, true, 20);
        expect(await until(() => revivePrompt() !== undefined, 5000)).toBe(true);
        expect(revivePrompt()).toContain(`afk's server is still running mcp__harness__${tool}, which your session had running when it was lost: its answer comes to you as a message once it finishes, so don't make it again.\n\nThe rule that follows is for every other call. ${CUT_OFF_CALL}`);
        const back = liveSessions.get(row.id)!;
        expect(back).not.toBe(live);
        clis.at(-1)!.push(resultMessage());
        expect(await until(() => back.status === "idle", 5000)).toBe(true);

        release();
        await answered;
        const told = `Your call to mcp__harness__${tool}, which was running when your session was lost, has now finished on afk's server, so it took effect: don't make it again.\n\nmcp__harness__${tool} answered: ${words}\n${answer}`;
        expect(await until(() => promptsOf().includes(told), 5000)).toBe(true);
        // Its park, skipped on the gone life's call, ends the revived one once the words reached it.
        expect(back.finishing).toBe(true);
        expect(await untoldDoMessagesFor(todo.id)).toEqual([]);
        expect(await payloads(row.id, "lost_call_told")).toEqual([{ name: `mcp__harness__${tool}`, parked: true, round: tool === "wait_for" }]);
      });
    }

    it("holds a finished call again for the next revive where a revive's start fails", async () => {
      const { row, release, answered } = await aDoWithCallOut("read_todo", "AFK-1 is open: build it", false, 300);
      release();
      await answered;
      // The first revive's CLI never comes up.
      const scripted = sessionManager.liveSession;
      let failed = 0;
      sessionManager.liveSession = (id) => {
        failed++;
        sessionManager.liveSession = scripted;
        return new LiveSession(id, async () => testSpec(), { query: () => { throw new Error("the CLI could not start"); } });
      };
      expect(await until(() => failed > 0 && liveSessions.get(row.id)?.status === "error", 5000)).toBe(true);
      expect(promptsOf()).toEqual([]);
      // The next revive of the lost session, a boot's here, says what the call came to.
      expect(await sessionRevives.reviveLost(row.id, "mid_turn")).toBe(true);
      const lost = () => promptsOf().find((p) => p.includes("afk's server finished this call"));
      expect(await until(() => lost() !== undefined, 5000)).toBe(true);
      expect(lost()).toContain(`mcp__harness__read_todo answered:\nAFK-1 is open: build it\n\nThe rule that follows is for every other call. ${CUT_OFF_CALL}`);
    });

    it("holds a finished call again for the revive's next try where its reach throws", async () => {
      const { release, answered } = await aDoWithCallOut("read_todo", "AFK-1 is open: build it", false, 300);
      // The revive's first try can make no session.
      const scripted = sessionManager.liveSession;
      let thrown = 0;
      sessionManager.liveSession = () => {
        sessionManager.liveSession = scripted;
        thrown++;
        throw new Error("no session could be made");
      };
      release();
      await answered;
      // Its next try, with the move spent, says the runner exited.
      const lost = () => promptsOf().find((p) => p.includes("exited while afk kept running"));
      expect(await until(() => lost() !== undefined, 10000)).toBe(true);
      expect(thrown).toBe(1);
      expect(lost()).toContain(`mcp__harness__read_todo answered:\nAFK-1 is open: build it\n\nThe rule that follows is for every other call. ${CUT_OFF_CALL}`);
    });

    it("saves a late answer for a Do that isn't live, for its next revive, and revives nothing for it", async () => {
      const { todo, row, release, answered } = await aDoWithCallOut("read_todo", "AFK-1 is open: build it", false, 20);
      expect(await until(() => revivePrompt() !== undefined, 5000)).toBe(true);
      const back = liveSessions.get(row.id)!;
      back.endAfterTurn();
      const cli = clis.at(-1)!;
      cli.push(resultMessage());
      expect(await until(() => cli.promptStreamEnded, 5000)).toBe(true);
      cli.close();
      expect(await until(() => !isLiveStatus(back.status), 5000)).toBe(true);
      const lives = clis.length;

      release();
      await answered;
      expect(await until(async () => (await untoldDoMessagesFor(todo.id)).length === 1, 5000)).toBe(true);
      expect((await untoldDoMessagesFor(todo.id))[0].message).toContain("Your call to mcp__harness__read_todo, which was running when your session was lost, has now finished on afk's server");
      await new Promise((r) => setTimeout(r, 200));
      expect(clis).toHaveLength(lives);
    });

    it("keeps CUT_OFF_CALL's words alone where the hub never finished the call", async () => {
      const { row, release, answered } = await aDoWithCallOut("read_todo", "AFK-1 is open", false, 300);
      // A hub restart between the loss and the revive: the call, and what was held of it, went with the server.
      (globalThis as unknown as { __afkLostCalls: Map<string, unknown> }).__afkLostCalls.delete(row.id);
      expect(await until(() => revivePrompt() !== undefined, 5000)).toBe(true);
      expect(revivePrompt()).toContain(`Work out where you had got to (the last thing you did may or may not have finished), then carry on. ${CUT_OFF_CALL}`);
      expect(revivePrompt()).not.toContain("afk's server");
      release();
      await answered;
    });
  });

  it("ends a Kiro turn a person stopped as ever, and a Do idle when its pod went at rest (AFK-9521)", async () => {
    const { row } = await aDo();
    const { link, live } = await delivering(row.id, true);
    // A Stop or a take interrupts with no signal: its cancelled result is unmarked, and ends the turn.
    await link.deliver([{ seq: 1, message: cancelled(null) }]);
    expect(await until(() => live.status === "idle")).toBe(true);
    await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
    expect(await until(() => live.status === "ended")).toBe(true);
    const events = await listSessionEvents(row.id);
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(events.find((e) => e.type === "pod_gone_at_rest")?.payload).toMatchObject({ at: "idle" });
    await new Promise((r) => setTimeout(r, 200));
    expect(await revivals(row.id)).toHaveLength(0);
  });

  it("ends a Do whose turn its runner marked stopped as ever once it had asked to end (AFK-9521)", async () => {
    const { row, link, live } = await aParkedDo();
    await setSessionRunner(row.id, hashToken(`token-${row.id}`));
    await link.deliver([{ seq: 1, message: cancelled("SIGTERM") }]);
    expect(await until(() => live.status === "idle")).toBe(true);
    await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
    expect(await until(() => live.status === "ended")).toBe(true);
    expect((await listSessionEvents(row.id)).filter((e) => e.type === "error")).toEqual([]);
    await new Promise((r) => setTimeout(r, 200));
    expect(await revivals(row.id)).toHaveLength(0);
  });

  // AFK-9520: in a cell pod only the runner's stamp names the CLI process,
  // so a peer's turn after a background run starts keeps the run, an adopting
  // server reads it back, and the pod going while the Do rests on it is a loss.
  it("revives a Do whose pod is preempted while it rests on a background run a later turn kept", async () => {
    const { row } = await aDo();
    const init = initMessage(`cli-${row.id}`, undefined, "spawn-1");
    await appendSessionEvent(row.id, "sdk", init);
    await appendSessionEvent(row.id, "sdk", { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "a", task_type: "local_bash", description: "ten loaded runs" }] });
    // A peer's message carries a turn of the same process.
    await appendSessionEvent(row.id, "sdk", init);
    await setSessionStatus(row.id, "idle");
    await appendSessionEvent(row.id, "rest", { state: "waiting", line: "Waits on its ten loaded runs." });
    const { link, live } = await adopted(row.id, false);
    expect(live.liveTasks).toHaveLength(1);
    await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
    expect(link.died).toBe(true);
    expect(await until(async () => (await revivals(row.id)).length === 1, 5000)).toBe(true);
    expect((await revivals(row.id))[0].payload).toMatchObject({ kind: "waiting_on_task", cause: "moved", reason: "preempted" });
    expect((await listSessionEvents(row.id)).some((e) => e.type === "pod_gone_at_rest")).toBe(false);
  });

  it("ends an idle Verify whose pod is preempted, and lapses its round so its Do is not left waiting", async () => {
    const { v, row } = await aVerifyRound();
    await setSessionStatus(row.id, "idle");
    const { live } = await adopted(row.id, false);
    await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
    expect(await until(() => live.status === "ended")).toBe(true);
    const events = await listSessionEvents(row.id);
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(events.find((e) => e.type === "pod_gone_at_rest")?.payload).toMatchObject({ at: "idle" });
    await new Promise((r) => setTimeout(r, 200));
    expect(await revivals(row.id)).toHaveLength(0);
    expect(await roundLost((await getVerification(v.id))!, ROUND_GRACE.change)).toBe(true);
  });

  /**
   * AFK-11809: a drain that takes the pod a revive came up in tells of the
   * move a few seconds after the runner's own end, past the revive's first
   * try. Scaled from 29 Nov 2026's order: the last revive 236 s before the
   * death, inside `quietMs`, and the cell's word 5.1 s after it, past
   * `firstMs` (here three tries' worth). The window stays 1 s, well past the
   * ~0.4 s a loaded host takes from the death to the cell's word, and a case
   * that passes it steps the clock rather than waiting it out (AFK-11802).
   */
  describe("a runner that dies again inside the quiet window (AFK-11809)", () => {
    const g = globalThis as unknown as { __afkRunnerRevives: Map<string, number> };
    const pastFirstTry = () => new Promise((r) => setTimeout(r, RUNNER_REVIVE.firstMs * 3));

    /** A Do revived 236 s ago, whose runner has just died mid-turn, its revive's first try past with no move. */
    async function lostAgain() {
      const { row } = await aDo();
      const { live, runner } = await adopted(row.id, true);
      g.__afkRunnerRevives.set(row.id, Date.now() - 236_000);
      await runner.kill();
      expect(await until(() => live.status === "error" && isReviving(row.id))).toBe(true);
      await pastFirstTry();
      expect(await revivals(row.id)).toHaveLength(0);
      expect(isReviving(row.id)).toBe(true);
      return { row, base: clis.length };
    }

    it("revives it once, as a move, where the cell's word comes after the first try", async () => {
      const { row, base } = await lostAgain();
      await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
      expect(await until(async () => (await revivals(row.id)).length === 1, 5000)).toBe(true);
      expect((await revivals(row.id))[0].payload).toMatchObject({ kind: "mid_turn", cause: "moved", reason: "preempted" });
      expect(await until(() => !isReviving(row.id))).toBe(true);
      // Past the move window, where a wait still looking would take its last look within a try.
      stepClock(RUNNER_REVIVE.moveHeldMs);
      await pastFirstTry();
      expect(await revivals(row.id)).toHaveLength(1);
      expect(clis).toHaveLength(base + 1);
    });

    it("leaves it as it is once the move window passes with no word of a move", async () => {
      const { row, base } = await lostAgain();
      stepClock(RUNNER_REVIVE.moveHeldMs);
      expect(await until(() => !isReviving(row.id), 5000)).toBe(true);
      const left = await getSession(row.id);
      expect(left?.status).toBe("error");
      expect(await revivals(row.id)).toHaveLength(0);
      expect(clis).toHaveLength(base);
      // Ended, so the boot sweeps of the tests after this one read no death of it.
      await setSessionStatus(row.id, "ended");
    });

    it("stops waiting where it lives again by another route first, and the late move revives nothing", async () => {
      const { row, base } = await lostAgain();
      await setSessionStatus(row.id, "running");
      expect(await until(() => !isReviving(row.id))).toBe(true);
      await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
      await pastFirstTry();
      expect(await revivals(row.id)).toHaveLength(0);
      expect(clis).toHaveLength(base);
    });

    it("leaves the move to a later death's own tries, reviving once", async () => {
      const { row, base } = await lostAgain();
      const later = sessionRevives.reviveDied(gone(row.id), "mid_turn");
      await pastFirstTry();
      await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
      await later;
      expect(await until(() => !isReviving(row.id), 5000)).toBe(true);
      expect((await revivals(row.id)).map((e) => e.payload)).toEqual([{ kind: "mid_turn", cause: "moved", reason: "preempted", asksBytes: 2 * 1024 ** 3 }]);
      expect(clis).toHaveLength(base + 1);
    });
  });

  /**
   * AFK-12911: a runner stopped by a signal tells of its end before its cell
   * tells why its pod went, which came 5 to 11 s after the death for a third
   * of such deaths on record, past the revive's first try. Scaled as the
   * quiet window's cases are: the cell's word three tries' worth after the
   * death, inside a 1 s `moveHeldMs`, and the window passed by stepping the
   * clock (AFK-11802).
   */
  describe("a runner stopped by a signal before its cell says why (AFK-12911)", () => {
    const pastFirstTry = () => new Promise((r) => setTimeout(r, RUNNER_REVIVE.firstMs * 3));

    /** A Do mid-turn whose runner has just ended stopped by SIGTERM, its revive's first try past with no move. */
    async function stopped() {
      const { row } = await aDo();
      const { link, live } = await delivering(row.id, true);
      void link.deliver([{ seq: 1, end: { error: RUNNER_STOPPED_LINE, stopped: "SIGTERM" } }]);
      expect(await until(() => live.status === "error" && isReviving(row.id))).toBe(true);
      expect(link.podGone).toBe(true);
      await pastFirstTry();
      expect(await revivals(row.id)).toHaveLength(0);
      return { row, base: clis.length };
    }

    it("revives it as the move, at what the move asks, where the cell's word comes after the first try", async () => {
      const { row, base } = await stopped();
      await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
      expect(await until(async () => (await revivals(row.id)).length === 1, 5000)).toBe(true);
      expect((await revivals(row.id))[0].payload).toEqual({ kind: "mid_turn", cause: "moved", reason: "preempted", asksBytes: 2 * 1024 ** 3 });
      expect(await until(() => clis.some((c) => c.prompts.some((p) => p.includes("The pod your session ran in went ("))))).toBe(true);
      expect(await until(() => !isReviving(row.id))).toBe(true);
      expect(clis).toHaveLength(base + 1);
    });

    it("revives it as a plain death once the move window passes with no word of a move", async () => {
      const { row, base } = await stopped();
      stepClock(RUNNER_REVIVE.moveHeldMs);
      expect(await until(async () => (await revivals(row.id)).length === 1, 5000)).toBe(true);
      expect((await revivals(row.id))[0].payload).toEqual({ kind: "mid_turn", cause: "runner_died" });
      expect(clis).toHaveLength(base + 1);
    });

    it("leaves the move to a later death's own tries, reviving once", async () => {
      const { row, base } = await stopped();
      const later = sessionRevives.reviveDied(gone(row.id), "mid_turn");
      await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
      await later;
      expect(await until(() => !isReviving(row.id), 5000)).toBe(true);
      await pastFirstTry();
      expect((await revivals(row.id)).map((e) => e.payload)).toEqual([{ kind: "mid_turn", cause: "moved", reason: "preempted", asksBytes: 2 * 1024 ** 3 }]);
      expect(clis).toHaveLength(base + 1);
    });

    it("still revives a runner lost to its silence at its first try, waiting for no move", async () => {
      Object.assign(RUNNER_REVIVE, { moveHeldMs: 60_000 });
      const { row } = await aDo();
      const { link, live, runner } = await adopted(row.id, true);
      await runner.kill();
      expect(await until(() => live.status === "error")).toBe(true);
      expect(link.podGone).toBe(false);
      expect(await until(async () => (await revivals(row.id)).length === 1, 5000)).toBe(true);
      expect((await revivals(row.id))[0].payload).toEqual({ kind: "mid_turn", cause: "runner_died" });
    });
  });

  /**
   * AFK-9330: a peer's message or an answer that reaches a Do inside the
   * first wait of its lost runner's revive is saved and stamped due as ever,
   * but the sweep holds that due revive (`revivingDo`), and the lost revive
   * tells it after the words of the loss, claiming the stamp.
   */
  describe("what reaches a Do while its lost runner's revive waits (AFK-9330)", () => {
    beforeEach(() => {
      Object.assign(RUNNER_REVIVE, { firstMs: 400, retryMs: 400 });
    });

    /** A Do on Activity, adopted mid-turn, whose pod is preempted: lost, and its revive waiting. */
    async function aLostDo() {
      const { todo, row } = await aDo();
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      const { link, live } = await adopted(row.id, true);
      await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
      expect(link.died).toBe(true);
      expect(await until(() => live.status === "error" && isReviving(row.id))).toBe(true);
      const name = `${(await getProduct(todo.productId))!.slug}/do/${todo.ref}`;
      // The adopted session's own CLI is the first.
      return { todo, row, name, base: clis.length };
    }

    const promptsOf = () => clis.flatMap((c) => c.prompts);
    const moveAt = (prompts: string[]) => prompts.findIndex((p) => p.includes("The pod your session ran in went") && p.includes(CUT_OFF_CALL));

    it("tells a peer's message after the words of the move, in one revive, claiming the stamp", async () => {
      const { todo, row, name, base } = await aLostDo();
      expect(await peerMessages.deliverToParked("afk/do/AFK-9308", name, "Plan: files a and b.")).toEqual({ holding: [] });
      expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
      expect(await untoldDoMessagesFor(todo.id)).toHaveLength(1);
      expect(clis).toHaveLength(base);

      expect(await until(async () => (await revivals(row.id)).length === 1, 5000)).toBe(true);
      expect(await until(() => promptsOf().some((p) => p.includes("Plan: files a and b.")), 5000)).toBe(true);
      const prompts = promptsOf();
      const peer = prompts.findIndex((p) => p.includes("Plan: files a and b."));
      expect(moveAt(prompts)).toBeGreaterThanOrEqual(0);
      expect(moveAt(prompts)).toBeLessThan(peer);
      expect(prompts[peer]).toContain("just after its runner was lost");
      expect(prompts[peer]).not.toContain("while it was parked");
      expect(clis).toHaveLength(base + 1);
      expect((await listSessionEvents(row.id)).filter((e) => e.type === "peer_message_revived")).toHaveLength(1);
      expect(await untoldDoMessagesFor(todo.id)).toEqual([]);
      expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
    });

    it("tells an answer after the words of the move", async () => {
      const { todo, row, base } = await aLostDo();
      const q = await deferQuestion({ productId: todo.productId, todoId: todo.id, sessionId: row.id, question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] });
      await answerDeferredQuestion(q.id, ["Yes"], null);
      expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(true);
      expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
      expect(clis).toHaveLength(base);

      expect(await until(() => promptsOf().some((p) => p.includes("Ship it?")), 5000)).toBe(true);
      const prompts = promptsOf();
      expect(moveAt(prompts)).toBeGreaterThanOrEqual(0);
      expect(moveAt(prompts)).toBeLessThan(prompts.findIndex((p) => p.includes("Ship it?")));
      expect(await revivals(row.id)).toHaveLength(1);
      expect(clis).toHaveLength(base + 1);
      expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
    });

    it("leaves the stamp and the message for the sweep where the revive ends without waking it", async () => {
      const { todo, row, name } = await aLostDo();
      expect(await peerMessages.deliverToParked("afk/do/AFK-9308", name, "Plan.")).toEqual({ holding: [] });
      // Another life (`diedLeftAlone`): a person's message revived it meanwhile, as a Start would.
      await sessionRevives.revive((await getSession(row.id))!, { text: "Carry on.", speaker: null });
      expect(await until(() => !isReviving(row.id), 5000)).toBe(true);
      expect(await revivals(row.id)).toHaveLength(0);
      expect(promptsOf().some((p) => p.includes("Plan."))).toBe(false);
      expect(await untoldDoMessagesFor(todo.id)).toHaveLength(1);
      expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
    });

    it("leaves them to the sweep where a person ended the Do while its revive waited", async () => {
      const { todo, row, name, base } = await aLostDo();
      expect(await peerMessages.deliverToParked("afk/do/AFK-9308", name, "Plan.")).toEqual({ holding: [] });
      // As the End route ends it.
      await appendSessionEvent(row.id, "session_ended", { by: "you" });
      await recordSessionStatus(row.id, "ended");
      expect(await until(() => !isReviving(row.id), 5000)).toBe(true);
      expect(await revivals(row.id)).toHaveLength(0);
      expect(clis).toHaveLength(base);
      expect(await untoldDoMessagesFor(todo.id)).toHaveLength(1);
      expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
    });

    it("tells a message saved while a boot's revive waited after the words of the restart", async () => {
      const { todo, row } = await aDo();
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      await recordSessionStatus(row.id, "error");
      const revive = sessionRevives.reviveDiedAfterRestart({ id: row.id, kind: "mid_turn", diedAt: new Date().toISOString(), revivedAt: null });
      expect(isReviving(row.id)).toBe(true);
      const name = `${(await getProduct(todo.productId))!.slug}/do/${todo.ref}`;
      expect(await peerMessages.deliverToParked("afk/do/AFK-9308", name, "Plan after the restart.")).toEqual({ holding: [] });
      await revive;
      expect(await until(() => promptsOf().some((p) => p.includes("Plan after the restart.")), 5000)).toBe(true);
      const prompts = promptsOf();
      const lost = prompts.findIndex((p) => p.includes("afk's server restarted before it could bring you back") && p.includes(CUT_OFF_CALL));
      expect(lost).toBeGreaterThanOrEqual(0);
      expect(lost).toBeLessThan(prompts.findIndex((p) => p.includes("Plan after the restart.")));
      expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
    });

    /**
     * AFK-9548: a role settles a row held for the Do inside the widened
     * first wait, stamping the todo due. The lost revive leaves a holder's
     * answers to the batch asked again (AFK-7558), so the stamp stands while
     * any stays untold.
     */
    const STORE_Q = { question: "Which store?", header: "Store", options: [{ label: "Postgres" }, { label: "SQLite" }] };

    /** A row held for the tech lead, settled by it while the Do's revive waits, and stamped due. */
    async function settledWhileLost(todo: Awaited<ReturnType<typeof aLostDo>>["todo"], askerId: string) {
      const lead = await createSession("product", todo.productId, "Tech lead", "tech_lead");
      const q = await holdQuestion({ productId: todo.productId, todoId: todo.id, sessionId: askerId, ...STORE_Q, heldFor: "tech_lead", deliveredTo: lead.id });
      expect(await settleHeldQuestion(q.id, { labels: ["Postgres"], typed: null, by: "tech lead", why: "it holds the board", forwarded: false })).not.toBeNull();
      expect(await answerDelivery.deliverHeldAnswers(todo.id)).toBe(true);
      expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
      return q;
    }

    const heardStore = () => promptsOf().filter((p) => p.includes("Which store?"));

    it("leaves the stamp for a held answer the Do never asks again, and the sweep tells it once the Do is idle", async () => {
      const { todo, row, base } = await aLostDo();
      await settledWhileLost(todo, row.id);
      expect(await until(async () => (await revivals(row.id)).length === 1 && !isReviving(row.id), 5000)).toBe(true);
      const after = liveSessions.get(row.id)!;
      expect(heardStore()).toEqual([]);
      // The stamp stands, so Activity shows the answer owed and the sweep tells it.
      expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
      expect(await untoldHeldAnswersFor(todo.id)).toHaveLength(1);

      clis[base].push(resultMessage());
      expect(await until(() => after.status === "idle")).toBe(true);
      // The sweep's tell to a live Do idle on its met wait (AFK-4483).
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      expect(await until(() => heardStore().length === 1)).toBe(true);
      expect(heardStore()[0]).toContain("Postgres");
      expect(promptsOf().some((p) => p.includes("The hour you rested"))).toBe(false);
      expect(await untoldHeldAnswersFor(todo.id)).toEqual([]);
      expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
      expect(await revivals(row.id)).toHaveLength(1);
      expect(clis).toHaveLength(base + 1);
      // Told once: a second tick has nothing to say.
      expect(await sessionRevives.reviveRest(todo.id)).toBe("it is no longer resting");
      expect(heardStore()).toHaveLength(1);
    });

    it("has the lost batch's answers back from the call asked again once, with no second tell or revive", async () => {
      const { todo, row, base } = await aLostDo();
      await settledWhileLost(todo, row.id);
      expect(await until(async () => (await revivals(row.id)).length === 1 && !isReviving(row.id), 5000)).toBe(true);
      const after = liveSessions.get(row.id)!;
      expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();

      // The lost call asked again comes back with what the tech lead settled (AFK-7558).
      const answered = await after.askQuestions({ questions: [{ ...STORE_Q, kind: "verification" }], remaining_estimate: 0 } as never);
      expect(answered).toContain("Postgres");
      expect(await payloads(row.id, "settled_answers_returned")).toHaveLength(1);
      expect(await untoldHeldAnswersFor(todo.id)).toEqual([]);

      clis[base].push(resultMessage());
      expect(await until(() => after.status === "idle")).toBe(true);
      // The stamp it leaves has nothing under it: cleared, nothing said, nothing revived.
      expect(await sessionRevives.reviveRest(todo.id)).toEqual(NOTHING_OWED);
      await drain();
      expect(heardStore()).toEqual([]);
      expect(promptsOf().some((p) => p.includes("The hour you rested"))).toBe(false);
      expect((await listSessionEvents(row.id)).filter((e) => e.type === "held_answered")).toEqual([]);
      expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
      expect(await revivals(row.id)).toHaveLength(1);
      expect(clis).toHaveLength(base + 1);
    });
  });

  /**
   * AFK-9483: a reach by session address that would revive a session inside
   * the first wait of its lost runner's revive waits for that revive, so the
   * words of the loss come first. A sweep's (`waitsForPool`) takes its stamp
   * back and tries at its next tick; any other waits, within its own deadline.
   */
  describe("what reaches an exploration while its lost runner's revive waits (AFK-9483)", () => {
    const bound = { ...LOST_REVIVE_WAIT };
    beforeEach(() => {
      Object.assign(RUNNER_REVIVE, { firstMs: 400, retryMs: 400 });
    });
    afterEach(() => {
      Object.assign(LOST_REVIVE_WAIT, bound);
    });

    /** The CLIs made for this session alone, since a late revive of another case's adds its own to `clis`. */
    const clisOf = (id: string) => clis.filter((c) => madeFor.get(c) === id);

    /** An exploration whose filed todo has closed, adopted mid-turn, whose pod is preempted: lost, and its revive waiting. */
    async function aLostExploration() {
      const product = await createProduct(`An exploration's product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      const row = await createSession("product", product.id, "An exploration");
      await setSessionCliId(row.id, `cli-${row.id}`);
      await setSessionStatus(row.id, "running");
      const filed = await createTodo(product.id, "Drawn", { creator: "agent", sessionId: row.id });
      const { link, live } = await adopted(row.id, true);
      await sessionRevives.podEnded(preemptedEnd(row.id), preemptedMove(row.id));
      expect(link.died).toBe(true);
      expect(await until(() => live.status === "error" && isReviving(row.id))).toBe(true);
      return { product, row, filed, base: clisOf(row.id).length };
    }

    const promptsOf = (id: string) => clisOf(id).flatMap((c) => c.prompts);
    const moveAt = (prompts: string[]) => prompts.findIndex((p) => p.includes("The pod your session ran in went") && p.includes(CUT_OFF_CALL));
    /**
     * The revived session's turn on the words of the move, ended: read from
     * the stored idle after its `runner_lost`, since what waits on the revive
     * can set the live status running again between two looks (AFK-12478).
     */
    async function moveTurnEnds(id: string) {
      const tookMove = () => clisOf(id).find((c) => moveAt(c.prompts) >= 0);
      expect(await until(() => !!tookMove(), 5000)).toBe(true);
      tookMove()!.push(resultMessage());
      expect(await until(async () => {
        const events = await listSessionEvents(id);
        return events.slice(events.findLastIndex((e) => e.type === "runner_lost")).some((e) => e.type === "status" && (e.payload as { status: string }).status === "idle");
      }, 5000)).toBe(true);
    }

    it("puts a work review back for the sweep's next tick, which tells it after the words of the move", async () => {
      const { row, filed, base } = await aLostExploration();
      await setTodoState(BY_PLATFORM, filed.id, "closed");
      const undone: string[] = [];
      expect(await filerReach.reviewWork({ sessionId: row.id }, (why) => { undone.push(why); })).toBe(true);
      expect(undone).toHaveLength(1);
      expect(undone[0]).toContain("is still being revived after its runner was lost");
      expect(clisOf(row.id)).toHaveLength(base);
      expect(await payloads(row.id, "work_review")).toEqual([]);

      await moveTurnEnds(row.id);
      // The sweep's next tick.
      expect(await filerReach.reviewWork({ sessionId: row.id }, (why) => { undone.push(why); })).toBe(true);
      expect(await until(async () => (await payloads(row.id, "work_review")).length === 1, 5000)).toBe(true);
      expect(await payloads(row.id, "work_review")).toEqual([{ revived: false }]);
      expect(await revivals(row.id)).toHaveLength(1);
      expect(clisOf(row.id)).toHaveLength(base + 1);
      expect(undone).toHaveLength(1);
      const events = (await listSessionEvents(row.id)).map((e) => e.type);
      expect(events.lastIndexOf("runner_lost")).toBeLessThan(events.indexOf("work_review"));
    });

    it("holds a question routed to it until the revive has said the words of the move", async () => {
      const { row, filed, base } = await aLostExploration();
      const routed = questionRoutes.routeToOrigin("do-1", filed.id, [{ question: "Which table?", options: [{ label: "A", recommended: true }, { label: "B" }] }] as never);
      await moveTurnEnds(row.id);
      expect(await routed).toMatchObject({ reached: { sessionId: row.id } });
      expect(await until(() => promptsOf(row.id).some((p) => p.includes("Which table?")), 5000)).toBe(true);
      const prompts = promptsOf(row.id);
      expect(moveAt(prompts)).toBeLessThan(prompts.findIndex((p) => p.includes("Which table?")));
      expect(await revivals(row.id)).toHaveLength(1);
      expect(clisOf(row.id)).toHaveLength(base + 1);
    });

    it("plans as before once the revive is still pending past the bound, or the caller's deadline", async () => {
      RUNNER_REVIVE.firstMs = 3000;
      for (const wait of [{ bound: 50 }, { bound: 30_000, deadline: 50 }]) {
        const { row, base } = await aLostExploration();
        LOST_REVIVE_WAIT.ms = wait.bound;
        const started = Date.now();
        const reached = await reachRun.reach({ session: (await getSession(row.id))! }, async () => [{ message: platformText("Which table?"), event: { type: "probe", payload: {} } }], {
          ifLive: "tell",
          standIn: "none",
          byHand: "revive",
          needs: "handle",
          ...(wait.deadline ? { deadline: Date.now() + wait.deadline } : {}),
        });
        expect(Date.now() - started).toBeLessThan(2000);
        expect(Object.keys(reached)).toEqual(["woke", "fresh"]);
        expect(clisOf(row.id)).toHaveLength(base + 1);
        // Left pending: its next try finds the session `reach` brought back live, and leaves it, so it starts no CLI.
        expect(isReviving(row.id)).toBe(true);
      }
    });
  });

  it("still reads a runner that dies of silence while idle as an error", async () => {
    const { row } = await aDo();
    await setSessionStatus(row.id, "idle");
    const runner = aRunnerProcess();
    const link = new RunnerLink(row.id, `token-${row.id}`, 0);
    await link.heard({ protocol: RUNNER_PROTOCOL, pid: runner.pid, port: 1, cliPid: null, seq: 0, busy: false });
    expect(await sessionStarts.adopt(row.id, link, false)).toBe(true);
    const live = liveSessions.get(row.id)!;
    await runner.kill();
    expect(await until(() => live.status === "error")).toBe(true);
    expect((await listSessionEvents(row.id)).some((e) => e.type === "pod_gone_at_rest")).toBe(false);
  });

  /** A Verify round running on a session of its own, as a Do's ask and the sweep's start leave one. */
  async function aVerifyRound() {
    const { todo, row: doRow } = await aDo();
    const v = await createVerification({
      productId: todo.productId, todoId: todo.id, doSessionId: doRow.id, repoName: "app", branch: "a",
      headSha: "0".repeat(40), patchId: "p", messagesId: "m", round: 1, proof: "ran it", disputes: [], rulings: [],
    });
    const row = await createSession("product", todo.productId, "Verify", "verify");
    await setSessionCliId(row.id, `cli-${row.id}`);
    expect(await startVerification(v.id, row.id)).toBe(true);
    await setSessionStatus(row.id, "running");
    return { v, row };
  }

  // AFK-3979: the round waits while its session is revived, and records.
  it("keeps a Verify round through its session's revive, and records its verdict after", async () => {
    const { v, row } = await aVerifyRound();
    await recordKillSwitch({ act: "engage", person: null, why: "a drill of AFK-3979" });
    const revive = sessionRevives.reviveDied(gone(row.id), "mid_turn");
    // The pump writes `error` once it has handed the revive over.
    await setSessionStatus(row.id, "error");
    await new Promise((r) => setTimeout(r, 100));
    expect(sessionRevives.reviving(row.id)).toBe(true);
    expect(await roundLost((await getVerification(v.id))!, ROUND_GRACE.change)).toBe(false);
    await recordKillSwitch({ act: "release", person: null, why: "a drill of AFK-3979" });
    await revive;
    // Marked until its start comes up, so its own start's outcome can't lapse the round (AFK-5764).
    expect(await until(() => !sessionRevives.reviving(row.id))).toBe(true);
    expect(await revivals(row.id)).toHaveLength(1);
    expect(await roundLost((await getVerification(v.id))!, ROUND_GRACE.change)).toBe(false);
    const r = await recordVerify(row.id, { verdict: "pass", findings: [] });
    expect(typeof r === "string" ? r : r.verification.state).toBe("passed");
  });

  it("lapses a Verify round once its session's revive gives up", async () => {
    const { v, row } = await aVerifyRound();
    await recordKillSwitch({ act: "engage", person: null, why: "a drill of AFK-3979" });
    const revive = sessionRevives.reviveDied(gone(row.id), "mid_turn");
    await setSessionStatus(row.id, "error");
    await new Promise((r) => setTimeout(r, 100));
    expect(await roundLost((await getVerification(v.id))!, ROUND_GRACE.change)).toBe(false);
    // A person ends it meanwhile, so the revive leaves it as it stands.
    await appendSessionEvent(row.id, "session_ended", { by: "you" });
    await recordKillSwitch({ act: "release", person: null, why: "a drill of AFK-3979" });
    await revive;
    expect(await revivals(row.id)).toHaveLength(0);
    expect(await roundLost((await getVerification(v.id))!, ROUND_GRACE.change)).toBe(true);
  });

  it("leaves a retired job's session as `error` once the store answers", async () => {
    const product = await createProduct(`A runner's product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Talk", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Chat", "chat");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await setSessionStatus(row.id, "running");
    await sessionRevives.reviveDied(gone(row.id), "mid_turn");
    expect(await revivals(row.id)).toHaveLength(0);
    expect((await getSession(row.id))?.status).toBe("error");
  });
});

/**
 * AFK-4414. The revive after a runner's death lives in the server's memory,
 * so a restart before it runs lost it: the row stayed `error` and its Do
 * waited for a person's Start. The next server's boot brings it back, by the
 * same rules, from what the store says.
 */
describe("reviving a session whose runner died before afk restarted", () => {
  let n = 0;
  const realFactory = sessionManager.liveSession;
  const timing = { ...RUNNER_REVIVE };
  const watch = { ...RUNNER_WATCH };
  const g = globalThis as unknown as { __afkRevivesInFlight: Map<string, number>; __afkRunnerRevives: Map<string, number> };
  let clis: ScriptedCli[] = [];

  beforeEach(() => {
    clis = [];
    Object.assign(RUNNER_REVIVE, { firstMs: 20, retryMs: 40, moveHeldMs: 1_000 });
    Object.assign(RUNNER_WATCH, { ms: 20 });
    scriptedLives(clis);
  });

  afterEach(() => {
    unstepClock();
    Object.assign(RUNNER_REVIVE, timing);
    Object.assign(RUNNER_WATCH, watch);
    sessionManager.liveSession = realFactory;
  });

  async function aDo() {
    const product = await createProduct(`A restarted runner's product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Build it", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await setSessionStatus(row.id, "running");
    return { todo, row };
  }

  /** What a server's pump leaves when a runner dies with work in hand, and the server goes before its revive runs. */
  async function diedBeforeRestart(id: string, kind: "mid_turn" | "waiting_on_task" = "mid_turn") {
    await appendSessionEvent(id, "error", { message: "the runner stopped", lost: kind });
    await setSessionStatus(id, "error");
  }

  /** The restart: this server's memory of revives goes with its process. */
  function restart(id: string) {
    g.__afkRevivesInFlight.delete(id);
    g.__afkRunnerRevives.delete(id);
  }

  const revivals = async (id: string) => (await listSessionEvents(id)).filter((e) => e.type === "runner_lost").map((e) => ({ ...e, payload: factsOf(e.payload) }));
  const toldRestart = () => clis.some((c) => c.prompts.some((p) => p.includes("afk's server restarted before it could bring you back")));
  const settle = () => new Promise((r) => setTimeout(r, 300));

  it("revives a Do whose runner died mid-turn just before a restart, on the same conversation, saying why", async () => {
    const { row } = await aDo();
    // A runner the server adopted mid-turn, whose process then goes.
    const runner = aRunnerProcess();
    const link = new RunnerLink(row.id, `token-${row.id}`, 0);
    await link.heard({ protocol: RUNNER_PROTOCOL, pid: runner.pid, port: 1, cliPid: null, seq: 0, busy: true });
    expect(await sessionStarts.adopt(row.id, link, true)).toBe(true);
    const dead = liveSessions.get(row.id)!;
    expect(await until(() => dead.status === "running")).toBe(true);

    // Its revive waits long enough for afk to restart under it.
    RUNNER_REVIVE.firstMs = 600_000;
    await runner.kill();
    expect(await until(async () => link.died && (await getSession(row.id))?.status === "error")).toBe(true);
    const error = (await listSessionEvents(row.id)).filter((e) => e.type === "error").at(-1);
    expect(error?.payload).toMatchObject({ lost: "mid_turn" });
    restart(row.id);
    RUNNER_REVIVE.firstMs = 20;

    expect(await reviveDiedBeforeRestart([])).toBe(1);
    // In flight before the boot starts its clocks, so nothing reads it as plain `error`.
    expect(sessionRevives.reviving(row.id)).toBe(true);
    expect(await until(toldRestart, 5000)).toBe(true);
    const back = liveSessions.get(row.id)!;
    expect(back).not.toBe(dead);
    expect(back.id).toBe(row.id);
    expect((await revivals(row.id)).map((e) => e.payload)).toEqual([{ kind: "mid_turn", cause: "runner_died", restarted: true }]);
    // A person reading its transcript sees why it came back.
    const lines = new Transcript();
    for (const e of await listSessionEvents(row.id)) lines.apply(e);
    expect(lines.items.some((i) => i.kind === "info" && i.text === "revived: its runner died and afk restarted before it was brought back")).toBe(true);
    expect(await until(() => !sessionRevives.reviving(row.id))).toBe(true);
    // A second sweep in the same process hands on nothing twice.
    expect(await reviveDiedBeforeRestart([back.id])).toBe(0);
  });

  it("leaves a row the server that went brought back while it shut down", async () => {
    const { row } = await aDo();
    await diedBeforeRestart(row.id);
    expect(await reviveDiedBeforeRestart([])).toBeGreaterThanOrEqual(1);
    // The old server, running out its shutdown, revives it first.
    await appendSessionEvent(row.id, "runner_lost", { kind: "mid_turn", cause: "runner_died" });
    await setSessionStatus(row.id, "starting");
    expect(await until(() => !sessionRevives.reviving(row.id))).toBe(true);
    expect(await revivals(row.id)).toHaveLength(1);
    expect(clis).toHaveLength(0);
  });

  it("tells a session waiting on a task that its task went with the runner", async () => {
    const { row } = await aDo();
    await diedBeforeRestart(row.id, "waiting_on_task");
    expect(await reviveDiedBeforeRestart([])).toBe(1);
    expect(await until(() => clis.some((c) => c.prompts.some((p) => p.includes("afk's server restarted") && p.includes("The background task you were waiting on went with the runner"))), 5000)).toBe(true);
  });

  it("leaves a runner that died again within the quiet window of its last revive, read from the store across a restart", async () => {
    const { row } = await aDo();
    await appendSessionEvent(row.id, "runner_lost", { kind: "mid_turn", cause: "runner_died" });
    await diedBeforeRestart(row.id);
    expect((await sessionsDiedUnrevived(new Date(Date.now() - 60_000).toISOString())).find((r) => r.id === row.id)?.revivedAt).toBeTruthy();
    await reviveDiedBeforeRestart([]);
    await settle();
    expect(await revivals(row.id)).toHaveLength(1);
    expect(clis).toHaveLength(0);

    // So does a revive while afk runs, its memory empty after a restart.
    restart(row.id);
    // Its death read as Date.now() at the call, its wait for a move ends at the step past the window.
    const left = sessionRevives.reviveDied({ id: row.id } as LiveSession, "mid_turn");
    stepClock(RUNNER_REVIVE.moveHeldMs);
    await left;
    expect(await revivals(row.id)).toHaveLength(1);
    expect((await getSession(row.id))?.status).toBe("error");
  });

  it("leaves a session a person ended, a Do whose todo closed, and one whose todo another Do holds", async () => {
    const ended = await aDo();
    await diedBeforeRestart(ended.row.id);
    await appendSessionEvent(ended.row.id, "session_ended", { by: "you" });
    const closed = await aDo();
    await diedBeforeRestart(closed.row.id);
    await setTodoState(BY_PLATFORM, closed.todo.id, "closed");
    const held = await aDo();
    await diedBeforeRestart(held.row.id);
    const theirs = await createSession("todo", held.todo.id, "Do", "do");
    await recordSessionStatus(theirs.id, "running");
    expect(await claimDo(held.todo.id, theirs.id)).toBeNull();

    await reviveDiedBeforeRestart([]);
    await settle();
    for (const { row } of [ended, closed, held]) {
      expect(await revivals(row.id)).toHaveLength(0);
      expect(sessionRevives.reviving(row.id)).toBe(false);
    }
    expect(clis).toHaveLength(0);
  });

  it("hands on nothing whose runner died longer ago than the revive's window", async () => {
    const { row } = await aDo();
    await diedBeforeRestart(row.id);
    expect(await reviveDiedBeforeRestart([], Date.now() + RUNNER_REVIVE.forMs + 60_000)).toBe(0);
    expect(sessionRevives.reviving(row.id)).toBe(false);
  });

  // What the cell told the server that went, as its stored events (AFK-2624, AFK-3978).
  const GiB = 1024 ** 3;
  const podEnd = (id: string, reason: "oom_killed" | "evicted", limitBytes?: number) =>
    appendSessionEvent(id, "pod_ended", { reason, at: new Date().toISOString(), ...(limitBytes ? { limitBytes } : {}) });
  const movedLine = "moved: OOM-killed at its limit · back asking 2.5 GiB · the command that was running was lost";
  const neverLine = "moved: OOM-killed at its limit · asks 9 GiB, and no node holds it";

  it("revives a stored move at boot, at what the move asks, saying afk restarted", async () => {
    const { row } = await aDo();
    await podEnd(row.id, "oom_killed", 2 * GiB);
    await appendSessionEvent(row.id, "cell_moved", { line: movedLine, reason: "oom_killed", asksBytes: 2.5 * GiB, never: null });
    await diedBeforeRestart(row.id);
    expect(await reviveDiedBeforeRestart([])).toBeGreaterThanOrEqual(1);
    expect(await until(() => clis.some((c) => c.prompts.some((p) => p.includes("The pod your session ran in went (OOM-killed at its limit)") && p.includes("2.5 GiB") && p.includes("afk's server also restarted"))), 5000)).toBe(true);
    expect((await revivals(row.id)).map((e) => e.payload)).toEqual([{ kind: "mid_turn", cause: "moved", reason: "oom_killed", asksBytes: 2.5 * GiB, restarted: true }]);
  });

  it("revives a second death inside the quiet window as its stored move, at a boot past the move window (AFK-11809)", async () => {
    const { row } = await aDo();
    await appendSessionEvent(row.id, "runner_lost", { kind: "mid_turn", cause: "runner_died" });
    await diedBeforeRestart(row.id);
    await podEnd(row.id, "oom_killed", 2 * GiB);
    await appendSessionEvent(row.id, "cell_moved", { line: movedLine, reason: "oom_killed", asksBytes: 2.5 * GiB, never: null });
    stepClock(RUNNER_REVIVE.moveHeldMs + 200);
    restart(row.id);
    expect(await reviveDiedBeforeRestart([])).toBeGreaterThanOrEqual(1);
    expect(await until(async () => (await revivals(row.id)).length === 2, 5000)).toBe(true);
    expect((await revivals(row.id))[1].payload).toEqual({ kind: "mid_turn", cause: "moved", reason: "oom_killed", asksBytes: 2.5 * GiB, restarted: true });
  });

  // Rows the release before wrote for an admission cell's OOM kill or eviction (AFK-3978, AFK-4213):
  // a pod_ended with no cell_moved beside it, read at boot as no move (AFK-11053), so the
  // revive is a plain one whose words claim no cause the row is no longer read for.
  const plainRestarted = (p: string) => p.includes("exited, so your last turn was cut off partway, and afk's server restarted before it could bring you back");

  it("revives an old row's stored OOM kill at boot as a plain revive, claiming no OOM kill (AFK-11053)", async () => {
    const { row } = await aDo();
    await podEnd(row.id, "oom_killed", 1.5 * GiB);
    await diedBeforeRestart(row.id);
    await reviveDiedBeforeRestart([]);
    expect(await until(() => clis.some((c) => c.prompts.some(plainRestarted)), 5000)).toBe(true);
    expect(clis.some((c) => c.prompts.some((p) => p.includes("ran out of memory")))).toBe(false);
    expect((await revivals(row.id)).map((e) => e.payload)).toEqual([{ kind: "mid_turn", cause: "runner_died", restarted: true }]);
  });

  it("revives an old row's stored eviction at boot as a plain revive, quoting none of its words (AFK-11053)", async () => {
    const { row } = await aDo();
    const words = 'Usage of EmptyDir volume "tmp" exceeds the limit "4Gi".';
    await appendSessionEvent(row.id, "pod_ended", { reason: "evicted", at: new Date().toISOString(), message: words });
    await diedBeforeRestart(row.id);
    await reviveDiedBeforeRestart([]);
    expect(await until(() => clis.some((c) => c.prompts.some(plainRestarted)), 5000)).toBe(true);
    expect(clis.some((c) => c.prompts.some((p) => p.includes("was evicted by its node") || p.includes(words)))).toBe(false);
    expect((await revivals(row.id)).map((e) => e.payload)).toEqual([{ kind: "mid_turn", cause: "runner_died", restarted: true }]);
  });

  it("leaves an old row's second stored OOM kill inside the quiet window down, writing no line of its own (AFK-11053)", async () => {
    const { row } = await aDo();
    await appendSessionEvent(row.id, "runner_lost", { kind: "mid_turn", cause: "oom_killed", limitBytes: 1.5 * GiB });
    await podEnd(row.id, "oom_killed", 1.5 * GiB);
    await diedBeforeRestart(row.id);
    const errorsBefore = (await listSessionEvents(row.id)).filter((e) => e.type === "error").length;
    await reviveDiedBeforeRestart([]);
    // A quiet death looks for the cell's word of a move until moveHeldMs past its stored death, then
    // reads the store once more, so a wait of moveHeldMs alone ends with it under load (AFK-11979).
    // The step puts the clock past that window at once (AFK-11802); the bound still holds a real one.
    stepClock(RUNNER_REVIVE.moveHeldMs);
    expect(await until(() => !sessionRevives.reviving(row.id), RUNNER_REVIVE.moveHeldMs + 5000)).toBe(true);
    expect(await revivals(row.id)).toHaveLength(1);
    expect((await listSessionEvents(row.id)).filter((e) => e.type === "error")).toHaveLength(errorsBefore);
  });

  // A stored move by eviction (AFK-4728): the words come from the move, or, from a move stored before it
  // carried them, from the pod_ended beside it; with none, it names no cause. Each revives at the stored ask.
  const storedWords = 'Usage of EmptyDir volume "tmp" exceeds the limit "4Gi".';
  for (const [what, moveMessage, endMessage, why] of [
    ["a move carrying the words", storedWords, storedWords, `evicted: ${storedWords}`],
    ["a move stored before the words, beside a pod_ended carrying them", undefined, storedWords, `evicted: ${storedWords}`],
    ["a move stored before the words, beside a pod_ended with none", undefined, undefined, "evicted"],
  ] as const) {
    it(`revives ${what} at boot at its stored ask, naming the cause the words give`, async () => {
      const { row } = await aDo();
      await appendSessionEvent(row.id, "pod_ended", { reason: "evicted", at: new Date().toISOString(), ...(endMessage ? { message: endMessage } : {}) });
      await appendSessionEvent(row.id, "cell_moved", { line: "moved: evicted for memory · back asking 2.5 GiB · the command that was running was lost", reason: "evicted", ...(moveMessage !== undefined ? { message: moveMessage } : {}), asksBytes: 2.5 * GiB, never: null });
      await diedBeforeRestart(row.id);
      await reviveDiedBeforeRestart([]);
      const prompt = () => clis.flatMap((c) => c.prompts).find((p) => p.includes("The pod your session ran in went (") && p.includes("afk's server also restarted"));
      expect(await until(() => prompt() !== undefined, 5000)).toBe(true);
      expect(prompt()).toContain(`went (${why}), so`);
      expect(prompt()).toContain("requests 2.5 GiB of memory");
      expect(prompt()!.includes("Its words name the `tmp` volume: /tmp is on your session's own disk")).toBe(endMessage !== undefined);
      expect((await revivals(row.id)).map((e) => e.payload)).toEqual([{ kind: "mid_turn", cause: "moved", reason: "evicted", asksBytes: 2.5 * GiB, ...(endMessage ? { message: endMessage } : {}), restarted: true }]);
    });
  }

  it("reads a move stored before it carried its reason and ask as no move", async () => {
    const { row } = await aDo();
    await podEnd(row.id, "evicted");
    await appendSessionEvent(row.id, "cell_moved", { line: "moved: evicted for memory · back asking 2 GiB" });
    await diedBeforeRestart(row.id);
    await reviveDiedBeforeRestart([]);
    expect(await until(toldRestart, 5000)).toBe(true);
    expect((await revivals(row.id)).map((e) => e.payload)).toEqual([{ kind: "mid_turn", cause: "runner_died", restarted: true }]);
  });

  it("holds a stored move no node can hold once, and leaves a newer Do's wait alone at the next boot", async () => {
    const { todo, row } = await aDo();
    await podEnd(row.id, "oom_killed", 8 * GiB);
    await appendSessionEvent(row.id, "cell_moved", { line: neverLine, reason: "oom_killed", asksBytes: 9 * GiB, never: "no node holds it" });
    await diedBeforeRestart(row.id);
    await reviveDiedBeforeRestart([]);
    expect(await until(async () => (await getTodo(todo.id))?.restWhy === neverLine)).toBe(true);
    expect(await until(() => !sessionRevives.reviving(row.id))).toBe(true);
    expect(await revivals(row.id)).toHaveLength(0);
    const last = (await listSessionEvents(row.id)).filter((e) => e.type === "error").at(-1);
    expect(last?.payload).toEqual({ message: `${neverLine}, so it was not revived` });

    // A person starts a new Do, which parks on a wait; afk restarts again.
    const theirs = await createSession("todo", todo.id, "Do", "do");
    await recordSessionStatus(theirs.id, "idle");
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: "the newer Do's wait" });
    restart(row.id);
    await reviveDiedBeforeRestart([]);
    await settle();
    expect((await getTodo(todo.id))?.restWhy).toBe("the newer Do's wait");
  });

  it("leaves a stored move no node can hold where another Do holds its todo", async () => {
    const { todo, row } = await aDo();
    await podEnd(row.id, "oom_killed", 8 * GiB);
    await appendSessionEvent(row.id, "cell_moved", { line: neverLine, reason: "oom_killed", asksBytes: 9 * GiB, never: "no node holds it" });
    await diedBeforeRestart(row.id);
    const theirs = await createSession("todo", todo.id, "Do", "do");
    await recordSessionStatus(theirs.id, "running");
    expect(await claimDo(todo.id, theirs.id)).toBeNull();
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: "the other Do's wait" });
    await reviveDiedBeforeRestart([]);
    expect(await until(() => !sessionRevives.reviving(row.id))).toBe(true);
    expect((await getTodo(todo.id))?.restWhy).toBe("the other Do's wait");
  });

  it("hands on no error a runner's death didn't write, nor a row with no resume handle", async () => {
    // Written before the marker was, as the first boot under it reads.
    const old = await aDo();
    await appendSessionEvent(old.row.id, "error", { message: "the runner stopped" });
    await setSessionStatus(old.row.id, "error");
    // A later error over the pump's own.
    const later = await aDo();
    await diedBeforeRestart(later.row.id);
    await appendSessionEvent(later.row.id, "error", { message: "its runner died" });
    // No resume handle.
    const product = await createProduct(`A restarted runner's product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Build it", BY_HUMAN);
    const bare = await createSession("todo", todo.id, "Do", "do");
    await diedBeforeRestart(bare.id);

    const since = new Date(Date.now() - 60_000).toISOString();
    const ids = (await sessionsDiedUnrevived(since)).map((r) => r.id);
    for (const id of [old.row.id, later.row.id, bare.id]) expect(ids).not.toContain(id);
  });
});

/**
 * AFK-817: AFK-637's `colima stop` card was pressed while that command had
 * the store down. The slot was emptied before the answer was written, the
 * write threw, and the call was never resolved: the CLI waited on a card no
 * press could reach again, and the session had no way out but End.
 */
describe("a card the CLI still waits on", () => {
  const CALL = {
    title: "Restart Colima's VM",
    why: "Restarting the VM is yours under the Ops policy.",
    command: "colima stop",
    cursor: 1,
    productId: "prod-1",
    ref: "AFK-637",
  };

  /** The next write to this session's log fails, as it did while afk-pg was down. */
  function storeDownOnce(session: LiveSession) {
    vi.spyOn(session as unknown as { append: () => Promise<unknown> }, "append").mockRejectedValueOnce(
      new Error("Connection terminated unexpectedly"),
    );
  }

  async function fold(id: string) {
    const t = new Transcript();
    for (const e of await listSessionEvents(id)) t.apply(e);
    return t.items.filter((i) => i.kind === "permission");
  }

  it("stays answerable when the answer could not be written, and the next press answers it", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await running(cli, session);
    const call = session.requestCommand(CALL as never);
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    const { requestId } = session.pendingPermission!;

    storeDownOnce(session);
    await expect(session.resolvePermission(requestId, true, undefined, { ran: true })).rejects.toThrow(
      "Connection terminated",
    );
    expect(session.pendingPermission?.requestId).toBe(requestId);

    expect(await session.resolvePermission(requestId, true, undefined, { ran: true })).toBe(true);
    expect(JSON.parse(await call).ran).toBe(true);
    expect(session.pendingPermission).toBeNull();
  });

  it("is let go by Stop as not run, the store down or not", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    const call = session.requestCommand(CALL as never);
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);

    storeDownOnce(session);
    await session.interrupt().catch(() => {});
    expect(JSON.parse(await call).ran).toBe(false);
    expect(session.pendingPermission).toBeNull();
    expect(cli.interrupts).toBe(1);

    // With the store up, the decline is in the log, so the card is drawn as declined.
    const again = session.requestCommand(CALL as never);
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    await session.interrupt();
    expect(JSON.parse(await again).ran).toBe(false);
    expect((await fold(id)).at(-1)).toMatchObject({ allow: false });
  });

  it("goes with the CLI's own cancel, rather than staying drawn for a call nobody holds", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    const cancel = new AbortController();
    const decision = card(session, "Bash", { command: "npm publish" }, cancel.signal);
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    cancel.abort();
    expect(await decision).toMatchObject({ behavior: "deny" });
    expect(await until(() => session.status === "running")).toBe(true);
    expect(session.pendingPermission).toBeNull();
    expect(await fold(id)).toMatchObject([{ gone: true }]);
  });

  it("is retired when its session ends, and not drawn after a revive", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    void card(session, "Bash", { command: "npm publish" });
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    const { requestId } = session.pendingPermission!;

    await session.endByHand();
    expect(
      (await listSessionEvents(id)).filter((e) => e.type === "permission_resolved").map((e) => e.payload),
    ).toEqual([{ requestId, gone: true }]);

    const next = new ScriptedCli();
    const revived = new LiveSession(id, async () => testSpec(), { query: next.fn });
    await running(next, revived);
    expect(revived.pendingPermission).toBeNull();
    expect(await fold(id)).toMatchObject([{ requestId, gone: true }]);
    expect(await revived.resolvePermission(requestId, true)).toBe(false);
    next.close();
  });

  it("is retired when a new process comes up under a card the last one left open", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    void card(session, "Bash", { command: "npm publish" });
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    const { requestId } = session.pendingPermission!;

    // The last process went without a word: no end, no answer. A start brings a new one up.
    const next = new ScriptedCli();
    const revived = new LiveSession(id, async () => testSpec(), { query: next.fn });
    await running(next, revived);
    expect(
      (await listSessionEvents(id)).filter((e) => e.type === "permission_resolved").map((e) => e.payload),
    ).toEqual([{ requestId, gone: true }]);
    next.close();
    cli.close();
  });

  it("is retired when its process ends on its own", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    void card(session, "Bash", { command: "npm publish" });
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    cli.close();
    expect(await until(() => session.status === "ended")).toBe(true);
    expect(await until(async () => (await fold(id)).some((c) => c.gone))).toBe(true);
    expect(session.pendingPermission).toBeNull();
  });
});

/* AFK-1040: presence is per person. A card is live only where the person it
   waits on is in the turn: its owner, or anyone while it is unowned. */
describe("whose presence keeps a card live (AFK-1040)", () => {
  it("is the owner's, however many others are here, and anyone's while it is unowned", async () => {
    const product = await createProduct(`Presence ${Math.random().toString(36).slice(2)}`);
    const row = await createSession("product", product.id, "Exploration");
    const session = new LiveSession(row.id, async () => testSpec(), { query: new ScriptedCli().fn });
    session.markUserPresent("p-jo");
    expect(session.addresseePresent).toBe(true);
    session.ownerId = "p-sam";
    expect(session.addresseePresent).toBe(false);
    session.markUserPresent("p-sam");
    expect(session.addresseePresent).toBe(true);
  });

  it("tells a running session its work changed owner, once, on its next turn", async () => {
    const product = await createProduct(`Owner note ${Math.random().toString(36).slice(2)}`);
    const row = await createSession("product", product.id, "Exploration");
    await noteOwner(row.id, { id: "p-sam", name: "Sam Okafor" }, { how: "reassigned", by: { id: "p-ada", name: "Ada" } });
    expect(await payloads(row.id, "owner_changed")).toEqual([
      { owner: { id: "p-sam", name: "Sam Okafor" }, how: "reassigned", by: { id: "p-ada", name: "Ada" } },
    ]);
    const { owedOwner } = await import("./people-known");
    const { listPeopleKnownEvents } = await import("./store/bound/sessions");
    expect(owedOwner(await listPeopleKnownEvents(row.id))?.change.owner).toEqual({ id: "p-sam", name: "Sam Okafor" });
  });
});
