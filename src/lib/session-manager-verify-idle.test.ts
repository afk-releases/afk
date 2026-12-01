/**
 * AFK-11200. A Verify whose turn ends with its round still running, as one
 * whose engine failed its first call without a word did on staging, takes no
 * messages, so nothing would move it: it held its pod and its round until a
 * person ended it. afk ends it `VERIFY_IDLE_MS` after that turn, and the park
 * sweep lapses its round as any round whose session has gone, saying why, and
 * tells its Do to ask again. A Verify mid-turn, or whose verdict is in, is
 * never ended so.
 *
 * One of the session manager's test files: the scripted CLI and the rest of
 * their shared world live in session-manager-testing.ts, which also says why
 * each mock below is there.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { LiveSession } from "@/lib/live-session";
import { isLiveStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { createProduct, getTodo, setTodoWait } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, getSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createVerification, endVerification, getVerification, runningVerifications, startVerification } from "@/lib/store/bound/verifications";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { missedStartWords } from "./first-turn";
import { parkSweep, type ParkWorld } from "./park-sweep";
import { roundLost } from "./round-lost";
import { SETTLE_MS as REST_SETTLE_MS } from "./rest-verdict";
import { goneNote, LAPSED_NOTE, VERIFY_IDLE_END, VERIFY_IDLE_MS, VERIFY_IDLE_NOTE } from "./verify-idle";
import { ROUND_GRACE } from "./verify-rounds";
import { initMessage, payloads, ScriptedCli, testSpec, until } from "./session-manager-testing";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));
vi.mock("./rest-verdict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rest-verdict")>()),
  SETTLE_MS: 20,
  classifyRest: vi.fn(async () => null),
  classifyPeerTurn: vi.fn(async () => null),
}));

afterEach(() => vi.useRealTimers());

/** The turn staging saw: the engine's first call failed, and the turn said nothing. */
const ENGINE_ERROR = { type: "result", subtype: "error_during_execution", is_error: true, session_id: "cli-1" } as unknown as SDKMessage;

let n = 0;

/** A Do parked on its Verify's round 1, the round running on a Verify session of its own. */
async function aRound() {
  const product = await createProduct(`Verify idle ${++n}`, { clientId: PERSONAL_CLIENT_ID });
  const todo = await createTodo(product.id, "The change", BY_HUMAN);
  const doRow = await createSession("todo", todo.id, "Do");
  const v = await createVerification({
    productId: product.id,
    todoId: todo.id,
    doSessionId: doRow.id,
    repoName: "afk",
    branch: "fix",
    headSha: "6ae8fb7".padEnd(40, "0"),
    patchId: "p".repeat(40),
    messagesId: "m".repeat(64),
    round: 1,
    proof: "ran it",
    disputes: [],
    rulings: [],
  });
  await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "verify", verificationId: v.id, repo: "afk", branch: "fix", round: 1 }, why: "my Verify's verdict" });
  const row = await createSession("product", product.id, "Verify", "verify");
  expect(await startVerification(v.id, row.id)).toBe(true);
  return { todo, v, id: row.id };
}

/** A Verify session on `id`, its first turn begun and running. */
async function running(id: string) {
  const cli = new ScriptedCli();
  const session = new LiveSession(id, async () => testSpec(), { query: cli.fn });
  await session.start({ text: "Read the change." });
  cli.push(initMessage("cli-1"));
  expect(await until(() => session.status === "running")).toBe(true);
  return { cli, session };
}

/** The park sweep's tick over running rounds, as `managerWorld` reads them. */
function sweepWorld(): ParkWorld {
  return {
    liveTodoIds: async () => new Set(),
    healthRead: async () => ({ read: { state: "unanswered" as const, why: "unread" }, environment: null }),
    healthCarries: async () => false,
    conditions: {} as ParkWorld["conditions"],
    surface: async () => true,
    nudge: () => {},
    deliverHeld: () => {},
    runningVerifies: async () => await runningVerifications(),
    verifyGone: async (v, now) => await roundLost(v, ROUND_GRACE.change, now),
    verifyMissed: async (v) => (v.sessionId ? await missedStartWords(v.sessionId) : null),
  };
}

