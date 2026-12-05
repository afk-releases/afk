/**
 * The wire between a session's runner and afk's server (AFK-659).
 *
 * A runner is the process that holds one session's SDK `query()` loop and
 * its CLI, outside the server's process tree, so a server restart is a gap
 * in the conversation rather than its end. Everything that changes often
 * stays in the server; the runner is kept thin, and a runner already running
 * keeps the code it started with until its session ends. So this protocol is
 * small, and versioned: a server answers the runners of every version it
 * still speaks.
 *
 * Both directions are plain HTTP, so a runner in a pod (P25) speaks it
 * unchanged, and both carry the session's token as a bearer. The server holds
 * only its hash (`sessions.runner_token_hash`).
 *
 * **Runner → server**, under `/api/runner/<session id>/`:
 * - `hello` {@link RunnerHello}: at start, at most {@link HELLO_MS} after,
 *   and at the {@link HELLO_LOOK_MS} look after what it says changes or a
 *   route answers 409. A server that has no live session for it adopts it.
 * - `events` {@link EventsBatch}: the outbox. Every SDK message gets the next
 *   sequence number, and the server answers with the highest it has applied,
 *   so a batch sent again after a gap is applied once.
 * - `call` {@link RunnerCall}: a hook or `canUseTool`, answered by the server.
 *   Retried under the same id while the server is down.
 * - `mcp/<server>`: the session's harness and docs tools, one JSON-RPC
 *   message per POST, proxied by the runner from the CLI. The call id rides
 *   in {@link CALL_ID_HEADER}, and each answer names the version of that
 *   server's tool list in {@link TOOLS_HEADER} (AFK-783).
 * - `memory` {@link MemoryExchange} (AFK-657): the session's changes to its
 *   memory folder, answered with what changed in the store since the runner
 *   last looked (AFK-726), or every file for a runner that names no `since`.
 *   Sent at start, at each turn's end, after each tool call that changed a
 *   file or once a minute has passed since the last, and at the end.
 * - `usage` {@link UsageReport} (AFK-739): what the runner and its CLI's tree
 *   used, a sample every ten seconds handed over once a minute. A runner
 *   keeps what a server did not take and sends it with the next report.
 *
 * **Server → runner**, on the loopback port the runner names in `hello`:
 * - `input` {@link RunnerInput}: a user message for the CLI, or the end of
 *   the prompt stream.
 * - `control` {@link RunnerControl}: `interrupt`, `setModel`,
 *   `applyFlagSettings`, `supportedModels`, `close` and `withholdBrowser`.
 *
 * **A runner in a pod pulls instead** (AFK-639). The server can't reach a
 * cell, which only dials out, so a runner whose hello says `pull` is never
 * dialled: it long-polls `inbox` {@link InboxPoll}, which hands it the same
 * `input` and `control` requests, and answers each on its next poll. Its
 * boot comes the same way, traded once for the one-time ticket its Sandbox
 * was given (`POST /api/runner/boot`, {@link BootTrade}), and its CLI's
 * transcript is kept on the hub too (`transcript`), so a revive in another
 * cell resumes the conversation. Additive: a runner on a Mac never pulls.
 *
 * Only erasable TypeScript here: the runner runs this file under node's type
 * stripping, with no build step.
 */

import { CLI_PROCESS_FIELD } from "./domain/session-events.ts";
import type { MemoryPressure, PodPeaks } from "./pod-peaks.ts";
import type { PodDisk } from "./pod-disk.ts";
import type { ResourceSample } from "./resource-use.ts";
import type { ToolchainEnv } from "./toolchain-env.ts";

export const RUNNER_PROTOCOL = 1;

export const PROTOCOL_HEADER = "x-afk-runner-protocol";
export const CALL_ID_HEADER = "x-afk-call-id";
/**
 * The mark on a call that came through `afk-tool` (AFK-7502), the command a
 * session reaches its tools by in a shell: sent to the runner's loopback with
 * the command's own {@link CALL_ID_HEADER}, and passed on to the server with
 * it. A call from the CLI's own MCP client carries neither.
 */
