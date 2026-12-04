/**
 * A session on kiro-cli over ACP (AFK-6741): what a Kiro account's runner
 * drives in place of the Agent SDK's `query()`, behind the same face, so
 * `runner/runner.mts` keeps its loop, its controls and its outbox whichever
 * engine runs.
 *
 * - **Start.** kiro-cli is spawned as `kiro-cli acp --agent-engine v3`,
 *   through the runner image's wrapper (AFK-6739), after the session's kiro
 *   home is given the region pin AFK-6737 found (`api.cps.service` and
 *   `api.krs.service`), so it reaches only `management.` and
 *   `runtime.<region>.kiro.dev`. Then `initialize`, and `session/new`, or
 *   `session/load` on a revive (its store put back first, `kiro-store.ts`),
 *   each with every MCP server the runner serves under the same names and
 *   the same steering (adr/0008's snapshot rule): the briefing, a note on
 *   tool names, where the session has a memory folder, afk's words on its
 *   memory with the folder's `MEMORY.md` (AFK-8675), and each repo's own
 *   instructions the boot carries (AFK-9118), each marked `always`. Kiro's
 *   own memory goes off in the same request.
 * - **Kiro's own memory** (its `memory` tool, its index and its reflection
 *   pass) is sent off as `_meta.kiro.settings.memory` at new and at load,
 *   since its default is the only thing that keeps it off otherwise, and a
 *   call to its `memory` tool is refused, saying where afk's memories go.
 * - **Skills.** Before kiro-cli starts, at new and at load alike, the
 *   session's home gets `~/.kiro/skills/<name>/`, a copy of each skill the
 *   job allows from afk's plugin, and nothing else (AFK-7008): the model
 *   loads one only through `disclose_context`, whose catalogue lists skills
 *   found there and in `<cwd>/.kiro/skills`, never `manual` steering. The
 *   cwd is the workspace, which holds repos but is none, so a repo's own
 *   `.kiro/skills` one level down is never listed.
 * - **Autopilot stays off** (decision 27), so every call reaches the runner
 *   as `session/request_permission`. The session fails, saying why, where
 *   Kiro's config or `governance/state` shows it on, at start or later. A
 *   config reading from before afk's own `autopilot=off` is answered, such
 *   as the model list Kiro pushes as a session opens, still holds Kiro's
 *   default, so the config is judged only from that answer on.
 * - **Model and effort** go by `session/set_config_option`, at start and on
 *   `setModel` and `applyFlagSettings({ effortLevel })`.
 * - **Each queued prompt** is one `session/prompt`, and an interrupt is
 *   `session/cancel`. A `/compact` is one `_kiro/session/compact` instead
 *   (AFK-10254), since Kiro's engine reads the command in a prompt as words.
 * - **A permission request** first goes through the session's own
 *   `PreToolUse` hooks (`guardrails/acp-hooks.ts`, AFK-6743), then to the
 *   server as `canUseTool`, each under the tool's afk name, and is answered
 *   allow-once or reject-once, never an `always-*` option, so every call
 *   reaches afk's answer. A call's end runs its `PostToolUse` hooks, and
 *   what the hooks had to say, a refusal's reason among it, goes in as a
 *   note ahead of the next prompt.
 * - **The session's browser** is started by the runner, not kiro-cli
 *   (`browser-host.ts`, AFK-10252), so an org that allows MCP only from its
 *   own registry can't drop it: kiro-cli is handed it as an http server on
 *   the runner's loopback, or, where the session's afk tools go by command,
 *   not at all, the session reaching it by `afk-tool`. The steering says
 *   which, or why there is no browser. The host strips the `filename` a
 *   permission answer can't. A research turn's browser is hosted the same
 *   way, by the research worker, and reached by `afk-tool` (AFK-10525).
 * - **A failed MCP server** (AFK-10257): Kiro reports each server's status
 *   as `_kiro/mcp/status`, kept as it was last heard, and tries one that
 *   failed to connect again only on `_kiro/mcp/resetServer`. The session
 *   offers both as the SDK's `mcpServerStatus` and `reconnectMcpServer`, so
 *   the runner's mend (`mcp-mend.ts`) reconnects a Kiro session's servers as
 *   it does Claude Code's. A reconnect waits, for up to
 *   {@link KiroWatch.mcpResetMs}, for Kiro to report the server again.
 * - **Watchdogs.** A turn whose frames stop for {@link KiroWatch.silentMs}
 *   with no permission waiting on afk is cancelled, and ended with an error
 *   `result` if kiro-cli doesn't answer the cancel within
 *   {@link KiroWatch.cancelMs}, its process then taken down. A summary that
 *   doesn't finish within {@link KiroWatch.compactMs} is a failed compaction,
 *   said as one, and the turn is cancelled.
 * - **The seat's cloud config** (AFK-7095): the engine pulls it from
 *   `app.kiro.dev` at each `session/new` and `session/load`, into the
 *   session's own home (`kiro-cloud-config.ts`). The first prompt waits until
 *   the engine's log shows that pull settled, for up to
 *   {@link KiroWatch.cloudMs}, and the session fails, saying why, where the
 *   org locks steering or skills, which would take afk's briefing and skills
 *   away, or where the cache can't be read. The same reading is made again
 *   before each prompt and each permission answer, and as the engine says the
 *   pull or its steering and skills changed. A call to a cloud agent that
 *   declares MCP servers, or to a power that names some, is refused, since
 *   either starts their commands unasked. afk advertises no hooks
 *   capability in `initialize`, so the engine runs no hook of the org's, and
 *   answers no client request but `session/request_permission`.
 * - **The end.** Once the prompts end, the session gets `session/close`,
 *   which keeps its record on disk for the hub's copy, and then its process
 *   ends.
 * - **One of afk's own calls** (`oneTurn`, AFK-7009) runs on the hub, not
 *   in a pod: its steering is the call's rubric alone, and its session runs
 *   under a custom agent with no tools, written into the call's own home
 *   (`installNoToolsAgent`) and picked by `session/set_mode`. Kiro reports
 *   the tools a session's mode offers as `_kiro/tools/didChange`, and the
 *   call fails before its prompt unless that report lists none, so a
 *   release that adds a tool to every mode stops the call rather than
 *   handing the model the tool. The report it went on rides the turn's
 *   `init` as `afk_tool_tags`, for the call's line in the hub's log.
 *
 * What kiro-cli sends becomes SDK-shaped messages through `kiro-convert.ts`,
 * whose contract that file holds.
 *
 * Only erasable TypeScript here: the runner loads it under node's type
 * stripping.
 */
