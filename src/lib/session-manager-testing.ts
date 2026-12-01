import { rolesTakingQuestions } from "./architect";
import { expect, vi } from "vitest";
import type { Options, PermissionResult, PreToolUseHookInput, SDKAssistantMessageError, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { LiveSession } from "@/lib/live-session";
import type { QueryFn, SessionQuery } from "@/lib/session-runner";
import { routeHooks } from "@/lib/session-hooks";
import { NOBODY, reached, type Reach, type RouteSeat } from "@/lib/route-policy";
import type { Origin } from "@/lib/grill";
import type { Account } from "@/lib/domain/clients";
import type { BoardFlag } from "@/lib/domain/delivery-chains";
import type { RoleJob } from "@/lib/domain/jobs";
import type { BoardSizeWorld } from "./board-size";
import { CLI_PROCESS_FIELD } from "@/lib/runner-protocol";
import { getProduct } from "@/lib/store/bound/products";
import { createSession, listSessionEvents } from "@/lib/store/bound/sessions";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { classifyRest } from "./rest-verdict";
import { notifySessionWaiting } from "@/lib/push";
// The session wiring that needs no tool (AFK-11079), as the server's take-over wires it. The tool
// factories stay unwired here: a file whose sessions reach one imports `./session-wire` itself.
import "./session-core-wire";

/**
 * The session manager's tests' shared world (AFK-3334): the scripted CLI,
 * message fixtures and helpers every session-manager-*.test.ts file reads.
 *
 * Each of those files opens with the same four mocks and the hoisted
 * `storeOut`; vitest takes a vi.mock in any module, so a shared module imported
 * first could hold them, as `cells/sessions.fixture.ts` does (AFK-9566). What
 * each is for:
 *
 * - `@/lib/push`: push is the one collaborator with a side effect outside the
 *   process, and both of its entry points are fire-and-forget — nothing under
 *   test awaits them or reads a result. Mocking it turns "did the machine try
 *   to tap you on the shoulder, and would it still have wanted to twenty
 *   seconds later" into something assertable without waiting out `GRACE_MS`.
 * - `./shell-env`: the login-shell probe. `shell-env.test.ts` is the only file
 *   that spawns a real one — everything else stubs it (AFK-39). LiveSession
 *   no longer needs this: the probe moved behind the `query` adapter, so a
 *   scripted CLI brings no shell with it. The two `sessionEnv` tests call it
 *   directly, and they are about composition, not about what a shell produces.
 * - `./db`, with `storeOut`: a store outage, for a session's revive after its
 *   runner died (AFK-2837). While `reads` is set, `getSession` throws as a
 *   store refusing connections does. Everything else is the real store.
 * - `./rest-verdict`: the rest classifier (AFK-267). Its own short-circuit
 *   already keeps the suite from spawning a CLI — it answers null under
 *   Vitest — but null is the one answer that proves nothing about what the
 *   session does with a verdict. Mocked so a verdict can be handed back, and
 *   with a settle short enough to wait out: the real one is two seconds, and
 *   the only thing the tests need from it is that it exists and can be
 *   cancelled. `isAmbient` is the real one on purpose: what counts as
 *   something to wait on is a rule the `rest` event's counts depend on, and
 *   stubbing it would let those assertions pass against a rule nobody applies.
 *
 * Each file opens its own store, as vitest isolates modules per file.
 */

export const restCalls = () => vi.mocked(classifyRest).mock.calls;

/** Read fresh, never held: `mockClear` swaps the array rather than emptying it. */
export const waitingCalls = () => vi.mocked(notifySessionWaiting).mock.calls;

/**
 * An account whose token file holds `token`, for the tests that build a real
 * environment (AFK-428). The caller names the fake, since a fixture key lives
 * only in a test file (Security standard, *Secrets*).
 */
export function tokenAccount(token: string): Account {
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-account-"));
  const tokenPath = path.join(/*turbopackIgnore: true*/ dir, "test.token");
  writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  return {
    id: "test-account",
    name: "Test",
    provider: "subscription",
    tokenPath,
    providerSettings: {},
    modelMap: {},
    isDefault: false,
    tokenRefusedAt: null,
    holder: null,
    budgets: { daily: null, weekly: null, monthly: null },
    providerStop: null,
    usageLimit: null,
    credentialUnreadable: null,
    toolsByCommand: false,
    createdAt: new Date().toISOString(),
  };
}

/**
 * LiveSession against a scripted Claude process.
 *
 * The seam is the constructor's `query` adapter: everything interesting in
 * this class — the back-pressured input queue, the permission bridge and its
 * verbatim VSCode-parity deny strings, event persistence — sits between
 * LiveSession and a CLI that isn't here. `ScriptedCli` is the second adapter,
 * and having a second one is what makes the seam real.
 *
 * The database is a fresh in-memory store per test file (HARNESS_DB in
 * vitest.config.mts), so these assert on rows that actually landed.
 */

/** Message fixtures. LiveSession reads exactly three fields off the stream —
 *  `type`, `subtype` and `session_id` — and persists the rest verbatim for
 *  the client to reduce. Cast once here rather than padding every fixture
 *  with forty fields of CLI-shaped noise that nothing under test looks at. */
export function initMessage(cliSessionId: string, socket?: string, stamp?: string): SDKMessage {
  return {
    type: "system",
    subtype: "init",
    session_id: cliSessionId,
    ...(socket ? { messaging_socket_path: socket } : {}),
    // The runner's stamp (AFK-9520), what an init in a cell pod names its process by.
    ...(stamp ? { [CLI_PROCESS_FIELD]: stamp } : {}),
  } as SDKMessage;
}

/** The CLI beginning a request (AFK-9860), as Claude Code writes one at every request: what the session was told before it is heard. */
export function requestBegun(): SDKMessage {
  return { type: "system", subtype: "status", status: "requesting", session_id: "cli-1" } as unknown as SDKMessage;
}

/**
 * The CLI begins a request once it holds what it was told (AFK-9860), as a
 * real CLI writes `requesting` only after reading its input: waits for
 * `words` among its prompts where given, then a few milliseconds, so the
 * request is stored after the tell rather than in its millisecond, pushes the
 * request, and waits until the store holds it and has marked what it heard.
 */
export async function requestBegins(cli: ScriptedCli, sessionId: string, words?: string): Promise<void> {
  if (words !== undefined) expect(await until(() => cli.prompts.some((p) => p.includes(words)))).toBe(true);
  await new Promise((r) => setTimeout(r, 5));
  const requests = async () => (await payloads(sessionId, "sdk")).filter((p) => (p as { status?: unknown }).status === "requesting").length;
  const before = await requests();
  cli.push(requestBegun());
  expect(await until(async () => (await requests()) > before)).toBe(true);
  // The mark follows the event's insert on the store's one connection, so a read after it waits for it.
  await requests();
}

export function resultMessage(): SDKMessage {
  return { type: "result", subtype: "success", session_id: "cli-1" } as SDKMessage;
}

/** What the CLI answers a resume of a transcript it no longer has with, before any init (AFK-1349). */
export function staleResumeResult(): SDKMessage {
  return {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    num_turns: 0,
    session_id: "cli-1",
    errors: ["No conversation found with session ID: cli-stale"],
  } as unknown as SDKMessage;
}

/**
 * The two messages a turn dies to when Claude.ai is down (AFK-96), in the
 * order the CLI emits them.
 *
 * The first is the synthetic assistant message the CLI writes once its own
 * in-request retries are exhausted: its text is the "API Error: …" line you
 * see, and the `error` field beside it is the kind. The second is the
 * `result` that always follows — subtype `success`, because the request
 * pipeline completed; `is_error` and `api_error_status` are what say it
 * completed badly. Verified against the CLI 2.1.241 binary.
 */
/** One assistant message carrying a single tool call, as a building turn sends it. */
export function building(tool: { name: string; input: unknown }): SDKMessage {
  return {
    type: "assistant",
    session_id: "cli-1",
    parent_tool_use_id: null,
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: `tu-${tool.name}`, name: tool.name, input: tool.input }],
    },
  } as unknown as SDKMessage;
}

