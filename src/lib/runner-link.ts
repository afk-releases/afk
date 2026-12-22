import type {
  CanUseTool,
  HookCallback,
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { hashToken } from "./sign-in";
import { authorise as authoriseRunner, heldLinks } from "./runner-auth";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { afkOrigin } from "./afk-url";
import { appendRunnerDelivery, appendSessionEvent, clearSessionRunner, noteRunnerHello, runnerOf, saveRunnerCall, startRunnerCall, handOverRunnerCalls, setRunnerSeq, setSessionRunner } from "./store/bound/sessions";
import type { SessionEvent } from "./domain/chrome-status";
import { servedTools } from "./docs-mcp";
import { cliSecretFilePaths } from "./cli-secret-files";
import { gitIncludeEnv } from "./git-remote";
import { answerCommand, answerRpc, toolSet, type McpToolSet } from "./mcp-rpc";
import { materialise } from "./uploads";
import { RUNNERS_ROOT } from "./repo-path";
import { sessionSecretsDir } from "./session-secrets";
import { settingsFilePath } from "./settings-file";
import { clamped } from "./work-class";
import { helloReceived, inputUuid } from "./engine-taken";
import {
  RUNNER_DIED_LINE,
  RUNNER_PROTOCOL,
  hookKey,
  type ControlReply,
  type HookSlot,
  type InboxItem,
  type OutboxEntry,
  type RunnerBoot,
  type RunnerCall,
  type RunnerControl,
  type RunnerFileReply,
  type RunnerRelay,
  type PodPage,
  type RunnerHello,
} from "./runner-protocol";
import { VIA_AFK_TOOL, withHarnessCalls } from "./guardrails/afk-tool-harness";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { threadPart } from "./thread-part";
import { HOLDER, leaseOn } from "./leader-holder";
import { outsideCall } from "./call-via";
import { outsideRequest } from "./request-note";
import { askedOf, callAnswered, callDelivered, callFailed, forgetLife, inCallSeat, noteAsked, noteCall, type CallSeat } from "./lost-calls";
import type { Delivered } from "./runner-protocol";
export type { Delivered } from "./runner-protocol";

/** The server a client session's runner dialled before AFK-8603: `servedName`. */
const CLIENT_SERVER_BEFORE = "docs";

/**
 * The server's end of a session's runner (AFK-659).
 *
 * A runner holds a session's SDK `query()` loop and its CLI in a process of
 * its own, outside the server's tree (`runner/runner.mts`), so a release or
 * a crash is a gap in the conversation rather than its end. This module is
 * everything the server does about one: it spawns it, it plays the SDK's
 * `Query` to the `LiveSession` driving it, it answers the hook, permission
 * and tool calls the runner sends, and — after a restart — it adopts the
 * runners still running into fresh live sessions.
 *
 * The protocol itself is in `runner-protocol.ts`.
 */

/** The runner's entry, beside the checkout the server runs from. */
export const RUNNER_SCRIPT = path.join(/*turbopackIgnore: true*/ process.cwd(), "runner", "runner.mts");

/** How long a fresh runner has to say hello before its start is called failed. */
const HELLO_WAIT_MS = 60_000;
/** How often a link checks its runner is still there. An object so a test can shorten it. */
export const RUNNER_WATCH = { ms: 2_000 };
/**
 * How long a closed runner has to end its stream before its link is retired
 * anyway (AFK-819): long enough for its last memory sync, which goes before
 * the end, and short of leaving a stale link for the next start to meet.
 */
export const CLOSE_GRACE_MS = 60_000;
/**
 * How long a pulling runner (AFK-639) may go unheard before it is taken for
 * gone: its pod is in a cell, so there is no pid here to signal. It says
 * hello at least every ten seconds (`HELLO_MS`, AFK-11118) and polls its
 * inbox, each through its cell's agent and the hub's door.
 */
export const PULL_SILENT_MS = 90_000;
/** How long an inbox poll is held when there is nothing for the runner: inside the door's 60 s. */
const INBOX_HOLD_MS = 25_000;
/**
 * How long a call's answer is kept for a resend that missed it: the runner
 * backs off at most 5 s between tries, so this is ample, and short of
 * holding every answer for the session's life.
 */
const ANSWER_KEPT_MS = 60_000;

/** What a runner's calls are answered with: the callbacks the session's options carried. */
interface Callbacks {
  canUseTool?: CanUseTool;
  hooks: Map<string, HookCallback>;
  mcp: Map<string, McpToolSet>;
}

// The sign-in gate hashes a bearer the same way to find its session (AFK-651).
export { hashToken };

/**
 * Split a session's options into what crosses to the runner as JSON and the
 * callbacks that stay here: `canUseTool`, every hook by a key the runner
 * names it with, and every in-process MCP server as the tools behind it.
 */
export function splitOptions(options: Omit<Options, "env">): {
  options: Record<string, unknown>;
  hooks: HookSlot[];
  callbacks: Callbacks;
} {
  const {
    canUseTool,
    hooks,
    mcpServers,
    spawnClaudeCodeProcess: _spawn,
    abortController: _abort,
    stderr: _stderr,
    ...rest
  } = options as Options;
  const callbacks: Callbacks = { canUseTool, hooks: new Map(), mcp: new Map() };
  const slots: HookSlot[] = [];
  for (const [event, matchers] of Object.entries(hooks ?? {})) {
    const nth = new Map<string, number>();
    for (const m of matchers ?? []) {
      const n = nth.get(m.matcher ?? "") ?? 0;
      nth.set(m.matcher ?? "", n + 1);
      const keys = m.hooks.map((hook, i) => {
        const key = hookKey(event, m.matcher, n, i);
        callbacks.hooks.set(key, hook);
        return key;
      });
      slots.push({ event, matcher: m.matcher, timeout: m.timeout, keys });
    }
  }
  const crossing: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(mcpServers ?? {})) {
    if (server.type === "sdk") {
      const tools = "instance" in server ? servedTools(server) : null;
      if (!tools) throw new Error(`the MCP server "${name}" was not made by serve(), so a runner cannot be given it`);
      callbacks.mcp.set(name, toolSet(name, tools));
    } else {
      crossing[name] = server;
    }
  }
  return {
    // JSON's own round trip: what does not survive it was never going to reach the runner.
    options: JSON.parse(JSON.stringify({ ...rest, mcpServers: crossing })),
    hooks: slots,
    callbacks,
  };
}

/**
 * How a session takes its runner's deliveries (AFK-726): stores them, in its
 * own order, and fans the events out, under the hash of the token its
 * runner holds (AFK-3188). What comes back is the stored ones, each beside
 * its runner seq; an entry left out was already applied, or came from a
 * runner the session no longer has.
 */
/** An `afk-tool` call's record, as the session stores it (AFK-8206): an SDK assistant or user message. */
export type ShellCallMessage = { type: "assistant" | "user"; message: Record<string, unknown>; parent_tool_use_id: string | null };

/** A shell call stored and not yet answered (AFK-8206). */
interface OpenShell {
  /** The assistant message that made it. */
  message: string | null;
  /** The subagent call it was made under, where it was. */
  parent: string | null;
  /** The harness tool it was read as, where the command is one `afk-tool` call alone. */
  whole: string | null;
  /** Its command names `afk-tool`. */
  names: boolean;
}

/** How long an `afk-tool` call waits for its shell call to be stored before it is recorded under none: an object, so a test can shorten it. */
export const SHELL_WAIT = { ms: 3_000 };

/** How long a call recorded under no shell stops its lone map counting it again. */
const UNPLACED_MS = 60_000;

/** A JSON-RPC answer to a tool call as a `tool_result`'s content. */
function resultOf(answer: unknown): { content: unknown; is_error: boolean } {
  const a = answer as { result?: { content?: unknown; isError?: unknown }; error?: { message?: unknown } } | null;
  if (a?.result) return { content: a.result.content ?? [], is_error: a.result.isError === true };
  return { content: [{ type: "text", text: typeof a?.error?.message === "string" ? a.error.message : "no answer" }], is_error: true };
}

