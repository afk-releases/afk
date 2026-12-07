/**
 * A session's runner (AFK-659): the process that holds one session's SDK
 * `query()` loop and its CLI, outside the server's process tree.
 *
 * The server spawns it detached, hands it a {@link RunnerBoot} on stdin, and
 * from then on the two speak only over HTTP (`src/lib/runner-protocol.ts`).
 * While the server is down — a release, a crash — this keeps the CLI's turn
 * going: SDK messages queue in the outbox, and hook, permission and tool
 * calls are held and retried until a server answers. A restart reads to the
 * session as a slow tool call. Those rules are the channel's
 * (`src/lib/runner-channel.ts`, AFK-1094), which the suite runs against the
 * server's own routes; this file is the wiring around it.
 *
 * Kept thin on purpose. Everything that changes often stays in the server,
 * and a runner keeps the code it started with until its session ends. Run with node's own type stripping, no build: only
 * erasable TypeScript, and imports carry their `.ts`.
 */
import type { Options, SDKUserMessage, SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { leave } from "../src/lib/runner-leaving.ts";
import { miseForArch } from "../src/lib/mise-arch.ts";
import { sessionEnv } from "../src/lib/toolchain-env.ts";
import { removeSettingsFile, withSettingsFile } from "../src/lib/settings-file.ts";
import { removeCliSecretFile, transcriptRedactions, withMcpConfigFile, writeAfkToolConfig, writeGitTokenConfig } from "../src/lib/cli-secret-files.ts";
import { transcriptForHub } from "../src/lib/cli-transcript.ts";
import { keepTranscript } from "../src/lib/transcript-keep.ts";
import { makeRules, redactText, redactValue } from "../src/lib/redaction.ts";
import { memoryTroubleMessage } from "../src/lib/memory-sync.ts";
import { claimSession, reap, treeReadings, watch, type Tracked } from "../src/lib/process-tree.ts";
import { readCgroupCpu, readCgroupCpuWaits, readCgroupHeld, readMemoryPressure, readPodPeaks } from "../src/lib/pod-peaks.ts";
import { DiskWatch, readPodDisk } from "../src/lib/pod-disk.ts";
import { CpuWaitSampler, REPORT_MS, SAMPLE_MS, UseSampler, type ProcessReading, type ResourceSample } from "../src/lib/resource-use.ts";
import { LIST_CHANGED_EVENT, ToolListNews } from "../src/lib/tool-list-news.ts";
import { InputOrder, McpMend, mcpMendMessage, mendable } from "../src/lib/mcp-mend.ts";
import { replayUuid, takenFrame, TakenLedger, takenUuid } from "../src/lib/engine-taken.ts";
import { prepareCall, type Prepared } from "../src/lib/runner-uploads.ts";
import { callerOf, httpWire, ServerChannel, UNHEARD_MS } from "../src/lib/runner-channel.ts";
import { beforeCli, makeReadOnlyClone } from "../src/lib/runner-start.ts";
import {
  BOOT_LIFE_MS,
  CLI_PROCESS_FIELD,
  clientCall,
  handedMcp,
  GATEWAY_PORTS,
  HELLO_LOOK_MS,
  HELLO_MS,
  markStopped,
  POD_SERVER,
  portRefuses,
  PROTOCOL_HEADER,
  RUNNER_PROTOCOL,
  RUNNER_STOPPED_LINE,
  ticketInAnnotations,
  VIA_HEADER,
  type ControlReply,
  type InboxItem,
  type RunnerBoot,
  type RunnerCallBody,
  type RunnerControl,
  type RunnerFile,
  type RunnerForward,
  type RunnerHello,
  type RunnerInput,
  type RunnerRelay,
  type RunnerScreen,
  type RunnerShell,
  type RunnerSockets,
  type UsageReport,
} from "../src/lib/runner-protocol.ts";
import { PodSockets } from "../src/lib/pod-sockets.ts";
import { PodScreen, podPages } from "../src/lib/pod-screen.ts";
import { PodForwards } from "../src/lib/pod-forwards.ts";
import { PageRelays } from "../src/lib/page-relay.ts";
import { PodShells } from "../src/lib/pod-shell.ts";
import { trustGatewayCa } from "../src/lib/pod-nss.ts";
import { gatewayRedactions, PodForwarder } from "../src/lib/pod-forwarder.ts";
import { writePodFile } from "../src/lib/pod-files.ts";
import { kiroAnswer } from "../src/lib/kiro-answers.ts";
import { kiroQuery, type EngineProcess, type EngineQuery } from "../src/lib/kiro-engine.ts";
import { endedPrompt, KIRO_JOBS_MS, KiroJobs } from "../src/lib/kiro-jobs.ts";
import { BrowserHost, hostable, KEEPALIVE_MS, serveBrowser } from "../src/lib/browser-host.ts";
import { redactingServer, setWithheld } from "../src/lib/playwright-inline.ts";
import type { KiroBrowser } from "../src/lib/kiro-tools.ts";
import { findKiroSession, kiroSessionsDir, packKiroSession, unpackKiroSession } from "../src/lib/kiro-store.ts";

/** How long a tool call may take, per the CLI: a card can wait days for its answer. */
const MCP_CALL_TIMEOUT_MS = 7 * 24 * 3_600_000;
/**
 * How long an ended runner keeps trying to hand over the rest of its outbox:
 * as long as a live one goes on saying hello to an absent hub (AFK-8996),
 * since an outbox left past it is lost from the transcript.
 */
const DRAIN_MS = UNHEARD_MS;
/** The runner image's own tools in a pod, two levels above this file (`/opt/afk/app/runner`): its Chromium and fonts. */
const OPT_AFK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * The SDK, from the checkout this runner sits in. A dev checkout has it in
 * `node_modules`; a release is Next's standalone output, which keeps a
 * server external under `.next/node_modules` with a hash on its name, where
 * no bare import finds it.
 */
async function loadSdk(): Promise<typeof import("@anthropic-ai/claude-agent-sdk")> {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const candidates = [path.join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk")];
  const externals = path.join(root, ".next", "node_modules", "@anthropic-ai");
  if (existsSync(externals)) {
    for (const name of readdirSync(externals)) {
      if (name.startsWith("claude-agent-sdk-")) candidates.push(path.join(externals, name));
    }
  }
  const found = candidates.find((dir) => existsSync(path.join(dir, "sdk.mjs")));
  if (!found) throw new Error(`no Agent SDK beside this runner (looked in ${candidates.join(", ")})`);
  return import(pathToFileURL(path.join(found, "sdk.mjs")).href);
}

function log(...args: unknown[]) {
  console.error(`[runner ${new Date().toISOString()}]`, ...args);
}

/**
 * A pod behind its cell's egress gateway (AFK-9773), as its agent names the
 * gateway's host (`AFK_GATEWAY`): the runner holds the session's gateway
 * token, and its forwarder puts it on what the session sends, so the runner
 * first makes itself non-dumpable (`PR_SET_DUMPABLE` 0, by the runner
 * image's `sealed.node`, `images/runner/sealed.c`). Its environ and memory
 * are then root's to read, and nothing the session starts holds
 * CAP_SYS_PTRACE, whatever the node's ptrace scope. It is done before
 * anything else, the ticket's trade included, and a pod's runner that can't
 * do it doesn't start. `execve` clears the mark, so the CLI and everything it
 * starts stay ordinary. Elsewhere, a Mac's runner holds no gateway token.
 */
const gatewayHost = process.env.AFK_GATEWAY?.trim() ?? "";
if (gatewayHost) {
  let sealed = false;
  try {
    const addon = { exports: {} as { sealed?: unknown } };
    // A test names its own build of sealed.c (images/runner/sealed.test.ts); a pod's runner loads its image's.
    process.dlopen(addon, process.env.AFK_RUNNER_SEALED_NODE || path.join(OPT_AFK, "app", "sealed.node"));
    sealed = addon.exports.sealed === true;
  } catch (e) {
    log(`its seal didn't load: ${(e as Error).message}`);
  }
  if (!sealed) {
    log("this runner can't make itself non-dumpable, so it doesn't start behind a gateway: its session's gateway token would be readable");
    process.exit(3);
  }
  if (!/^[a-z0-9.-]+$/.test(gatewayHost)) {
    log("AFK_GATEWAY names no host");
    process.exit(3);
  }
}
/** Its forwarder's listeners, bound before the boot is read, since the boot names them (AFK-9773). */
const forwarder = gatewayHost ? await PodForwarder.listen() : null;

const { query } = await loadSdk();

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * A runner in a pod (AFK-639) is given no boot on stdin: its Sandbox carries
 * a one-time ticket, traded here for the boot through the cell agent's
 * forwarder at `AFK_SERVER`, the moment the runner starts. The boot names the
 * hub as {@link POD_SERVER}, which becomes that forwarder.
 */
async function tradeTicket(ticket: string, at: string): Promise<string> {
  const url = new URL("/api/runner/boot", at);
  // As long as the hub keeps the ticket (AFK-8996): past it a hub can only refuse it.
  const until = Date.now() + BOOT_LIFE_MS;
  for (let wait = 500; ; wait = Math.min(wait * 2, 10_000)) {
    const reply = await new Promise<{ status: number; body: string } | null>((resolve) => {
      const req = http.request(
        { host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { authorization: `Bearer ${ticket}`, [PROTOCOL_HEADER]: String(RUNNER_PROTOCOL), "content-type": "application/json" } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
          res.on("error", () => resolve(null));
        },
      );
      req.on("error", () => resolve(null));
      req.end("{}");
    });
    if (reply && reply.status >= 200 && reply.status < 300) {
      // The hub, as the agent names it to this pod.
      return reply.body.split(POD_SERVER).join(at.replace(/\/+$/, ""));
    }
    if (reply && reply.status >= 400 && reply.status < 500) {
      log(`its boot was refused: ${reply.status} ${reply.body.slice(0, 300)}`);
      process.exit(3);
    }
    if (Date.now() > until) {
      log(`no boot came for its ticket in ${BOOT_LIFE_MS / 60_000} minutes`);
      process.exit(3);
    }
    await new Promise((r) => setTimeout(r, wait));
  }
}

/**
 * A warm pod's ticket (AFK-966): it waits, ready, until a claim gives it a
 * session, whose ticket then appears in its annotations.
 */
async function waitForTicket(file: string): Promise<string> {
  log("warm: waiting for a session to claim this pod");
  for (;;) {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      // Not written yet.
    }
    const ticket = ticketInAnnotations(text);
    if (ticket) return ticket;
    await new Promise((r) => setTimeout(r, 250));
  }
}

const pulling = process.env.AFK_RUNNER_PULL === "1";
const ticketFile = process.env.AFK_BOOT_TICKET_FILE;
const ticket = process.env.AFK_BOOT_TICKET || (ticketFile ? await waitForTicket(ticketFile) : undefined);
delete process.env.AFK_BOOT_TICKET;
delete process.env.AFK_BOOT_TICKET_FILE;
const given = ticket && process.env.AFK_SERVER ? await tradeTicket(ticket, process.env.AFK_SERVER) : await readStdin();
/** The boot, with its forwarder's listeners named where it names the forwarder (AFK-9773). */
function forwarded(text: string): string {
  for (const [from, to] of forwarder?.moves() ?? []) text = text.split(from).join(to);
  return text;
}
const boot = JSON.parse(forwarded(given)) as RunnerBoot;
// Its forwarder takes the session's gateway token (AFK-9773), which nothing
// the session starts is given: never into this process's env either, which
// a person's terminal in the pod inherits.
if (boot.gateway) {
  if (!forwarder) {
    log("its boot names a gateway, and this pod names none (AFK_GATEWAY)");
    process.exit(3);
  }
  forwarder.arm({ host: gatewayHost, ports: GATEWAY_PORTS }, boot.sessionId, boot.gateway.token);
  log(`forwarding to its gateway from 127.0.0.1: proxy ${forwarder.ports.proxy}, model ${forwarder.ports.model}, telemetry ${forwarder.ports.telemetry}`);
} else forwarder?.close();
// Its mise tools in a folder of this pod's architecture, since its disk can
// move to a node of another (AFK-5535).
boot.env = miseForArch(boot.env, process.arch);
// A pod's files: its credentials and its account's helpers, which the hub
// read for it, written where its env and settings name them.
for (const file of boot.files ?? []) {
  mkdirSync(path.dirname(file.path), { recursive: true, mode: 0o700 });
  writeFileSync(file.path, file.content, { mode: 0o600 });
}
// Where the boot sends everything through the cell's egress gateway
// (AFK-1000): its CA, alone (Node's extra CAs) and beside the system's (for
// curl, git, Python, OpenSSL), and this runner's own way to the hub kept off
// the proxy, since only the agent's forwarder reaches it.
if (boot.env.HTTPS_PROXY && process.env.AFK_SERVER) {
  const ca = process.env.AFK_GATEWAY_CA?.trim() ?? "";
  const system = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"].find((f) => existsSync(f));
  const own = { gateway: boot.env.NODE_EXTRA_CA_CERTS, bundle: boot.env.SSL_CERT_FILE };
  if (own.gateway && own.bundle) {
    mkdirSync(path.dirname(own.gateway), { recursive: true, mode: 0o700 });
    writeFileSync(own.gateway, ca ? `${ca}\n` : "", { mode: 0o644 });
    writeFileSync(own.bundle, `${system ? readFileSync(system, "utf8") : ""}\n${ca}\n`, { mode: 0o644 });
    // And in Chromium's NSS database, which is all its browser reads (AFK-1357).
    const certutil = boot.env.AFK_RUNNER_HOME ? path.join(boot.env.AFK_RUNNER_HOME, "bin", "certutil") : "";
    if (ca && boot.env.HOME && certutil && existsSync(certutil)) {
      try {
        trustGatewayCa(certutil, boot.env.HOME, own.gateway);
      } catch (e) {
        log(`the gateway's CA is not in the browser's NSS database: ${(e as Error).message}`);
      }
    }
  }
  const agent = new URL(process.env.AFK_SERVER).hostname;
  for (const k of ["NO_PROXY", "no_proxy"]) boot.env[k] = [boot.env[k], agent].filter(Boolean).join(",");
}
if (boot.protocol !== RUNNER_PROTOCOL) {
  log(`spoken to in protocol ${boot.protocol}, and this runner speaks ${RUNNER_PROTOCOL}`);
  process.exit(2);
}
// A research pod (AFK-1007): the same image and boot, serving its parent
// session's research requests and nothing else, on kiro-cli where its
// account is Kiro's (AFK-7049), where the worker hosts its browser and the turn
// reaches it by afk-tool, so no org's MCP registry can drop it (AFK-10525).
if (boot.research) {
  const { serveResearch } = await import("../src/lib/research/pod.ts");
  const afkTool = {
    command: process.execPath,
    args: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", path.join(path.dirname(fileURLToPath(import.meta.url)), "afk-tool.mjs")],
  };
  await serveResearch(boot, { afkTool }).catch((e) => log(`research: ${(e as Error).message}`));
  process.exit(0);
}
const auth = `Bearer ${boot.token}`;
const server = new URL(boot.server);

/* ---------- talking to the server ---------- */

/**
 * The session's token never reaches the server in a body (AFK-650). Its git
 * carries it in a file the environment names, so a `cat` of that file the
 * session ran would otherwise put it in the transcript; every event, call
 * and tool call passes through the channel, so its wire is the one place to
 * take it out. Its OpenBao token, its Claude credential and its credential
 * files' secrets are taken out the same way (`transcriptRedactions`,
 * AFK-859, AFK-994). Each event is also put through the pattern rules before
 * it is queued (`redaction.ts`); a tool's arguments are not, where a false
 * match would change what the tool is given.
 */
const rulesWith = (handed: { path: string; content: string }[]) =>
  makeRules([[boot.token, "afk session token"], ...gatewayRedactions(boot), ...transcriptRedactions(boot.env, [...(boot.files ?? []), ...handed], boot.sessionId)]);
let RULES = rulesWith([]);
/**
 * The files the hub handed over since the boot (AFK-3581), whose secrets are
 * taken out from then on: kept after one is removed, since what it held may
 * still be in the conversation.
 */
const handedFiles: { path: string; content: string }[] = [];

function redact(body: string): string {
  return redactText(body, RULES, { patterns: false }).text;
}

/** The runner's half of the wire (`runner-channel.ts`): its retries, its outbox, its calls, its hello and its inbox. */
const channel = new ServerChannel(httpWire(server, boot.token, redact), boot.sessionId);

/* ---------- the CLI ---------- */

class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiters: ((r: IteratorResult<SDKUserMessage>) => void)[] = [];
  private closed = false;
  push(item: SDKUserMessage) {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }
  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }
  get ended(): boolean {
    return this.closed;
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        if (this.items.length > 0) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((r) => this.waiters.push(r));
      },
    };
  }
}

