/**
 * AFK-7507. A session reaches afk's tools as a shell command where its
 * account says so, whatever its job, or where it is a Do on a todo that says
 * so, on any account; a Verify, a session of the product's, takes only what
 * its own account gives. Such a session is handed no harness server, its
 * runner serving `harness` on its loopback for `afk-tool` alone, and its
 * briefing ends with the note. The way is recorded at the session's first
 * spawn, and every revive keeps it, whatever either setting says by then.
 *
 * One of the session manager's test files: the scripted CLI and the rest of
 * their shared world live in session-manager-testing.ts, which also says why
 * each mock below is there.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { LiveSession } from "@/lib/live-session";
import type { QueryFn } from "@/lib/session-runner";
import { AFK_TOOL_NOTE } from "@/lib/afk-tool-note";
import { listAccounts, setAccountToolsByCommand } from "@/lib/store/bound/accounts";
import { createProduct, setTodoToolsByCommand } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { BY_HUMAN } from "@/lib/domain/todos";
import { createAccount } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { setPool } from "@/lib/store/bound/pools";
import { liveSessions } from "@/lib/live-sessions";
import { CLIENT_JOBS, PRODUCT_JOBS } from "@/lib/session-specs";
import type { SessionSpec } from "@/lib/session-spec";
import { servedTools } from "@/lib/docs-mcp";
import { splitOptions, RunnerLink } from "@/lib/runner-link";
import { harnessCallOf } from "@/lib/guardrails/afk-tool-harness";
import { isPublishDesign, toolDisplayName, toolHeaderParts } from "@/lib/transcript";
import { toolCommand } from "../../runner/scripted-cli.mts";
import type { AccountProvider } from "@/lib/domain/clients";
import { readInbox, settledRows } from "@/lib/inbox";
import { answerStoredCard } from "@/lib/stored-card-answers";
import { answerDelivery } from "@/lib/answer-delivery";
import { getDeferredQuestion, openDeferredQuestionsOfSession } from "@/lib/store/bound/deferred-questions";
import { scopeOfQuestion } from "@/lib/scope-of";
import { initMessage, resultMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";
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

/** What one spawn was handed: the options, and the servers its runner keeps off the engine. */
interface Spawned {
  options: Options;
  unhanded: string[] | undefined;
  session: LiveSession;
  cli: ScriptedCli;
}

/** Start a session on its row, as a first spawn or as a revive resuming its conversation, and say what it was spawned with. */
async function spawn(sessionId: string, resumeFrom?: string, specOf?: () => Promise<SessionSpec>): Promise<Spawned> {
  const cli = new ScriptedCli();
  let unhanded: string[] | undefined;
  const fn: QueryFn = (params) => {
    unhanded = params.unhanded;
    return cli.fn(params);
  };
  const spec = specOf ?? (async () => ({ ...testSpec(), systemPromptAppend: "The briefing." }));
  const session = new LiveSession(sessionId, spec, { query: fn });
  await session.start({ text: "go" }, undefined, undefined, resumeFrom);
  expect(await until(() => cli.options !== undefined), "it spawned").toBe(true);
  return { options: cli.options, unhanded, session, cli };
}

const append = (s: Spawned) => (s.options.systemPrompt as { append: string }).append;

/** Every account the pick could land on, set one way. */
async function accountsByCommand(byCommand: boolean) {
  for (const a of await listAccounts()) await setAccountToolsByCommand(a.id, byCommand);
}

let n = 0;
async function aTodo() {
  const product = await createProduct(`Tools ${++n}`, { clientId: PERSONAL_CLIENT_ID });
  return await createTodo(product.id, "Reach the tools", BY_HUMAN, "and here is why");
}

afterEach(async () => {
  await accountsByCommand(false);
});