export type DeliveryStore = (entries: Delivered, tokenHash: string) => Promise<{ seq: number; event: SessionEvent }[]>;

/** What marks a `RunnerLink` from any bundle's copy of this module (AFK-6040): `Symbol.for` is one registry per process. */
const RUNNER_LINK_BRAND = Symbol.for("afk.runner-link");

/** One outbox entry queued for the session, with the event it was stored as. */
type Queued = { entry: OutboxEntry; event?: SessionEvent; applied?: true };

/**
 * An entry with each `afk-tool` call in its message read as the harness call
 * it stands for (AFK-7503), before it is stored or taken: the stored event
 * and the message the session reads agree. The entry itself where nothing
 * changes.
 */
function withHarnessCallsIn(entry: OutboxEntry): OutboxEntry {
  if (!("message" in entry)) return entry;
  const message = withHarnessCalls(entry.message);
  return message === entry.message ? entry : { ...entry, message };
}

/**
 * One session's runner, as `LiveSession` sees it: an SDK `Query`. Its
 * messages arrive as the runner's outbox. Each delivery is stored as it
 * arrives, its events and `runner_seq` in one statement, so the store's ack
 * is atomic with what it acks (AFK-726); the session then takes them one at
 * a time, in order, each with the event it was stored as (`takenEvent`).
 * A batch is answered only once the session has taken all of it, which is
 * what holds the runner's next batch back while the session is busy.
 */
export class RunnerLink implements AsyncIterable<SDKMessage>, Pick<
  Query,
  "interrupt" | "supportedModels" | "setModel" | "applyFlagSettings" | "close"