export const VIA_HEADER = "x-afk-via";
export const VIA_COMMAND = "afk-tool";

/** A call id a client may name: a uuid, as `afk-tool` mints, or anything as plain and as short. */
const CLIENT_CALL_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * What a request to the runner's `/mcp/<server>` says of itself (AFK-7502):
 * the call id the client sent, where it is a well-formed one, which the
 * runner sends on in place of its own so a retry runs the tool once; and the
 * headers passed on to the server, the command's mark alone.
 */
export function clientCall(headers: Record<string, string | string[] | undefined>): { callId: string | null; passed: Record<string, string> } {
  const id = headers[CALL_ID_HEADER];
  const via = headers[VIA_HEADER];
  return {
    callId: typeof id === "string" && CLIENT_CALL_ID.test(id) ? id : null,
    passed: via === VIA_COMMAND ? { [VIA_HEADER]: VIA_COMMAND } : {},
  };
}
/**
 * Whether the runner's loopback port refuses a route (AFK-7480). A dialled
 * runner, as on a Mac, takes `/input` and `/control` there from the server. A
 * pulling runner takes them only through its inbox, since a cell only dials
 * out, so its port refuses both: the runner token sits in files every process
 * in the pod reads, and a test or an install script could otherwise push a
 * person's turn or change the session's settings. `/mcp/<server>` stays open.
 */
export function portRefuses(route: string, pulling: boolean): boolean {
  return pulling && (route === "/input" || route === "/control");
}
/**
 * The version of the tool list an `mcp/<server>` answer comes from (AFK-783):
 * a hash of what that server's `tools/list` answers now. The runner keeps the
 * version its CLI last listed, and where this differs it tells the CLI the
 * list changed.
 */
export const TOOLS_HEADER = "x-afk-tools";

/**
 * The most a runner goes between hellos (AFK-11118), which say it is alive
 * and are how a restarted server finds it. Every request costs the server's
 * thread about the same whatever it carries, and a hello every two seconds
 * was a fifth of what a working session's runner sent it.
 */
export const HELLO_MS = 10_000;
/**
 * How often a runner looks whether a hello is due before that: where what it
 * says has changed, a route answered 409, or the last one wasn't taken
 * (`helloDue` in `runner-channel.ts`). So a restarted server still hears from
 * each runner within about this long, as soon as anything it sends is refused.
 */
export const HELLO_LOOK_MS = 2_000;

export { CLI_PROCESS_FIELD };

/**
 * Which CLI process said this `init`: its `messaging_socket_path` where it
 * names one, else the runner's stamp, else null — said by a runner from
 * before the stamp, and so not to be placed.
 */
export function cliProcessOf(init: unknown): string | null {
  const m = init as { messaging_socket_path?: unknown; [CLI_PROCESS_FIELD]?: unknown };
  if (typeof m.messaging_socket_path === "string" && m.messaging_socket_path) return m.messaging_socket_path;
  const stamp = m[CLI_PROCESS_FIELD];
  return typeof stamp === "string" && stamp ? stamp : null;
}

/** What the server hands a runner on stdin, once, at spawn. */
/** What a research pod is told beyond a runner's boot (AFK-1007). */
export interface ResearchBoot {
  model: string;
  /** Its browser's Playwright MCP command and args, as the pod runs them; none where it has no browser. */
  browser: { command: string; args: string[] } | null;
}

/** A research request, as a research pod's inbox hands it over (AFK-1007). */
export interface ResearchRequest {
  id: string;
  question: string;
  /** The CLI session to resume: the parent's research so far. */
  resume: string | null;
}