describe("how a session reaches afk's tools", () => {
  it("hands a session at the default its harness and the briefing unchanged", async () => {
    const todo = await aTodo();
    const row = await createSession("todo", todo.id, "Do", "do");
    const s = await spawn(row.id);
    expect(s.unhanded).toBeUndefined();
    expect(append(s)).toBe("The briefing.");
  });

  it("moves every session on an account set to the command, whatever its job", async () => {
    await accountsByCommand(true);
    const todo = await aTodo();
    for (const row of [
      await createSession("todo", todo.id, "Do", "do"),
      await createSession("product", todo.productId, "Verify", "verify"),
      await createSession("product", todo.productId, "Exploration"),
      await createSession("product", todo.productId, "Tech lead", "tech_lead"),
    ]) {
      const s = await spawn(row.id);
      expect(s.unhanded, row.title).toEqual(["harness"]);
      expect(append(s), row.title).toBe(`The briefing.\n\n${AFK_TOOL_NOTE}`);
    }
  });

  it("moves a todo's Dos alone where the todo is set, and its Verify takes what its account gives", async () => {
    const todo = await aTodo();
    await setTodoToolsByCommand(null, todo.id, true);
    const doing = await spawn((await createSession("todo", todo.id, "Do", "do")).id);
    expect(doing.unhanded).toEqual(["harness"]);
    expect(append(doing)).toContain(AFK_TOOL_NOTE);
    const verifying = await spawn((await createSession("product", todo.productId, "Verify", "verify")).id);
    expect(verifying.unhanded).toBeUndefined();
    expect(append(verifying)).not.toContain(AFK_TOOL_NOTE);
    // A Do on another todo, on the same account, is not moved.
    const other = await spawn((await createSession("todo", (await aTodo()).id, "Do", "do")).id);
    expect(other.unhanded).toBeUndefined();
  });

  it("takes a change at the next session started, and a revive keeps the way its session started", async () => {
    const todo = await aTodo();
    const before = await createSession("todo", todo.id, "Do", "do");
    expect((await spawn(before.id)).unhanded).toBeUndefined();

    await setTodoToolsByCommand(null, todo.id, true);
    // The session already started revives as it began, on MCP.
    const revived = await spawn(before.id, "cli-1");
    expect(revived.unhanded).toBeUndefined();
    expect(append(revived)).not.toContain(AFK_TOOL_NOTE);
    // The next one started takes the setting.
    const after = await createSession("todo", todo.id, "Do", "do");
    expect((await spawn(after.id)).unhanded).toEqual(["harness"]);

    // And the other way: set back, the one that started by command revives by command.
    await setTodoToolsByCommand(null, todo.id, false);
    const back = await spawn(after.id, "cli-2");
    expect(back.unhanded).toEqual(["harness"]);
    expect(append(back)).toContain(AFK_TOOL_NOTE);
  });

  it("revives a session no spawn recorded on MCP, as it started, whatever the settings say now", async () => {
    await accountsByCommand(true);
    const todo = await aTodo();
    const row = await createSession("todo", todo.id, "Do", "do");
    const revived = await spawn(row.id, "cli-from-before");
    expect(revived.unhanded).toBeUndefined();
    expect(append(revived)).not.toContain(AFK_TOOL_NOTE);
  });
});

/**
 * AFK-8603. A client's exploration serves afk's tools as `harness`, as every
 * other session does, so the switch holds for it unchanged: on an account set
 * to the command its tools are on its runner's loopback alone, and `afk-tool`
 * reaches them under the name it calls.
 */