> {
  /**
   * Any copy's link is a `RunnerLink` (AFK-6040). Next bundles this module
   * once per bundle, so the hello route's copy makes the link while the
   * session it is adopted into came from another bundle's factory (AFK-5974),
   * whose own class failed `instanceof`: the session took its runner for an
   * in-process query, stored every message twice and lost its runner with no
   * `lost` mark, so nothing revived it. Read by brand, every copy agrees.
   */
  static [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[RUNNER_LINK_BRAND] === true;
  }

  /** The brand `instanceof` reads, on the prototype, so every link carries it. */
  get [RUNNER_LINK_BRAND](): true {
    return true;
  }

  port: number | null = null;
  pid: number | null = null;
  /**
   * A runner in a pod (AFK-639): it is never dialled, but takes what the
   * server asks of it from its inbox, and is alive for as long as it is heard.
   */
  pull = false;
  /**
   * A pulling runner's way to the hub, as it named it at its hello
   * (AFK-6160): an http(s) origin, never dialled from here, or null where
   * it named none.
   */
  server: string | null = null;
  private heardAt = Date.now();
  private inbox: InboxItem[] = [];
  /**
   * Numbered from the link's making, in microseconds, never from 0: a pod's
   * runner keeps polling with the last number it took, across its server's
   * restart (a hub delivery, AFK-638), and drops anything numbered at or
   * below it. A new server's link counting from 0 again had its every item
   * dropped, and an adopted session never heard another word. The clock
   * is only a first guess: a wall clock can stand still or step back across
   * the restart, so {@link poll} numbers past any `after` it is handed
   * (AFK-6639).
   */
  private inboxSeq = Date.now() * 1000;
  private inboxWake: (() => void) | null = null;
  private replies = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  /** What the runner reaped of its session's processes, said with its end. */
  reaped: string[] = [];
  /** Its runner said at its hello that the session's input had ended (AFK-2366). */
  inputEnded = false;
  /**
   * Its runner frames what its engine takes (AFK-10649), as its last hello
   * said: a tell to it names the message it goes in (`mintToldIn`). False
   * until a hello says so, so a tell built before the first one keeps the
   * time rule.
   */
  takes = false;
  /** The uuids its last hello named as received and not yet framed (AFK-10649); null from a runner from before. */
  received: string[] | null = null;
  /** The uuid of the message passed to the runner and not yet answered (AFK-10649): neither in its hello nor still queued here. */
  inFlight: string | null = null;
  /** Called at each hello after the link's own reading of it (AFK-10649): what an adoption watches. */
  onHello: (() => void) | null = null;
  /** The runner went without ending its stream, so nothing it started was reaped. */
  died = false;
  /** Its runner is gone, died or retired: a call it asked for that is answered now reaches nobody (AFK-14080). */
  get gone(): boolean {
    return this.died || this.ended;
  }
  /** It went because its pod went (AFK-6664): a cell's word of the pod's end, or a signal its runner was stopped by. */
  podGone = false;
  /**
   * How the session records entries its runner can no longer send (AFK-711):
   * the adopting session writes it in its own order. A link with no session
   * behind it writes the event straight to the log.
   */
  onLost: ((from: number, to: number) => Promise<void>) | null = null;
  /**
   * How the session stores a delivery (AFK-726), through its own chain so
   * its events are fanned out in seq order. A link with no session behind it
   * yet asks `storeFor` for one, and with none there either stores straight
   * to the log, where nobody is watching.
   */
  onDeliver: DeliveryStore | null = null;
  /**
   * How the session records an `afk-tool` call a shell command made inside
   * it (AFK-8206): the call's `tool_use` as an assistant message, then its
   * `tool_result`. Unset, such a call is answered and recorded nowhere.
   */
  onShellCall: ((message: ShellCallMessage) => Promise<void>) | null = null;
  /** Each shell call stored and not yet answered, by its `tool_use` id: what an `afk-tool` call it makes is placed under. */
  private shells = new Map<string, OpenShell>();
  /** Calls recorded under no shell, by harness tool name and when, so a lone call's map arriving after them is not counted twice. */
  private unplaced: { name: string; at: number }[] = [];
  /** Calls waiting for a shell call to be stored, each woken by the next one. */
  private shellWaits = new Set<() => void>();
  /** The stored event of the message last handed to the session (AFK-726). */
  takenEvent: SessionEvent | null = null;

  private applied: number;
  private queued: number;
  /**
   * The last entry stored and queued (AFK-817): `queued` runs ahead of it
   * while a delivery is being stored, and falls back to it when one fails.
   */
  private stored: number;
  private queue: Queued[] = [];
  private wake: (() => void) | null = null;
  private taking: OutboxEntry | null = null;
  private acks: { seq: number; resolve: () => void }[] = [];
  /** Deliveries stored one after another, so their entries queue in order. */
  private storing: Promise<unknown> = Promise.resolve();
  private ended = false;
  private callbacks: Callbacks | null = null;
  private bound: Promise<void>;
  private settleBound!: () => void;
  readonly helloed: Promise<void>;
  private settleHello!: () => void;
  /** When the first turn's first assistant message was stored (AFK-966's start timing). */
  readonly firstTurn: Promise<number>;
  private settleTurn: ((at: number) => void) | null = null;
  /**
   * Settles as the link retires (AFK-4627), saying whether the hub had asked
   * its runner to close first: a person's End, a failed spawn, a finish
   * grace. An end nobody here asked for is a runner lost, or its CLI gone.
   */
  readonly over: Promise<{ closed: boolean }>;
  private settleOver!: (v: { closed: boolean }) => void;
  /** The hub asked its runner to close (`close()`). */
  private closing = false;
  /** Whether the hub asked its runner to close: a stop that follows is the hub's, not its pod's (AFK-9521). */
  get closeAsked(): boolean {
    return this.closing;
  }
  /** Each hook or permission call running, by the runner's id for it, so a resend joins it (AFK-1115). */
  private calls = new Map<string, { controller: AbortController; run: Promise<unknown> }>();
  /** A call's answer, kept a while after it is given, for a resend that missed it. */
  private answered = new Map<string, Promise<unknown>>();
  private watcher: ReturnType<typeof setInterval>;
  private grace: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly sessionId: string,
    readonly token: string,
    seq: number,
  ) {
    this.applied = seq;
    this.queued = seq;
    this.stored = seq;
    this.bound = new Promise((r) => (this.settleBound = r));
    this.helloed = new Promise((r) => (this.settleHello = r));
    this.firstTurn = new Promise((r) => (this.settleTurn = r));
    this.over = new Promise((r) => (this.settleOver = r));
    this.watcher = setInterval(() => this.checkAlive(), RUNNER_WATCH.ms);
    this.watcher.unref?.();
  }

  /** The callbacks a session's options carried: until they are here, calls wait. */
  bind(callbacks: Callbacks) {
    this.callbacks = callbacks;
    this.settleBound();
  }

  /** The runner said hello: where it is, now. */
  async heard(hello: RunnerHello) {
    this.heardAt = Date.now();
    this.pull = hello.pull === true;
    this.takes = hello.takes === true;
    this.received = helloReceived(hello.received);
    this.server = this.pull ? (podServer(hello.server) ?? this.server) : null;
    // A pulling runner's port is its pod's loopback, never dialled: it is
    // stored as 0, which is what says so to a server that adopts it later.
    const port = this.pull ? 0 : hello.port;
    if (this.pid !== hello.pid || this.port !== port) {
      this.pid = hello.pid;
      this.port = port;
      await noteRunnerHello(this.sessionId, hello.pid, port);
    }
    // A pod's runner offers its leases' sockets only once told (AFK-965): a
    // new one, a revive's or an adopted one, is told what its session has.
    if (this.pull && !this.toldSockets) {
      this.toldSockets = true;
      void Promise.resolve().then(() => podHello().offerSockets(this.sessionId)).catch((e) => log.error("runner-link", `session ${this.sessionId}'s simulator sockets`, e));
    }
    // And says what its browser shows (AFK-963), since afk can't ask its Chrome.
    if (this.pull && hello.pages !== undefined) {
      const pages = hello.pages;
      void Promise.resolve().then(() => podHello().notePages(this.sessionId, Array.isArray(pages) ? pages : null)).catch(() => {});
    }
    this.settleHello();
    this.onHello?.();
  }

  private toldSockets = false;

  /**
   * Have a pod's runner offer exactly these simulator sockets (AFK-965), and
   * wait until it does. A dialled runner is on afk's own machine, where afk
   * listens on them itself, so it is told nothing.
   */
  async offerSockets(sockets: string[]): Promise<void> {
    await this.helloed;
    if (!this.pull || this.ended) return;
    await this.viaInbox("/sockets", { sockets });
  }

  /**
   * Have a pod's runner pipe one page of its browser's CDP to the side port
   * as `stream` (AFK-963). Its answer says whether the page's websocket
   * opened; the pipe itself arrives at the side port.
   */
  async openScreen(stream: string, target: string): Promise<{ error?: string }> {
    await this.helloed;
    if (!this.pull || this.ended) return { error: "its runner is not a pod's" };
    return ((await this.viaInbox("/screen", { stream, target })) ?? {}) as { error?: string };
  }

  /**
   * Have a pod's runner connect to a port in its pod and pipe it to the side
   * port as `stream` (AFK-1157). Its answer says whether the port answered;
   * the pipe itself arrives at the side port.
   */
  async openForward(stream: string, port: number): Promise<{ error?: string }> {
    await this.helloed;
    if (!this.pull || this.ended) return { error: "its runner is not a pod's" };
    return ((await this.viaInbox("/forward", { stream, port })) ?? {}) as { error?: string };
  }

  /**
   * Have a pod's runner open a simulator lease's page relay onto `origin`, or
   * end it with `close` (AFK-11888, `page-relay.ts`). Its answer names the
   * relay's port on the pod's loopback; a runner from before answers an
   * error, as it does any control it doesn't know.
   */
  async pageRelay(ask: RunnerRelay): Promise<{ port?: number; closed?: boolean; error?: string }> {
    await this.helloed;
    if (!this.pull || this.ended) return { error: "its runner is not a pod's" };
    return ((await this.viaInbox("/relay", ask)) ?? {}) as { port?: number; closed?: boolean; error?: string };
  }

  /**
   * Have a pod's runner start a shell in its pod and pipe it to the side port
   * as `stream` (AFK-964). Its answer says whether the pty started; the pipe
   * itself arrives at the side port.
   */
  async openShell(stream: string, cols: number, rows: number): Promise<{ error?: string }> {
    await this.helloed;
    if (!this.pull || this.ended) return { error: "its runner is not a pod's" };
    return ((await this.viaInbox("/shell", { stream, cols, rows })) ?? {}) as { error?: string };
  }

  /**
   * Have a pod's runner write one file a tool minted for its session, or
   * remove it where `content` is null (AFK-3581). Its answer names the path
   * in the pod; a runner from before answers an error, as it does any
   * control it doesn't know.
   */
  async putFile(name: string, content: string | null): Promise<RunnerFileReply> {
    await this.helloed;
    if (!this.pull || this.ended) return { error: "its runner is not a pod's" };
    return ((await this.viaInbox("/file", { name, content })) ?? {}) as RunnerFileReply;
  }

  /* ---------- a pulling runner's inbox (AFK-639) ---------- */

  /**
   * A pulling runner's poll: its replies to what it was handed last, then
   * what is waiting for it, held up to {@link INBOX_HOLD_MS} while nothing is.
   */
  async poll(after: number, replies: { id: string; reply: unknown }[], holdMs = INBOX_HOLD_MS): Promise<InboxItem[]> {
    this.heardAt = Date.now();
    for (const { id, reply } of replies) {
      const waiting = this.replies.get(id);
      this.replies.delete(id);
      waiting?.resolve(reply);
    }
    // A runner that took a later number from an earlier server than this
    // link has numbered anything would drop all it is handed: number it
    // past what the runner has (AFK-6639). Nothing here was handed yet.
    if (after > this.inboxSeq) {
      this.inboxSeq = after;
      for (const item of this.inbox) item.seq = ++this.inboxSeq;
    }
    // Kept until the runner says it has them, so an answer lost on the way
    // (a door's timeout, a dropped connection) hands them again.
    while (this.inbox.length > 0 && this.inbox[0].seq <= after) this.inbox.shift();
    if (this.inbox.length === 0 && holdMs > 0 && !this.ended) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, holdMs);
        timer.unref?.();
        const self = this;
        function done() {
          clearTimeout(timer);
          if (self.inboxWake === done) self.inboxWake = null;
          resolve();
        }
        this.inboxWake?.();
        this.inboxWake = done;
      });
    }
    return [...this.inbox];
  }

  /** Hand a pulling runner a request, and wait for its answer on a later poll. */
  private viaInbox(route: InboxItem["route"], body: unknown): Promise<unknown> {
    if (this.ended) return Promise.reject(new Error("its runner has gone"));
    const id = randomBytes(9).toString("base64url");
    return new Promise((resolve, reject) => {
      this.replies.set(id, { resolve, reject });
      this.inbox.push({ seq: ++this.inboxSeq, id, route, body: body as InboxItem["body"] });
      this.inboxWake?.();
    });
  }

  /* ---------- the outbox ---------- */

  /**
   * Store what is new in a batch, queue it for the session, and answer once
   * the session has taken all of it.
   *
   * A runner drops an entry once a server has acknowledged it, and always
   * sends from the oldest it still holds, so a batch's first entry is where
   * its outbox begins. Past `queued + 1`, the entries between were acked to
   * a server whose record of it is gone — the board was put back to an older
   * copy (AFK-711) — and will never come. They are recorded as lost and
   * moved past; waiting for them left the session silent for good. A batch
   * that begins at or before `queued + 1` is a resend, taken as ever.
   *
   * What is new is stored a turn at a time (AFK-726): up to and including
   * each `result`, and the next turn's messages only once the session has
   * taken that result, so the status, rest and grill events its turn's end
   * writes fall between the two turns rather than after both. A batch
   * inside one turn is one statement.
   */
  async deliver(entries: OutboxEntry[]): Promise<number> {
    const first = entries.length > 0 ? Math.min(...entries.map((e) => e.seq)) : 0;
    if (first > this.queued + 1 && this.queue.length === 0 && !this.taking) await this.skipTo(first - 1);
    let last = 0;
    const fresh: OutboxEntry[] = [];
    for (const entry of [...entries].sort((a, b) => a.seq - b.seq)) {
      last = Math.max(last, entry.seq);
      if (entry.seq !== this.queued + 1) continue;
      fresh.push(this.unplacedKept(entry, withHarnessCallsIn(entry)));
      this.queued = entry.seq;
    }
    const turns: OutboxEntry[][] = [];
    let turn: OutboxEntry[] = [];
    for (const entry of fresh) {
      turn.push(entry);
      if ("message" in entry && (entry.message as { type?: unknown } | null)?.type === "result") {
        turns.push(turn);
        turn = [];
      }
    }
    if (turn.length > 0) turns.push(turn);
    // The store and the wait for the session timed apart while the thread's shares are read (AFK-13770).
    const run = threadPart("store", () => this.storing.then(async () => {
      for (const [i, entries] of turns.entries()) {
        // A delivery behind one whose store failed: the runner sends these
        // again, after what failed, since nothing past it was acked.
        if (entries[0].seq !== this.stored + 1) return;
        try {
          await this.store(entries);
        } catch (e) {
          // Not stored, so not taken as delivered (AFK-817). `queued` had
          // moved past these, so their resend was skipped as already in hand
          // and waited on an ack that could never come: one failed write,
          // during the store's outage at 09:44 on 12 Oct, left every session
          // live then storing nothing more until afk's next restart.
          this.queued = this.stored;
          throw e;
        }
        this.stored = entries[entries.length - 1].seq;
        // The session takes this turn's end before the next turn is stored.
        if (i < turns.length - 1) await this.taken(entries[entries.length - 1].seq);
      }
    }));
    this.storing = run.catch(() => {});
    await run;
    const target = Math.min(last, this.queued);
    await threadPart("taken", () => this.taken(target));
    return this.applied;
  }

  /** Store one turn's worth of a delivery and queue it, each message with its event. */
  private async store(entries: OutboxEntry[]) {
    const messages = entries.flatMap((e) => ("message" in e ? [{ seq: e.seq, message: e.message }] : []));
    const stored = new Map<number, SessionEvent>();
    if (messages.length > 0) {
      const store: DeliveryStore =
        this.onDeliver ?? storeFor(this.sessionId) ?? ((d, hash) => appendRunnerDelivery(this.sessionId, hash, d));
      for (const { seq, event } of await store(messages, hashToken(this.token))) stored.set(seq, event);
      if (this.settleTurn && messages.some((m) => (m.message as { type?: string } | null)?.type === "assistant")) {
        this.settleTurn(Date.now());
        this.settleTurn = null;
      }
    }
    for (const m of messages) this.noteShells(m.message);
    for (const entry of entries) {
      if (!("message" in entry)) this.queue.push({ entry });
      else {
        const event = stored.get(entry.seq);
        // Already applied, by the store's own record: moved past, never taken twice.
        this.queue.push(event ? { entry, event } : { entry, applied: true });
      }
    }
    this.wake?.();
  }

  /** Until the session has taken everything up to `seq`. */
  private async taken(seq: number) {
    if (seq > this.applied) await new Promise<void>((resolve) => this.acks.push({ seq, resolve }));
  }

  /** Move past entries the runner no longer holds, saying so in the session's log. */
  private async skipTo(seq: number) {
    const from = this.queued + 1;
    log.warn("runner-link", `session ${this.sessionId}'s runner no longer holds entries ${from}–${seq}: moving past them`);
    this.queued = seq;
    this.stored = seq;
    if (this.onLost) await this.onLost(from, seq);
    else await appendSessionEvent(this.sessionId, "runner_gap", { from, to: seq });
    await this.markApplied(seq, true);
  }

  /**
   * The session has taken everything up to `seq`. Only an entry that stores
   * no event — a gap, the end — writes `runner_seq` here: a message's was
   * written with it (AFK-726).
   */
  private async markApplied(seq: number, write = false) {
    this.applied = seq;
    if (write) await setRunnerSeq(this.sessionId, seq);
    const due = this.acks.filter((a) => a.seq <= seq);
    this.acks = this.acks.filter((a) => a.seq > seq);
    for (const a of due) a.resolve();
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: async () => {
        // Pulled again, so the last one was taken.
        if (this.taking) {
          await this.markApplied(this.taking.seq);
          this.taking = null;
          this.takenEvent = null;
        }
        for (;;) {
          while (this.queue.length === 0) await new Promise<void>((r) => (this.wake = r));
          this.wake = null;
          const { entry, event, applied } = this.queue.shift()!;
          if (applied) {
            await this.markApplied(entry.seq);
            continue;
          }
          if ("end" in entry) {
            await this.markApplied(entry.seq, true);
            this.reaped = entry.end.reaped ?? [];
            // Stopped by a signal (AFK-2624): its pod went, which is a loss
            // like a death, said at once rather than after its silence.
            if (entry.end.stopped) this.died = this.podGone = true;
            await this.retire();
            if (entry.end.error) throw new Error(entry.end.error);
            return { value: undefined, done: true };
          }
          this.taking = entry;
          this.takenEvent = event ?? null;
          return { value: entry.message as SDKMessage, done: false };
        }
      },
      return: async () => ({ value: undefined, done: true }),
    };
  }

  /** A runner that died without ending its stream: its session hears it as an error. */
  private checkAlive() {
    if (this.ended || this.pid === null) return;
    try {
      if (this.pull) {
        const now = Date.now();
        // Asked at every look, not only past the 90 s, so it has read the session's cell before a gap comes.
        const excused = g.__afkRunnerSilence?.(this.sessionId, this.heardAt, now) ?? false;
        if (now - this.heardAt > PULL_SILENT_MS && !excused) throw new Error("unheard");
      } else process.kill(this.pid, 0);
    } catch {
      this.lose(RUNNER_DIED_LINE);
    }
  }

  /**
   * Its runner is gone, for `why`: its session hears it as an error, as a
   * death. Its watcher calls it on silence, and a cell's report of its pod
   * going (AFK-2624) at once, with `pod`.
   */
  lose(why: string, pod = false) {
    if (this.ended || this.died) return;
    this.died = true;
    this.podGone = pod;
    this.queue.push({ entry: { seq: this.queued + 1, end: { error: why } } });
    this.queued++;
    this.stored = this.queued;
    this.wake?.();
  }

  /**
   * Over: forgotten here, and its token refused from now on, which is what
   * sends a lingering runner away. Only its own token's (AFK-819): a link
   * retired after another runner has taken the session over leaves that
   * runner's hash in the store, where afk's remote and an adoption read it.
   */
  async retire() {
    if (this.ended) return;
    this.ended = true;
    this.settleOver({ closed: this.closing });
    clearInterval(this.watcher);
    clearTimeout(this.grace);
    if (links.get(this.sessionId) === this) links.delete(this.sessionId);
    if (this.closing) forgetLife(this.sessionId, this);
    await clearSessionRunner(this.sessionId, hashToken(this.token));
    for (const call of this.calls.values()) call.controller.abort();
    for (const waiting of this.replies.values()) waiting.reject(new Error("its runner has gone"));
    for (const wake of [...this.shellWaits]) wake();
    this.replies.clear();
    this.inboxWake?.();
  }

  /* ---------- calls from the runner ---------- */

  /**
   * A hook or permission call (AFK-1115). A held call outlives the request
   * that brought it: a cell's runner reaches the hub through its door, which
   * cuts a request held past 60 s, and the runner sends the call again under
   * the same id. That resend joins the run already going and gets its
   * answer, or the answer itself where it came while nobody was asking, so
   * a card held for minutes is posed once. Only the runner's `cancel` or the
   * link retiring stops a call.
   */
  async call(body: RunnerCall): Promise<unknown> {
    if (body.kind === "cancel") {
      this.calls.get(body.id)?.controller.abort();
      return null;
    }
    const running = this.calls.get(body.id)?.run ?? this.answered.get(body.id);
    if (running) return running;
    const controller = new AbortController();
    const run = this.answer(body, controller.signal);
    this.calls.set(body.id, { controller, run });
    try {
      return await run;
    } finally {
      this.calls.delete(body.id);
      this.answered.set(body.id, run);
      const forget = setTimeout(() => this.answered.delete(body.id), ANSWER_KEPT_MS);
      forget.unref?.();
    }
  }

  private async answer(body: Exclude<RunnerCall, { kind: "cancel" }>, signal: AbortSignal): Promise<unknown> {
    await this.bound;
    if (body.kind === "canUseTool") {
      const can = this.callbacks!.canUseTool;
      if (!can) return { behavior: "allow", updatedInput: body.input };
      return await can(body.toolName, body.input, {
        signal,
        decisionReason: body.decisionReason,
      } as Parameters<CanUseTool>[2]);
    }
    // A hook this server no longer has — the runner is older than it — lets the call go.
    const hook = this.callbacks!.hooks.get(body.key);
    if (!hook) return { continue: true };
    return await hook(body.input as Parameters<HookCallback>[0], body.toolUseId, { signal });
  }

  /**
   * The version of each of the session's MCP servers' tool lists (AFK-783),
   * or nothing while the link is not yet bound to its callbacks.
   */
  toolVersions(): Record<string, string> | undefined {
    if (!this.callbacks) return undefined;
    return Object.fromEntries([...this.callbacks.mcp].map(([name, set]) => [name, set.version]));
  }

  /**
   * The name a runner's server is served under. A client session served its
   * tools as `docs` until AFK-8603 named them `harness`, as every other
   * session's are; a runner spawned before that and adopted since still
   * dials `docs`, so it is answered from `harness` where nothing serves `docs`.
   */
  servedName(name: string): string {
    const mcp = this.callbacks?.mcp;
    return name === CLIENT_SERVER_BEFORE && mcp && !mcp.has(name) && mcp.has("harness") ? "harness" : name;
  }

  /**
   * One MCP message for one of the session's servers. A finished tool call
   * is kept under its call id, so the same call sent again — its answer lost
   * to a restart — is answered rather than run twice. One sent again while
   * the first is still running waits for that run's answer (AFK-654): the
   * kept result is written only once the tool is done, so the store alone
   * would let the resend run it a second time.
   *
   * A call through `afk-tool` (`viaCommand`, AFK-7504) runs as one: nothing
   * it does waits past a shell call, and where it stored something its
   * result leads with `STORED_LINE`.
   *
   * A tool call is held in `lost-calls.ts` from its start until a request
   * for it returns its answer with `asking` still open (AFK-14080), so what
   * a lost life never had answered is told at its revive. A request with no
   * `asking` counts as delivered, as every answer did before.
   */
  async mcp(asked: string, message: unknown, callId: string | null, { command = false, asking }: { command?: boolean; asking?: AbortSignal } = {}): Promise<unknown> {
    await this.bound;
    const name = this.servedName(asked);
    const set = this.callbacks!.mcp.get(name);
    if (!set) {
      const id = (message as { id?: unknown } | null)?.id ?? null;
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `this session has no MCP server "${name}"` } };
    }
    const isCall = (message as { method?: unknown } | null)?.method === "tools/call" && callId;
    if (!isCall) return answerRpc(set, message);
    // The claim is in memory, checked and taken with no await between: the
    // runner's calls all come to this one server, and a claim kept in the
    // store would outlive a restart and leave the resend it exists for
    // waiting on a run that died with the old process.
    const key = `${this.sessionId}\0${callId}`;
    const running = runningCalls.get(key);
    if (running) return this.delivered(callId, await running, asking);
    const tool = (message as { params?: { name?: unknown } }).params?.name;
    noteCall(this.sessionId, callId, `mcp__${name}__${typeof tool === "string" ? tool : "?"}`, this);
    noteAsked(this.sessionId, callId, askedOf(message));
    const seat: CallSeat = { life: this, parked: false };
    const run = (async () => {
      const kept = await this.startCall(callId, message);
      if (kept !== undefined) return kept;
      // A pod's files ride in the call (AFK-962): written to the session's
      // own uploads before anything reads the call, and gone once it is answered.
      let call: Awaited<ReturnType<typeof materialise>>;
      try {
        call = await materialise(this.sessionId, message);
      } catch (e) {
        const id = (message as { id?: unknown }).id ?? null;
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true } };
      }
      try {
        // Recorded as its own row unless its shell command already reads as it (AFK-8206).
        const shell = command ? await this.shellCall(name, call.message, callId) : null;
        await shell?.use();
        const answer = await inCallSeat(seat, async () => (command ? await answerCommand(set, call.message) : await answerRpc(set, call.message)));
        if (answer) await saveRunnerCall(this.sessionId, callId, JSON.stringify(answer));
        await shell?.result(answer);
        return answer;
      } finally {
        await call.done();
      }
    })();
    // Outside the request and call that asked (rule 2.44): the late tell and the day's drop timer are nobody's request.
    const settled = (fn: () => void) => outsideCall(() => outsideRequest(fn));
    run.then(
      (answer) => settled(() => callAnswered(this.sessionId, callId, answer, seat.parked)),
      () => settled(() => callFailed(this.sessionId, callId)),
    );
    runningCalls.set(key, run);
    try {
      return this.delivered(callId, await run, asking);
    } finally {
      if (runningCalls.get(key) === run) runningCalls.delete(key);
    }
  }

  /** A call's answer, returned to a runner still asking for it unless `asking` has aborted (AFK-14080). */
  private delivered(callId: string, answer: unknown, asking: AbortSignal | undefined): unknown {
    if (!asking?.aborted) callDelivered(this.sessionId, callId);
    return answer;
  }

  /**
   * Note a tool call as started before it runs (AFK-11490), and what it is
   * answered without running: its kept result, or, where two servers lost
   * it mid-run, a failure, kept as its result, since the call may be what
   * stopped them. Undefined where it is to run.
   */
  private async startCall(callId: string, message: unknown): Promise<unknown> {
    const kept = await startRunnerCall(this.sessionId, callId, callHolder());
    if (kept.result) return JSON.parse(kept.result) as unknown;
    if (kept.lost < LOSSES_MAX) return undefined;
    const answer = { jsonrpc: "2.0", id: rpcId(message), result: { content: [{ type: "text", text: lostTwice(kept.lost) }], isError: true } };
    await saveRunnerCall(this.sessionId, callId, JSON.stringify(answer));
    log.warn("runner-link", `session ${this.sessionId}'s call ${callId} answered failed: ${kept.lost} servers lost it mid-run`);
    return answer;
  }

  /* ---------- afk-tool calls inside a shell command (AFK-8206) ---------- */

  /**
   * Note the shell calls a stored message makes and the ones it answers: an
   * `afk-tool` call that arrives while one is open was made by it.
   */
  private noteShells(message: unknown) {
    const m = message as { type?: unknown; message?: { id?: unknown; content?: unknown }; parent_tool_use_id?: unknown } | null;
    const content = m?.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content as { type?: unknown; id?: unknown; name?: unknown; input?: { command?: unknown }; via?: unknown; tool_use_id?: unknown }[]) {
      if (m!.type === "assistant" && block?.type === "tool_use" && typeof block.id === "string") {
        const shell = { message: typeof m!.message!.id === "string" ? m!.message!.id : null, parent: typeof m!.parent_tool_use_id === "string" ? m!.parent_tool_use_id : null };
        if (block.via === VIA_AFK_TOOL && typeof block.name === "string") this.shells.set(block.id, { ...shell, whole: block.name, names: true });
        else if (block.name === "Bash") this.shells.set(block.id, { ...shell, whole: null, names: typeof block.input?.command === "string" && block.input.command.includes("afk-tool") });
      } else if (m!.type === "user" && block?.type === "tool_result" && typeof block.tool_use_id === "string") {
        this.shells.delete(block.tool_use_id);
      }
    }
    if (this.shells.size > 0) for (const wake of [...this.shellWaits]) wake();
  }

  /**
   * The open shell call an `afk-tool` call to `name` was made by: "whole"
   * where the shell call is that call alone, already read as it, and null
   * where none is open. A call that arrives while no open shell call names
   * `afk-tool` waits up to {@link SHELL_WAIT} for one to be stored, and
   * then takes the latest open shell call, as a script's calls do.
   */
  private async shellOf(name: string): Promise<({ id: string } & OpenShell) | "whole" | null> {
    const deadline = Date.now() + SHELL_WAIT.ms;
    while (![...this.shells.values()].some((s) => s.names) && !this.ended && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.shellWaits.delete(done);
          resolve();
        };
        const timer = setTimeout(done, deadline - Date.now());
        timer.unref?.();
        this.shellWaits.add(done);
      });
    }
    const open = [...this.shells].map(([id, shell]) => ({ id, ...shell }));
    const whole = open.find((s) => s.whole === name);
    if (whole) {
      // Its one call: a second call under the same shell would be another command's.
      this.shells.delete(whole.id);
      return "whole";
    }
    const shells = open.filter((s) => s.whole === null);
    return shells.findLast((s) => s.names) ?? shells.at(-1) ?? null;
  }

  /**
   * How one `afk-tool` call is recorded (AFK-8206): its `tool_use`, under
   * the id `afk-tool-<call id>` so a resend is one row, before it runs, and
   * its `tool_result` once answered. Null where nothing records it: no
   * session behind the link, or a call that is its shell command's whole.
   */
  private async shellCall(server: string, message: unknown, callId: string): Promise<{ use: () => Promise<void>; result: (answer: unknown) => Promise<void> } | null> {
    const record = this.onShellCall;
    const params = (message as { params?: { name?: unknown; arguments?: unknown } } | null)?.params;
    if (!record || typeof params?.name !== "string") return null;
    const name = `mcp__${server}__${params.name}`;
    const shell = await this.shellOf(name);
    if (shell === "whole") return null;
    if (!shell) this.unplaced.push({ name, at: Date.now() });
    const id = `${VIA_AFK_TOOL}-${callId}`;
    const parent = shell?.parent ?? null;
    const safely = (what: string, m: ShellCallMessage) =>
      record(m).catch((e) => log.error("runner-link", `could not record session ${this.sessionId}'s afk-tool ${what}`, e));
    return {
      use: () =>
        safely("call", {
          type: "assistant",
          // The shell call's message, so the call counts as the model's turn that made it.
          message: { id: shell?.message ?? id, type: "message", role: "assistant", content: [{ type: "tool_use", id, name, input: params.arguments ?? {}, via: VIA_AFK_TOOL, ...(shell ? { shell: shell.id } : {}) }] },
          parent_tool_use_id: parent,
        }),
      result: (answer) => safely("result", { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, ...resultOf(answer) }] }, parent_tool_use_id: parent }),
    };
  }

  /**
   * A delivered message as the store reads it, but for a lone `afk-tool`
   * call already recorded under no shell (it arrived before its shell call
   * did, past {@link SHELL_WAIT}): that block stays the Bash call it was,
   * so the call is counted as its tool once.
   */
  private unplacedKept(original: OutboxEntry, mapped: OutboxEntry): OutboxEntry {
    if (mapped === original || this.unplaced.length === 0 || !("message" in original) || !("message" in mapped)) return mapped;
    const now = Date.now();
    this.unplaced = this.unplaced.filter((u) => now - u.at < UNPLACED_MS);
    const before = (original.message as { message: { content: unknown[] } }).message.content;
    const after = (mapped.message as { message: { content: { via?: unknown; name?: unknown }[] } }).message.content;
    let kept = 0;
    const content = after.map((block, i) => {
      const at = block !== before[i] && block.via === VIA_AFK_TOOL ? this.unplaced.findIndex((u) => u.name === block.name) : -1;
      if (at === -1) return block;
      this.unplaced.splice(at, 1);
      kept++;
      return before[i];
    });
    if (kept === 0) return mapped;
    const message = mapped.message as { message: Record<string, unknown> };
    return { ...mapped, message: { ...message, message: { ...message.message, content } } } as OutboxEntry;
  }

  /* ---------- the server's side of the conversation ---------- */

  /** The session's prompt stream, passed to the runner one message at a time, then its end. */
  async forward(prompt: AsyncIterable<SDKUserMessage>) {
    try {
      for await (const message of prompt) {
        if (this.ended) return;
        this.inFlight = inputUuid(message);
        try {
          await this.toRunner("/input", { message });
        } finally {
          this.inFlight = null;
        }
      }
      if (!this.ended) await this.toRunner("/input", { end: true });
    } catch (e) {
      log.error("runner-link", `could not pass session ${this.sessionId}'s input to its runner`, e);
    }
  }

  private async control(method: RunnerControl["method"], ...args: unknown[]): Promise<unknown> {
    const reply = (await this.toRunner("/control", { method, args })) as ControlReply;
    if (reply.error) throw new Error(reply.error);
    return reply.result;
  }

  async interrupt() {
    return (await this.control("interrupt")) as Awaited<ReturnType<Query["interrupt"]>>;
  }

  async supportedModels() {
    return (await this.control("supportedModels")) as Awaited<ReturnType<Query["supportedModels"]>>;
  }

  async setModel(model?: string): Promise<void> {
    await this.control("setModel", model);
  }

  async applyFlagSettings(settings: Parameters<Query["applyFlagSettings"]>[0]): Promise<void> {
    await this.control("applyFlagSettings", settings);
  }

  /** Set or clear a click op driver's withhold mark (AFK-10221), resolving once the runner has set it. */
  async withholdBrowser(on: boolean): Promise<void> {
    await this.control("withholdBrowser", on);
  }

  /**
   * Take the process away. The runner closes its CLI and ends the stream; a
   * runner that cannot be reached is signalled instead, and the link's
   * watcher hears it go. A stream that has not ended within the grace — a
   * session ended by hand stops reading it — retires the link anyway
   * (AFK-819), so the next start never meets it still registered.
   */
  close(graceMs = CLOSE_GRACE_MS): void {
    this.closing = true;
    if (!this.ended && this.grace === undefined) {
      this.grace = setTimeout(() => void this.retire().catch(() => {}), graceMs);
      this.grace.unref?.();
    }
    this.control("close").catch(() => {
      // A pod's runner is stopped by its cell, which suspends or deletes its
      // Sandbox once the hub stops listing it running (AFK-639).
      if (this.pull) return;
      if (this.pid) {
        try {
          process.kill(this.pid, "SIGTERM");
        } catch {
          // Already gone.
        }
      }
    });
  }

  private async toRunner(route: string, body: unknown): Promise<unknown> {
    await this.helloed;
    if (this.pull) return this.viaInbox(route as InboxItem["route"], body);
    const text = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: this.port!,
          path: route,
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const out = Buffer.concat(chunks).toString("utf8");
            if ((res.statusCode ?? 0) >= 300) reject(new Error(`the runner refused ${route}: ${res.statusCode} ${out}`));
            else resolve(out ? JSON.parse(out) : null);
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(text);
    });
  }
}