export interface RunnerBoot {
  protocol: number;
  sessionId: string;
  token: string;
  /** The server's origin, e.g. `http://127.0.0.1:2350`. */
  server: string;
  /** Names the CLI's process tree in a reap. */
  label: string;
  /** The SDK options that survive JSON: everything but the callbacks and the in-process MCP servers. */
  options: Record<string, unknown>;
  env: Record<string, string>;
  /** The hooks the server answers, by the key a `call` names. */
  hooks: HookSlot[];
  /** Whether `canUseTool` goes to the server. */
  canUseTool: boolean;
  /** The in-process MCP servers the server serves over HTTP, by name. */
  mcp: string[];
  /**
   * Those of `mcp` the runner serves on its loopback for `afk-tool` alone
   * and never hands the CLI (AFK-7507): `harness`, on a session that reaches
   * afk's tools as a shell command. Absent on every other session. A runner
   * from before it hands every server, so such a session has MCP beside the
   * command, as it did before.
   */
  unhanded?: string[];
  /**
   * A clone of afk's remote its runner makes, then makes read-only, before
   * its CLI starts (AFK-10942): afk's go-ahead check reads code there and
   * can change none of it. `path` is the repo's on the server the runner
   * reaches, `/git/<slug>/<repo>.git`, and `dir` where it goes.
   */
  readOnlyClone?: { path: string; dir: string };
  /**
   * Where the runner writes the session's settings for its CLI, so its argv
   * names a file rather than carrying them (AFK-671, `settings-file.ts`).
   */
  settingsFile?: string;
  /**
   * Where the runner writes the MCP servers its CLI connects to itself, each
   * proxied one carrying the token as its bearer, so its argv names a file
   * rather than carrying them (AFK-771, `cli-secret-files.ts`).
   */
  mcpConfigFile?: string;
  /**
   * Where the runner writes the git config that sends the token to afk's
   * remote, which `env` includes by path rather than carrying (AFK-771).
   */
  gitConfigFile?: string;
  /**
   * Where the runner writes its loopback's URL and the token for `afk-tool`
   * (AFK-7502), which `env` names as `AFK_TOOL_CONFIG`.
   */
  afkToolFile?: string;
  /** A pod's (AFK-639): files to write, mode 600, before the CLI starts. */
  files?: BootFile[];
  /**
   * A pod's (AFK-5869): its toolchain's devcontainer.json layers, which the
   * runner puts between its own `process.env`, the image's `ENV`, and `env`
   * for the CLI and a person's terminal alike (`toolchain-env.ts`). Absent
   * from a Mac's boot, whose runner's own env is the hub's.
   */
  toolchainEnv?: ToolchainEnv;
  /**
   * A pod's (AFK-3581): where the runner writes a file the hub hands it while
   * it runs ({@link RunnerFile}), {@link POD_FILES_DIR}. A runner booted
   * with none refuses one.
   */
  filesDir?: string;
  /**
   * A research pod's (AFK-1007): it serves its parent session's research
   * requests, one research turn each, on this model, and runs nothing else.
   * Its boot carries no credentials and no afk tools.
   */
  research?: ResearchBoot;
  /**
   * Sent empty, and read by no runner since AFK-4626: a runner from before
   * it makes its cwd only where the boot names repos, so an empty list has
   * it make the workspace and clone nothing. A pod's workspace starts with
   * no repo checked out.
   */
  repos?: BootRepo[];
  /** A pod's (AFK-639): whether the server keeps the CLI's transcript, so the runner sends it at each end. */
  keepsTranscript?: boolean;
  /**
   * The engine a Kiro account's session runs on (AFK-6741): kiro-cli over
   * ACP, driven by `kiro-engine.ts` in place of the Agent SDK's `query()`.
   * Absent for Claude Code. A runner from before reads none, and starts the
   * CLI its options name, which for a Kiro session is kiro-cli itself, so it
   * fails to start rather than run Claude Code on a Kiro account.
   */
  engine?: KiroEngineBoot;
  /**
   * A pod's behind its cell's egress gateway (AFK-9773): the session's
   * gateway token, which the runner's forwarder alone puts on each request it
   * sends the gateway, and the runner keeps for exact redaction. Nothing the
   * session starts is given it: `env`, `files` and `options` name the
   * forwarder ({@link POD_FORWARDER}) and placeholders.
   */
  gateway?: { token: string };
}

