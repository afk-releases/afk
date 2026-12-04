/**
 * AFK-12863: a Do asleep on its own Verify was told nothing of the verdict.
 * The answer to its stored question stamped its wait due, the verdict's
 * stamp then refused a wait already stamped, and the revive for the answer
 * took the Verify wait off the todo, so nothing was left to revive it at
 * the verdict. A stamp with no outcome is answers owed, so the verdict and
 * a landing's end still meet it, and that revive leaves the wait standing.
 */
import { BY_PLATFORM } from "./domain/todos";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerDelivery } from "@/lib/answer-delivery";
import { LiveSession } from "@/lib/live-session";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives } from "@/lib/session-revives";
import { answerDeferredQuestion, deferQuestion } from "@/lib/store/bound/deferred-questions";
import { claimTodoWait, createProduct, getTodo, listDueRests, markAnswersDue, setTodoOnActivity, setTodoWait, stampLandingWait } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, setSessionCliId } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createVerification, startVerification } from "@/lib/store/bound/verifications";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { ENDED_ROUND_GRACE_MS, meetEndedVerifyWaits, recordVerify } from "./verify";
import { initMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";
// Its sessions are spawned with a harness server, so it wires the tool factories the helper leaves unwired (AFK-11079).
import "./session-wire";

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

const SENT_BACK = {
  verdict: "send_back" as const,
  findings: [{ id: "F1", kind: "verification" as const, severity: "major" as const, rule: "1.1", where: "a.ts", why: "no test", fix: "add one" }],
};
const LANDING = { kind: "landing", landingId: "l-12863", repo: "afk", branch: "fix" } as const;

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

afterEach(() => {
  sessionManager.liveSession = realFactory;
});

/** A Do parked on its own Verify round, which a Verify session runs, with a question of its own stored. */
async function asleepOnItsRound() {
  const product = await createProduct(`Own end ${++n}`, { clientId: PERSONAL_CLIENT_ID });
  const todo = await createTodo(product.id, "Fix the thing", { creator: "agent", sessionId: null });
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const row = await createSession("todo", todo.id, "Do", "do");
  await setSessionCliId(row.id, `cli-${row.id}`);
  await appendSessionEvent(row.id, "session_ended", { by: "finished" });
  const v = await createVerification({
    productId: product.id,
    todoId: todo.id,
    doSessionId: row.id,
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
  const verify = await createSession("product", product.id, "Verify", "verify");
  expect(await startVerification(v.id, verify.id)).toBe(true);
  await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "verify", verificationId: v.id, repo: "afk", branch: "fix", round: 1 }, why: "my Verify's verdict" });
  const q = await deferQuestion({ productId: product.id, todoId: todo.id, sessionId: row.id, question: "Ship the second part too?", options: [{ label: "Yes, ship it" }, { label: "No" }] });
  return { product, todo, row, v, verify: verify.id, q };
}

/** The answer to its question comes in, which stamps its wait due. */
async function answered(parked: Awaited<ReturnType<typeof asleepOnItsRound>>) {
  await answerDeferredQuestion(parked.q.id, ["Yes, ship it"], null);
  expect(await answerDelivery.deliverSittingAnswers(parked.todo.id)).toBe(true);
  expect((await getTodo(parked.todo.id))!.waitMetAt).not.toBeNull();
}