describe("a client exploration's way to afk's tools", () => {
  /** A client whose pool holds one account of its own, set one way, with a product to list. */
  async function aClient(byCommand: boolean, provider: AccountProvider = "scripted") {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-8603-"));
    const token = path.join(dir, "secret");
    writeFileSync(token, JSON.stringify({ apiKey: "sk-ant-api03-test" }));
    const tag = `${++n}-${Math.random().toString(36).slice(2)}`;
    // A Kiro seat runs its default where nothing names a model (AFK-8555).
    const account = await createAccount(`Client tools ${tag}`, token, { provider, ...(provider === "kiro" ? { modelMap: { default: "claude-sonnet-4.5" } } : {}) });
    await setAccountToolsByCommand(account.id, byCommand);
    const client = await createClient(`Client tools ${tag}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`client-tools-${tag}`, { clientId: client.id });
    return { client, product };
  }

  /** Spawn a client exploration on its real spec, as a first spawn or a revive. */
  async function explore(clientId: string, rowId?: string, resumeFrom?: string) {
    const id = rowId ?? (await createSession("client", clientId, "Exploration")).id;
    const s = await spawn(id, resumeFrom, () => CLIENT_JOBS.explore(clientId, id));
    liveSessions.set(s.session);
    s.cli.push(initMessage(`cli-${id}`));
    expect(await until(() => s.session.status === "running")).toBe(true);
    return { id, ...s };
  }

  /** A runner's link bound to what the spawn was handed, as a runner's boot binds it. */
  function linkOf(s: Spawned, id: string) {
    const link = new RunnerLink(id, "t", 0);
    link.bind(splitOptions(s.options).callbacks);
    return link;
  }

  const text = (answer: unknown) => ((answer as { result: { content: { text: string }[] } }).result.content ?? []).map((c) => c.text).join("\n");
  let call = 0;
  const rpc = (method: string, params?: unknown) => ({ jsonrpc: "2.0", id: ++call, method, ...(params ? { params } : {}) });

  it("on an account set to the command, hands no server for afk's tools, notes afk-tool, and answers from the client surface", async () => {
    const { client, product } = await aClient(true);
    const s = await explore(client.id);
    expect(s.unhanded).toEqual(["harness"]);
    expect(Object.keys(s.options.mcpServers ?? {})).not.toContain("docs");
    expect(append(s)).toContain(AFK_TOOL_NOTE);

    // What `afk-tool list` and `afk-tool list_products` send, answered from the client's own tools.
    const link = linkOf(s, s.id);
    const listed = (await link.mcp("harness", rpc("tools/list"), null, { command: true })) as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["list_products", "create_product", "create_doc", "ask_questions"]));
    const products = await link.mcp("harness", rpc("tools/call", { name: "list_products", arguments: {} }), `c-${call}`, { command: true });
    expect(text(products)).toContain(product.name);
  });

  it("reads a bare afk-tool call as a tool the session holds, allowed as its own", async () => {
    const { client } = await aClient(true);
    const s = await explore(client.id);
    const served = servedTools(s.options.mcpServers!.harness)!.map((t) => t.name);
    for (const tool of ["list_products", "create_doc", "ask_questions"]) {
      const read = harnessCallOf(toolCommand(tool, {}));
      expect(read?.name, tool).toBe(`mcp__harness__${tool}`);
      expect(served).toContain(tool);
      expect(s.session.spec?.autoAllowToolPrefixes.some((p) => read!.name.startsWith(p)), tool).toBe(true);
    }
  });

  it("on Kiro, is served send_message and list_agents beside its own tools, on MCP and by command", async () => {
    for (const byCommand of [false, true]) {
      const { client } = await aClient(byCommand, "kiro");
      const s = await explore(client.id);
      expect(s.unhanded, String(byCommand)).toEqual(byCommand ? ["harness"] : undefined);
      const served = servedTools(s.options.mcpServers!.harness)!.map((t) => t.name);
      expect(served, String(byCommand)).toEqual(expect.arrayContaining(["send_message", "list_agents", "list_products", "create_doc"]));
    }
  });

  it("at the default, reaches its tools over MCP as `harness`, every one allowed", async () => {
    const { client } = await aClient(false);
    const s = await explore(client.id);
    expect(s.unhanded).toBeUndefined();
    expect(append(s)).not.toContain(AFK_TOOL_NOTE);
    expect(Object.keys(s.options.mcpServers ?? {}).sort()).toEqual(["harness", "playwright"]);
    expect(servedTools(s.options.mcpServers!.harness)!.map((t) => t.name)).toContain("list_products");
  });

  it("revives a session from before AFK-8603 on `harness`, and still answers its old runner dialling `docs`", async () => {
    const { client, product } = await aClient(false);
    const { id } = await explore(client.id);
    // Revived: the conversation carries its `mcp__docs__` calls, and its new CLI is handed `harness`.
    const revived = await explore(client.id, id, "cli-before");
    expect(Object.keys(revived.options.mcpServers ?? {})).toContain("harness");
    // Adopted: a runner spawned before still dials `docs`, and is answered from `harness`.
    const link = linkOf(revived, id);
    const listed = await link.mcp("docs", rpc("tools/call", { name: "list_products", arguments: {} }), `c-${call}`);
    expect(text(listed)).toContain(product.name);
    expect(link.toolVersions()?.[link.servedName("docs")]).toBe(link.toolVersions()?.harness);
    // Its earlier calls, stored under `docs`, draw as they did.
    expect(toolDisplayName("mcp__docs__list_products")).toBe("docs [list_products]");
    expect(isPublishDesign("mcp__docs__publish_design")).toBe(true);
    expect(toolHeaderParts("mcp__docs__research", { question: "Who sells tables?" }).title).toBe("Research");
    // Nothing else is aliased.
    expect(await link.mcp("elsewhere", rpc("tools/list"), null)).toMatchObject({ error: { message: 'this session has no MCP server "elsewhere"' } });
  });

  /** What `afk-tool ask_questions` sends, and what comes back, as the call's JSON payload. */
  const ASKED = { questions: [{ question: "Which product should come first, the till or the bookings?", header: "First product", options: [{ label: "The till", recommended: true }, { label: "The bookings" }] }], remaining_estimate: 0 };
  async function askByCommand(link: RunnerLink): Promise<Record<string, unknown>> {
    const answer = await link.mcp("harness", rpc("tools/call", { name: "ask_questions", arguments: ASKED }), `c-${call}`, { command: true });
    return JSON.parse((answer as { result: { content: { text: string }[] } }).result.content.at(-1)!.text) as Record<string, unknown>;
  }

  it("stores a question asked through afk-tool at its client, and the call returns at once (AFK-8606)", async () => {
    const { client } = await aClient(true);
    const s = await explore(client.id);
    const link = linkOf(s, s.id);
    // Checked first, as a product session's batch is (AFK-1574): nothing waits at the client yet.
    const checked = await askByCommand(link);
    expect(checked).toMatchObject({ notStoredYet: [ASKED.questions[0].question], openAsks: [], waitingInInbox: [] });
    // Sent again unchanged, it is stored, and the call ends there.
    const stored = await askByCommand(link);
    expect(stored.deferred).toEqual([ASKED.questions[0].question]);
    const [q] = await openDeferredQuestionsOfSession(s.id);
    expect(q).toMatchObject({ productId: null, clientId: client.id, todoId: null, header: "First product" });
    // Its scope is the client's, so the client's people may answer it.
    expect(await scopeOfQuestion(q.id)).toEqual({ kind: "client", id: client.id });
  });

  it("shows a stored client question in the Inbox naming its client, and its answer reaches the session as a message (AFK-8606)", async () => {
    const { client } = await aClient(true);
    const s = await explore(client.id);
    const link = linkOf(s, s.id);
    await askByCommand(link);
    await askByCommand(link);
    s.cli.push(resultMessage());
    expect(await until(() => s.session.status !== "running")).toBe(true);
    const [q] = await openDeferredQuestionsOfSession(s.id);

    const item = (await readInbox()).items.find((i) => i.key === `questions:${s.id}`)!;
    expect(item).toMatchObject({ kind: "question", product: null, client: { id: client.id, name: client.name }, subject: "First product" });
    expect(item.from.lead).toBe(`${client.name} exploration`);
    expect(item.to).toMatchObject({ scope: client.name });

    expect(await answerStoredCard(q.id, ["The till"], null)).not.toBeNull();
    expect(await answerDelivery.deliverAnswersOf(q)).toBe(true);
    expect(await until(() => s.cli.prompts.some((p) => p.includes('user picked "The till"')))).toBe(true);
    expect((await getDeferredQuestion(q.id))!.toldAt).not.toBeNull();
    // It has left the Inbox, and History keeps its row, naming the client.
    expect((await readInbox()).items.some((i) => i.key === `questions:${s.id}`)).toBe(false);
    const [row] = await settledRows([{ key: `questions:${s.id}`, arrivedAt: q.createdAt, goneAt: new Date().toISOString(), openedAt: null }] as never);
    expect(row).toMatchObject({ product: null, client: { id: client.id }, settled: { how: "Answered by you" } });
  });

  it("takes back a question it stored at its client, and no other session's (AFK-8606)", async () => {
    const { client } = await aClient(true);
    const s = await explore(client.id);
    const link = linkOf(s, s.id);
    await askByCommand(link);
    await askByCommand(link);
    const withdraw = (session: string) =>
      linkOf(s, session).mcp("harness", rpc("tools/call", { name: "withdraw_questions", arguments: { questions: [ASKED.questions[0].question], reason: "Settled in the conversation" } }), `c-${call}`, { command: true });
    expect(text(await withdraw(s.id))).toContain('"withdrawn":1');
    expect(await openDeferredQuestionsOfSession(s.id)).toEqual([]);
  });

  it("stores a product exploration's question through afk-tool on its product, as before (AFK-8606)", async () => {
    const { product } = await aClient(true);
    const id = (await createSession("product", product.id, "Exploration")).id;
    const s = await spawn(id, undefined, () => PRODUCT_JOBS.explore(product.id, id));
    liveSessions.set(s.session);
    s.cli.push(initMessage(`cli-${id}`));
    expect(await until(() => s.session.status === "running")).toBe(true);
    const link = linkOf(s, id);
    await askByCommand(link);
    expect((await askByCommand(link)).deferred).toEqual([ASKED.questions[0].question]);
    const [q] = await openDeferredQuestionsOfSession(id);
    expect(q).toMatchObject({ productId: product.id, clientId: null });
    const item = (await readInbox()).items.find((i) => i.key === `questions:${id}`)!;
    expect(item.product).toEqual({ id: product.id, name: product.name });
    expect(item.client).toBeNull();
  });
});