/** What a runner's boot says of a Kiro session's engine (AFK-6741). */
export interface KiroEngineBoot {
  kind: "kiro";
  /** kiro-cli through the runner image's wrapper, or afk's scripted ACP agent where Kiro is the stand-in. */
  command: string;
  /** The account's profile region, which the session's region pin names (AFK-6737). */
  region: string;
  /** Dollars per Kiro credit, the account's price. */
  creditPrice: number;
  /**
   * Each repo's own instructions for agents (AFK-9118), read on the hub as
   * the session starts (`repo-instructions.ts`), which the engine sends as
   * steering: kiro-cli reads no repo's file outside the root of its cwd itself.
   * Absent where the session is on no product, and on a research pod.
   */
  instructions?: RepoInstructions[];
}

/** One repo's own instructions for agents, as a Kiro session's boot (AFK-9118) or a Claude Code session's system prompt (AFK-9193) carries them. */
export interface RepoInstructions {
  /** The repo's name, its directory in the product's workspace. */
  repo: string;
  /** The file they came from, at the repo's root: `AGENTS.md`, else `CLAUDE.md`. */
  file: string;
  /** The commit of the repo's main they were read at (AFK-9193). */
  commit: string;
  /** The file's text, a `CLAUDE.md`'s imports put in place, cut at {@link INSTRUCTIONS_CAP} characters. */
  content: string;
  /** Whether the text was cut at the cap, so the session is told to read the rest from the file. */
  cut: boolean;
}

/** The most of one repo's instructions a session's steering carries: kiro-cli's own cap on an AGENTS.md (50,000 characters). */
export const INSTRUCTIONS_CAP = 50_000;

export interface HookSlot {
  event: string;
  matcher?: string;
  timeout?: number;
  /** One per callback under the matcher. */
  keys: string[];
}

export interface RunnerHello {
  protocol: number;
  pid: number;
  cliPid: number | null;
  /** The loopback port the runner takes `input` and `control` on. */
  port: number;
  /** The last sequence number the outbox has issued. */
  seq: number;
  /** Whether a turn is under way, so an adopting server knows the session's status. */
  busy: boolean;
  /**
   * The session's input has ended (AFK-2366): it asked to finish and its CLI
   * is still up, so a server adopting it takes the process rather than
   * holding it live. Absent from a runner spawned before it was said.
   */
  inputEnded?: boolean;
  /**
   * The runner writes a frame as its engine takes each message the hub named
   * by a `uuid` (AFK-10649, `engine-taken.ts`), so a tell to it names the
   * message it goes in and is heard at that frame. Absent from a runner from
   * before, whose tells are heard by the time they were told.
   */
  takes?: boolean;
  /**
   * The uuids of the messages this runner received at `/input` that no
   * server has acknowledged a frame for yet (AFK-10649): still queued, held
   * for a mend, or taken with the frame still in its outbox. An adopting
   * server tells again what was told and is not here. Read with a pattern
   * and a bound (`helloReceived`); absent from a runner from before.
   */
  received?: string[];
  /**
   * A runner in a pod (AFK-639): never dialled, it takes its input and
   * controls from `inbox`. Its `pid` is the pod's, which means nothing to
   * the server.
   */
  pull?: boolean;
  /**
   * A pulling runner's browser (AFK-963): the pages its Chrome lists on
   * {@link POD_CDP_PORT}, or null while nothing answers there. Absent from a
   * dialled runner, whose Chrome afk reaches itself.
   */
  pages?: PodPage[] | null;
  /**
   * A pulling runner's way to the hub (AFK-6160): its cell agent's forwarder,
   * its `AFK_SERVER`, which it put in place of {@link POD_SERVER} in its boot.
   * The hub moves its own origin to it in what it tells the session later.
   * Absent from a dialled runner, and from one from before it was said.
   */
  server?: string;
}

/** The pod's Chrome's debugging port, on the pod's own loopback (AFK-963): a pod is its own network, so one number serves every pod. */
export const POD_CDP_PORT = 9222;