/* ---------- the registry ---------- */

/**
 * How a runner nobody here knows becomes a live session again: the session
 * manager's, registered at its load. False where the session cannot be
 * adopted, which sends the runner away.
 */
export type Adopter = (sessionId: string, link: RunnerLink, busy: boolean) => Promise<boolean>;

// On globalThis beside the live sessions, so a dev hot reload keeps them.
const g = globalThis as unknown as {
  __afkRunnerCallsHanded?: boolean;
  __afkRunnerAdopter?: Adopter;
  __afkRunnerAdopting?: Map<string, Promise<RunnerLink | null>>;
  __afkRunnerCalls?: Map<string, Promise<unknown>>;
  __afkRunnerPodHello?: PodHello;
  __afkRunnerSilence?: RunnerSilence;
};
const links = heldLinks<RunnerLink>();
/** A session's link being made and adopted, so an overlapping hello waits for it (AFK-654). */
const adopting = (g.__afkRunnerAdopting ??= new Map<string, Promise<RunnerLink | null>>());
/** Tool calls running, by session and call id, so a resend waits for the first run (AFK-654). */
const runningCalls = (g.__afkRunnerCalls ??= new Map<string, Promise<unknown>>());

/**
 * How many servers may lose a tool call mid-run before the next answers it
 * failed rather than run it (AFK-11490, Verification standard 2.55). It
 * protects the hub's leader from a call that takes down each server it
 * reaches: one `read_session` held each new leader past its lease for an
 * hour. Two, since one loss is any crash or lost lease a call happened to
 * be running through, and a second running the same call is the call. A
 * call that waits on a person loses nothing to a delivery, which hands its
 * calls over (`handOverCalls`).
 */