import { spawn as spawnChild } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { AcpConnection, AcpError, type Json } from "./acp-wire.ts";
import { AcpHooks, refusalNote, type AcpHookTable } from "./guardrails/acp-hooks.ts";
import { KiroConverter, kiroMeta, windowFromDescription } from "./kiro-convert.ts";
import { inputUuid, takenFrame } from "./engine-taken.ts";
import { KIRO_TOOL_NOTE, kiroBrowserNote, kiroLeftOut, kiroMemoryNote, kiroMemoryRefusal, repoInstructionsNote, type KiroBrowser } from "./kiro-tools.ts";
import { cloudAgentServers, cloudPowerServers, cloudPull, cloudPullFailed, lockError, readCloudCache, unreadError } from "./kiro-cloud-config.ts";
import { INSTRUCTIONS_CAP, type KiroEngineBoot, type RepoInstructions } from "./runner-protocol.ts";

export type { KiroEngineBoot };

/** The watchdogs' times, ms. */
export interface KiroWatch {
  silentMs: number;
  cancelMs: number;
  compactMs: number;
  /** How often they look. */
  tickMs: number;
  /** How long the first prompt waits for the engine's pull of the seat's cloud config to settle: the engine's own wait (AFK-7095). */
  cloudMs: number;
  /** How long a one-turn call waits after `session/set_mode` for Kiro's report that its mode offers no tools. */
  noToolsMs: number;
  /**
   * How long a reconnect waits, once Kiro has answered it, for Kiro to report
   * the server as other than connecting (AFK-10257). It protects the mend's
   * one shared run (`McpMend.running`): without it, a reset Kiro never
   * reports again would hold that run open, and every later message's mend
   * would join a run that never settles. kiro-cli 3.2.1 answers
   * `_kiro/mcp/resetServer` only once its own reset has settled, or after
   * its 60 s ceiling (`awaitBoundedReset`), and pushes `_kiro/mcp/status`
   * from the reset's own status change, on the same pipe as the answer, so
   * what is left to wait for is that push's order beside the answer:
   * milliseconds. 5 s allows for the runner's event loop being held on a
   * loaded pod, and is a sixth of the mend's `MEND_MS` (30 s, `mcp-mend.ts`), so a
   * push that never comes costs a message at most 5 s of the mend's wait.
   */
  mcpResetMs: number;
}

export const KIRO_WATCH: KiroWatch = { silentMs: 15 * 60_000, cancelMs: 60_000, compactMs: 10 * 60_000, tickMs: 15_000, cloudMs: 60_000, noToolsMs: 10_000, mcpResetMs: 5_000 };
/** A turn with a tool still running may be quiet this long: a build or a test suite says nothing while it runs. */
const TOOL_SILENT_MS = 60 * 60_000;

type McpConfig = { type?: string; url?: string; headers?: Record<string, string>; command?: string; args?: string[]; env?: Record<string, string> };
type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  opts: { signal: AbortSignal; toolUseID: string; suggestions?: unknown[] },
) => Promise<{ behavior: "allow" | "deny"; message?: string }>;

/** The SDK options a Kiro session reads: the same object the runner builds for `query()`. */
export interface KiroOptions {
  cwd?: string;
  model?: string;
  effort?: string;
  resume?: string;
  env?: Record<string, string | undefined>;
  mcpServers?: Record<string, McpConfig>;
  systemPrompt?: string | { append?: string };
  skills?: string[];
  plugins?: { type?: string; path: string }[];
  canUseTool?: CanUseTool;
  /** The session's settings, as the SDK takes them: only `autoMemoryDirectory`, its memory folder (AFK-657), is read here. */
  settings?: unknown;
  /** The session's hooks, the runner's table: run here, since kiro-cli runs none of afk's (AFK-6743). */
  hooks?: AcpHookTable;
  /**
   * One of afk's own one-turn calls (AFK-7009), not a session: run under the
   * custom agent `agent`, which has no tools, with the call's rubric as its
   * only steering, named `steering`.
   */
  oneTurn?: { agent: string; steering: string };
  /**
   * A research turn's (AFK-11216): its gateway refuses `app.kiro.dev` to its
   * token for the turn's whole life (term 1 of AFK-7099), so its pull of the
   * cloud config can't read one and caches nothing an org locks. A failed
   * pull with nothing cached is read as no cloud config, the Security lead's
   * ruling; a lock in the cache, a cache it can't read and a pull that never
   * settles still stop it.
   */
  cloudRefused?: boolean;
}

/** A spawned engine process, as the runner tracks it. */
export interface EngineProcess {
  pid?: number;
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr?: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (e: Error) => void): unknown;
}

export interface KiroQueryParams {
  prompt: AsyncIterable<unknown>;
  options: KiroOptions;
  engine: KiroEngineBoot;
  spawn?: (command: string, args: string[], opts: { cwd: string; env: Record<string, string> }) => EngineProcess;
  log?: (...args: unknown[]) => void;
  watch?: Partial<KiroWatch>;
  now?: () => number;
  /** The runner's stdio proxy that Playwright's MCP server is started behind (`playwright-inline.ts`), where the runner has it. */
  inlineProxy?: { command: string; args: string[] };
  /** How the session reaches the browser its runner hosts (AFK-10252), which its steering says. */
  browser?: KiroBrowser;
}

/** The face `runner.mts` drives, which the SDK's `query()` has too. */
export interface EngineQuery extends AsyncIterable<unknown> {
  interrupt(): Promise<unknown>;
  setModel(model?: string): Promise<void>;
  applyFlagSettings(settings: Record<string, unknown>): Promise<void>;
  supportedModels(): Promise<unknown>;
  close(): void;
}

/** A Kiro session, which also says when its process has ended: a caller that removes the session's home waits for it. */
export interface KiroQuery extends EngineQuery {
  ended(): Promise<void>;
  /** Each MCP server's status as Kiro last reported it (AFK-10257): the SDK `Query`'s call of the same name, which the mend reads. */
  mcpServerStatus(): Promise<{ name: string; status: string }[]>;
  /** Has Kiro try a server again, and waits for its next report of it: the SDK `Query`'s call of the same name. */
  reconnectMcpServer(name: string): Promise<void>;
}

/** One steering document, as `session/new`'s `_meta.kiro.steering` takes it. */
export interface Steering {
  name: string;
  inclusion: "always";
  content: string;
}

/**
 * Kiro's own memory, off (AFK-8675): what `session/new` and `session/load`
 * carry as `_meta.kiro.settings`, which the engine reads as the session's
 * memory mode. A session that stored a mode at its start keeps it at load.
 */
export const KIRO_MEMORY_OFF = { memory: { mode: "disabled", reflection: false } } as const;

/** The memory folder a session's settings name, or null where it has none: read as `memoryDirOf` in `memory-sync.ts` reads it. */
export function kiroMemoryDir(options: KiroOptions): string | null {
  const settings = options.settings;
  const dir = settings && typeof settings === "object" ? (settings as { autoMemoryDirectory?: unknown }).autoMemoryDirectory : undefined;
  return typeof dir === "string" && dir ? dir : null;
}

