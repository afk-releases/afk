/**
 * A command handed over in a turn the user didn't start goes to the ops
 * manager first (AFK-7220), by the hand question's route: answered, sourced
 * or handed back without reaching the user, placed in their Inbox by a
 * forward, and held for the ops manager where it can't be reached. In a turn
 * the user started, and from the ops manager itself, a command goes as it
 * always did.
 *
 * One of the session manager's test files. The scripted CLI and the rest of
 * their shared world live in session-manager-testing.ts, which also says why
 * each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerDelivery } from "@/lib/answer-delivery";
import { HELD_RETRY_MS, heldAnswers } from "@/lib/held-answers";
import { livePresence } from "@/lib/live-presence";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { reachRun } from "@/lib/reach-run";
import { sessionManager } from "@/lib/session-manager";
import { storeHooks } from "@/lib/session-hooks";
import { COMMAND_ANSWERS } from "@/lib/domain/cards";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { heldQuestionsFor, openDeferredQuestionsFor, openDeferredQuestionsOfSession } from "@/lib/store/bound/deferred-questions";
import { createProduct, setProductRole, setTodoOnActivity } from "@/lib/store/bound/products";
import { heldAnswersMessage } from "@/lib/wakes";
import { COMMAND_PLACED } from "@/lib/command-outcome";
import { createSession, setSessionCliId } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { readInbox } from "@/lib/inbox";
import { fromLine } from "@/lib/inbox-format";
import { ScriptedCli, testSpec, doRouteOf, drain, until, payloads, running, resultMessage } from "./session-manager-testing";
import { roleStartBackoffsRunForTests, roleStarts } from "./role-start-failures";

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

const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;

const COMMAND = {
  title: "Read the cell agent's log",
  why: "The agent's log says why the pod was evicted.",
  command: "kubectl --context afk-devsquad -n afk-cell-devsquad logs deploy/afk-cell-agent --tail=200",
  productId: "",
  ref: null as string | null,
  why_yours: "No route of mine reads the cell's logs",
  tried: "My kubeconfig's role reads no pod log; no declared tool reads it",
};

let n = 0;

/** A product with its ops manager on and live, and a Do on a human-filed todo off a sitting, which stores. */
async function anOpsProduct({ parks = true } = {}) {
  const product = await createProduct(`A command product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
  await setProductRole(product.id, "ops_manager", true);
  const opsRow = await createSession("product", product.id, "Ops manager", "ops_manager");
  const opsCli = new ScriptedCli();
  const ops = new LiveSession(opsRow.id, async () => testSpec(), { query: opsCli.fn });
  live.set(opsRow.id, ops);
  await running(opsCli, ops);
  const todo = await createTodo(product.id, "Find why the pod was evicted", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const doRow = await createSession("todo", todo.id, "Do", "do");
  await setSessionCliId(doRow.id, `cli-${doRow.id}`);
  const doCli = new ScriptedCli();
  const parkOnSitting = async () => await answerDelivery.parkOnSitting(doRow.id, todo.id);
  const asker = new LiveSession(
    doRow.id,
    async () => ({ ...testSpec(), ...(await doRouteOf(doRow.id, todo)), ...storeHooks(doRow.id, todo), ...(parks ? { parkOnSitting } : {}) }),
    { query: doCli.fn },
  );
  live.set(doRow.id, asker);
  await running(doCli, asker);
  const call = { ...COMMAND, productId: product.id, ref: todo.ref };
  return { product, opsRow, ops, opsCli, todo, doRow, doCli, asker, call };
}

describe("a command handed over off-turn goes to the ops manager first (AFK-7220)", () => {
  it("is routed to the ops manager as one question carrying the command, and reaches no Inbox", async () => {
    const { opsRow, todo, doRow, asker, call } = await anOpsProduct();
    const pending = asker.requestCommand(call);
    await drain();
    expect(await until(() => asker.routedTo === opsRow.id)).toBe(true);
    const [routed] = await payloads(opsRow.id, "questions_routed");
    expect(routed).toMatchObject({ todo: todo.ref, questions: [call.title] });
    expect(await payloads(doRow.id, "command_routed")).toEqual([{ title: call.title, to: "ops_manager" }]);
    expect(await openDeferredQuestionsFor(todo.id)).toEqual([]);
    expect(await payloads(doRow.id, "permission_request")).toEqual([]);

    await heldAnswers.answerFromOrigin(opsRow.id, todo.ref, [
      { question: call.title, labels: ["Answered from a route"], other: "Evicted for memory at 14:02", why: "my identity reads the cell agent's log" },
    ]);
    const result = JSON.parse(await pending);
    expect(result).toMatchObject({ ran: false, route: "answered", answeredBy: "the ops manager", answer: "Evicted for memory at 14:02" });
    expect(result.note).toMatch(/nothing reached the user/);
    expect(await openDeferredQuestionsFor(todo.id)).toEqual([]);
  });

  it("reads each of the ops manager's other moves in the command's words", async () => {
    for (const [label, route] of [["Sourced a tool or identity", "sourced"], ["Your own act", "own"]] as const) {
      const { opsRow, todo, asker, call } = await anOpsProduct();
      const pending = asker.requestCommand(call);
      await drain();
      expect(await until(() => asker.routedTo === opsRow.id)).toBe(true);
      await heldAnswers.answerFromOrigin(opsRow.id, todo.ref, [{ question: call.title, labels: [label], other: "read_cell reads it", why: "a read needed twice" }]);
      expect(JSON.parse(await pending)).toMatchObject({ route, answer: "read_cell reads it" });
    }
  });

  it("is placed in the Inbox by a forward, as a Command item from the ops manager for the Do, with no check first", async () => {
    const { product, opsRow, todo, asker, call } = await anOpsProduct();
    const pending = asker.requestCommand(call);
    await drain();
    expect(await until(() => asker.routedTo === opsRow.id)).toBe(true);
    await heldAnswers.answerFromOrigin(opsRow.id, todo.ref, [{ question: call.title, forward: true, why: "Production lists the cell" }]);
    const result = JSON.parse(await pending);
    expect(result).toMatchObject({ stored: true, placed: true, route: "placed", by: "the ops manager" });
    expect(result.note).toMatch(/wait_for\(\{ sitting: true \}\)/);
    const [stored] = await openDeferredQuestionsFor(todo.id);
    expect(stored).toMatchObject({
      question: call.title,
      forwardedBy: "the ops manager",
      options: [{ label: COMMAND_ANSWERS.ran }, { label: COMMAND_ANSWERS.notRun }],
      command: { command: call.command, whyYours: call.why_yours, tried: call.tried, ref: todo.ref },
    });
    const item = (await readInbox()).items.find((i) => i.key === `questions:${todo.id}:placed`)!;
    expect(item.from).toEqual({ lead: `${product.name} ops manager`, trail: `for ${todo.ref}` });
    expect(fromLine(item)).toBe(`${product.name} ops manager for ${todo.ref}`);
    expect(item.question?.command?.command).toBe(call.command);
  });

  it("is held for the ops manager, never placed, where it rests without settling it", async () => {
    const { opsRow, todo, asker, call } = await anOpsProduct();
    const pending = asker.requestCommand(call);
    await drain();
    expect(await until(() => asker.routedTo === opsRow.id)).toBe(true);
    reachRun.settleRoutesTo(opsRow.id);
    expect(JSON.parse(await pending)).toMatchObject({ ran: false, route: "with_ops" });
    expect(await openDeferredQuestionsFor(todo.id)).toEqual([]);
    expect((await heldQuestionsFor(todo.id)).map((q) => [q.question, q.heldFor])).toEqual([[call.title, "ops_manager"]]);
  });

  it("is refused without why_yours or tried, naming both, before anything is routed (Verification standard 2.5)", async () => {
    const { opsRow, doRow, asker, call } = await anOpsProduct();
    const { why_yours: _y, tried: _t, ...old } = call;
    await expect(asker.requestCommand(old)).rejects.toThrow(/needs why_yours and tried, and this call has no why_yours and no tried/);
    await expect(asker.requestCommand({ ...old, tried: call.tried })).rejects.toThrow(/this call has no why_yours\./);
    expect(await payloads(opsRow.id, "questions_routed")).toEqual([]);
    expect(await openDeferredQuestionsOfSession(doRow.id)).toEqual([]);
  });

  it("still goes straight to the user in a turn they started, without the two fields (2.2)", async () => {
    const { opsRow, doRow, doCli, asker, call } = await anOpsProduct({ parks: false });
    doCli.push(resultMessage());
    expect(await until(() => asker.status === "idle")).toBe(true);
    await asker.sendUserMessage("hand me the command");
    await livePresence.userJoined(doRow.id);
    const { why_yours: _y, tried: _t, ...old } = call;
    const pending = asker.requestCommand(old);
    expect(await until(() => asker.status === "awaiting_permission")).toBe(true);
    expect(asker.pendingPermission!.toolName).toBe("mcp__harness__request_command");
    expect(await payloads(opsRow.id, "questions_routed")).toEqual([]);
    await asker.resolvePermission(asker.pendingPermission!.requestId, true, undefined, { ran: true });
    expect(JSON.parse(await pending)).toMatchObject({ ran: true });
  });

  it("from the ops manager itself is stored for the user as before, needing neither field (2.2)", async () => {
    const { product, opsRow } = await anOpsProduct();
    const ownRow = await createSession("product", product.id, "Ops manager", "ops_manager");
    const ownCli = new ScriptedCli();
    const own = new LiveSession(
      ownRow.id,
      async () => ({ ...testSpec(), route: { asker: "ops_manager" as const, rolesOn: ["ops_manager" as const], origin: false }, ...storeHooks(ownRow.id, product.id) }),
      { query: ownCli.fn },
    );
    live.set(ownRow.id, own);
    await running(ownCli, own);
    const { why_yours: _y, tried: _t, ...old } = COMMAND;
    const result = JSON.parse(await own.requestCommand({ ...old, productId: product.id }));
    expect(result.stored).toBe(true);
    const [stored] = await openDeferredQuestionsOfSession(ownRow.id);
    expect(stored).toMatchObject({ question: COMMAND.title, forwardedBy: null, command: { command: COMMAND.command } });
    expect(await payloads(opsRow.id, "questions_routed")).toEqual([]);
    expect(await payloads(ownRow.id, "command_routed")).toEqual([]);
  });
});

/* Criterion 4: a command routed to an ops manager whose session dies before
   its first turn still reaches a session, as a held question does (AFK-555):
   held for the role, handed to the next session of it that starts, and
   placed for the user from there by a forward. */
describe("a command whose ops manager dies before its first turn (AFK-7220)", () => {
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
  });

  async function aDoWithAColdOps() {
    const product = await createProduct(`A cold ops product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    const roleRow = await createSession("product", product.id, "Ops", "ops_manager");
    await setSessionCliId(roleRow.id, `cli-${roleRow.id}`);
    const todo = await createTodo(product.id, "Find why the pod was evicted", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    const doCli = new ScriptedCli();
    const asker = new LiveSession(
      doRow.id,
      async () => ({
        ...testSpec(),
        ...(await doRouteOf(doRow.id, todo)),
        ...storeHooks(doRow.id, todo),
        parkOnSitting: async () => await answerDelivery.parkOnSitting(doRow.id, todo.id),
        parkOnHeld: async () => await heldAnswers.parkOnHeld(doRow.id, todo.id),
      }),
      { query: doCli.fn },
    );
    live.set(doRow.id, asker);
    await running(doCli, asker);
    return { roleRow, todo, doRow, asker, call: { ...COMMAND, productId: product.id, ref: todo.ref } };
  }

  it("holds it again, never placed, where the session it was handed to rests without settling it", async () => {
    const { roleRow, todo, asker, call } = await aDoWithAColdOps();
    const pending = asker.requestCommand(call);
    await drain();
    expect(await until(() => asker.routedTo === roleRow.id)).toBe(true);
    spawned[spawned.length - 1].fail(new Error("the CLI died"));
    expect(JSON.parse(await pending)).toMatchObject({ route: "with_ops" });
    // The backoff the failed start began has run (AFK-12149).
    expect(await until(() => roleStarts(roleRow.attachId, "ops_manager") !== null)).toBe(true);
    roleStartBackoffsRunForTests();
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
    expect(await until(async () => (await heldQuestionsFor(todo.id))[0]?.deliveredTo === roleRow.id)).toBe(true);
    await heldAnswers.settleHeldTo(roleRow.id);
    const [held] = await heldQuestionsFor(todo.id);
    expect(held).toMatchObject({ question: call.title, deliveredTo: null });
    expect(await openDeferredQuestionsFor(todo.id)).toEqual([]);
  });

  it("holds it when the ops manager it reached dies before its first turn, and a new session of it places it", async () => {
    const { roleRow, todo, doRow, asker, call } = await aDoWithAColdOps();
    const pending = asker.requestCommand(call);
    await drain();
    expect(await until(() => asker.routedTo === roleRow.id)).toBe(true);
    // The forced restart: the ops manager's revived CLI dies before its first turn.
    spawned[spawned.length - 1].fail(new Error("the CLI died"));
    const result = JSON.parse(await pending);
    expect(result).toMatchObject({ ran: false, route: "with_ops" });
    expect(result.note).toMatch(/wait_for\(\{ role: true \}\)/);
    const [held] = await heldQuestionsFor(todo.id);
    expect(held).toMatchObject({ question: call.title, heldFor: "ops_manager", command: { command: call.command, whyYours: call.why_yours } });
    expect(await openDeferredQuestionsFor(todo.id)).toEqual([]);

    // The next session of the role is handed it, once the failed start's backoff has run (AFK-12149), and its forward places the command.
    expect(await until(() => roleStarts(roleRow.attachId, "ops_manager") !== null)).toBe(true);
    roleStartBackoffsRunForTests();
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
    expect(await until(async () => (await heldQuestionsFor(todo.id))[0]?.deliveredTo === roleRow.id)).toBe(true);
    const routed = (await payloads(roleRow.id, "questions_routed")).at(-1);
    expect(routed).toMatchObject({ todo: todo.ref, questions: [call.title], held: true });
    await heldAnswers.answerFromOrigin(roleRow.id, todo.ref, [{ question: call.title, forward: true, why: "the cell is production" }]);
    expect(await heldQuestionsFor(todo.id)).toEqual([]);
    const [placed] = await openDeferredQuestionsFor(todo.id);
    expect(placed).toMatchObject({ question: call.title, forwardedBy: "the ops manager", command: { command: call.command } });
    expect(await payloads(doRow.id, "command_placed")).toEqual([{ by: "ops manager", title: call.title, held: true, why: "the cell is production" }]);
    // The answer revives the parked Do in the command's own words.
    const message = String(heldAnswersMessage(todo.ref, "ops manager", [{ question: call.title, labels: [COMMAND_PLACED], typed: null, why: "the cell is production", roleForwarded: false, command: placed.command }], 0));
    expect(message).toContain(`- Command: ${JSON.stringify(call.command)} (${JSON.stringify(call.title)}) → {"stored":true,"placed":true,"route":"placed"`);
    const answered = String(heldAnswersMessage(todo.ref, "ops manager", [{ question: call.title, labels: ["Your own act"], typed: "read it with read_cell", why: null, roleForwarded: false, command: placed.command }], 0));
    expect(answered).toContain('"route":"own","answeredBy":"the ops manager","answer":"read it with read_cell"');
    expect(liveSessions.get(doRow.id)).toBeDefined();
  });
});