/** One target a pod's Chrome lists at `/json/list`, as its runner reports it in its hello (AFK-963). */
export interface PodPage {
  id: string;
  type: string;
  url: string;
  title: string;
}

/**
 * What the server asks of a pulling runner: one `input` or `control`, as a
 * dialled runner would be posted it, the simulator sockets it offers, or a
 * stream of its browser's CDP.
 */
export interface InboxItem {
  /** In order from 1, so a poll whose answer was lost hands the same items again. */
  seq: number;
  id: string;
  route: "/input" | "/control" | "/sockets" | "/screen" | "/forward" | "/shell" | "/file" | "/relay";
  body: RunnerInput | RunnerControl | RunnerSockets | RunnerScreen | RunnerForward | RunnerShell | RunnerFile | RunnerRelay;
}

/**
 * Someone is watching one page of a pod's browser (AFK-963): the runner
 * opens that page's websocket on its Chrome's {@link POD_CDP_PORT} and
 * joins it, message for message, to a websocket it dials to the hub's side
 * port at {@link cdpPipePath}, where afk's screen code speaks CDP over it
 * as it would to a Chrome on its own machine. Answered once the page's
 * websocket is open, or with an error where it can't be.
 */
export interface RunnerScreen {
  /** Names the pipe, so afk hands it to the viewer that asked for it. */
  stream: string;
  /** The page's CDP target id. */
  target: string;
}

/** Where a pod's runner pipes one page's CDP to (AFK-963), through the hub's door at `/ws`. */
export function cdpPipePath(sessionId: string, stream: string): string {
  return `/ws/runner/${sessionId}/cdp/${encodeURIComponent(stream)}`;
}

/**
 * A Mac's connection to a port of a pod's session (AFK-1157): a lease's or a
 * test job's `reach`, which on a Mac reaches afk's own loopback. The runner
 * connects to `127.0.0.1:<port>` in its pod and joins it, byte for byte, to
 * a websocket it dials to the hub's side port at {@link forwardPipePath},
 * where afk joins it to the Mac's. afk asks only for a port the session
 * named. Answered once the port's socket is open, or with an error where
 * nothing answers there.
 */
export interface RunnerForward {
  /** Names the pipe, so afk hands it to the Mac connection that asked for it. */
  stream: string;
  port: number;
}

/**
 * A simulator lease's page relay (AFK-11888, `page-relay.ts`): the runner
 * opens one on its pod's loopback onto `origin`, which the hub names from its
 * own records, and answers the port, which the hub gives the lease with
 * `reach`; `close` ends the lease's relay.
 */
export interface RunnerRelay {
  lease: string;
  origin?: string;
  close?: boolean;
}

/**
 * A person opened a terminal on a cell session's page (AFK-964): the runner
 * starts a login shell on a pty in its pod, in the session's working
 * directory and with the session's own environment, and joins it to a
 * websocket it dials to the hub's side port at {@link shellPipePath}. Bytes
 * go both ways as binary frames; the hub sends `{type: "resize", cols, rows}`
 * as text, and the runner sends `{type: "exit", code, signal}` when the shell
 * ends. The shell lives as long as the pipe: either closing ends both. Never
 * a command card's: nothing is placed here. Answered once the pty has
 * started, or with an error where it can't.
 */
export interface RunnerShell {
  /** Names the pipe, so afk hands it to the shell that asked for it. */
  stream: string;
  cols: number;
  rows: number;
}

/** Where a pod's runner pipes a person's shell in its pod (AFK-964), through the hub's door at `/ws`. */
export function shellPipePath(sessionId: string, stream: string): string {
  return `/ws/runner/${sessionId}/pty/${encodeURIComponent(stream)}`;
}

/** Where a pod's runner pipes one connection to a port of its own (AFK-1157), through the hub's door at `/ws`. */
export function forwardPipePath(sessionId: string, stream: string): string {
  return `/ws/runner/${sessionId}/fwd/${encodeURIComponent(stream)}`;
}