describe("a Verify idle with no verdict (AFK-11200)", () => {
  it("is ended after its grace once a turn ends in an engine error with no words, and its round lapses saying why", async () => {
    const { todo, v, id } = await aRound();
    const { cli, session } = await running(id);
    vi.useFakeTimers();
    cli.push(ENGINE_ERROR);
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.status).toBe("idle");

    await vi.advanceTimersByTimeAsync(VERIFY_IDLE_MS - 1_000);
    expect(cli.promptStreamEnded).toBe(false);
    expect(await payloads(id, "session_ended")).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([VERIFY_IDLE_END]);
    cli.close();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    expect(await until(async () => !isLiveStatus((await getSession(id))!.status))).toBe(true);

    // The park sweep reads it gone, lapses the round with why, and meets its Do's wait to ask again.
    await parkSweep(sweepWorld());
    expect(await getVerification(v.id)).toMatchObject({ state: "lapsed", note: VERIFY_IDLE_NOTE });
    const after = (await getTodo(todo.id))!;
    expect(after.waitMetAt).not.toBeNull();
    expect(after.waitOn).toMatchObject({ kind: "verify", verificationId: v.id, outcome: "lapsed" });
  });

  it("counts its grace afresh from a turn begun meanwhile", async () => {
    const { id } = await aRound();
    const { cli, session } = await running(id);
    vi.useFakeTimers();
    cli.push(ENGINE_ERROR);
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    await vi.advanceTimersByTimeAsync(VERIFY_IDLE_MS - 60_000);
    await session.sendUserMessage("go on");
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(ENGINE_ERROR);
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    // Past where the first turn's grace ran out, and still live.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(cli.promptStreamEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(VERIFY_IDLE_MS);
    expect(await payloads(id, "session_ended")).toEqual([VERIFY_IDLE_END]);
  });

  it("never ends one mid-turn", async () => {
    const { v, id } = await aRound();
    const { cli, session } = await running(id);
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(3 * VERIFY_IDLE_MS);
    expect(session.status).toBe("running");
    expect(cli.promptStreamEnded).toBe(false);
    expect(await payloads(id, "session_ended")).toEqual([]);
    expect((await getVerification(v.id))!.state).toBe("running");
  });

  it("leaves one whose verdict is in to end on its verdict", async () => {
    const { v, id } = await aRound();
    const { cli } = await running(id);
    expect(await endVerification(v.id, "passed", [], null)).toBe(true);
    vi.useFakeTimers();
    cli.push(ENGINE_ERROR);
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    await vi.advanceTimersByTimeAsync(2 * VERIFY_IDLE_MS);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "finished", verified: true }]);
  });

  it("is ended a grace after a server adopts it idle with its round running", async () => {
    const { id } = await aRound();
    await appendSessionEvent(id, "status", { status: "running" });
    await appendSessionEvent(id, "sdk", ENGINE_ERROR);
    await appendSessionEvent(id, "status", { status: "idle" });
    const next = new ScriptedCli();
    let q: Record<string, unknown> | null = null;
    const link = new Proxy({} as Record<string, unknown>, {
      get(_, key) {
        if (key === "bind" || key === "close") return () => {};
        if (key === "forward") return (prompt: unknown) => void (q = next.fn({ prompt, options: {} } as never) as unknown as Record<string, unknown>);
        const value = q?.[key as string];
        return typeof value === "function" ? value.bind(q) : value;
      },
    });
    vi.useFakeTimers();
    const adopted = new LiveSession(id, async () => testSpec(), { query: next.fn });
    await adopted.adopt(link as never, false);
    expect(adopted.status).toBe("idle");
    await vi.advanceTimersByTimeAsync(VERIFY_IDLE_MS - 1_000);
    expect(await payloads(id, "session_ended")).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await payloads(id, "session_ended")).toEqual([VERIFY_IDLE_END]);
  });

  it("gives a lapse its note only where afk ended the session idle", async () => {
    const product = await createProduct(`Verify idle note ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const [idle, byHand, none] = await Promise.all([1, 2, 3].map(() => createSession("product", product.id, "Verify", "verify")));
    await appendSessionEvent(idle.id, "session_ended", { ...VERIFY_IDLE_END });
    await appendSessionEvent(byHand.id, "session_ended", { by: "you" });
    expect(await goneNote(idle.id)).toBe(VERIFY_IDLE_NOTE);
    expect(await goneNote(byHand.id)).toBe(LAPSED_NOTE);
    expect(await goneNote(none.id)).toBe(LAPSED_NOTE);
    expect(await goneNote(null)).toBe(LAPSED_NOTE);
  });
});