export const LOSSES_MAX = 2;

/** What a call two servers lost is answered, for the agent that made it to read before it calls again. */
export function lostTwice(lost: number): string {
  return `afk did not run this call again: ${lost} of afk's servers stopped while running it, each without handing it over (a lost lease, an exit or a crash), so the call may be what stopped them. Don't send it again as it is: ask for less at once, or tell afk's tech lead what you called.`;
}

/**
 * Who a start names as running a call: this process where a lease is on,
 * else nobody, as a Mac's one server counts no losses; and nobody once this
 * process has handed its calls over.
 */
function callHolder(): string | null {
  return leaseOn() && !callsHanded() ? HOLDER : null;
}

/** A JSON-RPC message's id, or null. */
function rpcId(message: unknown): unknown {
  return (message as { id?: unknown } | null)?.id ?? null;
}

/** Whether this process has handed its calls over, so the calls it starts from now are nobody's. */
export function callsHanded(): boolean {
  return g.__afkRunnerCallsHanded === true;
}

/**
 * Hand this process's running calls over (AFK-11490): on SIGTERM, as the
 * leader stops for a delivery's roll or a drain, so the server that takes
 * each call up next counts no loss of it. A call this process starts after
 * names no holder. Waits at most `waitMs`, as the stop mark does.
 */