/**
 * The simulator sockets a pod's runner offers its session (AFK-965): every
 * path afk names to it for its leases (`IDB_COMPANION`, and each lease's
 * companion, web inspector and device socket), the whole list each time.
 * The runner listens on each, and pipes each connection to the hub's side
 * port at {@link simPipePath}, where afk tunnels it on to the lease's Mac.
 * Answered once every one is listening, so a tool's answer naming one is
 * sent only once it can be reached.
 */
export interface RunnerSockets {
  sockets: string[];
}

/**
 * One file a tool minted for a session while it runs (AFK-3581), such as a
 * throwaway's kubeconfig: the runner writes it as `<its boot's filesDir>/<name>`,
 * mode 600, replacing what was there, or removes it where `content` is null,
 * and takes its secrets out of the transcript from then on. It answers with
 * the path, or the reason it would not. A runner from before answers an
 * error, as it does any control it doesn't know.
 */
export interface RunnerFile {
  name: string;
  content: string | null;
}

/** What a runner answers a {@link RunnerFile}. */
export interface RunnerFileReply {
  path?: string;
  error?: string;
}

/**
 * Where a pod's mid-session files are (AFK-3581): under its in-memory secrets
 * dir, where its boot's credential files are, so they go with the pod. The
 * hub keeps each one under the session's secrets dir at `files/<name>` too,
 * which a revive's boot carries back here.
 */
export const POD_FILES_DIR = "/afk-secrets/files";

/** A name a session's file may have: one plain path segment, so it never leaves its dir. */
export const SESSION_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** Where a pod's runner pipes one connection to a socket of its session's (AFK-965), through the hub's door at `/ws`. */
export function simPipePath(sessionId: string, socket: string): string {
  return `/ws/runner/${sessionId}/sim/${encodeURIComponent(socket.split("/").pop() ?? "")}`;
}

/** A pulling runner's poll: its answers to what it was last handed. */
export interface InboxPoll {
  /** The highest item seq this runner has taken: everything up to it is dropped. */
  after: number;
  replies: { id: string; reply: unknown }[];
}

export interface InboxReply {
  items: InboxItem[];
}

/** A pod's runner trading its Sandbox's one-time ticket for its boot (AFK-639). */
export interface BootTrade {
  ticket: string;
}

/** A file a pod's runner writes before its CLI starts: a credential or an account's helper (AFK-639). */
export interface BootFile {
  path: string;
  content: string;
}

/** A repo a runner before AFK-4626 cloned into its workspace: the cell boot names none. */
export interface BootRepo {
  /** Its directory under the session's cwd. */
  dir: string;
  /** Its URL on afk's remote, as the pod reaches it. */
  url: string;
}

/** A boot ticket's prefix, so the sign-in gate tells it from a session's token. */
export const BOOT_TICKET_PREFIX = "afkboot.";

/**
 * How long the hub waits for a pod's runner to say hello: room for the pool
 * to scale up from nothing and pull. Check pods in the same cells, which wait
 * on the same nodes and pulls, took 25 s at the median from being made to
 * running their command, 3.6 minutes at the 95th percentile and 18.4 at the
 * longest (19,184 pods, check_runs.before_ms, 2 to 23 Nov 2026).
 */
export const POD_HELLO_WAIT_MS = 20 * 60_000;

/**
 * How long a boot ticket and its pod's boot last past the last word of it:
 * the hello's wait and five minutes. The runner trades its ticket for as
 * long (AFK-8996), since past it the hub can only refuse the ticket.
 */
export const BOOT_LIFE_MS = POD_HELLO_WAIT_MS + 5 * 60_000;

/** The annotation a warm pod's claim puts its boot ticket in (AFK-966). */
export const TICKET_ANNOTATION = "afk.dev-squad.com/boot-ticket";

/**
 * A boot ticket in a pod's annotations, as the downward API writes them
 * (`key="value"` a line, the value Go-quoted), or null until its claim has
 * put one there.
 */
