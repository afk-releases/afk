/**
 * AFK-9117. A Do's first write to a file waits for a question on its todo:
 * refused, with words that say what to do, until a session on the todo has
 * put one with `ask_questions`, and never again after. On Claude Code the
 * hold is the runner's `PreToolUse` hook; on Kiro the same hook, run in the
 * permission answer under each call's mapped name. A Verify, a role and an
 * exploration are never held.
 *
 * One of the session manager's test files: the scripted CLI and the rest of
 * their shared world live in session-manager-testing.ts, which also says why
 * each mock below is there.
 */
import { describe, expect, it, vi } from "vitest";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { LiveSession } from "@/lib/live-session";
import { AcpHooks, refusalNote, type AcpHookTable } from "@/lib/guardrails/acp-hooks";
import { mapKiroTool } from "@/lib/kiro-tools";
import { PLAN_HOLD_MATCHER, PLAN_HOLD_REFUSAL, QUESTION_PUT_EVENT } from "@/lib/plan-hold";
import { specFor } from "@/lib/session-specs";
import { createProduct } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, getSession, listSessionEvents } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { BY_HUMAN } from "@/lib/domain/todos";
import { ScriptedCli, until } from "./session-manager-testing";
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

/** Start a session on its row with the spec production picks for it, and hand back what it was spawned with. */
async function spawn(sessionId: string, resumeFrom?: string): Promise<{ options: Options; session: LiveSession }> {
  const cli = new ScriptedCli();
  const session = new LiveSession(sessionId, async () => await specFor((await getSession(sessionId))!), { query: cli.fn });
  await session.start({ text: "go" }, undefined, undefined, resumeFrom);
  expect(await until(() => cli.options !== undefined), "it spawned").toBe(true);
  return { options: cli.options, session };
}

/**
 * Every `PreToolUse` hook a call matches, run as both engines run them: the
 * runner's Kiro gate, which answers a permission by them, reads them exactly
 * as Claude Code does. The refusal's reason, or null where the call runs.
 */
async function gate(options: Options, toolName: string, input: Record<string, unknown> = { file_path: "/tmp/plan-hold.txt", content: "x" }) {
  const hooks = new AcpHooks({ hooks: options.hooks as AcpHookTable, cwd: "/tmp", sessionId: () => "kiro-1", signal: new AbortController().signal });
  const refused = await hooks.gate(toolName, input, "tu-1");
  return { refused, notes: hooks.takeNotes() };
}

let n = 0;
async function aTodo() {
  const product = await createProduct(`Plan hold ${++n}`, { clientId: PERSONAL_CLIENT_ID });
  return await createTodo(product.id, "Hold the plan step", BY_HUMAN, "before the first edit");
}

/** Put a question as a Do does, and wait until it is on the todo; the call itself waits on its answer, which no test gives. */
async function putQuestion(session: LiveSession, sessionId: string) {
  void session
    .askQuestions({
      questions: [{ question: "I'll build the hold in one hook. Agree?", header: "The plan", options: [{ label: "Yes", recommended: true }, { label: "No" }] }],
      remaining_estimate: 0,
    })
    .catch(() => {});
  expect(
    await until(async () => (await listSessionEvents(sessionId)).some((e) => e.type === QUESTION_PUT_EVENT)),
    "question_put recorded",
  ).toBe(true);
}

describe("the plan step's hold", () => {
  it("refuses a Do's first Edit, Write or NotebookEdit with what to do, and lets it through once a question is put", async () => {
    const todo = await aTodo();
    const row = await createSession("todo", todo.id, "Do", "do");
    const { options, session } = await spawn(row.id);
    expect(options.hooks!.PreToolUse!.some((m) => m.matcher === PLAN_HOLD_MATCHER)).toBe(true);
    for (const tool of ["Edit", "Write", "NotebookEdit"]) {
      expect((await gate(options, tool)).refused, tool).toBe(PLAN_HOLD_REFUSAL);
    }
    // The words tell the Do to put what it will build in a question first.
    expect(PLAN_HOLD_REFUSAL).toContain("Put what you will build, and any finding that could change it, on an `ask_questions` card first");
    // A read or a shell call is never held.
    expect((await gate(options, "Read")).refused).toBeNull();
    expect((await gate(options, "Bash", { command: "echo x > /tmp/plan-hold.txt" })).refused).toBeNull();

    await putQuestion(session, row.id);
    for (const tool of ["Edit", "Write", "NotebookEdit"]) expect((await gate(options, tool)).refused, tool).toBeNull();
  });

  it("refuses a Kiro Do's first fs_write, fs_append, str_replace or delete_file with the same words", async () => {
    const todo = await aTodo();
    const row = await createSession("todo", todo.id, "Do", "do");
    const { options, session } = await spawn(row.id);
    const calls = [
      { toolCallId: "c1", toolId: "fs_write", rawInput: { path: "/tmp/a.txt", text: "x" } },
      { toolCallId: "c2", toolId: "fs_append", rawInput: { path: "/tmp/a.txt", text: "x" } },
      { toolCallId: "c3", toolId: "str_replace", rawInput: { path: "/tmp/a.txt", oldStr: "x", newStr: "y" } },
      { toolCallId: "c4", toolId: "delete_file", rawInput: { path: "/tmp/a.txt" } },
    ];
    for (const call of calls) {
      const mapped = mapKiroTool(call);
      const { refused, notes } = await gate(options, mapped.name, mapped.input);
      expect(refused, call.toolId).toBe(PLAN_HOLD_REFUSAL);
      // Kiro hears the reason at its next turn, in the same words.
      expect(notes, call.toolId).toContain(refusalNote(mapped.name, PLAN_HOLD_REFUSAL));
    }
    await putQuestion(session, row.id);
    for (const call of calls) {
      const mapped = mapKiroTool(call);
      expect((await gate(options, mapped.name, mapped.input)).refused, call.toolId).toBeNull();
    }
  });

  it("holds no Do on a todo where an earlier session put a question, a revived Do included", async () => {
    const todo = await aTodo();
    const earlier = await createSession("todo", todo.id, "Do", "do");
    // An earlier Do asked before `question_put` was recorded: its card was answered.
    await appendSessionEvent(earlier.id, "question_answered", { question: "Which way?", answer: "This way" });
    const later = await createSession("todo", todo.id, "Do", "do");
    expect((await gate((await spawn(later.id)).options, "Edit")).refused).toBeNull();
    // The earlier Do revived, resuming its conversation.
    expect((await gate((await spawn(earlier.id, "cli-1")).options, "Write")).refused).toBeNull();

    // A question on another todo lifts nothing here.
    const other = await aTodo();
    const elsewhere = await createSession("todo", other.id, "Do", "do");
    await appendSessionEvent(earlier.id, QUESTION_PUT_EVENT, { questions: 1 });
    expect((await gate((await spawn(elsewhere.id)).options, "Edit")).refused).toBe(PLAN_HOLD_REFUSAL);
  });

  it("never holds a Verify, a role or an exploration", async () => {
    const todo = await aTodo();
    for (const row of [
      await createSession("product", todo.productId, "Verify", "verify"),
      await createSession("product", todo.productId, "Tech lead", "tech_lead"),
      await createSession("product", todo.productId, "Exploration"),
    ]) {
      const { options } = await spawn(row.id);
      expect(options.hooks!.PreToolUse!.some((m) => m.matcher === PLAN_HOLD_MATCHER), row.title).toBe(false);
      for (const tool of ["Edit", "Write", "NotebookEdit", "delete_file"]) expect((await gate(options, tool)).refused, `${row.title} ${tool}`).toBeNull();
    }
  });
});