export function apiErrorTurn(
  kind: SDKAssistantMessageError,
  status: number | null,
  text = `API Error: ${status ?? ""} ${kind}. This is a server-side issue, usually temporary — try again in a moment.`,
): SDKMessage[] {
  return [
    {
      type: "assistant",
      session_id: "cli-1",
      error: kind,
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text,
          },
        ],
      },
    } as unknown as SDKMessage,
    {
      type: "result",
      subtype: "success",
      session_id: "cli-1",
      is_error: true,
      api_error_status: status,
      terminal_reason: "api_error",
    } as unknown as SDKMessage,
  ];
}

/**
 * A Claude process that never was. The test pushes messages downstream and
 * reads the prompts the session pushed up, so the input queue is driven from
 * both ends: the first prompt is queued before anyone iterates, and later
 * sends arrive while the drain loop is parked on a waiter.
 */
export class ScriptedCli {
  /** The options LiveSession handed the adapter — canUseTool hangs off here. */
  options!: Options;
  /** Prompts the session sent us, in order. */
  readonly prompts: string[] = [];
  /** every block of every message pushed up, attachments included */
  readonly contents: unknown[][] = [];
  interrupts = 0;
  /** Times the session took the process away rather than asking it to leave. */
  closes = 0;
  /** Make close() kill the stream with a throw, as a reaped subprocess can. */
  closeKills = false;
  /** Make close() leave the stream up, as a process that won't go (AFK-2366). */
  closeIgnored = false;
  model: string | undefined | null = null;
  /** The flag layer, as `applyFlagSettings` has merged it — effort included. */
  flagSettings: Record<string, unknown> = {};