export function ticketInAnnotations(text: string): string | null {
  for (const line of text.split("\n")) {
    if (!line.startsWith(`${TICKET_ANNOTATION}=`)) continue;
    const value = line.slice(TICKET_ANNOTATION.length + 1);
    const ticket = /^"[A-Za-z0-9._-]*"$/.test(value) ? value.slice(1, -1) : "";
    return ticket.startsWith(BOOT_TICKET_PREFIX) ? ticket : null;
  }
  return null;
}

/**
 * The origin a pod's boot names the hub at: a placeholder, which the runner
 * replaces with its cell agent's forwarder (`AFK_SERVER` in its pod), since
 * the hub doesn't know the cell's own address for it.
 */
export const POD_SERVER = "http://afk-cell-runner.invalid";
/**
 * The ports of a pod's egress gateway (AFK-1000): its proxy, model and Kiro
 * telemetry (AFK-7065) listeners, on the host its cell agent gives the runner
 * as `AFK_GATEWAY`. Only the runner's forwarder dials them (AFK-9773).
 */
export const GATEWAY_PORTS = { proxy: 3128, model: 8080, telemetry: 4318 } as const;
/**
 * The forwarder in a pod's runner (AFK-9773), as a boot names it: each of its
 * listeners is this host at the port of the gateway listener it forwards to
 * ({@link GATEWAY_PORTS}), which the runner replaces with `127.0.0.1` and the
 * port the kernel gave that listener, before it reads the boot.
 */
export const POD_FORWARDER = "afk-pod-forwarder.invalid";

export interface HelloReply {
  ok: true;
  /**
   * The version of each MCP server's tool list as this server serves it
   * (AFK-783), by server name: how a runner adopted by a server an install
   * started learns its tools changed before the CLI calls one. Absent from a
   * server from before, and while the session's tools are still being built.
   */
  tools?: Record<string, string>;
}

/** One outbox entry: an SDK message, or the end of the stream. */
export type OutboxEntry =
  | { seq: number; message: unknown }
  | { seq: number; end: { error?: string; reaped?: string[]; stopped?: string } };

/** A runner's end, as its session's error says it, where it went without ending its stream (AFK-2837). */
export const RUNNER_DIED_LINE = "its runner died";

/** A runner's end, as its session's error says it, where a signal stopped it, which is its pod going (AFK-2624). */
export const RUNNER_STOPPED_LINE = "its runner was stopped by a signal";

/**
 * A turn's `result` its runner relays after a signal stopped it (AFK-9521),
 * marked with the signal where the turn failed: the runner's own interrupt
 * (AFK-2624) ended it, not the session, so the hub doesn't read it as the
 * session coming to rest. A Kiro turn ends on a cancelled `result` there,
 * before its pod's end is heard. One that ended by itself goes unmarked.
 */
export function markStopped<M>(message: M, stopped: string | null): M {
  const m = message as { type?: string; subtype?: string };
  if (!stopped || m.type !== "result" || m.subtype === "success") return message;
  return { ...message, afk_stopped: stopped };
}

/** The signal a marked `result` says stopped its turn (AFK-9521), or null. */
export function stoppedBy(message: unknown): string | null {
  const stopped = (message as { afk_stopped?: unknown }).afk_stopped;
  return typeof stopped === "string" ? stopped : null;
}

/** Whether an error says its runner went, in the words above and nothing else (AFK-8214). */
export function isRunnerEndLine(message: string): boolean {
  return message === RUNNER_DIED_LINE || message === RUNNER_STOPPED_LINE;
}

export interface EventsBatch {
  events: OutboxEntry[];
}

export interface EventsReply {
  acked: number;
  /**
   * Whether a browser has the session on screen (AFK-13190): while none
   * does, the runner gathers what only streams for longer
   * (`OUTBOX_UNWATCHED_MS`). Absent from a server from before, and read as
   * watched.
   */
  watched?: boolean;
}