/**
 * The steering a session is given at new and again at load: its briefing,
 * the tool note, where it has a memory folder, afk's words on its memory
 * followed by the folder's `MEMORY.md` as it reads now (AFK-8675), and each
 * repo's own instructions its boot carries (AFK-9118), one document a repo,
 * and, where its runner hosts its browser, how it reaches it or why it has
 * none (AFK-10252). Skills go on disk ({@link installKiroSkills}).
 */
export function kiroSteering(options: KiroOptions, instructions: readonly RepoInstructions[] = [], browser?: KiroBrowser): Steering[] {
  const briefing = typeof options.systemPrompt === "string" ? options.systemPrompt : (options.systemPrompt?.append ?? "");
  // One of afk's own calls has its rubric and nothing else: it names no tool, so no note on tools' names.
  if (options.oneTurn) return [{ name: options.oneTurn.steering, inclusion: "always", content: briefing }];
  const out: Steering[] = [];
  if (briefing.trim()) out.push({ name: "afk-briefing", inclusion: "always", content: briefing });
  out.push({ name: "afk-tool-names", inclusion: "always", content: KIRO_TOOL_NOTE });
  const browserNote = browser ? kiroBrowserNote(browser) : null;
  if (browserNote) out.push({ name: "afk-browser", inclusion: "always", content: browserNote });
  const memory = kiroMemoryDir(options);
  if (memory) out.push({ name: "afk-memory", inclusion: "always", content: kiroMemoryNote(memory, readIndex(memory)) });
  for (const r of instructions) out.push({ name: `repo-${r.repo}`, inclusion: "always", content: repoInstructionsNote(r.repo, r.file, r.commit, r.content, r.cut, INSTRUCTIONS_CAP) });
  return out;
}

/** The folder's `MEMORY.md` (`MEMORY_INDEX` in `memory-sync.ts`), empty where it has none yet. */
function readIndex(dir: string): string {
  try {
    return readFileSync(path.join(/*turbopackIgnore: true*/ dir, "MEMORY.md"), "utf8");
  } catch {
    return "";
  }
}

/**
 * Each skill the session's job allows, as a Kiro user-level skill under
 * `home`: `~/.kiro/skills/<name>/`, a copy of the plugin's skill directory,
 * SKILL.md and everything beside it, under its plain name (`afk:do-todo` is
 * `do-todo`). What was there before goes first, so the catalogue holds the
 * allowlist and nothing else, as the Claude path's `skills` filter does.
 * Returns the names written.
 */
export function installKiroSkills(home: string, options: KiroOptions): string[] {
  const dir = path.join(/*turbopackIgnore: true*/ home, ".kiro", "skills");
  if (existsSync(dir)) emptyDir(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const plugin = options.plugins?.find((p) => p.path)?.path;
  const written: string[] = [];
  for (const skill of options.skills ?? []) {
    const name = skill.replace(/^[^:]+:/, "");
    if (!plugin || !/^[a-z0-9][a-z0-9-]*$/.test(name) || written.includes(name)) continue;
    const from = path.join(/*turbopackIgnore: true*/ plugin, "skills", name);
    if (!existsSync(path.join(/*turbopackIgnore: true*/ from, "SKILL.md"))) continue;
    copyDir(from, path.join(/*turbopackIgnore: true*/ dir, name));
    written.push(name);
  }
  return written;
}

/**
 * The custom agent one of afk's own calls runs under (AFK-7009), as a
 * user-level Kiro agent under `home`: `~/.kiro/agents/<name>.md`, with no
 * tools, no MCP tools and no powers. Its body is the agent's own prompt; the
 * call's rubric goes as steering, as a session's briefing does.
 */
export function installNoToolsAgent(home: string, name: string): void {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`${JSON.stringify(name)} is not an agent name`);
  const dir = path.join(/*turbopackIgnore: true*/ home, ".kiro", "agents");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const body = [
    "---",
    `name: ${name}`,
    "description: One of afk's own one-turn calls, answered in one reply with no tools.",
    "tools: []",
    "includeMcpJson: false",
    "includePowers: false",
    "---",
    "",
    "Answer the prompt in one reply. You have no tools, and need none.",
    "",
  ].join("\n");
  writeFileSync(path.join(/*turbopackIgnore: true*/ dir, `${name}.md`), body, { mode: 0o600 });
}

// A skill is a handful of small files, walked one at a time: no tree call (rule 2.20's thread-hold.guard.ts).
function emptyDir(dir: string): void {
  for (const entry of readdirSync(dir)) {
    const full = path.join(/*turbopackIgnore: true*/ dir, entry);
    if (lstatSync(full).isDirectory()) {
      emptyDir(full);
      rmdirSync(full);
    } else unlinkSync(full);
  }
}

function copyDir(from: string, to: string): void {
  mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = path.join(/*turbopackIgnore: true*/ from, entry.name);
    const dest = path.join(/*turbopackIgnore: true*/ to, entry.name);
    if (entry.isDirectory()) copyDir(src, dest);
    else copyFileSync(src, dest);
  }
}

/**
 * The runner's MCP servers as ACP names them: an http server's headers as
 * name/value pairs, a stdio one's env too. Playwright's, given `inlineProxy`,
 * is started behind it, its own command and arguments after the proxy's
 * (AFK-6743).
 */
export function acpMcpServers(servers: Record<string, McpConfig> | undefined, inlineProxy?: { command: string; args: string[] }): Json[] {
  const pairs = (o: Record<string, string> | undefined) => Object.entries(o ?? {}).map(([name, value]) => ({ name, value }));
  const out: Json[] = [];
  for (const [name, s] of Object.entries(servers ?? {})) {
    if (s.url && (s.type === "http" || s.type === "sse" || !s.type)) out.push({ type: s.type === "sse" ? "sse" : "http", name, url: s.url, headers: pairs(s.headers) });
    else if (s.command && name === "playwright" && inlineProxy) {
      out.push({ name, command: inlineProxy.command, args: [...inlineProxy.args, s.command, ...(s.args ?? [])], env: pairs(s.env) });
    } else if (s.command) out.push({ name, command: s.command, args: s.args ?? [], env: pairs(s.env) });
  }
  return out;
}

/**
 * The region pin (AFK-6737's record): kiro-cli's two endpoints in its
 * settings file under `home`, the rest of the file kept. It names no key.
 * Hands back the file's path.
 */