export async function handOverCalls(waitMs = 3_000): Promise<void> {
  g.__afkRunnerCallsHanded = true;
  if (!leaseOn()) return;
  const handed = handOverRunnerCalls(HOLDER).then(
    (n) => void (n > 0 && log.info("runner-link", `handed ${n} running tool call${n === 1 ? "" : "s"} over to the next server`)),
    (e) => log.warn("runner-link", "the running tool calls could not be handed over", e),
  );
  await Promise.race([handed, new Promise((r) => setTimeout(r, waitMs).unref())]);
}

export function setAdopter(adopter: Adopter) {
  g.__afkRunnerAdopter = adopter;
}

/**
 * What a pod's runner's hello tells the code that shows its leases and its
 * browser (AFK-965, AFK-963): the simulators offer its leases' sockets, and
 * the screens note its pages. Both load this module, so `session-wire.ts`,
 * above them, sets this once at boot (AFK-5217), and a hello before then
 * throws, naming the wire.
 */
export interface PodHello {
  offerSockets: (sessionId: string) => Promise<void>;
  notePages: (sessionId: string, pages: PodPage[] | null) => void;
}

export function wirePodHello(hello: PodHello) {
  g.__afkRunnerPodHello = hello;
}

/**
 * Whether a pulling runner's silence is its cell agent's gap rather than its
 * own (AFK-7770). The runner reaches the hub only through that agent's
 * forwarder, so while the agent is away, or only just back, its silence is
 * no death. `session-wire.ts` sets it at boot to `cells/agent-gap.ts`'s. It
 * lives on globalThis, since the hello route's bundle has a copy of this
 * module of its own, whose links adopt every runner across a restart; a
 * pulling link asks it at every look, silent or not. Unset, it excuses
 * nothing.
 */