  private pending: SDKMessage[] = [];
  /** Both halves: a parked pump has to be able to receive a throw, not just
   *  an end — that is the difference between "the CLI exited" and "the CLI
   *  died", and LiveSession treats them differently. */
  private waiters: {
    resolve: (r: IteratorResult<SDKMessage>) => void;
    reject: (e: Error) => void;
  }[] = [];
  private closed = false;
  private failure: Error | null = null;

  readonly fn: QueryFn = ({ prompt, options }) => {
    this.options = options;
    void this.drain(prompt);
    return this.query();
  };

  /** The session closed its input — the real CLI's cue to exit. */
  promptStreamEnded = false;

  private async drain(prompt: AsyncIterable<SDKUserMessage>) {
    for await (const message of prompt) {
      const content = message.message.content;
      const blocks = Array.isArray(content) ? content : [];
      this.contents.push(blocks);
      // The typed words are the last block — attachments go ahead of them.
      const text = blocks.findLast(
        (b) => typeof b === "object" && b !== null && "type" in b && b.type === "text",
      );
      this.prompts.push(
        text && typeof text === "object" && "text" in text ? String(text.text) : "",
      );
    }
    this.promptStreamEnded = true;
  }

  /** Emit a message to the session's pump. */
  push(message: SDKMessage) {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value: message, done: false });
    else this.pending.push(message);
  }

  /** The CLI exited cleanly — the stream ends. */
  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) {
      w.resolve({ value: undefined as never, done: true });
    }
  }

  /** The CLI died — the stream throws, as the SDK's does. */
  fail(error: Error) {
    this.failure = error;
    for (const w of this.waiters.splice(0)) w.reject(error);
  }

  private next(): Promise<IteratorResult<SDKMessage>> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending.length > 0) {
      return Promise.resolve({ value: this.pending.shift()!, done: false });
    }
    if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  private query(): SessionQuery {
    return {
      [Symbol.asyncIterator]: () => ({ next: () => this.next() }),
      interrupt: async () => {
        this.interrupts++;
        return { still_queued: [] };
      },
      supportedModels: async () => [
        {
          value: "claude-opus-5",
          displayName: "Opus 5",
          description: "the big one",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] as const,
        },
      ],
      setModel: async (model) => {
        this.model = model;
      },
      applyFlagSettings: async (settings) => {
        // The real one shallow-merges top-level keys, which is exactly what
        // the effort dial relies on: a level, then null to clear it.
        Object.assign(this.flagSettings, settings);
      },
      // The SDK's `close` kills the CLI subprocess; the scripted stand-in
      // ends its stream, which is what a reaped process looks like from the
      // pump's side. `fail` is the other shape it can take, and the
      // hand-ended session must survive both.
      close: () => {
        this.closes++;
        if (this.closeIgnored) return;
        if (this.closeKills) this.fail(new Error("process killed"));
        else this.close();
      },
    };
  }
}