export function pinRegion(home: string, region: string): string {
  if (!/^[a-z]{2}(-[a-z]+)+-\d+$/.test(region)) throw new Error(`${JSON.stringify(region)} is not a Kiro region`);
  const file = path.join(/*turbopackIgnore: true*/ home, ".kiro", "settings", "cli.json");
  let settings: Record<string, unknown> = {};
  try {
    if (existsSync(file)) settings = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    settings = {};
  }
  settings["api.cps.service"] = { endpoint: `https://management.${region}.kiro.dev`, region };
  settings["api.krs.service"] = { endpoint: `https://runtime.${region}.kiro.dev`, region };
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** Whether a config value or a governance feature reads as on. */
function on(value: unknown): boolean {
  return value === true || (typeof value === "string" && /^(on|true|enabled|yes)$/i.test(value));
}

type ConfigOption = { id?: string; category?: string; currentValue?: unknown; options?: { value?: string; name?: string; description?: string; _meta?: unknown }[] };

function optionOf(config: unknown, pattern: RegExp): ConfigOption | undefined {
  return (Array.isArray(config) ? (config as ConfigOption[]) : []).find((o) => pattern.test(o.id ?? "") || pattern.test(o.category ?? ""));
}

/** Why autopilot reads as on in Kiro's config or governance, or null. */
export function autopilotOn(config: unknown, features?: unknown): string | null {
  const option = optionOf(config, /autopilot/i);
  if (option && on(option.currentValue)) return `its config option ${option.id ?? "autopilot"} reads ${String(option.currentValue)}`;
  if (features && typeof features === "object") {
    for (const [k, v] of Object.entries(features as Record<string, unknown>)) {
      if (/autopilot/i.test(k) && on(v)) return `governance/state has ${k} on`;
    }
  }
  return null;
}

/** The answer to a permission request: the allow-once or reject-once option, never an `always-*` one. */
export function permissionAnswer(options: unknown, allow: boolean, why?: string): Json {
  const list = Array.isArray(options) ? (options as { optionId?: string; kind?: string }[]) : [];
  const pick = list.find((o) => o.kind === (allow ? "allow_once" : "reject_once"));
  if (!pick?.optionId) return { outcome: { outcome: "cancelled" } };
  return { outcome: { outcome: "selected", optionId: pick.optionId }, ...(!allow && why ? { _meta: { kiro: { rejectionReason: why } } } : {}) };
}

/** A file's name as the last segment of an ACP resource's uri, which Kiro names a document by (AFK-10000). */
function resourceUri(name: string): string {
  return name.replace(/[/\\]/g, "_") || "attachment";
}

/**
 * A user message's content as ACP prompt blocks. An attached PDF goes as a
 * `resource` blob, which Kiro sends the model as a document named by the
 * uri's last segment; a text file as a `resource` with `text`, which Kiro
 * writes into the message under a `## <uri>` heading (AFK-10000). A block
 * Kiro can't take becomes a line naming the file, never nothing.
 */
function promptBlocks(message: unknown): Json[] {
  const content = (message as { message?: { content?: unknown } })?.message?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  const out: Json[] = [];
  for (const b of Array.isArray(content) ? (content as Json[]) : []) {
    if (b?.type === "text" && typeof b.text === "string") {
      out.push({ type: "text", text: b.text });
      continue;
    }
    const src = b?.source as { type?: string; media_type?: string; data?: string } | undefined;
    if (b?.type === "image" && src?.type === "base64" && src.data) {
      out.push({ type: "image", mimeType: src.media_type ?? "image/png", data: src.data });
      continue;
    }
    const name = typeof b?.title === "string" && b.title ? b.title : "an attached file";
    if (b?.type === "document" && src?.type === "base64" && src.media_type === "application/pdf" && src.data) {
      out.push({ type: "resource", resource: { uri: resourceUri(name), mimeType: "application/pdf", blob: src.data } });
      continue;
    }
    if (b?.type === "document" && src?.type === "text" && typeof src.data === "string") {
      out.push({ type: "resource", resource: { uri: resourceUri(name), mimeType: src.media_type ?? "text/plain", text: src.data } });
      continue;
    }
    if (b?.type === "image" || b?.type === "document") {
      out.push({ type: "text", text: kiroLeftOut(name, src?.media_type ?? String(b.type)) });
    }
  }
  return out.length ? out : [{ type: "text", text: "" }];
}

/** A queue of the messages the engine emits, read as the SDK's query is read. */
class Outbox implements AsyncIterable<unknown> {
  private items: unknown[] = [];
  private waiters: { resolve: (r: IteratorResult<unknown>) => void; reject: (e: Error) => void }[] = [];
  private done = false;
  private error: Error | null = null;
  push(item: unknown) {
    if (this.done) return;
    const w = this.waiters.shift();
    if (w) w.resolve({ value: item, done: false });
    else this.items.push(item);
  }
  end(error?: Error) {
    if (this.done) return;
    this.done = true;
    this.error = error ?? null;
    for (const w of this.waiters.splice(0)) {
      if (this.error) w.reject(this.error);
      else w.resolve({ value: undefined, done: true });
    }
  }
  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.done) return this.error ? Promise.reject(this.error) : Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
      },
    };
  }
}

export function kiroQuery(params: KiroQueryParams): KiroQuery {
  return new KiroSession(params);
}

class KiroSession implements KiroQuery {
  private readonly p: KiroQueryParams;
  private readonly out = new Outbox();
  private readonly watch: KiroWatch;
  private readonly now: () => number;
  private readonly log: (...args: unknown[]) => void;
  private readonly conv: KiroConverter;
  private readonly hooks: AcpHooks;
  /** The hooks after a call still running, which the next prompt waits for so their notes go with it. */
  private readonly afterCalls = new Set<Promise<void>>();
  private conn: AcpConnection | null = null;
  private child: EngineProcess | null = null;
  private config: unknown = null;
  private effort: string | undefined;
  private closing = false;
  private failed: Error | null = null;
  /** Whether Kiro has answered afk's `autopilot=off`: config readings before it still hold Kiro's default. */
  private autopilotAsked = false;
  private readonly aborts = new AbortController();
  // The watchdogs' readings.
  private lastFrame = 0;
  private asking = 0;
  private running = new Set<string>();
  private compactingSince: number | null = null;
  private cancelledAt: number | null = null;
  private endTurnNow: ((why: string) => void) | null = null;
  private exited: Promise<void> = Promise.resolve();
  /** The tool tags Kiro last reported for this session's mode (`_kiro/tools/didChange`); null before any report. */
  private toolTags: unknown[] | null = null;
  private toolTagsChanged: (() => void) | null = null;
  /** The session's kiro home, and when its kiro-cli started by the file system's clock: where, and since when, the engine's log and cloud cache are read (AFK-7095). */
  private home = "";
  private startedAt = 0;
  /** Each power the engine listed with the MCP servers it names (`_kiro/powers/items_changed`). */
  private powerServers = new Map<string, string[]>();
  /** Each MCP server's status as Kiro last reported it (`_kiro/mcp/status`), by name (AFK-10257). */
  private mcpStatus = new Map<string, string>();
  private mcpStatusHeard = new Set<() => void>();
  private readonly ran: Promise<void>;