export type RunnerCall =
  | {
      id: string;
      kind: "canUseTool";
      toolName: string;
      input: Record<string, unknown>;
      decisionReason?: string;
    }
  | { id: string; kind: "hook"; key: string; input: unknown; toolUseId?: string }
  | { id: string; kind: "cancel" };

/** A call as the runner makes it, before it is given its id. */
export type RunnerCallBody = {
  [K in RunnerCall["kind"]]: Omit<Extract<RunnerCall, { kind: K }>, "id">;
}[RunnerCall["kind"]];

export interface CallReply {
  result: unknown;
}

/** A session's changes to its memory folder since its last exchange (AFK-657). */
export interface MemoryExchange {
  put: { name: string; content: string }[];
  delete: string[];
  /**
   * The store's version from which to send content (AFK-726): null for all
   * of it. A runner from before names none, and is answered as it always
   * was, with every file and `MEMORY.md`.
   */
  since?: string | null;
}

/**
 * Asked with no `since`, every file the folder should now hold, `MEMORY.md`
 * generated among them. Asked with one (AFK-726), `names` is every file the
 * owner holds, `files` the content of those changed since, `version` the
 * newest change the store holds (null when it holds none), and the runner
 * builds `MEMORY.md` itself. A reply with no `names` is from a server from
 * before, and is the whole folder.
 */
export interface MemoryReply {
  files: { name: string; content: string }[];
  names?: string[];
  version?: string | null;
}

/** A runner's samples of its own tree since its last report (AFK-739, `resource-use.ts`). */
export interface UsageReport {
  /** This runner life, minted at its start: the unit a summary describes. */
  run: string;
  /**
   * The CLI's session id, once its init has named it, so the server can
   * attribute Compose services started from the session's scratchpad.
   */
  cliSessionId: string | null;
  samples: ResourceSample[];
  /**
   * A cell pod's cgroup peaks so far (AFK-1291): its own container's and its
   * sidecars'. Absent outside a pod, and from a runner from before.
   */
  peaks?: PodPeaks;
  /**
   * How stalled for memory a cell pod's container is as the report goes
   * (AFK-3602): its cgroup's full memory pressure, read once a minute, which
   * the hub moves a session on where it stays high. Absent outside a pod,
   * and from a runner from before.
   */
  memoryPressure?: MemoryPressure;
  /**
   * A cell pod's own disk as the report goes (AFK-9717): what it may still
   * write, in bytes and inodes, and at a crossing of a share what each of its
   * top-level directories holds, which the hub tells or moves the session on.
   * Absent where the disk is no claim of the pod's own, and from a runner
   * from before; an older hub passes it by.
   */
  disk?: PodDisk;
}

export type RunnerInput = { message: unknown } | { end: true };

/**
 * `withholdBrowser` (AFK-10221) takes one argument, true or false: while it
 * is true a click op driver's redacting proxy answers every browser call
 * with `BROWSER_WITHHELD` (`playwright-inline.ts`) in place of what the
 * page showed, and refuses a new one, since a person holds its screen or a
 * sign-in is pending. Answered once the mark is set, so the hub gives
 * control only after; a runner from before answers it as a control it
 * doesn't know.
 */
export interface RunnerControl {
  method: "interrupt" | "setModel" | "applyFlagSettings" | "supportedModels" | "close" | "withholdBrowser";
  args: unknown[];
}

export interface ControlReply {
  result?: unknown;
  error?: string;
}

/** The key a hook callback is named by, stable across server versions as long as its matcher is. */
export function hookKey(event: string, matcher: string | undefined, nth: number, index: number): string {
  return `${event}|${matcher ?? ""}|${nth}|${index}`;
}

/** Messages from a runner's outbox, each beside the runner seq it came with. */
export type Delivered = { seq: number; message: unknown }[];

/** The servers of a boot's `mcp` the CLI is handed (AFK-7507): all but those it serves for `afk-tool` alone. */
export function handedMcp(boot: Pick<RunnerBoot, "mcp" | "unhanded">): string[] {
  const unhanded = new Set(boot.unhanded ?? []);
  return boot.mcp.filter((name) => !unhanded.has(name));
}