const prompt = new PromptQueue();
let tracked: Tracked | null = null;
let cliPid: number | null = null;
/** The key stamped on each `init` of the CLI spawned last (AFK-9520): see `CLI_PROCESS_FIELD`. */
let cliProcess: string | null = null;
let busy = false;

/** The SDK's own local spawn, done here so the CLI's pid is known and its tree can be reaped. */
function spawnCli({ command, args, cwd, env, signal }: SpawnOptions): SpawnedProcess {
  const child = spawn(command, args, {
    cwd,
    env: env as NodeJS.ProcessEnv,
    signal,
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  cliProcess = randomUUID();
  if (child.pid) {
    cliPid = child.pid;
    tracked = watch(child.pid, boot.label);
    // Its $AFK_SCRATCH is named by afk's session id (AFK-2769), known now;
    // the CLI's id is added at its init.
    claimSession(tracked, { sessionId: boot.sessionId });
  }
  return {
    stdin: child.stdin!,
    stdout: child.stdout!,
    get killed() {
      return child.killed;
    },
    get exitCode() {
      return child.exitCode;
    },
    get signalCode() {
      return child.signalCode;
    },
    kill: (sig) => child.kill(sig),
    on: (event, listener) => void child.on(event, listener as () => void),
    once: (event, listener) => void child.once(event, listener as () => void),
    off: (event, listener) => void child.off(event, listener as () => void),
  };
}

/** kiro-cli's own spawn (AFK-6741), tracked as the CLI's is, so its tree is reaped and sampled. */
function spawnEngine(command: string, args: string[], { cwd, env }: { cwd: string; env: Record<string, string> }): EngineProcess {
  const child = spawn(command, args, { cwd, env: env as NodeJS.ProcessEnv, stdio: "pipe", windowsHide: true });
  cliProcess = randomUUID();
  if (child.pid) {
    cliPid = child.pid;
    tracked = watch(child.pid, boot.label);
    claimSession(tracked, { sessionId: boot.sessionId });
  }
  return child as unknown as EngineProcess;
}

/** A hook or permission call, answered by the server; held while it is away, under one id. */
function call(body: RunnerCallBody, signal?: AbortSignal): Promise<unknown> {
  return channel.call(body, signal);
}

/* ---------- the loopback port ---------- */

function authorised(req: http.IncomingMessage): boolean {
  const given = Buffer.from(req.headers.authorization ?? "");
  const want = Buffer.from(auth);
  return given.length === want.length && timingSafeEqual(given, want);
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** The session's engine: the SDK's `query()` over Claude Code, or kiro-cli over ACP on a Kiro account (AFK-6741). */
let q: EngineQuery | null = null;

async function control({ method, args }: RunnerControl): Promise<ControlReply> {
  // The mark a driver's redacting proxy reads (AFK-10221): set before the CLI is up too, and answered once it is.
  if (method === "withholdBrowser") {
    setWithheld(WITHHOLD_MARK, args[0] === true);
    return { result: true };
  }
  if (!q) return { error: "the CLI is not up yet" };
  switch (method) {
    case "close":
      prompt.close();
      q.close();
      return {};
    case "interrupt":
      return { result: await q.interrupt() };
    case "setModel":
      await q.setModel(args[0] as string | undefined);
      return {};
    case "applyFlagSettings":
      await q.applyFlagSettings(args[0] as Parameters<typeof q.applyFlagSettings>[0]);
      return {};
    case "supportedModels":
      return { result: await q.supportedModels() };
    default:
      return { error: `no such control: ${method}` };
  }
}

/* ---------- the tool lists (AFK-783) ---------- */

/**
 * The CLI is told its tools changed on its listen stream where one is open,
 * else ahead of the next tool call's answer (`tool-list-news.ts`).
 */
const toolNews = new ToolListNews();
/** The CLI's open listen streams (a GET), by MCP server. */
const listening = new Map<string, Set<http.ServerResponse>>();

function owed(name: string): boolean {
  const news = toolNews.owed(name);
  if (news) log(`${name}'s tools changed (${news.from} → ${news.to}): telling the CLI`);
  return news !== null;
}

/** The server named the version it serves: tell the CLI now, where it is listening. */
function serving(name: string, version: string | undefined) {
  toolNews.serving(name, version);
  const streams = listening.get(name);
  if (streams?.size && owed(name)) for (const stream of streams) stream.write(LIST_CHANGED_EVENT);
}

/**
 * A server's answer passed back: whether to tell the CLI ahead of it. One to
 * `afk-tool` tells the CLI only on its listen stream (AFK-7502).
 */
function heard(name: string, method: string, version: string | undefined, fromCli: boolean): boolean {
  const news = toolNews.answered(name, method, version, fromCli);
  if (news) log(`${name}'s tools changed (${news.from} → ${news.to}): telling the CLI`);
  else if (!fromCli) serving(name, version);
  return news !== null;
}

/**
 * The CLI's listen stream for one server: held open, with a comment every
 * {@link KEEPALIVE_MS}, so the runner can tell it the list changed between
 * tool calls.
 */
function listen(name: string, req: http.IncomingMessage, res: http.ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.write(": listening\n\n");
  let streams = listening.get(name);
  if (!streams) listening.set(name, (streams = new Set()));
  streams.add(res);
  const keepalive = setInterval(() => res.write(": held\n\n"), KEEPALIVE_MS);
  req.on("close", () => {
    clearInterval(keepalive);
    streams.delete(res);
  });
  if (owed(name)) res.write(LIST_CHANGED_EVENT);
}

/**
 * A tool call from the CLI, passed to the server and held while it is away.
 * A `tools/call` is answered as a stream, with a comment every
 * {@link KEEPALIVE_MS}, so a call that waits hours on a card is never taken
 * for a dead one by anything in between. A list the server has changed since
 * the CLI listed it is announced ahead of the answer (AFK-783).
 */
async function proxyMcp(name: string, req: http.IncomingMessage, res: http.ServerResponse) {
  const body = await readBody(req);
  let parsed: { id?: unknown; method?: string } = {};
  try {
    parsed = JSON.parse(body);
  } catch {
    // The server answers a malformed message with a JSON-RPC error.
  }
  // A call through `afk-tool` names its own id, sent again on its retries,
  // and its mark, both passed on (AFK-7502); the CLI's own client names neither.
  const client = clientCall(req.headers);
  const fromCli = !client.passed[VIA_HEADER];
  const callId = client.callId ?? randomUUID();
  let text = JSON.stringify(parsed);
  // The CLI hanging up ends the call here (AFK-11490): nothing more is sent for it, and the log says so on every path.
  const caller = callerOf(res);
  caller.addEventListener("abort", () => log(`the CLI's request for call ${callId} closed, so it is not sent again`), { once: true });
  const forward = () => channel.mcp(name, text, { id: callId, passed: client.passed, caller });
  if (parsed.method !== "tools/call") {
    const reply = await forward();
    if (parsed.method === "tools/list" && reply.status === 200 && reply.tools) heard(name, parsed.method, reply.tools, fromCli);
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(reply.body);
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const keepalive = setInterval(() => res.write(": held\n\n"), KEEPALIVE_MS);
  try {
    // In a pod, the files a call names leave with it (AFK-962): the hub can't read them here.
    let prepared: Prepared | null = null;
    if (pulling) {
      try {
        prepared = await prepareCall(parsed, { root: OPT_AFK });
      } catch (e) {
        const refusal = { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, result: refusal })}\n\n`);
        return;
      }
      text = JSON.stringify(prepared.message);
    }
    const reply = await forward();
    // What the hub hands back to be written here (AFK-1194) leaves the answer once it is.
    if (prepared && reply.status === 200) {
      const instead = await prepared.after(reply.body).catch((e) => log("after the call:", e));
      if (typeof instead === "string") reply.body = instead;
    }
    // kiro-cli drops a PDF in a tool's answer without a word, so a Kiro session reads words in its place (AFK-10001).
    if (boot.engine?.kind === "kiro" && reply.status === 200 && reply.body) reply.body = kiroAnswer(reply.body) ?? reply.body;
    const message =
      reply.status === 200 && reply.body
        ? reply.body
        : JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, error: { code: -32603, message: reply.body || `HTTP ${reply.status}` } });
    if (heard(name, parsed.method, reply.tools, fromCli)) res.write(LIST_CHANGED_EVENT);
    res.end(`event: message\ndata: ${message}\n\n`);
  } catch (e) {
    const message = JSON.stringify({
      jsonrpc: "2.0",
      id: parsed.id ?? null,
      error: { code: -32603, message: e instanceof Error ? e.message : String(e) },
    });
    res.end(`event: message\ndata: ${message}\n\n`);
  } finally {
    clearInterval(keepalive);
  }
}

/* ---------- a Kiro session's browser (AFK-10252) ---------- */

/** The browser this runner hosts for a Kiro session, served as `/mcp/playwright`; null on any other. */
let browserHost: BrowserHost | null = null;

/**
 * The stdio proxy a Playwright MCP server runs behind (`playwright-inline.ts`):
 * a research pod's, which strips `filename` (AFK-6743), and a click op
 * driver's, which redacts every answer too (AFK-10222).
 */
const INLINE_PROXY = {
  command: process.execPath,
  args: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", path.join(path.dirname(fileURLToPath(import.meta.url)), "playwright-inline.mjs")],
};

/**
 * The file whose presence tells a driver's redacting proxy to withhold every
 * browser answer and refuse every new call (AFK-10221), set and cleared by
 * the hub's `withholdBrowser`. None is left from a runner before this one.
 */
const WITHHOLD_MARK = path.join(tmpdir(), `afk-browser-withheld-${boot.sessionId}`);
setWithheld(WITHHOLD_MARK, false);

/**
 * A Kiro session's options with its Playwright server taken from kiro-cli's
 * hands and started here (AFK-10252), and how the session reaches it: by
 * `afk-tool` where its afk tools go by command, as an http server on this
 * port otherwise, or, where it didn't start, not at all, which its steering
 * says with the reason. Options with no stdio browser come back as they were.
 */
async function hostBrowser(o: Options, byCommand: boolean): Promise<{ options: Options; browser?: KiroBrowser }> {
  const servers = { ...(o.mcpServers ?? {}) } as Record<string, unknown>;
  // A click op driver's browser answers through the redacting proxy (AFK-10222).
  const spec = redactingServer(servers.playwright, INLINE_PROXY, WITHHOLD_MARK);
  if (!hostable(spec)) return { options: o };
  delete servers.playwright;
  browserHost = new BrowserHost({ server: spec, cwd: o.cwd ?? process.cwd(), env: cliEnv(), log: (...args) => log("browser:", ...args) });
  const state = await browserHost.start();
  if (!state.up) return { options: { ...o, mcpServers: servers as Options["mcpServers"] }, browser: { how: "none", why: state.why } };
  if (byCommand) {
    if (afkToolFile) writeAfkToolConfig(afkToolFile, portNumber, boot.token, true);
    return { options: { ...o, mcpServers: servers as Options["mcpServers"] }, browser: { how: "command" } };
  }
  servers.playwright = { type: "http", url: `http://127.0.0.1:${portNumber}/mcp/playwright`, headers: { authorization: auth } };
  return { options: { ...o, mcpServers: servers as Options["mcpServers"] }, browser: { how: "mcp" } };
}

/* ---------- a pod's simulator sockets (AFK-965) ---------- */

/** The sockets this runner offers its session in its pod: afk's names for its leases (`pod-sockets.ts`). */
const podSockets = new PodSockets(server, boot.sessionId, auth, log);

async function offerSockets({ sockets }: RunnerSockets): Promise<object> {
  await podSockets.offer(sockets);
  return {};
}

/* ---------- a pod's browser (AFK-963) ---------- */

/** This runner's session's browser, as a pod shows it: its pages in each hello, and a page's CDP piped while watched (`pod-screen.ts`). */
const podScreen = new PodScreen(server, boot.sessionId, auth, log);

/* ---------- a Mac's connections to the pod's ports (AFK-1157) ---------- */

/** A lease's or test job's `reach` into this pod: each connection, to a port the session named, piped to the hub (`pod-forwards.ts`). */
const podForwards = new PodForwards(server, boot.sessionId, auth, log);

/**
 * A simulator lease's page relays (AFK-11888, `page-relay.ts`): each onto the
 * one origin the hub names, through this runner's own gateway forwarder, so
 * none holds a credential, trusting the gateway's CA as the session's tools do.
 */
const pageRelays = new PageRelays((origin) => ({
  origin,
  proxy: forwarder && boot.gateway ? { host: "127.0.0.1", port: forwarder.ports.proxy } : null,
  ca: boot.env.NODE_EXTRA_CA_CERTS && existsSync(boot.env.NODE_EXTRA_CA_CERTS) ? readFileSync(boot.env.NODE_EXTRA_CA_CERTS) : undefined,
}));

/**
 * The env the CLI, whichever engine, and a person's terminal run in. A pod's
 * boot names its toolchain's layers, so its own env, the image's `ENV`, goes
 * beneath them and afk's over all (AFK-5869, `toolchain-env.ts`); a Mac's
 * runner, whose own env is the hub's, hands on afk's alone.
 */
function cliEnv(): Record<string, string> {
  return boot.toolchainEnv ? sessionEnv(process.env, boot.toolchainEnv, boot.env) : boot.env;
}

/** One command in the session's environment, its git config included, to its end (AFK-10942). */
function ranInSessionEnv(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...boot.env }, stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args[0]} exited ${code}`))));
  });
}

/* ---------- a person's shell in the pod (AFK-964) ---------- */

/** A terminal opened on this session's page: a login shell on a pty in this pod, in the session's directory with its tools' environment, piped to the hub (`pod-shell.ts`). */
const podShells = new PodShells(server, boot.sessionId, auth, {
  cwd: () => (boot.options as Options).cwd ?? process.cwd(),
  // A boot from a hub before AFK-5869 names no layers: the runner's own env beneath afk's, as it had.
  env: () => (boot.toolchainEnv ? cliEnv() : { ...(process.env as Record<string, string>), ...boot.env }),
}, log);

/**
 * The servers this runner relays that the CLI reports failed, reconnected
 * before each message the hub sends and at each turn's end (AFK-7271): the
 * CLI never tries one again by itself. Each attempt goes in the session's
 * record.
 */
const mcpMend = new McpMend(handedMcp(boot), () => mendable(q), log, (attempt) =>
  channel.send({ message: redactValue(mcpMendMessage(attempt), RULES).value }),
);
/** The input passed on so far, so a message held for a mend keeps its place, and one that fails holds up none after it (AFK-7566). */
const inputs = new InputOrder(log);
/** What this runner received with a uuid and has no stored frame for yet (AFK-10649), named in each hello. */
const taken = new TakenLedger();

/** What the server asks, by the port or by the inbox: an input for the CLI, a control, its sockets, a page of its browser, a Mac's connection to a port, or a person's shell. */
async function asked(route: string, body: unknown): Promise<unknown> {
  if (route === "/shell") return await podShells.pipe(body as RunnerShell).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  if (route === "/forward") return await podForwards.pipe(body as RunnerForward).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  if (route === "/relay") return await pageRelays.ask(body as RunnerRelay).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  if (route === "/screen") return await podScreen.pipe(body as RunnerScreen).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  if (route === "/file") return handFile(body as RunnerFile);
  if (route === "/sockets") return await offerSockets(body as RunnerSockets).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  if (route === "/input") {
    const input = body as RunnerInput;
    if (!("end" in input)) busy = true;
    // Received now, before a mend can hold it (AFK-10649): an adopting server reads it in the hello.
    if (!("end" in input)) taken.receive(input.message);
    // A message waits for a mend of the servers the CLI lost first (AFK-7271),
    // and the input keeps its order behind it.
    void inputs.next(async () => {
      if ("end" in input) return prompt.close();
      await mcpMend.mend();
      prompt.push(input.message as SDKUserMessage);
    });
    return {};
  }
  return await control(body as RunnerControl).catch((e): ControlReply => ({ error: e instanceof Error ? e.message : String(e) }));
}

/**
 * A file a tool minted for this session while it runs (AFK-3581), written
 * in the files dir its boot names, at mode 600, its secrets taken out of what is
 * sent from now on. Only a pod's runner is handed one: on a Mac the hub
 * writes it in the session's secrets dir itself.
 */
function handFile(file: RunnerFile): object {
  if (!boot.filesDir) return { error: "this runner was booted with no files dir" };
  try {
    const reply = writePodFile(boot.filesDir, file);
    if (reply.path && typeof file.content === "string") {
      handedFiles.push({ path: reply.path, content: file.content });
      RULES = rulesWith(handedFiles);
    }
    return reply;
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** A pulling runner's inbox (AFK-639): what the server would have posted to the port, by long poll (`runner-channel.ts`). */
async function pullInbox(): Promise<void> {
  if ((await channel.pull((route, body) => asked(route, body), () => shutting)) === "rejected") shutDown("the server no longer knows this runner");
}

const port = http.createServer(async (req, res) => {
  try {
    if (!authorised(req)) return json(res, 401, { error: "not this session's token" });
    const url = new URL(req.url ?? "/", "http://runner");
    const mcp = /^\/mcp\/([^/]+)$/.exec(url.pathname);
    if (mcp) {
      const name = decodeURIComponent(mcp[1]);
      if (req.method === "GET" && String(req.headers.accept ?? "").includes("text/event-stream")) return listen(name, req, res);
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "GET, POST" });
        return res.end();
      }
      if (name === "playwright" && browserHost) return await serveBrowser(browserHost, req, res, KEEPALIVE_MS);
      return await proxyMcp(name, req, res);
    }
    if (req.method !== "POST") return json(res, 405, { error: "POST only" });
    if (url.pathname === "/input" || url.pathname === "/control") {
      // A pulling runner takes these through its inbox alone (AFK-7480).
      if (portRefuses(url.pathname, pulling)) return json(res, 403, { error: `${url.pathname} comes through the inbox, never this port` });
      return json(res, 200, await asked(url.pathname, JSON.parse(await readBody(req))));
    }
    return json(res, 404, { error: "no such route" });
  } catch (e) {
    log("request failed:", e);
    if (!res.headersSent) json(res, 500, { error: e instanceof Error ? e.message : String(e) });
    else res.end();
  }
});
await new Promise<void>((r) => port.listen(0, "127.0.0.1", r));
const portNumber = (port.address() as { port: number }).port;

/* ---------- hello ---------- */

/** What a hello says now. */
async function helloBody(): Promise<RunnerHello> {
  // A pod's runner says what its browser shows (AFK-963): the hub can't ask its Chrome.
  const pages = pulling ? await podPages() : undefined;
  return { protocol: RUNNER_PROTOCOL, pid: process.pid, cliPid, port: portNumber, seq: channel.seq, busy, ...(prompt.ended ? { inputEnded: true } : {}), takes: true, received: taken.received(channel.acked), ...(pulling ? { pull: true, pages, ...(process.env.AFK_SERVER ? { server: process.env.AFK_SERVER.replace(/\/+$/, "") } : {}) } : {}) };
}

/**
 * Looked at every {@link HELLO_LOOK_MS} and said where it is due: at most
 * {@link HELLO_MS} apart, sooner where what it says changed or a route
 * answered 409 (AFK-11118). The channel judges when nobody has heard it for
 * too long (AFK-654).
 */
async function hello(): Promise<void> {
  const body = await helloBody();
  if (!channel.helloDue(body)) return;
  const outcome = await channel.hello(body);
  for (const [name, version] of Object.entries(outcome.tools ?? {})) serving(name, version);
  if (outcome.leave) shutDown(outcome.leave);
}

/* ---------- what the session uses ---------- */

/**
 * This runner's own process and its CLI's tree, sampled every
 * {@link SAMPLE_MS} and handed over every {@link REPORT_MS} (AFK-739). A
 * report a server does not take — away, or from before this route — stays
 * here for the next, up to the samples of {@link UNHEARD_MS}: a server away
 * longer ends the runner first, so only one that answers and refuses the
 * report ever drops the oldest (AFK-8997).
 */
const run = randomUUID();
// A runner booted by ticket is a cell pod's, alone in its container, so its
// cgroup's CPU is the session's; one booted over stdin shares a server's (AFK-13337).
const sampler = new UseSampler(Boolean(ticket));
const waits = new CpuWaitSampler();
const samples: ResourceSample[] = [];
const SAMPLES_KEPT = Math.ceil(UNHEARD_MS / SAMPLE_MS);
let cliSessionId: string | null = null;
// The most its container held at any sample, its peak where the kernel keeps no `memory.peak` (AFK-6628).
let cgroupMost: number | null = null;
let reporting: Promise<void> | null = null;
// The band its disk's last reading was in, so it walks the disk only at a crossing (AFK-9717).
const diskWatch = new DiskWatch();

function readingsNow(): ProcessReading[] {
  const self = process.cpuUsage();
  return [{ key: `runner@${process.pid}`, cpuS: (self.user + self.system) / 1e6, rssBytes: process.memoryUsage.rss() }, ...treeReadings(tracked)];
}

function sampleTree() {
  const sample = sampler.sample(readingsNow(), readCgroupCpu(), Date.now());
  // In a cell's pod, what its container holds now (AFK-2625), with its
  // working set and what the kernel can't reclaim (AFK-11422), which the
  // hub's learned sizes read window by window.
  const held = readCgroupHeld();
  if (held !== null && held.cgroupBytes > (cgroupMost ?? 0)) cgroupMost = held.cgroupBytes;
  // And what it waited for CPU since the last sample (AFK-5531): nothing
  // where there is no cgroup to read, as on a Mac.
  samples.push({ ...sample, ...(held ?? {}), ...waits.sample(readCgroupCpuWaits()) });
  if (samples.length > SAMPLES_KEPT) samples.splice(0, samples.length - SAMPLES_KEPT);
}

function report(): Promise<void> {
  if (reporting || samples.length === 0) return reporting ?? Promise.resolve();
  const batch = samples.slice();
  // A cell pod's cgroup peaks ride along (AFK-1291): read now, since each only rises.
  const peaks = readPodPeaks(process.env, undefined, undefined, cgroupMost);
  // And how stalled for memory it is now (AFK-3602), which the hub moves it on where that lasts.
  const memoryPressure = readMemoryPressure();
  // And its own disk (AFK-9717), with what each directory holds where it has
  // just crossed a share, walked off this thread.
  reporting = diskWatch
    .reading(readPodDisk())
    .then((disk) => {
      const body: UsageReport = { run, cliSessionId, samples: batch, ...(peaks ? { peaks } : {}), ...(memoryPressure ? { memoryPressure } : {}), ...(disk ? { disk } : {}) };
      return channel.post("usage", JSON.stringify(body));
    })
    .then((reply) => {
      if (reply.status >= 200 && reply.status < 300) samples.splice(0, batch.length);
      else diskWatch.unsent();
    })
    .catch(() => {
      // The server is away; the next report carries these too.
      diskWatch.unsent();
    })
    .finally(() => (reporting = null));
  return reporting;
}

sampler.baseline(readingsNow(), readCgroupCpu(), Date.now());
const sampleTimer = setInterval(sampleTree, SAMPLE_MS);
const reportTimer = setInterval(() => void report(), REPORT_MS);
sampleTimer.unref();
reportTimer.unref();

/* ---------- ending ---------- */

let shutting = false;

/** Told by the server that this runner is not its session's any more: take the CLI down and go. */
function shutDown(why: string) {
  if (shutting) return;
  shutting = true;
  log(`shutting down: ${why}`);
  void offerSockets({ sockets: [] });
  podScreen.closeAll();
  podShells.closeAll();
  browserHost?.close();
  prompt.close();
  try {
    q?.close();
  } catch {
    // Already gone.
  }
  setTimeout(() => void finish(), 5_000).unref();
}

async function finish(): Promise<never> {
  const reaped = await reap(tracked).catch(() => []);
  if (reaped.length > 0) log("reaped:", reaped.join(", "));
  process.exit(0);
}

// Signalled (a server that could not reach it, `RunnerLink.close`), it goes
// as it would by default, but through `exit`, so the files holding its
// session's token go with it (AFK-771). In a pod (AFK-2624) a signal is its
// pod going, moved or stopped: the CLI is ended cleanly instead, so its
// transcript is whole on the disk and the hub's copy, and the end says why,
// within {@link STOP_MS} of the pod's own grace period.
const STOP_MS = 50_000;
let stopped: string | null = null;
for (const [sig, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
  process.once(sig, () => {
    if (!pulling || !q) process.exit(code);
    stopped = sig;
    log(`stopping: its pod was sent ${sig}`);
    setTimeout(() => process.exit(code), STOP_MS).unref();
    prompt.close();
    const cli = q;
    void Promise.race([cli.interrupt(), new Promise((r) => setTimeout(r, 5_000))])
      .catch(() => {})
      .finally(() => cli.close());
  });
}
process.on("uncaughtException", (e) => log("uncaught:", e));
process.on("unhandledRejection", (e) => log("unhandled:", e));

/* ---------- the session ---------- */

/**
 * Claude Code started with `--replay-user-messages` (AFK-10649), which the
 * SDK has no option for: it replays each input as it joins the
 * conversation, which the runner turns into its frame.
 */
function replayingInput(options: Options): Options {
  return { ...options, extraArgs: { ...options.extraArgs, "replay-user-messages": null } };
}

function options(): Options {
  const hooks: NonNullable<Options["hooks"]> = {};
  for (const slot of boot.hooks) {
    const event = slot.event as keyof typeof hooks;
    (hooks[event] ??= []).push({
      matcher: slot.matcher,
      timeout: slot.timeout,
      hooks: slot.keys.map(
        (key) => async (input, toolUseId, { signal }) =>
          (await call({ kind: "hook", key, input, toolUseId }, signal)) as never,
      ),
    });
  }
  const mcpServers: NonNullable<Options["mcpServers"]> = {
    ...((boot.options.mcpServers as Options["mcpServers"]) ?? {}),
  };
  // A click op driver's browser answers through the redacting proxy (AFK-10222).
  if (mcpServers.playwright) mcpServers.playwright = redactingServer(mcpServers.playwright, INLINE_PROXY, WITHHOLD_MARK);
  // A server served for `afk-tool` alone stays on the loopback (AFK-7507).
  for (const name of handedMcp(boot)) {
    mcpServers[name] = {
      type: "http",
      url: `http://127.0.0.1:${portNumber}/mcp/${encodeURIComponent(name)}`,
      headers: { authorization: auth },
      timeout: MCP_CALL_TIMEOUT_MS,
    };
  }
  return {
    ...(boot.options as Options),
    env: cliEnv(),
    mcpServers,
    hooks,
    spawnClaudeCodeProcess: spawnCli,
    canUseTool: boot.canUseTool
      ? async (toolName, input, { decisionReason, signal }) =>
          (await call({ kind: "canUseTool", toolName, input, decisionReason: decisionReason as string | undefined }, signal)) as never
      : undefined,
  };
}

void channel.deliver(log).then(() => shutDown("the server no longer knows this runner"));
await hello();
const helloTimer = setInterval(() => void hello(), HELLO_LOOK_MS);
if (pulling) void pullInbox();

// Its settings as a file, read after the sync has read them as an object
// (AFK-671), and gone with the runner whatever way it leaves.
const settingsFile = boot.settingsFile;
if (settingsFile) process.on("exit", () => removeSettingsFile(settingsFile));
// The token, in files of the session's own rather than on the CLI's argv or
// in its environment (AFK-771): its MCP servers' bearer, and its git's
// header, which the environment includes by path. Both go with the runner.
const { mcpConfigFile, gitConfigFile } = boot;
if (mcpConfigFile) process.on("exit", () => removeCliSecretFile(mcpConfigFile));
if (gitConfigFile) {
  process.on("exit", () => removeCliSecretFile(gitConfigFile));
  writeGitTokenConfig(gitConfigFile, boot.server, boot.token);
}
// And `afk-tool`'s (AFK-7502): this runner's loopback, where the command reaches the session's tools.
const { afkToolFile } = boot;
if (afkToolFile) {
  process.on("exit", () => removeCliSecretFile(afkToolFile));
  writeAfkToolConfig(afkToolFile, portNumber, boot.token);
}
// A Kiro account's session runs kiro-cli over ACP (AFK-6741), whose store
// the hub keeps in the transcript's place.
const kiro = boot.engine?.kind === "kiro" ? boot.engine : null;
const kiroHome = boot.env.HOME ?? process.env.HOME ?? "/tmp";
// afk's go-ahead check's read-only clone (AFK-10942), through the git
// config written above, before its CLI can read anything.
if (boot.readOnlyClone) await makeReadOnlyClone(boot.server, boot.readOnlyClone, ranInSessionEnv);
// Its memory and, on a revive in another cell, its transcript, each awaited
// so its hellos go on (AFK-4626). A pod's workspace starts with no repo
// checked out: the session clones what it needs once it has started.
const memory = await beforeCli({
  options: options(),
  channel,
  keepsTranscript: boot.keepsTranscript === true && !kiro,
  configDir: process.env.CLAUDE_CONFIG_DIR ?? path.join(process.env.HOME ?? "/tmp", ".claude"),
  log,
  // A spell of failed memory exchanges goes in the session's record as well
  // as its own context (AFK-3937), through the outbox, which reaches the
  // server by its own route.
  onTrouble: (trouble) => {
    log(`memory sync ${trouble.state === "failing" ? "failing" : "working again"}:`, trouble.error);
    channel.send({ message: redactValue(memoryTroubleMessage(trouble), RULES).value });
  },
});
// A revive whose disk has no Kiro store takes the hub's, before `session/load` reads it.
const resumeKiro = kiro ? (boot.options as Options).resume : undefined;
if (kiro && boot.keepsTranscript && resumeKiro && !findKiroSession(kiroSessionsDir(kiroHome), resumeKiro)) {
  const reply = await channel.request("GET", `transcript?cli=${encodeURIComponent(resumeKiro)}`, "").catch(() => null);
  if (reply?.status === 200) log(`its Kiro store came from the hub (${unpackKiroSession(kiroSessionsDir(kiroHome), resumeKiro, reply.body)} files)`);
}
const settled = settingsFile ? withSettingsFile(memory.options, settingsFile) : memory.options;
// A Kiro session's browser, started here rather than by kiro-cli, so an org that allows MCP only from its registry can't drop it (AFK-10252).
// Its afk tools go by command where the harness is unhanded (`COMMAND_SERVER` in `tools-by-command.ts`, which the runner can't import).
const hosted = kiro ? await hostBrowser(memory.options, (boot.unhanded ?? []).includes("harness")) : null;
q = kiro
  ? kiroQuery({
      prompt,
      options: hosted!.options as never,
      browser: hosted!.browser,
      engine: kiro,
      spawn: spawnEngine,
      log,
      // Playwright's server behind the proxy that strips `filename` (AFK-6743).
      inlineProxy: INLINE_PROXY,
    })
  : query({ prompt, options: replayingInput(mcpConfigFile ? withMcpConfigFile(settled, mcpConfigFile) : settled) });
// kiro-cli says nothing of the jobs its shell calls leave running, so the
// runner reads them (AFK-10255): each change goes out as Claude Code's
// `background_tasks_changed`, and a job that ends wakes the session.
const kiroJobs = kiro ? new KiroJobs({ root: process.pid }) : null;
function pollKiroJobs(): void {
  if (!kiroJobs) return;
  const { changed, ended } = kiroJobs.poll();
  if (changed) channel.send({ message: redactValue(changed, RULES).value });
  if (ended.length === 0 || prompt.ended) return;
  busy = true;
  void inputs.next(async () => prompt.push(endedPrompt(ended) as unknown as SDKUserMessage));
}
const kiroJobsTimer = kiroJobs ? setInterval(pollKiroJobs, KIRO_JOBS_MS) : null;
kiroJobsTimer?.unref();
let ended: string | undefined;
try {
  for await (let message of q) {
    // The engine took a message the hub named (AFK-10649): Claude Code's
    // replay of it, or Kiro's frame, goes out as one frame, in its place,
    // without the words. A second word of one uuid, and a replay of a
    // message the hub named none, go nowhere.
    const replayed = replayUuid(message);
    const took = replayed ?? takenUuid(message);
    if (took !== null || (message as { isReplay?: unknown }).isReplay === true) {
      if (took !== null && taken.take(took)) {
        channel.send({ message: takenFrame(took) });
        taken.framed(took, channel.seq);
      }
      continue;
    }
    kiroJobs?.observe(message);
    const m = message as { type?: string; subtype?: string; session_id?: string; parent_tool_use_id?: string | null };
    if (m.type === "system" && m.subtype === "init") {
      busy = true;
      if (tracked && m.session_id) claimSession(tracked, { cliSessionId: m.session_id });
      if (m.session_id) cliSessionId = m.session_id;
      // Named by the spawn that said it, so a later turn's `init` reads as
      // the same process where the CLI names no socket (AFK-9520).
      if (cliProcess) (message as Record<string, unknown>)[CLI_PROCESS_FIELD] = cliProcess;
    } else if (m.type === "result") {
      busy = false;
      // Each turn's end pulls whatever peers wrote, even when no call of
      // this session's changed a file (AFK-726). Not waited on: the result
      // goes out now, and the sync queues behind any under way.
      if (memory.sync && !m.parent_tool_use_id) void memory.sync.sync({ force: true }).catch((e) => log("could not sync memory at the turn's end:", e));
      // A turn the CLI starts itself has no message to mend ahead of.
      if (!m.parent_tool_use_id) void mcpMend.mend();
      // Its pod is going and the turn failed of the interrupt above: not a rest (AFK-9521).
      if (!m.parent_tool_use_id) message = markStopped(message, stopped);
      // The jobs still running go ahead of the turn's end, which the hub judges by them.
      if (!m.parent_tool_use_id) pollKiroJobs();
    }
    channel.send({ message: redactValue(message, RULES).value });
  }
} catch (e) {
  ended = e instanceof Error ? e.message : String(e);
}
busy = false;
if (kiroJobsTimer) clearInterval(kiroJobsTimer);
// The last sample is of the tree as the session left it, before the reap.
sampleTree();
clearInterval(sampleTimer);
// Whatever the session left behind goes with it, the last memory sync and
// usage report go while the server still takes this runner's token, then the
// end is said (AFK-776) and the rest of the outbox handed over — for as long
// as an hour, so a server that is down when the CLI exits still hears how the
// session ended.
clearInterval(reportTimer);
// A pod's transcript goes to the hub at each end (AFK-639), so a revive can
// resume it in whichever cell serves the client by then. Redacted as each
// event is, line by line so each stays JSON (AFK-1064): the revive resumes
// with placeholders where the secrets were.
// One past the hub's cap goes again from its last compaction, and the session's
// record says where the hub kept it in part or not at all (AFK-8988).
const cwd = (boot.options as Options).cwd;
const keep = async (body: string, what: string) => {
  const putOne = (b: string) => channel.request("PUT", `transcript?cli=${encodeURIComponent(cliSessionId!)}`, b, { "content-type": "application/x-ndjson" }).catch(() => null);
  const { status, told } = await keepTranscript(body, putOne);
  log(status === 200 ? `its ${what} is kept on the hub${told ? " from its last compaction" : ""}` : `the hub did not keep its ${what} (${status ?? "away"})`);
  if (told) channel.send({ message: told });
};
if (kiro && boot.keepsTranscript && cliSessionId) {
  // A Kiro session's store, redacted line by line, in the transcript's place (AFK-6741).
  const body = packKiroSession(kiroSessionsDir(kiroHome), cliSessionId, RULES);
  if (body !== null) await keep(body, "Kiro store");
} else if (boot.keepsTranscript && cwd && cliSessionId) {
  const body = transcriptForHub(cwd, cliSessionId, RULES);
  if (body !== null) await keep(body, "transcript");
}
const lastSync = memory.sync;
await leave({
  reap: async () => {
    const reaped = await reap(tracked);
    tracked = null;
    return reaped;
  },
  sync: lastSync ? () => lastSync.sync({ force: true }) : null,
  report,
  end: (reaped) => channel.send({ end: { ...(stopped ? { error: RUNNER_STOPPED_LINE, stopped } : ended === undefined ? {} : { error: ended }), ...(reaped.length > 0 ? { reaped } : {}) } }),
  shutting: () => shutting,
  log,
});
// No try of its own after the last sync: the run is over (AFK-8564).
lastSync?.stop();
if (!shutting && channel.pending > 0) {
  await Promise.race([
    channel.drained(),
    new Promise((r) => setTimeout(r, stopped ? STOP_MS : DRAIN_MS)),
  ]);
}
clearInterval(helloTimer);
process.exit(0);