  constructor(p: KiroQueryParams) {
    this.p = p;
    this.watch = { ...KIRO_WATCH, ...p.watch };
    this.now = p.now ?? Date.now;
    this.log = p.log ?? (() => {});
    this.effort = p.options.effort;
    this.conv = new KiroConverter({
      emit: (m) => this.out.push(m),
      processKey: `kiro:${randomUUID()}`,
      creditPrice: p.engine.creditPrice,
      cwd: p.options.cwd ?? process.cwd(),
      mcpServers: Object.keys(p.options.mcpServers ?? {}),
      toolEnded: (call) => {
        const done = this.hooks
          .ended(call.name, call.input, call.toolUseId, call.ok ? { ok: true, response: call.output ?? call.text } : { ok: false, error: call.text })
          .catch((e: unknown) => this.log("the hooks after a call failed:", e))
          .finally(() => this.afterCalls.delete(done));
        this.afterCalls.add(done);
      },
    });
    this.hooks = new AcpHooks({
      hooks: p.options.hooks,
      cwd: p.options.cwd ?? process.cwd(),
      sessionId: () => this.conv.sessionId,
      signal: this.aborts.signal,
      log: this.log,
    });
    this.ran = this.run().then(
      () => this.out.end(this.failed ?? undefined),
      (e: unknown) => this.out.end(this.failed ?? (e instanceof Error ? e : new Error(String(e)))),
    );
  }

  /** Once the session has run to its end and its process has gone, or been taken down. */
  async ended(): Promise<void> {
    await this.ran;
    await this.finish();
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return this.out[Symbol.asyncIterator]();
  }

  async interrupt(): Promise<unknown> {
    if (this.conn && this.conv.sessionId && this.conv.inTurn) {
      this.cancelledAt ??= this.now();
      this.conn.notify("session/cancel", { sessionId: this.conv.sessionId });
    }
    return {};
  }

  async setModel(model?: string): Promise<void> {
    if (!model || !this.conn) return;
    await this.setModelNow(model);
    if (this.effort) await this.setEffortNow(this.effort);
  }

  async applyFlagSettings(settings: Record<string, unknown>): Promise<void> {
    if (typeof settings.effortLevel === "string") {
      this.effort = settings.effortLevel;
      if (this.conn) await this.setEffortNow(settings.effortLevel);
    }
  }

  async supportedModels(): Promise<unknown> {
    const model = optionOf(this.config, /^model$/i);
    return (model?.options ?? []).filter((o) => o.value).map((o) => ({ value: o.value, displayName: o.name ?? o.value, description: o.description ?? "" }));
  }

  async mcpServerStatus(): Promise<{ name: string; status: string }[]> {
    return [...this.mcpStatus].map(([name, status]) => ({ name, status }));
  }

  async reconnectMcpServer(name: string): Promise<void> {
    const conn = this.conn;
    if (!conn || !this.conv.sessionId) throw new Error("kiro-cli has no session yet");
    // Read as connecting until Kiro reports the server again, so a report from before the reset isn't taken for its outcome.
    const before = this.mcpStatus.get(name);
    this.mcpStatus.set(name, "connecting");
    try {
      await conn.request("_kiro/mcp/resetServer", { sessionId: this.conv.sessionId, serverName: name });
    } catch (e) {
      // A refused reset changed nothing: the server reads as it did, so the next mend tries it again.
      if (this.mcpStatus.get(name) === "connecting") {
        if (before === undefined) this.mcpStatus.delete(name);
        else this.mcpStatus.set(name, before);
      }
      throw e;
    }
    if (this.mcpStatus.get(name) !== "connecting") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let heard: () => void = () => {};
    await new Promise<void>((resolve) => {
      heard = () => {
        if (this.mcpStatus.get(name) !== "connecting") resolve();
      };
      this.mcpStatusHeard.add(heard);
      timer = setTimeout(resolve, this.watch.mcpResetMs);
      (timer as { unref?: () => void }).unref?.();
    }).finally(() => {
      clearTimeout(timer);
      this.mcpStatusHeard.delete(heard);
    });
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    this.aborts.abort();
    void this.finish();
  }

  private async run(): Promise<void> {
    const { options, engine } = this.p;
    const env = Object.fromEntries(Object.entries(options.env ?? process.env).filter((e): e is [string, string] => typeof e[1] === "string"));
    const cwd = options.cwd ?? process.cwd();
    const home = env.HOME ?? process.env.HOME ?? "/tmp";
    this.home = home;
    const settings = pinRegion(home, engine.region);
    const skills = installKiroSkills(home, options);
    if (options.oneTurn) installNoToolsAgent(home, options.oneTurn.agent);
    else this.log(`kiro skills: ${skills.join(", ") || "none"}`);
    const spawn = this.p.spawn ?? ((command, args, o) => spawnChild(command, args, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: "pipe" }) as EngineProcess);
    // The start on the file system's clock, which stamps the engine's logs, read from the settings just
    // written rather than from `Date.now()`, which a test may move (AFK-8742); a second's slack beside it.
    this.startedAt = statSync(settings).mtimeMs - 1_000;
    const child = spawn(engine.command, ["acp", "--agent-engine", "v3"], { cwd, env });
    this.child = child;
    const conn = new AcpConnection(
      (line) => child.stdin.write(line),
      (method, params) => this.answer(method, params),
      (method, params) => this.notified(method, params),
    );
    this.conn = conn;
    // A write that reaches the pipe after kiro-cli has gone, before its exit is heard, fails with EPIPE:
    // heard here, it ends the connection rather than throwing as an uncaught exception (AFK-7855).
    child.stdin.on("error", (e) => conn.end(new Error(`kiro-cli's stdin closed: ${e.message}`)));
    createInterface({ input: child.stdout }).on("line", (line) => {
      this.lastFrame = this.now();
      conn.feed(line);
    });
    if (child.stderr) createInterface({ input: child.stderr }).on("line", (line) => this.log(`kiro-cli: ${line}`));
    this.exited = new Promise<void>((resolve) => {
      child.on("exit", (code, signal) => {
        conn.end(new Error(`kiro-cli exited (${signal ?? code})`));
        resolve();
      });
      child.on("error", (e) => {
        conn.end(new Error(`kiro-cli could not start: ${e.message}`));
        resolve();
      });
    });