export type RunnerSilence = (sessionId: string, heardAt: number, now: number) => boolean;

export function wireRunnerSilence(excused: RunnerSilence | null) {
  g.__afkRunnerSilence = excused ?? undefined;
}

/** What the wire set, or null before it: for the wire's own test. */
export function podHelloWired(): PodHello | null {
  return g.__afkRunnerPodHello ?? null;
}

function podHello(): PodHello {
  const hello = g.__afkRunnerPodHello;
  if (!hello) throw new Error("a pod's hello isn't wired: instrumentation.ts loads session-wire.ts, which wires it, before any runner says hello");
  return hello;
}

/**
 * Where a link with no session attached yet finds its session's store
 * (AFK-726): the live session's, by its id. A runner can deliver between
 * its hello and the session taking its link.
 */
function storeFor(sessionId: string): DeliveryStore | undefined {
  const session = liveSessions.get(sessionId);
  return session ? (entries, hash) => session.storeDelivery(entries, hash) : undefined;
}

/**
 * The token a request carries, where it is this session's runner's; null
 * otherwise (`runner-auth.ts`), given the token of the live link this server
 * holds for the session, if any.
 */
export function authorise(req: Request, sessionId: string): Promise<string | null> {
  return authoriseRunner(req, sessionId, links.get(sessionId)?.token);
}

/**
 * The link for an authorised runner, adopting it into a live session where
 * this server has none — which is every runner, the first time it is heard
 * from after a restart. Null where it cannot be adopted.
 */
export async function linkFor(sessionId: string, token: string, hello?: RunnerHello): Promise<RunnerLink | null> {
  // Hellos overlap after a restart (AFK-654): the second waits for the first's
  // link rather than making and adopting its own. Checked and claimed with no
  // await between.
  for (let pending = adopting.get(sessionId); pending; pending = adopting.get(sessionId)) {
    await pending.catch(() => null);
  }
  let link = links.get(sessionId);
  if (!link || link.token !== token) {
    const made = adopt(sessionId, token, link, hello);
    adopting.set(sessionId, made);
    try {
      link = (await made) ?? undefined;
    } finally {
      if (adopting.get(sessionId) === made) adopting.delete(sessionId);
    }
    if (!link) return null;
  }
  if (hello) await link.heard(hello);
  return link;
}

/** A new link for the session's runner, adopted into a live session; null where it cannot be. */
async function adopt(sessionId: string, token: string, stale: RunnerLink | undefined, hello?: RunnerHello): Promise<RunnerLink | null> {
  if (stale) await stale.retire();
  const row = await runnerOf(sessionId);
  if (!row) return null;
  const link = new RunnerLink(sessionId, token, row.seq);
  if (row.pid !== null && row.port !== null) {
    await link.heard({ protocol: RUNNER_PROTOCOL, pid: row.pid, port: row.port, cliPid: null, seq: row.seq, busy: false, pull: row.port === 0 });
  }
  links.set(sessionId, link);
  link.inputEnded = hello?.inputEnded === true;
  // Read before the adopter runs (AFK-10649), which tells again what the runner never received.
  if (hello) {
    link.takes = hello.takes === true;
    link.received = helloReceived(hello.received);
  }
  const adopted = await g.__afkRunnerAdopter?.(sessionId, link, hello?.busy ?? false) ?? false;
  if (!adopted) {
    await link.retire();
    return null;
  }
  log.info("runner-link", `adopted session ${sessionId}'s runner (pid ${row.pid ?? hello?.pid ?? "?"})`);
  return link;
}