/** A spec that asks nothing of a real CLI — the adapter is scripted anyway. */
export function testSpec() {
  return {
    cwd: "/tmp",
    name: "widget/TODO-1",
    mcpServers: {},
    autoAllowToolPrefixes: ["mcp__harness__"],
    systemPromptAppend: "",
  };
}

/**
 * A Do's route as production builds it (AFK-1105): `routeHooks` over its
 * product as it stands, the seat and every transport real.
 */
export async function doRouteOf(sessionId: string, todo: { id: string; productId: string; creatorSessionId: string | null }) {
  const product = (await getProduct(todo.productId))!;
  return routeHooks(sessionId, product, "do", todo, await rolesTakingQuestions(product));
}

/**
 * Ask a batch production would store, as an asker does (AFK-1574): handed
 * back once to check what it would meet in the Inbox, then sent again
 * unchanged and stored. The builder's `checkStore` is what hands it back.
 */
export async function askStoring(session: LiveSession, input: Parameters<LiveSession["askQuestions"]>[0]): Promise<string> {
  expect(JSON.parse(await session.askQuestions(input)).notStoredYet, "handed back to check first").toBeDefined();
  return await session.askQuestions(input);
}

/** A Do's seat, for a test that stands its transports in. */
export function doSeat(rolesOn: RoleJob[] = [], origin = true): RouteSeat {
  return { asker: "do", rolesOn, origin };
}

/** A stand-in transport: the origin the test's mock gives is reached, null is nobody, and a throw is the executor's unreachable. */
export function stub<A extends unknown[]>(fn: (...a: A) => Origin | null | Promise<Origin | null>): (...a: A) => Promise<Reach> {
  return async (...a: A) => {
    const o = await fn(...a);
    return o ? reached(o) : NOBODY;
  };
}

/**
 * A session row plus the object driving it. The altitude is "product"
 * deliberately: it is the one attachment the store does not resolve to a
 * uuid, so no fixture todo is needed.
 */
export async function makeSession(
  cli: ScriptedCli,
  opts: {
    specFactory?: () => Promise<ReturnType<typeof testSpec>>;
    attachId?: string;
    job?: Parameters<typeof createSession>[3];
  } = {},
) {
  const record = await createSession("product", opts.attachId ?? "prod-1", "a test session", opts.job);
  const session = new LiveSession(
    record.id,
    opts.specFactory ?? (async () => testSpec()),
    { query: cli.fn },
  );
  return { id: record.id, session };
}

/**
 * The user in this session's turn (AFK-588). Presence lives on the live
 * session, so a row the test never started gets a stand-in for the readers
 * that only ask; the returned function takes it away again.
 */
export function presentIn(sessionId: string): () => void {
  const map = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
  const had = map.get(sessionId);
  if (had) {
    had.markUserPresent();
    return () => {};
  }
  map.set(sessionId, { userPresent: true, addresseePresent: true, status: "idle", rest: null } as unknown as LiveSession);
  return () => map.delete(sessionId);
}

/**
 * Lets a call that was started without being awaited run up to where it
 * waits on someone (AFK-655). The store answers in promises now, so a call
 * reaches its first card a few microtasks after it starts rather than
 * before it returns. Microtasks only, so it holds under fake timers too,
 * and deep enough for a statement on PGlite (AFK-654), which also resolves
 * in microtasks but in thousands of them where SQLite's took one.
 */
export async function drain(): Promise<void> {
  for (let i = 0; i < 5000; i++) await Promise.resolve();
}

/**
 * A transcript stream opened through the route itself (AFK-3107), read up to
 * its `attached`, so whatever it counts is counted; hand back its close.
 */