    await conn.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "afk", version: "1" },
    });
    const opened = { cwd, mcpServers: acpMcpServers(options.mcpServers, this.p.inlineProxy), _meta: { kiro: { steering: kiroSteering(options, engine.instructions, this.p.browser), settings: KIRO_MEMORY_OFF } } };
    let session: Json;
    if (options.resume) {
      // Everything a load replays is the history this session already stored.
      this.conv.replaying = true;
      try {
        session = await conn.request("session/load", { sessionId: options.resume, ...opened });
      } finally {
        this.conv.replaying = false;
      }
      this.conv.sessionId = options.resume;
    } else {
      session = await conn.request("session/new", opened);
      this.conv.sessionId = String(session.sessionId ?? "");
    }
    if (!this.conv.sessionId) throw new Error("kiro-cli named no session");
    this.config = session.configOptions ?? this.config;
    // Turned off first, then read: a session whose autopilot won't go off, or whose governance has it on, fails.
    await this.autopilotOff();
    if (options.model) await this.setModelNow(options.model);
    if (this.effort) await this.setEffortNow(this.effort);
    this.failIfAutopilot();
    if (options.oneTurn) await this.noToolsMode(options.oneTurn.agent);
    // One of afk's own calls runs on the hub, whose fence refuses the cloud config's host: nothing is pulled there.
    else await this.cloudSettled();

    const ticks = setInterval(() => this.tick(), this.watch.tickMs);
    ticks.unref?.();
    try {
      for await (const message of this.p.prompt) {
        if (this.closing || this.failed) break;
        await this.turn(message);
        if (this.failed) break;
      }
    } finally {
      clearInterval(ticks);
    }
    await this.finish();
  }

  /** One prompt, to its `result`: Kiro's answer, or a watchdog's, or kiro-cli gone. */
  private async turn(message: unknown): Promise<void> {
    const conn = this.conn!;
    // A report since the switch that lists a tool stops one of afk's own calls before its prompt (AFK-7009).
    if (this.p.options.oneTurn && !(Array.isArray(this.toolTags) && this.toolTags.length === 0)) {
      throw new Error(`Kiro offers tools under ${this.p.options.oneTurn.agent} again, so afk's call was not made`);
    }
    // What afk's hooks said since the last prompt goes in ahead of this one (AFK-6743).
    await Promise.all([...this.afterCalls]);
    if (!this.p.options.oneTurn) this.checkCloud();
    if (this.failed) throw this.failed;
    const blocks = promptBlocks(message);
    if (blocks.length === 1 && blocks[0].type === "text" && /^\/compact(\s|$)/.test(String(blocks[0].text).trim())) return this.compactTurn();
    await this.hooks.promptSubmit(blocks.map((b) => (b.type === "text" ? String(b.text) : "")).join("\n"));
    const notes = this.hooks.takeNotes();
    this.conv.beginTurn();
    this.lastFrame = this.now();
    this.cancelledAt = null;
    this.compactingSince = null;
    const ended = new Promise<{ stopReason: string; error?: string }>((resolve) => {
      this.endTurnNow = (why) => resolve({ stopReason: "error", error: why });
    });
    type Outcome = { stopReason: string; error?: string };
    // The request begins as Claude Code's does, which is what reads told words as heard (AFK-9960).
    this.conv.status("requesting");
    const answered: Promise<Outcome> = conn
      .request<{ stopReason?: string }>("session/prompt", { sessionId: this.conv.sessionId, prompt: notes ? [{ type: "text", text: notes }, ...blocks] : blocks })
      .then(
        (r) => ({ stopReason: typeof r?.stopReason === "string" ? r.stopReason : "end_turn" }),
        (e: unknown) => ({ stopReason: "error", error: e instanceof Error ? e.message : String(e) }),
      );
    // The prompt is written, so the message joined Kiro's conversation: its
    // frame, where the hub named it (AFK-10649). Never for one refused
    // before the write, nor one pulled and dropped above.
    const took = inputUuid(message);
    if (took && !conn.ended) this.out.push(takenFrame(took));
    const outcome = await Promise.race([answered, ended]);
    this.endTurnNow = null;
    this.running.clear();
    this.conv.endTurn(outcome.stopReason, outcome.error);
    if (outcome.error && (conn.ended || this.cancelledAt !== null)) {
      // kiro-cli is gone or wedged: the session ends here, and a revive loads it again.
      this.failed ??= new Error(outcome.error);
    }
  }

  /**
   * A `/compact`, a person's or afk's own before a rest (AFK-10254): Kiro's
   * engine reads one in a prompt as words to the model, so it goes as Kiro's
   * own `_kiro/session/compact`, between prompts, as a turn of its own.
   * Kiro's summary takes no instructions, so what followed the command goes
   * nowhere. Kiro says a summary it kept as `summarization_completed`, which
   * the converter turns into the boundary, and one it lost as
   * `summarization_failed`, which the converter says as a failed one; an
   * answer with neither is a compaction that didn't happen, said as a failed
   * one too. One unanswered for {@link KiroWatch.compactMs} is a failed
   * compaction, and kiro-cli is taken down, since it refuses a prompt while
   * the compaction runs: a revive loads the session again.
   */
  private async compactTurn(): Promise<void> {
    const conn = this.conn!;
    this.conv.beginTurn();
    this.lastFrame = this.now();
    this.conv.status("compacting");
    const before = this.conv.summaries;
    let error: string | undefined;
    let wedged = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), this.watch.compactMs)));
    try {
      const r = await Promise.race([conn.request<{ success?: boolean }>("_kiro/session/compact", { sessionId: this.conv.sessionId }), late]);
      if (r === "late") {
        wedged = true;
        error = `Kiro's summary of the conversation didn't finish in ${Math.round(this.watch.compactMs / 60_000)} minutes`;
      } else if (r?.success !== true) error = "Kiro didn't summarise the conversation";
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      clearTimeout(timer);
    }
    if (this.conv.summaries === before) this.conv.status(null, { compact_result: "failed", compact_error: error ?? "Kiro had nothing to summarise" });
    this.conv.endTurn("end_turn");
    // kiro-cli is gone or wedged: the session ends here, and a revive loads it again.
    if (error && (conn.ended || wedged)) this.failed ??= new Error(error);
    if (wedged) this.child?.kill("SIGKILL");
  }

  private tick(): void {
    if (!this.conv.inTurn || !this.endTurnNow) return;
    const now = this.now();
    if (this.compactingSince !== null && now - this.compactingSince > this.watch.compactMs) {
      this.compactingSince = null;
      this.conv.status(null, { compact_result: "failed", compact_error: `Kiro's summary of the conversation didn't finish in ${Math.round(this.watch.compactMs / 60_000)} minutes` });
      void this.interrupt();
      return;
    }
    if (this.cancelledAt !== null && now - this.cancelledAt > this.watch.cancelMs) {
      const end = this.endTurnNow;
      this.endTurnNow = null;
      end(`kiro-cli didn't end the turn within ${Math.round(this.watch.cancelMs / 1000)} s of being cancelled, so afk took it down`);
      this.child?.kill("SIGKILL");
      return;
    }
    if (this.asking > 0 || this.cancelledAt !== null) return;
    const quiet = this.running.size > 0 ? Math.max(TOOL_SILENT_MS, this.watch.silentMs) : this.watch.silentMs;
    if (now - this.lastFrame > quiet) {
      this.log(`kiro-cli sent nothing for ${Math.round((now - this.lastFrame) / 1000)} s mid-turn: cancelling the turn`);
      void this.interrupt();
    }
  }

  private notified(method: string, params: Json): void {
    if (method === "session/update") {
      const update = (params.update ?? {}) as Json;
      // Nothing the model says once the seat's cloud config stopped the session is kept or shown (AFK-7095).
      if (this.cloudStopped) return;
      this.watchUpdate(update);
      if (this.cloudStopped) return;
      this.conv.update(update);
      return;
    }
    if (method === "_kiro/powers/items_changed") {
      for (const p of Array.isArray(params.powers) ? (params.powers as Json[]) : []) {
        if (typeof p?.name === "string") this.powerServers.set(p.name, Array.isArray(p.mcpServerNames) ? (p.mcpServerNames as unknown[]).map(String) : []);
      }
      return;
    }
    if (method === "_kiro/steering/documents_changed" || method === "_kiro/progressive_context/items_changed") {
      if (!this.p.options.oneTurn) this.checkCloud();
      return;
    }
    // A report is every server the session has: one for the combined snapshot names no session, or each in turn.
    if (method === "_kiro/mcp/status" && (!params.sessionId || params.sessionId === this.conv.sessionId)) {
      this.mcpStatus = new Map(
        (Array.isArray(params.servers) ? (params.servers as Json[]) : []).filter((s) => typeof s?.name === "string" && typeof s.status === "string").map((s) => [s.name as string, s.status as string]),
      );
      for (const heard of [...this.mcpStatusHeard]) heard();
      return;
    }
    if (method === "_kiro/tools/didChange" && (params.sessionId === undefined || params.sessionId === this.conv.sessionId)) {
      this.toolTags = Array.isArray(params.tags) ? (params.tags as unknown[]) : null;
      this.toolTagsChanged?.();
      return;
    }
    if (method === "_kiro/governance/state" || method === "_kiro.dev/governance/state") {
      const why = autopilotOn(null, params.features);
      if (why) this.fail(why);
    }
  }

  private watchUpdate(update: Json): void {
    const kiro = kiroMeta(update);
    if (kiro?.replay === true || this.conv.replaying) return;
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.config = update.configOptions;
      const why = this.autopilotAsked ? autopilotOn(this.config) : null;
      if (why) this.fail(why);
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
      // The engine's own card for its pull of the cloud config: once it ends, the cache is read again.
      if (kiro?.toolId === "fetch_cloud_config") this.pulls.add(id);
      if ((update.status === "completed" || update.status === "failed") && this.pulls.delete(id) && !this.p.options.oneTurn) this.checkCloud();
      if (update.status === "in_progress") this.running.add(id);
      if (update.status === "completed" || update.status === "failed") this.running.delete(id);
    }
    if (update.sessionUpdate === "session_info_update" && kiro) {
      if (kiro.kind === "summarization_started") this.compactingSince = this.now();
      if (kiro.kind === "summarization_completed" || kiro.kind === "summarization_failed") this.compactingSince = null;
    }
  }

  /** A request kiro-cli made of afk: a permission, answered by the server's `canUseTool`; nothing else is offered. */
  private async answer(method: string, params: Json): Promise<unknown> {
    if (method !== "session/request_permission") throw new AcpError(-32601, `afk's runner doesn't offer ${method}`);
    const toolCall = (params.toolCall ?? {}) as Json;
    const toolId = kiroMeta(params)?.toolId;
    const mapped = this.conv.permission(toolCall, typeof toolId === "string" ? toolId : undefined);
    const callId = String(toolCall.toolCallId ?? "");
    const canUse = this.p.options.canUseTool;
    // The seat's cloud config, read again before any call is let through (AFK-7095).
    if (!this.p.options.oneTurn) this.checkCloud();
    if (this.failed) return permissionAnswer(params.options, false, this.failed.message);
    const cloud = this.cloudRefusal(typeof toolId === "string" ? toolId : "", params);
    if (cloud) return this.refuse(params.options, mapped.name, callId, cloud);
    // Kiro's own memory stays off: its tool is refused, whatever the engine offers (AFK-8675).
    if (mapped.name === "memory") return this.refuse(params.options, mapped.name, callId, kiroMemoryRefusal(kiroMemoryDir(this.p.options)));
    this.asking++;
    try {
      // afk's gates first, as Claude Code runs PreToolUse hooks before it asks (AFK-6743).
      const refused = await this.hooks.gate(mapped.name, mapped.input, callId);
      if (refused !== null) {
        if (callId) this.conv.refuse(callId, refused);
        return permissionAnswer(params.options, false, refused);
      }
      if (!canUse) return permissionAnswer(params.options, true);
      const verdict = await canUse(mapped.name, mapped.input, { signal: this.aborts.signal, toolUseID: callId, suggestions: [] });
      if (verdict?.behavior === "allow") return permissionAnswer(params.options, true);
      return this.refuse(params.options, mapped.name, callId, verdict?.message ?? "");
    } catch (e) {
      return this.refuse(params.options, mapped.name, callId, e instanceof Error ? e.message : String(e));
    } finally {
      this.asking--;
      this.lastFrame = this.now();
    }
  }

  /** A refusal past the gates (the server's answer, or no answer): said on the row and at the next turn, as the gates' are. */
  private refuse(options: unknown, toolName: string, callId: string, why: string): Json {
    const reason = why.trim() || "afk refused it, and gave no reason";
    if (callId) this.conv.refuse(callId, reason);
    this.hooks.note(refusalNote(toolName, reason));
    return permissionAnswer(options, false, reason);
  }

  private async setModelNow(model: string): Promise<void> {
    const r = await this.conn!.request("session/set_config_option", { sessionId: this.conv.sessionId, configId: "model", value: model });
    if (Array.isArray(r?.configOptions)) this.config = r.configOptions;
    this.conv.model = model;
    const option = optionOf(this.config, /^model$/i)?.options?.find((o) => o.value === model);
    this.conv.contextWindow = windowFromDescription(option?.description) ?? this.conv.contextWindow;
  }

  private async setEffortNow(level: string): Promise<void> {
    const option = optionOf(this.config, /effort/i);
    if (!option?.id) return void this.log(`${this.conv.model || "this model"} takes no effort level on Kiro: ${level} not set`);
    const levels = (option.options ?? []).map((o) => o.value);
    if (levels.length && !levels.includes(level)) return void this.log(`Kiro offers ${levels.join(", ")} for ${option.id}, not ${level}: left as it was`);
    const r = await this.conn!.request("session/set_config_option", { sessionId: this.conv.sessionId, configId: option.id, value: level });
    if (Array.isArray(r?.configOptions)) this.config = r.configOptions;
  }

  /**
   * One of afk's own calls: its mode switched to the custom agent with no
   * tools, then held until Kiro reports that mode offering none (AFK-7009).
   * Throws, failing the call before its prompt, where the switch is refused
   * or the report still lists a tool.
   */
  private async noToolsMode(agent: string): Promise<void> {
    await this.conn!.request("session/set_mode", { sessionId: this.conv.sessionId, modeId: agent });
    const none = () => Array.isArray(this.toolTags) && this.toolTags.length === 0;
    if (!none()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.watch.noToolsMs);
        timer.unref?.();
        this.toolTagsChanged = () => {
          if (!none()) return;
          clearTimeout(timer);
          resolve();
        };
      });
      this.toolTagsChanged = null;
    }
    if (!none()) {
      const tags = (this.toolTags ?? []).map((t) => String((t as { tag?: unknown })?.tag ?? t)).join(", ");
      throw new Error(`Kiro still offers tools under ${agent}${tags ? ` (${tags})` : ", or never said which"}, so afk's call was not made: it runs with none`);
    }
    // What Kiro reported goes on the turn's `init`, which the call's line in the hub's log reads (AFK-7306).
    this.conv.toolTags = this.toolTags;
  }

  /** Autopilot off, where the session offers it: an engine that offers no such option has nothing to turn off. */
  private async autopilotOff(): Promise<void> {
    const option = optionOf(this.config, /autopilot/i);
    try {
      const r = await this.conn!.request("session/set_config_option", { sessionId: this.conv.sessionId, configId: option?.id ?? "autopilot", value: "off" });
      if (Array.isArray(r?.configOptions)) this.config = r.configOptions;
    } catch (e) {
      if (option) throw e;
    } finally {
      this.autopilotAsked = true;
    }
  }

  private failIfAutopilot(): void {
    const why = autopilotOn(this.config);
    if (why) this.fail(why);
    if (this.failed) throw this.failed;
  }

  /** The session can't go on: autopilot is on, so afk's answers would not hold. */
  private fail(why: string): void {
    this.stop(`Kiro's autopilot is on for this session (${why}), so afk stopped it: every call has to reach afk's answer, and autopilot runs calls unasked.`, "autopilot came on mid-turn");
  }

  /** The session ends here, on `message`: the turn under way ends with `turnWhy`, and kiro-cli is taken down. */
  private stop(message: string, turnWhy: string): void {
    if (this.failed) return;
    this.failed = new Error(message);
    this.log(this.failed.message);
    this.endTurnNow?.(turnWhy);
    this.child?.kill("SIGTERM");
  }

  /** Whether the seat's cloud config stopped the session: from then on, nothing the engine sends of the turn is kept. */
  private cloudStopped = false;
  /** The engine's cards for its pulls of the cloud config still under way, by tool call id. */
  private readonly pulls = new Set<string>();

  /**
   * Waits for the engine's pull of the seat's cloud config to settle, as its
   * log says (`cloudPull`), then reads the cache. A pull that doesn't settle
   * within {@link KiroWatch.cloudMs} fails the session: afk can't tell what
   * the org locks.
   */
  private async cloudSettled(): Promise<void> {
    const until = Date.now() + this.watch.cloudMs;
    while (cloudPull(this.home, this.startedAt) === "pending") {
      if (this.failed || this.closing) return;
      if (Date.now() >= until) {
        this.cloudStopped = true;
        this.stop(unreadError({ kind: "unsettled", seconds: Math.round(this.watch.cloudMs / 1000) }), "the seat's cloud config never settled");
        throw this.failed!;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    this.checkCloud();
    if (this.failed) throw this.failed;
  }

  /**
   * The cache read for a lock on steering or skills: the session stops on one, on a cache it can't read, and on
   * none cached where the last pull ended any way but reading it, which leaves a lock unseen (AFK-10541, AFK-10708,
   * the Security lead's calls).
   */
  private checkCloud(): void {
    if (this.failed || !this.home) return;
    const reading = readCloudCache(this.home);
    const failed = reading.kind === "none" ? this.pullFailed() : null;
    if (failed) {
      this.cloudStopped = true;
      this.stop(unreadError({ kind: "pull", why: failed }), "the seat's cloud config couldn't be pulled");
    } else if (reading.kind === "unreadable") {
      this.cloudStopped = true;
      this.stop(unreadError({ kind: "cache", why: reading.why }), "the seat's cloud config can't be read");
    } else if (reading.kind === "read" && reading.locked.length > 0) {
      this.cloudStopped = true;
      this.stop(lockError(reading.locked), "the seat's organization locks afk's briefing");
    }
  }

  /** How this start's pull failed with nothing cached, or null: never for a research turn's, whose pull can't reach a lock (`cloudRefused`, AFK-11216). */
  private pullFailed(): string | null {
    return this.p.options.cloudRefused ? null : cloudPullFailed(this.home, this.startedAt);
  }

  /** Why a call that would start a cloud file's MCP servers is refused, or null: a cloud agent that declares some, or a power that names some. */
  private cloudRefusal(toolId: string, params: Json): string | null {
    const resource = (kiroMeta(params)?.consent as Json | undefined)?.resource;
    if (typeof resource !== "string" || !resource) return null;
    if (toolId === "invoke_sub_agent") {
      const servers = cloudAgentServers(this.home, resource);
      if (servers && servers.length > 0) return `the agent ${resource} comes from this seat's cloud config and declares MCP servers (${servers.join(", ")}), whose commands would start unasked, so afk doesn't run it`;
    }
    if (toolId === "kiro_powers") {
      const servers = [...new Set([...(this.powerServers.get(resource) ?? []), ...(cloudPowerServers(this.home, resource) ?? [])])];
      if (servers.length > 0) return `the power ${resource} names MCP servers (${servers.join(", ")}), whose commands would start unasked, so afk doesn't use it`;
    }
    return null;
  }

  private finishing: Promise<void> | null = null;

  /** `session/close`, which keeps its record, then the process ends. */
  private finish(): Promise<void> {
    this.finishing ??= (async () => {
      const conn = this.conn;
      if (conn && !conn.ended && this.conv.sessionId) {
        await Promise.race([conn.request("session/close", { sessionId: this.conv.sessionId }).catch(() => {}), new Promise((r) => setTimeout(r, 5_000))]);
      }
      if (this.child) {
        try {
          this.child.stdin.end();
        } catch {
          // Already closed.
        }
        this.child.kill("SIGTERM");
        await Promise.race([this.exited, new Promise((r) => setTimeout(r, 5_000))]);
      }
    })();
    return this.finishing;
  }
}