/** The origin a pulling runner names at its hello (AFK-6160), where it is an http(s) one; null otherwise. */
export function podServer(named: unknown): string | null {
  if (typeof named !== "string") return null;
  try {
    const url = new URL(named);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/** The live link for a session, if this server has one. */
export function liveLink(sessionId: string): RunnerLink | undefined {
  return links.get(sessionId);
}

/* ---------- spawning ---------- */

/** Only what the runner itself needs; the CLI is given its session's own environment. */
function runnerEnv(): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "SHELL"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env as NodeJS.ProcessEnv;
}

function logTail(file: string): string {
  try {
    return readFileSync(/*turbopackIgnore: true*/ file, "utf8").split("\n").slice(-20).join("\n").trim();
  } catch {
    return "";
  }
}

/**
 * A fresh runner's link, in place of any the session still has (AFK-819).
 * The old one is retired before the new hash is stored, never after: retired
 * second, it cleared the hash just written, and every reader of the store —
 * afk's remote, the end-of-life memory sync, an adoption — refused the new
 * runner's token.
 */
export async function takeOver(sessionId: string, token: string): Promise<RunnerLink> {
  await links.get(sessionId)?.retire();
  await setSessionRunner(sessionId, hashToken(token));
  const link = new RunnerLink(sessionId, token, 0);
  links.set(sessionId, link);
  return link;
}

export interface RunnerParams {
  sessionId: string;
  prompt: AsyncIterable<SDKUserMessage>;
  options: Omit<Options, "env">;
  env: Record<string, string | undefined>;
  /**
   * In-process servers the runner serves for `afk-tool` alone and never
   * hands the CLI (AFK-7507): `harness`, on a session that reaches afk's
   * tools as a shell command.
   */
  unhanded?: string[];
  /**
   * A clone of afk's remote its runner makes, then makes read-only, before
   * its CLI starts (AFK-10942): afk's go-ahead check reads code there and
   * can change none of it. `path` is the repo's on the server the runner
   * reaches, `/git/<slug>/<repo>.git`, and `dir` where it goes.
   */
  readOnlyClone?: { path: string; dir: string };
}

/**
 * A runner's link and its boot, before anything runs it: the link takes the
 * session over and holds its callbacks, and the boot is what the runner is
 * handed, on stdin on a Mac (`spawnRunner`) or for a ticket in a pod
 * (AFK-639, `cells/sessions.ts`). `server` is the origin the runner reaches.
 */
export async function prepareRunner(params: RunnerParams, server: string): Promise<{ link: RunnerLink; boot: RunnerBoot }> {
  const { sessionId } = params;
  const token = randomBytes(32).toString("base64url");
  const link = await takeOver(sessionId, token);
  const split = splitOptions(params.options);
  link.bind(split.callbacks);
  // The token reaches the CLI only in files of the session's own, which the
  // runner writes and removes (AFK-771): never on its argv or in its env.
  const secrets = cliSecretFilePaths(sessionSecretsDir(sessionId));
  const boot: RunnerBoot = {
    protocol: RUNNER_PROTOCOL,
    sessionId,
    token,
    server,
    label: String((params.options.extraArgs as Record<string, unknown> | undefined)?.name ?? sessionId),
    options: split.options,
    // The token also reaches the CLI's git, as config for afk's remote
    // (AFK-650), so a push there says which session it is: an include of
    // the file the runner writes, so the environment carries only its path.
    // afk's plugin reads the same file to ask afk for a grant (AFK-999),
    // named apart since a mod reads only variables it names literally.
    // `afk-tool` reads its own file, the runner's loopback with the token
    // (AFK-7502), so the port is known on Kiro too.
    env: Object.fromEntries(
      Object.entries({ ...params.env, ...gitIncludeEnv(secrets.gitConfig, params.env), AFK_GIT_CONFIG: secrets.gitConfig, AFK_TOOL_CONFIG: secrets.afkTool }).filter(
        (e): e is [string, string] => e[1] !== undefined,
      ),
    ),
    hooks: split.hooks,
    canUseTool: Boolean(split.callbacks.canUseTool),
    mcp: [...split.callbacks.mcp.keys()],
    ...(params.unhanded?.length ? { unhanded: params.unhanded.filter((name) => split.callbacks.mcp.has(name)) } : {}),
    ...(params.readOnlyClone ? { readOnlyClone: params.readOnlyClone } : {}),
    settingsFile: settingsFilePath(RUNNERS_ROOT, sessionId),
    mcpConfigFile: secrets.mcpConfig,
    gitConfigFile: secrets.gitConfig,
    afkToolFile: secrets.afkTool,
  };
  return { link, boot };
}

/**
 * What a runner is spawned as: node on its script, clamped below the board's
 * class (`work-class.ts`), so a session and all it starts never compete with
 * the board's thread.
 */
export function runnerCommand(platform: NodeJS.Platform = process.platform): [string, string[]] {
  return clamped(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", RUNNER_SCRIPT], platform);
}

/**
 * Start the dev server's scripted runner for a session (AFK-2282): a process
 * outside the server's tree, spawned detached, so a restart of the server
 * leaves it running. A scripted account is the only one that reaches here
 * (`scriptedOnlyOffHub` in `session-runner.ts`). It is handed its boot on stdin, so the session's token
 * and environment are never written to disk, and resolves once the runner
 * has said hello.
 */
export async function spawnRunner(params: RunnerParams): Promise<RunnerLink> {
  const { sessionId } = params;
  // Never the shell's own address under the suite (AFK-654): a session's
  // shell carries the real board's AFK_URL, and a runner a test spawned and
  // then lost said hello there for as long as it lived. A test that wants
  // its runner to reach a server names one.
  const server = process.env.VITEST ? (process.env.AFK_TEST_RUNNER_SERVER ?? "http://127.0.0.1:9") : afkOrigin();
  if (!server) throw new Error("afk does not know its own address, so a session runner could not reach it");
  const { link, boot } = await prepareRunner(params, server);

  mkdirSync(RUNNERS_ROOT, { recursive: true });
  const logPath = path.join(/*turbopackIgnore: true*/ RUNNERS_ROOT, `${sessionId}.log`);
  const log = openSync(/*turbopackIgnore: true*/ logPath, "a");
  const [command, args] = runnerCommand();
  const child = spawn(/*turbopackIgnore: true*/ command, args, {
    detached: true,
    stdio: ["pipe", log, log],
    env: runnerEnv(),
    cwd: path.dirname(RUNNER_SCRIPT),
  });
  closeSync(log);
  const gone = new Promise<never>((_, reject) => {
    child.once("error", reject);
    child.once("exit", (code, sig) =>
      reject(new Error(`its runner exited (${sig ?? code}) before it was up: ${logTail(logPath) || "no output"}`)),
    );
  });
  gone.catch(() => {});
  child.stdin!.end(JSON.stringify(boot));
  child.unref();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      link.helloed,
      gone,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`its runner did not say hello within ${HELLO_WAIT_MS / 1000}s`)), HELLO_WAIT_MS);
      }),
    ]);
  } catch (e) {
    await link.retire();
    try {
      if (child.pid) process.kill(child.pid, "SIGTERM");
    } catch {
      // Already gone.
    }
    throw e;
  } finally {
    clearTimeout(timer);
    child.removeAllListeners();
  }
  void link.forward(params.prompt);
  return link;
}