export async function streamOn(
  id: string,
  opts: { idle?: boolean; personId?: string; agent?: string } = {},
): Promise<() => Promise<void>> {
  const { GET } = await import("@/app/api/sessions/[id]/stream/route");
  const { PERSON_HEADER } = await import("./sign-in");
  const headers: Record<string, string> = {
    "user-agent": opts.agent ?? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  };
  if (opts.personId) headers[PERSON_HEADER] = `person:${opts.personId}`;
  const res = await GET(new Request(`http://x/api/sessions/${id}/stream?from=0${opts.idle ? "&idle=1" : ""}`, { headers }), {
    params: Promise.resolve({ id }),
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let body = "";
  while (!body.includes("event: attached")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the stream closed, having sent: ${body}`);
    body += decoder.decode(value);
  }
  return async () => {
    await reader.cancel();
  };
}

export async function until(check: () => boolean | Promise<boolean>, ms = 1000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) {
      // What reached that state may still be writing it down (AFK-655).
      await drain();
      return true;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  return await check();
}

export async function eventTypes(id: string): Promise<string[]> {
  return (await listSessionEvents(id)).map((e) => e.type);
}

/**
 * The payloads of one event type, for asserting on what a line will say:
 * the facts alone, without the words `sendPlatformMessage` keeps beside them
 * as `platformWords` (AFK-10919), which {@link wordsOf} reads.
 */
export async function payloads(id: string, type: string): Promise<Record<string, unknown>[]> {
  return (await listSessionEvents(id))
    .filter((e) => e.type === type)
    .map((e) => factsOf(e.payload));
}

/** A payload without the words kept beside its facts (AFK-10919). */
export function factsOf(payload: unknown): Record<string, unknown> {
  const { platformWords: _words, ...facts } = payload as Record<string, unknown>;
  return facts;
}

/** The words each event of one type kept as `platformWords` (AFK-10919). */
export async function wordsOf(id: string, type: string): Promise<unknown[]> {
  return (await listSessionEvents(id)).filter((e) => e.type === type).map((e) => (e.payload as { platformWords?: unknown }).platformWords);
}

/**
 * The panel was told who holds a routed ask from its first grill event
 * (AFK-694): every route awaits before it lands on the grill, so an event
 * sent ahead of it reads as the user's to answer.
 */
export async function grillsSinceAskCarry(id: string, routedTo: string): Promise<void> {
  const views = (await payloads(id, "grill")).filter((g) => g !== null);
  expect(views.length).toBeGreaterThan(0);
  for (const view of views) expect(view).toMatchObject({ routedTo });
}

/*
 * The deny strings are quoted here rather than imported: they mirror the
 * VSCode extension verbatim (recorded in the *VSCode chat parity* document in
 * afk's own doc store) and the assertion is that they still do. Importing the constants would only assert that a string
 * equals itself.
 */
export const DENY_DEFAULT =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";

export const DENY_REASON_PREFIX =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). The user provided the following reason for the rejection: ";

/** Put a tool call through the bridge and hand back the pending promise. */
export function ask(
  cli: ScriptedCli,
  toolName: string,
  input: Record<string, unknown> = {},
): Promise<PermissionResult | null> {
  return cli.options.canUseTool!(toolName, input, {
    signal: new AbortController().signal,
    toolUseID: "tu-1",
    requestId: "req-1",
  });
}

/** Raise afk's own card for a call, as a handler does (`approveProposal`), and hand back the pending decision. */
export function card(
  session: LiveSession,
  toolName: string,
  input: Record<string, unknown> = {},
  signal: AbortSignal = new AbortController().signal,
): Promise<PermissionResult> {
  return session.card.open(toolName, input, { signal });
}

/** Fire the PreToolUse hook the way the CLI does, and hand back its output. */
export async function preToolUse(
  cli: ScriptedCli,
  toolName: string,
  input: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  const matcher = cli.options.hooks!.PreToolUse![0];
  // The matcher is what keeps the callback off unrelated tools in the real
  // CLI; asserting it here means a tool added to the set but not the regex
  // cannot pass this test while silently never firing in production.
  expect(new RegExp(matcher.matcher!).test(toolName)).toBe(
    toolName.startsWith("mcp__playwright__browser_") &&
      toolName !== "mcp__playwright__browser_storage_state",
  );
  const out = await matcher.hooks[0](
    {
      hook_event_name: "PreToolUse",
      tool_name: toolName,
      tool_input: input,
      tool_use_id: "tu-1",
    } as never,
    "tu-1",
    { signal: new AbortController().signal },
  );
  return "hookSpecificOutput" in out
    ? (out.hookSpecificOutput as { updatedInput?: Record<string, unknown> }).updatedInput
    : undefined;
}

/**
 * Fire the checkout-guard PreToolUse hook — the second matcher block, sibling
 * to INLINE_ONLY_MATCHER's — the way the CLI does, and hand back its verdict.
 */
export async function checkoutGuard(
  cli: ScriptedCli,
  toolName: string,
  input: Record<string, unknown>,
  cwd = "/tmp",
): Promise<{ permissionDecision?: string; permissionDecisionReason?: string } | undefined> {
  const matcher = cli.options.hooks!.PreToolUse![1];
  const out = await matcher.hooks[0](
    {
      hook_event_name: "PreToolUse",
      tool_name: toolName,
      tool_input: input,
      tool_use_id: "tu-1",
      cwd,
      session_id: "s-1",
      transcript_path: "",
    } as never,
    "tu-1",
    { signal: new AbortController().signal },
  );
  return "hookSpecificOutput" in out
    ? (out.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string })
    : undefined;
}

export async function running(cli: ScriptedCli, session: LiveSession) {
  await session.start({ text: "go" });
  cli.push(initMessage("cli-1"));
  expect(await until(() => session.status === "running")).toBe(true);
}

/**
 * Fire the PostToolUse hook the way the CLI does, with the call's result as
 * MCP carries it, and hand back the classifierContext it attached.
 */
export async function postToolUse(
  cli: ScriptedCli,
  toolName: string,
  response: unknown,
): Promise<string | undefined> {
  const matcher = cli.options.hooks!.PostToolUse![0];
  expect(new RegExp(matcher.matcher!).test(toolName)).toBe(toolName === "mcp__harness__ask_questions");
  const out = await matcher.hooks[0](
    {
      hook_event_name: "PostToolUse",
      tool_name: toolName,
      tool_input: {},
      tool_response: response,
      tool_use_id: "tu-1",
    } as never,
    "tu-1",
    { signal: new AbortController().signal },
  );
  return "hookSpecificOutput" in out
    ? (out.hookSpecificOutput as { classifierContext?: string }).classifierContext
    : undefined;
}

/* AFK-839. An account names its provider, and the CLI degrades rather than
   fails on what it can't have: an API key whose helper didn't take runs on
   the machine's login, and a model without auto mode runs in `default`. So
   each spawn's first init is checked, and a model the account doesn't map
   fails at spawn. */
/** What each PreToolUse hook on Bash says of a command: the reasons of those that deny it. */
export async function bashDenials(cli: ScriptedCli, command: string): Promise<string[]> {
  const reasons: string[] = [];
  for (const m of cli.options.hooks!.PreToolUse!) {
    if (m.matcher && !new RegExp(m.matcher).test("Bash")) continue;
    for (const hook of m.hooks) {
      const out = (await hook(
        { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: "/afk-disk/workspace", session_id: "s", transcript_path: "", tool_use_id: "t" } as PreToolUseHookInput,
        undefined,
        { signal: new AbortController().signal },
      )) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
      if (out.hookSpecificOutput?.permissionDecision === "deny") reasons.push(out.hookSpecificOutput.permissionDecisionReason ?? "");
    }
  }
  return reasons;
}

/** A board-size world's claims over `flags` in memory, as the store makes them (AFK-2562). */
export function boardClaims(flags: BoardFlag[]): Pick<BoardSizeWorld, "claimBoardFlags" | "unclaimBoardFlags" | "pruneBoardFlags"> {
  const key = (f: Pick<BoardFlag, "count" | "real">) => `${f.count} ${f.real}`;
  return {
    claimBoardFlags: async (fs, role, at) =>
      flags.filter((g) => g.clearedAt === null && g.wokenAt === null && fs.some((f) => key(f) === key(g))).map((g) => Object.assign(g, { wokenRole: role, wokenAt: at })),
    unclaimBoardFlags: async (fs, role, at) => {
      for (const g of flags) if (g.wokenRole === role && g.wokenAt === at && fs.some((f) => key(f) === key(g))) Object.assign(g, { wokenRole: null, wokenAt: null });
    },
    pruneBoardFlags: async () => {},
  };
}
