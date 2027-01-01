/**
 * A Do whose turn ends with an answer told to it and not yet read, and
 * another question still out (AFK-15345): neither floor parks it before the
 * turn that reads the answer.
 *
 * One of the session manager's test files: the scripted CLI and the rest of
 * their shared world live in session-manager-testing.ts, which also says why
 * each mock below is there.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerDelivery } from "@/lib/answer-delivery";
import { heldAnswers } from "@/lib/held-answers";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { ANSWER_TURN_WAIT } from "@/lib/session-turn-ends";
import { createProduct, getTodo, setTodoOnActivity } from "@/lib/store/bound/products";
import { answerDeferredQuestion, deferQuestion, holdQuestion, settleHeldQuestion } from "@/lib/store/bound/deferred-questions";
import { createSession, setSessionCliId } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { initMessage, requestBegins, resultMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";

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

const OPTIONS = [{ label: "Yes" }, { label: "No" }];
const bound = ANSWER_TURN_WAIT.ms;
const added: string[] = [];
let n = 0;

afterEach(() => {
  ANSWER_TURN_WAIT.ms = bound;
  for (const id of added.splice(0)) liveSessions.live.delete(id);
});

/** A live Do mid-turn, told the answer to one question, the user's or a role's, with another still out: with the user, or held for a role. */
async function toldWithAnother(out: "user" | "role", from: "user" | "role" = "user") {
  const product = await createProduct(`Unread ${++n}`, { clientId: PERSONAL_CLIENT_ID });
  const todo = await createTodo(product.id, "The work", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const row = await createSession("todo", todo.id, "Do", "do");
  await setSessionCliId(row.id, `cli-${row.id}`);
  const cli = new ScriptedCli();
  const spec = async () => ({
    ...testSpec(),
    parkOnSitting: async () => await answerDelivery.parkOnSitting(row.id, todo.id),
    parkOnHeld: async () => await heldAnswers.parkOnHeld(row.id, todo.id),
  });
  const session = new LiveSession(row.id, spec, { query: cli.fn, finishGraceMs: 60_000 });
  liveSessions.live.set(row.id, session);
  added.push(row.id);
  await session.start({ text: "go" });
  cli.push(initMessage(`cli-${row.id}`));
  expect(await until(() => session.status === "running")).toBe(true);

  const common = { productId: product.id, todoId: todo.id, sessionId: row.id, options: OPTIONS };
  const a = from === "user" ? await deferQuestion({ ...common, question: "Ship it?" }) : await holdQuestion({ ...common, question: "Ship it?", heldFor: "ops_manager" });
  if (out === "user") await deferQuestion({ ...common, question: "And the docs?" });
  else await holdQuestion({ ...common, question: "And the docs?", heldFor: "ops_manager" });
  if (from === "user") {
    await answerDeferredQuestion(a.id, ["Yes"], null);
    expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(true);
  } else {
    await settleHeldQuestion(a.id, { labels: ["Yes"], typed: null, by: "the ops manager", why: "covered", forwarded: false });
    expect(await answerDelivery.deliverHeldAnswers(todo.id)).toBe(true);
  }
  expect(await until(() => cli.prompts.some((p) => p.includes("Ship it?")))).toBe(true);
  return { todo, row, cli, session };
}

const waitOn = async (todoId: string) => (await getTodo(todoId))?.waitOn ?? null;

describe("a turn that ends with an answer unread (AFK-15345, AFK-15354)", () => {
  for (const [out, kind, from] of [["user", "card", "user"], ["role", "role", "user"], ["user", "card", "role"], ["role", "role", "role"]] as const) {
    it(`leaves the Do running for the turn that reads the ${from}'s answer, which then parks it on what is out with the ${out}`, async () => {
      const d = await toldWithAnother(out, from);
      d.cli.push(resultMessage());
      expect(await until(() => d.session.status === "idle")).toBe(true);
      // Past the floors, which write their wait within this where nothing keeps them back.
      await new Promise((r) => setTimeout(r, 300));
      expect(d.cli.promptStreamEnded).toBe(false);
      expect(await waitOn(d.todo.id)).toBeNull();

      await requestBegins(d.cli, d.row.id);
      d.cli.push(resultMessage());
      expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
      expect(await waitOn(d.todo.id)).toMatchObject({ kind });
    });

    if (from === "role") continue;
    it(`parks the Do on what is out with the ${out} where the answer starts no turn within its wait`, async () => {
      ANSWER_TURN_WAIT.ms = 200;
      const d = await toldWithAnother(out);
      d.cli.push(resultMessage());
      expect(await until(() => d.cli.promptStreamEnded, 3_000)).toBe(true);
      expect(await waitOn(d.todo.id)).toMatchObject({ kind });
    });
  }

  it("leaves a turn under way when that wait is up to park the Do at its own end", async () => {
    ANSWER_TURN_WAIT.ms = 200;
    const d = await toldWithAnother("user");
    d.cli.push(resultMessage());
    expect(await until(() => d.session.status === "idle")).toBe(true);
    d.cli.push(initMessage(`cli-${d.row.id}`));
    await requestBegins(d.cli, d.row.id);
    expect(await until(() => d.session.status === "running")).toBe(true);
    // Twice the wait, from a turn that began within it.
    await new Promise((r) => setTimeout(r, 400));
    expect(await waitOn(d.todo.id)).toBeNull();
    d.cli.push(resultMessage());
    expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
    expect(await waitOn(d.todo.id)).toMatchObject({ kind: "card" });
  });

  it("leaves a Do a person is in the turn of running on its stored question, as the floor does", async () => {
    ANSWER_TURN_WAIT.ms = 200;
    const d = await toldWithAnother("user");
    d.session.presence.acted();
    d.cli.push(resultMessage());
    expect(await until(() => d.session.status === "idle")).toBe(true);
    // Past the wait, whose park the cases above show within it.
    await new Promise((r) => setTimeout(r, 400));
    expect(d.cli.promptStreamEnded).toBe(false);
    expect(await waitOn(d.todo.id)).toBeNull();
  });
});