describe("a Do asleep on its own Verify, its question answered (AFK-12863)", () => {
  it("hears the verdict that came after the answer's stamp, beside the answer", async () => {
    const parked = await asleepOnItsRound();
    await answered(parked);

    expect(await recordVerify(parked.verify, SENT_BACK)).toMatchObject({ outcome: "sent_back" });
    const met = (await getTodo(parked.todo.id))!;
    expect(met.waitOn).toMatchObject({ kind: "verify", outcome: "sent_back" });
    const said = (met.waitOn as { said: string }).said;

    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("Yes, ship it")) ?? false)).toBe(true);
    expect(spawned[0].prompts.some((p) => p.includes(said))).toBe(true);
    expect((await getTodo(parked.todo.id))!.waitOn).toBeNull();
  });

  it("keeps its Verify wait through the answer's revive, so the verdict meets it after", async () => {
    const parked = await asleepOnItsRound();
    await answered(parked);
    const wait = (await getTodo(parked.todo.id))!.waitOn;

    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("Yes, ship it")) ?? false)).toBe(true);
    expect(await getTodo(parked.todo.id)).toMatchObject({ waitOn: wait, waitMetAt: null });

    expect(await recordVerify(parked.verify, SENT_BACK)).toMatchObject({ outcome: "sent_back" });
    const met = (await getTodo(parked.todo.id))!;
    expect(met.waitOn).toMatchObject({ kind: "verify", outcome: "sent_back" });
    expect(met.waitMetAt).not.toBeNull();
    expect((await listDueRests(new Date().toISOString())).map((d) => d.id)).toContain(parked.todo.id);
  });

  it("has the answer's stamp put back on the wait it kept where the revive's start fails", async () => {
    const parked = await asleepOnItsRound();
    await answered(parked);
    const claimed = await claimTodoWait(BY_PLATFORM, parked.todo.id, { keepOwnEnd: true });
    expect(claimed?.waitMetAt).not.toBeNull();
    expect((await getTodo(parked.todo.id))!.waitMetAt).toBeNull();

    await sessionRevives.putWaitBack(parked.todo.id, parked.row.id, claimed);
    const back = (await getTodo(parked.todo.id))!;
    expect(back.waitOn).toEqual(claimed!.waitOn);
    expect(back.waitMetAt).not.toBeNull();
  });

  it("is met by the park sweep's backstop where the round ended after the answer's stamp, untold", async () => {
    const parked = await asleepOnItsRound();
    await answered(parked);
    const { endVerification } = await import("@/lib/store/bound/verifications");
    expect(await endVerification(parked.v.id, "passed", [], null)).toBe(true);

    expect(await meetEndedVerifyWaits([(await getTodo(parked.todo.id))!], Date.now() + ENDED_ROUND_GRACE_MS + 1_000)).toEqual([parked.todo.id]);
    expect((await getTodo(parked.todo.id))!.waitOn).toMatchObject({ outcome: "passed" });
  });

  it("parks again at a turn's end on the wait kept, unless a background task of its own runs", async () => {
    const parked = await asleepOnItsRound();
    const session = new LiveSession(parked.row.id, async () => testSpec(), { query: new ScriptedCli().fn });
    expect(await session.turnEnds.holdsTodoWait()).toBe(true);
    session.liveTasks = [{ taskType: "local_bash", description: "pnpm test" }];
    expect(await session.turnEnds.holdsTodoWait()).toBe(false);
    // A wait the Do named of another kind ends it with its task, as before.
    await setTodoWait(BY_PLATFORM, parked.todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "word" });
    expect(await session.turnEnds.holdsTodoWait()).toBe(true);
  });
});

describe("what keeps a landing or Verify wait an answer stamped (AFK-12863)", () => {
  async function todoWaiting(on: Parameters<typeof setTodoWait>[2]["on"]) {
    const product = await createProduct(`Own end store ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Land it", { creator: "agent", sessionId: null });
    await setTodoWait(BY_PLATFORM, todo.id, { on, why: "my landing" });
    return todo;
  }

  it("writes a landing's end onto a wait stamped only for answers, and nothing onto one already ended", async () => {
    const todo = await todoWaiting(LANDING);
    await markAnswersDue(todo.id);
    expect(await stampLandingWait(BY_PLATFORM, todo.id, LANDING.landingId, { outcome: "landed", landed: "9d41c7b0", said: "landed" }, true)).toBe(true);
    expect((await getTodo(todo.id))!.waitOn).toMatchObject({ outcome: "landed" });
    expect(await stampLandingWait(BY_PLATFORM, todo.id, LANDING.landingId, { outcome: "failed", said: "failed" }, true)).toBe(false);
  });

  it("keeps only an own landing or Verify wait not yet ended, and only where asked", async () => {
    const kept = await todoWaiting(LANDING);
    await markAnswersDue(kept.id);
    await claimTodoWait(BY_PLATFORM, kept.id, { keepOwnEnd: true });
    expect(await getTodo(kept.id)).toMatchObject({ waitOn: LANDING, waitMetAt: null, restWhy: "my landing" });

    // A Start's claim, which asks nothing kept, takes it whole.
    const started = await todoWaiting(LANDING);
    await claimTodoWait(BY_PLATFORM, started.id);
    expect(await getTodo(started.id)).toMatchObject({ waitOn: null, restWhy: null });

    const ended = await todoWaiting({ ...LANDING, outcome: "landed", said: "landed" });
    await claimTodoWait(BY_PLATFORM, ended.id, { keepOwnEnd: true });
    expect((await getTodo(ended.id))!.waitOn).toBeNull();

    const other = await todoWaiting({ kind: "session", name: "x/role/X-1" });
    await claimTodoWait(BY_PLATFORM, other.id, { keepOwnEnd: true });
    expect((await getTodo(other.id))!.waitOn).toBeNull();
  });

  it("puts a stamp back only while the wait kept is still that one", async () => {
    const todo = await todoWaiting(LANDING);
    await markAnswersDue(todo.id, { ...LANDING, landingId: "another" });
    expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
    await markAnswersDue(todo.id, LANDING);
    expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
  });
});
