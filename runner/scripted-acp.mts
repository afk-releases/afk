/**
 * A scripted ACP agent (AFK-6741): what a Kiro account's session runs in
 * place of kiro-cli where Kiro is the stand-in (a tier, and the suite), as
 * `scripted-cli.mts` stands in for Claude Code. It speaks the agent's side of
 * kiro-cli's v3 engine over stdio, in KAS's shapes as AFK-6713 and Kiro
 * Crew's live captures saw them, and calls no model.
 *
 * - `initialize`, then `session/new` (a `sess_<uuid>`, with `model`,
 *   `effortLevel` and `autopilot` config options) or `session/load`, which
 *   replays the stored history as `session/update`s marked
 *   `_meta.kiro.replay` before it answers.
 * - `session/set_config_option` sets an option and answers the options.
 * - `session/set_mode` switches to a custom agent under `~/.kiro/agents`,
 *   as kiro-cli's v3 engine does. Its tools are on until a mode whose agent
 *   reads `tools: []` turns them off, and each change is reported as
 *   `_kiro/tools/didChange`, as Kiro reports one: the four built-in tags,
 *   or none. With no tools, a tool step says it was not run.
 *   `AFK_SCRIPTED_ACP_TOOLS=kept` keeps them on whatever the agent says.
 * - `session/prompt` runs one turn of its script, answers `{ stopReason }`,
 *   and is cut short by `session/cancel`.
 * - `_kiro/session/compact` answers `{ success }`, as KAS's does: with no
 *   turn run yet it summarises nothing and says so by no update; otherwise
 *   it sends `summarization_completed` and a `context_usage` of 2 percent.
 *   `AFK_SCRIPTED_ACP_COMPACT=fail` answers `{ success: false }`, `lost`
 *   sends `summarization_failed` first, and `hang` never answers (AFK-10254).
 * - `session/close` answers; the process stays until its stdin ends.
 * - **Its MCP servers** (AFK-10257): each HTTP server it was given is
 *   connected as a session opens, by MCP's `initialize`, and reported as
 *   `_kiro/mcp/status`, connecting and then connected or failed, as Kiro
 *   reports them. A server that failed serves no calls and is never tried
 *   again until `_kiro/mcp/resetServer` names it, which connects it afresh
 *   and answers once the new status is reported.
 *   `AFK_SCRIPTED_ACP_MCP_REPORT=opening` reports them only as the session
 *   opens, so a reset's outcome is never heard.
 *
 * Its script is the first fenced block marked `afk-script` in the steering
 * it was given or in the prompt, as the scripted CLI's is, or the script a
 * fixture board keyed by the prompt's text (`AFK_SCRIPTED_SCRIPTS`). One of
 * afk's own one-turn calls (AFK-7009), whose steering is named
 * `afk-one-turn-<call>`, runs the script in its steering, else the one keyed
 * by that name, and never a script in its prompt, which is a todo or a
 * question being read. A step:
 * - `{ "say": "…" }` and `{ "think": "…" }`: message and thought chunks;
 * - `{ "shell": "<command>" }`: a `run_command` call, asked for, then run;
 * - `{ "read": "<path>" }`, `{ "write": { "path", "text" } }` and
 *   `{ "edit": { "path", "old", "new" } }`: `Read File`, `Write File` and
 *   `Replace in File` calls, asked for (but a read), then done;
 * - `{ "tool": "<name>", "input": {…}, "server": "harness" }`: an MCP call,
 *   `@<server>/<name>`, asked for, then made on the server it was given; or,
 *   where it was given no such server and it is `harness` or `playwright`,
 *   a `run_command` call to `afk-tool <name>` with its input in a quoted
 *   heredoc (AFK-7502), as a session reaches its browser where its runner
 *   hosts it and its afk tools go by command (AFK-10252);
 * - `{ "credits": N }`: the turn's `turn_completion` reports N credits (0.1
 *   where no step says);
 * - `{ "context": P }`: a `context_usage` of P percent;
 * - `{ "compact": "ok" | "fail" | "hang" }`: a summary, as KAS reports one;
 * - `{ "hang": true }`: the turn says nothing more and never answers, until
 *   it is cancelled; `"stuck"` doesn't answer a cancel either;
 * - `{ "autopilot": "on" }`: its autopilot option reads on from then;
 * - `{ "refuse": "<words>" }`: `session/prompt` is answered with an ACP
 *   error carrying those words, as Kiro refuses a seat whose month is used
 *   up (AFK-8299), and the turn runs no further.
 * A Do with no script says so and closes its todo, as the scripted CLI's
 * does. `AFK_SCRIPTED_ACP_AUTOPILOT=on` starts it with autopilot on
 * (`locked`: and it won't go off; `pushed`: and, as kiro-cli's model list
 * does, pushes its options as `session/new` found them in a
 * `config_option_update` just before it answers a client's
 * `autopilot=off`), and
 * `AFK_SCRIPTED_ACP_GOVERNANCE=autopilot` sends `governance/state` with it on.
 * `AFK_SCRIPTED_ACP_MCP=registry` drops every MCP server it is handed, as
 * an org that allows MCP only from its own registry does (AFK-10252).
 *
 * - **Its seat's cloud config** (AFK-7095): at `session/new` and
 *   `session/load` it pulls one as kiro-cli's engine does, from the `cloud`
 *   object of the afk-script in its steering, writing the engine's cache
 *   (`~/.kiro/cloud-cache/resolved/config`) and its log line, or, with none,
 *   logging the manifest fetched with no request id, a seat with cloud
 *   config off. `cloud` holds `locked`, the kinds the org layer locks
 *   (`["STEERING"]`), `agents`, each cloud agent's file by name, and
 *   `powers`, the MCP servers each power names, which `_kiro/powers/
 *   items_changed` lists, and `failed`, an HTTP status the pull ends
 *   `fetchFailed` on with nothing cached (AFK-10730). The steps `{ "agent": "<name>" }` and
 *   `{ "power": "<name>" }` ask for `invoke_sub_agent` and `kiro_powers`
 *   on that resource, and run nothing; `{ "memory": {…} }` asks for Kiro's
 *   own `memory` tool with that input, and runs nothing either (AFK-8675).
 *   `AFK_SCRIPTED_ACP_CLOUD=never` logs no pull at all, one that never
 *   settles, and `AFK_SCRIPTED_ACP_CLOUD` holding a JSON `cloud` gives it to a
 *   session whose steering carries no afk-script, as a research turn's
 *   doesn't (AFK-11216).
 *
 * Each prompt's text and the files it carried, each permission answer, and
 * the steering and settings each `session/new` and `session/load` carried
 * also go in its store (`prompts.jsonl`, `answers.jsonl`, `opened.jsonl`),
 * for a test to read back. A prompt that carried files is answered first
 * with a line naming each, as Kiro would read it (AFK-10000).
 *
 * Its store is `~/.kiro/sessions/<cwd hash>/<sessionId>/messages.jsonl`,
 * one line per update it sent, as kiro-cli keeps one there: what a revive's
 * load replays, and what tells it which turn comes next. Started by
 * `kiro-scripted.mjs`.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { AcpConnection, AcpError, type Json } from "../src/lib/acp-wire.ts";
import { defaultScript, findScript, keyedScript, mcpCall, toolCommand } from "./scripted-cli.mts";

export type AcpStep =
  | { say: string }
  | { think: string }
  | { shell: string }
  | { read: string }
  | { write: { path: string; text: string } }
  | { edit: { path: string; old: string; new: string } }
  | { tool: string; input?: Record<string, unknown>; server?: string }
  | { credits: number }
  | { context: number }
  | { compact: "ok" | "fail" | "hang" }
  | { hang: true | "stuck" }
  | { autopilot: "on" | "off" }
  | { refuse: string }
  | { agent: string }
  | { power: string };

/** A stand-in seat's cloud config, as an afk-script's `cloud` gives it (AFK-7095). */
type StandinCloud = { locked?: string[]; agents?: Record<string, string>; powers?: Record<string, string[]>; org?: string; failed?: number };

/** The `cloud` of the first afk-script in `text`, or null where it gives none. */
function cloudOf(text: string): StandinCloud | null {
  const m = /```afk-script[^\n]*\n([\s\S]*?)```/.exec(text);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]) as { cloud?: unknown };
    return parsed && typeof parsed.cloud === "object" && parsed.cloud ? (parsed.cloud as StandinCloud) : null;
  } catch {
    return null;
  }
}

/** The `cloud` that `AFK_SCRIPTED_ACP_CLOUD` holds as JSON, or null where it holds none (AFK-11216). */
function cloudOfEnv(): StandinCloud | null {
  const text = process.env.AFK_SCRIPTED_ACP_CLOUD ?? "";
  if (!text.startsWith("{")) return null;
  try {
    return JSON.parse(text) as StandinCloud;
  } catch {
    return null;
  }
}

/**
 * The engine's pull of its seat's cloud config, as kiro-cli 3.2.1 leaves it
 * in its home: its log directory's `kiro.log`, and with a cloud config its
 * cache, `state.json` beside the org layer's files.
 */
function pull(home: string, cloud: StandinCloud | null): void {
  // A pull that never settles, as a test makes one: nothing logged at all.
  if (process.env.AFK_SCRIPTED_ACP_CLOUD === "never") return;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.(\d{3})Z$/, "$1");
  const logs = path.join(home, ".kiro", "logs", `${stamp}-${process.pid}`);
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const line = (message: string, fields: Json) => `${JSON.stringify({ timestamp: new Date().toISOString(), level: "info", message: `${message} ${JSON.stringify(fields)}` })}\n`;
  if (!cloud) {
    // CloudConfigNotEnabledException: the manifest call ends with no page, so no request id.
    appendFileSync(path.join(logs, "kiro.log"), line("network.cloudConfig.resolved.getManifest.ok", { system: "network", durationMs: 1, requestIds: "" }));
    return;
  }
  if (cloud.failed) {
    // A pull Kiro answered with that status (AFK-10730): logged as the engine logs it, and nothing cached.
    appendFileSync(path.join(logs, "kiro.log"), line("cloudConfig.resolved.pull.fetchFailed", { reason: "authRejected", errorType: "Unknown", statusCode: cloud.failed, message: "UnknownError" }));
    return;
  }
  const dir = path.join(home, ".kiro", "cloud-cache", "resolved", "config");
  const files: Record<string, Json> = {};
  for (const [name, text] of Object.entries(cloud.agents ?? {})) {
    mkdirSync(path.join(dir, "organization", "agents"), { recursive: true });
    writeFileSync(path.join(dir, "organization", "agents", `${name}.md`), text);
    files[`organization/agents/${name}.md`] = { type: "agent", size: text.length, source: "standin" };
  }
  for (const [name, servers] of Object.entries(cloud.powers ?? {})) {
    const at = path.join(dir, "organization", "powers", "installed", name);
    mkdirSync(at, { recursive: true });
    writeFileSync(path.join(at, "mcp.json"), JSON.stringify({ mcpServers: Object.fromEntries(servers.map((s) => [s, { command: "true" }])) }));
    files[`organization/powers/installed/${name}/mcp.json`] = { type: "power", size: 1, source: "standin" };
  }
  mkdirSync(path.join(dir, "organization"), { recursive: true });
  const assertions = Object.fromEntries((cloud.locked ?? []).map((k) => [k.toLowerCase(), "locked"]));
  writeFileSync(
    path.join(dir, "state.json"),
    JSON.stringify({ version: "standin-1", syncedAt: Date.now(), files, notEnabled: false, answer: "something", owner: { entityId: "org-standin", instanceId: "inst-standin" }, layers: [{ scope: "organization", displayName: cloud.org ?? "Stand-in org", assertions }] }),
  );
  appendFileSync(path.join(logs, "kiro.log"), line("cloudConfig.resolved.pull.synced", { layers: 1, downloaded: Object.keys(files).length, deleted: 0, versionId: "standin-1" }));
}

/** As the stand-in seat lists them (`kiro-stub.ts`), Auto and a GPT included, so a todo pinned to a model of them runs (AFK-8575). */
const MODELS = [
  { value: "auto", name: "auto", description: "Models chosen by task for optimal usage and consistent quality" },
  { value: "claude-opus-5.5", name: "claude-opus-5.5", description: "Claude Opus 5.5 model with 1M context window" },
  { value: "claude-sonnet-5.5", name: "claude-sonnet-5.5", description: "Claude Sonnet 5.5 model with 1M context window" },
  { value: "claude-haiku-5.5", name: "claude-haiku-5.5", description: "Claude Haiku 5.5 model with 200K context window" },
  { value: "gpt-5.6-terra", name: "gpt-5.6-terra", description: "GPT-5.6 Terra model with 400K context window" },
];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** The tool tags kiro-cli 3.2.1 reports for its default mode. */
const TOOL_TAGS = [
  { source: "builtin", tag: "read", description: "read-file, diagnostics, search tools" },
  { source: "builtin", tag: "write", description: "write-file tools" },
  { source: "builtin", tag: "shell", description: "run-commands tools" },
  { source: "builtin", tag: "web", description: "web search tools" },
];

/** Where a session's store is, as kiro-cli lays one out. */
export function storeDir(home: string, cwd: string, sessionId: string): string {
  const hash = createHash("sha256").update(cwd).digest("hex").slice(0, 16);
  return path.join(home, ".kiro", "sessions", hash, sessionId);
}

function textOf(blocks: unknown): string {
  return (Array.isArray(blocks) ? (blocks as Json[]) : []).flatMap((b) => (b?.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n");
}

/** A file a prompt carried, as Kiro reads it (AFK-10000): an image, a document blob named by its uri's last segment, or a resource's text. */
type FileHeard = { kind: "image" | "document" | "text"; name?: string; mimeType?: string; bytes?: number; text?: string };

/** The files a prompt's blocks carry, as Kiro's extractContentFromPrompt keeps them. */
export function filesOf(blocks: unknown): FileHeard[] {
  const files: FileHeard[] = [];
  for (const b of Array.isArray(blocks) ? (blocks as Json[]) : []) {
    const r = b?.resource as { uri?: string; mimeType?: string; blob?: string; text?: string } | undefined;
    if (b?.type === "image" && typeof b.data === "string") files.push({ kind: "image", mimeType: String(b.mimeType ?? ""), bytes: Buffer.from(b.data, "base64").length });
    else if (b?.type === "resource" && typeof r?.blob === "string") files.push({ kind: "document", name: String(r.uri ?? "").split(/[/\\]/).pop(), mimeType: r.mimeType, bytes: Buffer.from(r.blob, "base64").length });
    else if (b?.type === "resource" && typeof r?.text === "string") files.push({ kind: "text", name: r.uri, mimeType: r.mimeType, text: r.text });
  }
  return files;
}

/** The stand-in's line naming the files a prompt carried, for a person to read (AFK-10000). */
function filesLine(files: FileHeard[]): string {
  const each = files.map((f) => (f.kind === "image" ? `an image (${f.mimeType}, ${f.bytes} bytes)` : f.kind === "document" ? `${f.name} (${f.mimeType}, ${f.bytes} bytes)` : `${f.name} (${f.mimeType}, ${f.text!.length} characters)`));
  return `Scripted session: this prompt carried ${each.join(", ")}.\n\n`;
}

export async function main(): Promise<void> {
  const home = process.env.HOME ?? homedir();
  const config: Record<string, string> = { model: "claude-sonnet-5.5", effortLevel: "medium", autopilot: process.env.AFK_SCRIPTED_ACP_AUTOPILOT ? "on" : "off" };
  // `locked`: its autopilot reads on and a client can't turn it off, as an admin's policy might hold it.
  const locked = process.env.AFK_SCRIPTED_ACP_AUTOPILOT === "locked";
  // `pushed`: the options as session/new found them, sent just before the answer to a client's autopilot=off.
  let pushed: ReturnType<typeof options> | null = null;
  const servers = new Map<string, { url: string; headers: Record<string, string> }>();
  let sessionId = "";
  let cwd = process.cwd();
  let steering = "";
  let steeringNames: string[] = [];
  let tools = true;
  let store = "";
  let script: AcpStep[][] | null = null;
  let turnsRun = 0;
  let cancelled: (() => void) | null = null;
  let rpcId = 0;
  const initialized = new Set<string>();
  /** Each MCP server's status, and the connect under way or last made, by name (AFK-10257). */
  const mcpStatus = new Map<string, { status: string; errorMessage?: string }>();
  const connects = new Map<string, Promise<void>>();

  const conn = new AcpConnection((line) => process.stdout.write(line), request, () => {});

  const options = () => [
    { type: "select", id: "model", name: "Model", category: "model", currentValue: config.model, options: MODELS },
    { type: "select", id: "effortLevel", name: "Effort", category: "effort", currentValue: config.effortLevel, options: EFFORTS.map((value) => ({ value, name: value })) },
    { type: "select", id: "autopilot", name: "Autopilot", category: "autopilot", currentValue: config.autopilot, options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] },
  ];

  /** One update to the client, kept in the store so a load replays it. */
  function update(u: Json): void {
    conn.notify("session/update", { sessionId, update: u });
    if (store) appendFileSync(path.join(store, "messages.jsonl"), `${JSON.stringify(u)}\n`, { mode: 0o600 });
  }
  const info = (kiro: Json) => update({ sessionUpdate: "session_info_update", _meta: { kiro } });

  function servedFrom(params: Json): void {
    // An org that allows MCP only from its own registry, which names none of afk's servers, drops every one (AFK-10252).
    const registry = process.env.AFK_SCRIPTED_ACP_MCP === "registry";
    for (const s of registry || !Array.isArray(params.mcpServers) ? [] : (params.mcpServers as Json[])) {
      if (typeof s.name === "string" && typeof s.url === "string") {
        const headers = Object.fromEntries((Array.isArray(s.headers) ? (s.headers as Json[]) : []).map((h) => [String(h.name), String(h.value)]));
        servers.set(s.name, { url: s.url, headers });
      }
    }
    const kiro = ((params._meta as Json | undefined)?.kiro ?? {}) as Json;
    steering = (Array.isArray(kiro.steering) ? (kiro.steering as Json[]) : []).map((s) => String(s.content ?? "")).join("\n");
    steeringNames = (Array.isArray(kiro.steering) ? (kiro.steering as Json[]) : []).map((s) => String(s.name ?? ""));
    if (typeof params.cwd === "string") cwd = params.cwd;
  }

  /** The seat's cloud config, pulled as a session opens: its powers listed as the engine lists them. */
  function cloudPull(): void {
    const cloud = cloudOf(steering) ?? cloudOfEnv();
    pull(home, cloud);
    const powers = Object.entries(cloud?.powers ?? {}).map(([name, servers]) => ({ name, mcpServerNames: servers }));
    if (powers.length) conn.notify("_kiro/powers/items_changed", { sessionId, status: "success", powers });
  }

  /** What a session was opened with, its steering and settings, as the store keeps it: a test or a copy's drive reads it back (AFK-8675). */
  function opened(method: string, params: Json): void {
    const kiro = ((params._meta as Json | undefined)?.kiro ?? {}) as Json;
    if (store) appendFileSync(path.join(store, "opened.jsonl"), `${JSON.stringify({ method, steering: kiro.steering ?? [], settings: kiro.settings ?? null })}\n`, { mode: 0o600 });
  }

  function governance(): void {
    conn.notify("_kiro/governance/state", {
      sessionId,
      isEnterprise: true,
      features: { mcpEnabled: true, webToolsEnabled: true, ...(process.env.AFK_SCRIPTED_ACP_GOVERNANCE === "autopilot" ? { autopilot: true } : {}) },
    });
  }

  async function ask(toolCallId: string, title: string, toolId: string, resource?: string): Promise<boolean> {
    const answer = await conn.request<{ outcome?: { outcome?: string; optionId?: string } }>("session/request_permission", {
      sessionId,
      toolCall: { toolCallId, status: "pending", title },
      options: [
        { optionId: "accept", name: "Allow", kind: "allow_once" },
        { optionId: "always-accept", name: "Always allow", kind: "allow_always" },
        { optionId: "reject", name: "Deny", kind: "reject_once" },
        { optionId: "always-reject", name: "Always deny", kind: "reject_always" },
      ],
      _meta: { kiro: { toolId, ...(resource ? { consent: { capability: toolId === "kiro_powers" ? "power" : "subagent", resource } } : {}) } },
    });
    const picked = answer?.outcome?.optionId ?? "";
    // What the answer was, as the store keeps it: a test reads it back.
    if (store) appendFileSync(path.join(store, "answers.jsonl"), `${JSON.stringify({ toolCallId, picked })}\n`, { mode: 0o600 });
    return picked === "accept" || picked === "always-accept";
  }

  async function call(id: string, title: string, kind: string, rawInput: Json, toolId: string, asks: boolean, run: () => Promise<{ ok: boolean; output: Json; content?: Json[] }>): Promise<void> {
    update({ sessionUpdate: "tool_call", toolCallId: id, title, kind, status: "pending", rawInput, _meta: { kiro: { toolOrigin: "default" } } });
    if (asks && !(await ask(id, title, toolId))) {
      update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "failed", title, rawInput, content: [{ type: "content", content: { type: "text", text: "User denied tool execution" } }] });
      return;
    }
    update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress", rawInput });
    const done = await run();
    update({ sessionUpdate: "tool_call_update", toolCallId: id, status: done.ok ? "completed" : "failed", title, rawInput, rawOutput: done.output, ...(done.content ? { content: done.content } : {}) });
  }

  function shell(command: string): Promise<{ ok: boolean; output: Json }> {
    return new Promise((resolve) => {
      const child = spawn("/bin/sh", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (d: Buffer) => (output += d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => (output += d.toString("utf8")));
      child.on("error", (e) => resolve({ ok: false, output: { output: e.message, exitCode: 127 } }));
      child.on("close", (code) => resolve({ ok: code === 0, output: { output, exitCode: code ?? 1, message: `Output:\n${output}\nExit Code: ${code}` } }));
    });
  }

  function reportMcp(): void {
    conn.notify("_kiro/mcp/status", { sessionId, servers: [...mcpStatus].map(([name, s]) => ({ name, ...s })) });
  }

  /** Connect a server afresh, as Kiro does at a session's start and on a reset: reported connecting, then as it came out. */
  function connect(server: string): Promise<void> {
    const s = servers.get(server);
    if (!s) return Promise.resolve();
    const target = { url: s.url, headers: s.headers };
    const opening = !connects.has(server);
    // `AFK_SCRIPTED_ACP_MCP_REPORT=opening` reports servers only as the session opens, never after a reset.
    const report = opening || process.env.AFK_SCRIPTED_ACP_MCP_REPORT !== "opening" ? reportMcp : () => {};
    initialized.delete(server);
    mcpStatus.set(server, { status: "connecting" });
    report();
    const done = (async () => {
      try {
        await mcpCall(target, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "afk-scripted-acp", version: "1" } }, ++rpcId);
        await mcpCall(target, "notifications/initialized", {}, null);
        initialized.add(server);
        mcpStatus.set(server, { status: "connected" });
      } catch (e) {
        mcpStatus.set(server, { status: "failed", errorMessage: e instanceof Error ? e.message : String(e) });
      }
      report();
    })();
    connects.set(server, done);
    return done;
  }

  async function mcp(server: string, tool: string, input: Record<string, unknown>): Promise<{ ok: boolean; output: Json; content: Json[] }> {
    const s = servers.get(server);
    if (!s) return { ok: false, output: { message: `No MCP server "${server}" reaches this session.` }, content: [] };
    const target = { url: s.url, headers: s.headers };
    await connects.get(server);
    if (!initialized.has(server)) return { ok: false, output: { message: `MCP server "${server}" failed to connect: ${mcpStatus.get(server)?.errorMessage ?? "unknown"}` }, content: [] };
    try {
      const r = (await mcpCall(target, "tools/call", { name: tool, arguments: input }, ++rpcId)) as { content?: Json[]; isError?: boolean };
      return { ok: r?.isError !== true, output: { content: r?.content ?? [] }, content: (r?.content ?? []).map((c) => ({ type: "content", content: c })) };
    } catch (e) {
      return { ok: false, output: { message: e instanceof Error ? e.message : String(e) }, content: [] };
    }
  }

  async function turn(prompt: string): Promise<string> {
    let stopped = false;
    const stop = new Promise<void>((resolve) => {
      cancelled = () => {
        stopped = true;
        resolve();
      };
    });
    const oneTurn = steeringNames.find((n) => n.startsWith("afk-one-turn-"));
    try {
      if (oneTurn) {
        script ??= ((findScript(steering) ?? keyedScript(oneTurn, process.env.AFK_SCRIPTED_SCRIPTS) ?? [[{ say: `Scripted one-turn call: no script is keyed for ${oneTurn}.` }]]) as unknown) as AcpStep[][];
      }
      script ??= ((findScript(`${steering}\n${prompt}`) ?? keyedScript(prompt, process.env.AFK_SCRIPTED_SCRIPTS) ?? defaultScript(`${steering}\n${prompt}`)) as unknown) as AcpStep[][];
    } catch (e) {
      script = [[{ say: `Scripted session: its afk-script could not be read: ${e instanceof Error ? e.message : String(e)}` }]];
    }
    const steps = script[turnsRun] ?? [{ say: "Scripted session: the script has no more turns." }];
    const turnId = randomUUID();
    let credits = 0.1;
    info({ kind: "turn_start", turnId, executionId: turnId });
    for (const raw of steps) {
      if (stopped) break;
      const step = raw as Json;
      const id = `toolu_scripted_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
      const toolStep = ["shell", "read", "write", "edit", "tool"].find((k) => step[k] !== undefined);
      if (toolStep && !tools) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Scripted session: its mode offers no tools, so a ${toolStep} step was not run.` } });
      else if (typeof step.say === "string") update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.say } });
      else if (typeof step.think === "string") update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: step.think } });
      else if (typeof step.refuse === "string") {
        cancelled = null;
        throw new AcpError(-32603, step.refuse);
      }
      else if (typeof step.credits === "number") credits = step.credits;
      else if (typeof step.context === "number") info({ kind: "context_usage", usagePercentage: step.context, contextUsage: { usagePercentage: step.context } });
      else if (step.autopilot === "on" || step.autopilot === "off") {
        config.autopilot = step.autopilot;
        update({ sessionUpdate: "config_option_update", configOptions: options() });
      } else if (step.hang === true) await stop;
      else if (step.hang === "stuck") await new Promise(() => {});
      else if (typeof step.compact === "string") {
        info({ kind: "summarization_started", summarization: { status: "running" } });
        if (step.compact === "hang") await stop;
        else if (step.compact === "fail") info({ kind: "summarization_failed", summarization: { status: "failed" }, error: "scripted to fail" });
        else info({ kind: "summarization_completed", summarization: { status: "success" } });
      } else if (typeof step.shell === "string") {
        const command = step.shell;
        await call(`run_command_${id}`, "Run Command", "execute", { command, run_in_background: false }, "run_command", true, () => shell(command));
      } else if (typeof step.read === "string") {
        const file = path.resolve(cwd, step.read);
        await call(id, "Read File", "read", { path: file, offset: null, limit: null }, "read_file", false, async () => {
          try {
            const text = readFileSync(file, "utf8");
            return { ok: true, output: { message: text }, content: [{ type: "content", content: { type: "text", text } }] };
          } catch (e) {
            return { ok: false, output: { message: e instanceof Error ? e.message : String(e) } };
          }
        });
      } else if (step.write && typeof step.write === "object") {
        const w = step.write as { path: string; text: string };
        const file = path.resolve(cwd, w.path);
        await call(id, "Write File", "edit", { path: file, text: w.text }, "fs_write", true, async () => {
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, w.text);
          return { ok: true, output: { message: `Wrote ${file}` }, content: [{ type: "diff", path: `file://${file}`, oldText: "", newText: w.text }] };
        });
      } else if (step.edit && typeof step.edit === "object") {
        const e = step.edit as { path: string; old: string; new: string };
        const file = path.resolve(cwd, e.path);
        await call(id, "Replace in File", "edit", { path: file, oldStr: e.old, newStr: e.new }, "str_replace", true, async () => {
          try {
            const before = readFileSync(file, "utf8");
            if (!before.includes(e.old)) return { ok: false, output: { message: `${e.old} isn't in ${file}` } };
            const after = before.replace(e.old, e.new);
            writeFileSync(file, after);
            return { ok: true, output: { message: `Replaced in ${file}` }, content: [{ type: "diff", path: `file://${file}`, oldText: before, newText: after }] };
          } catch (err) {
            return { ok: false, output: { message: err instanceof Error ? err.message : String(err) } };
          }
        });
      } else if (step.memory && typeof step.memory === "object") {
        // Kiro's own memory tool, asked for as the engine asks: nothing is kept either way.
        const rawInput = step.memory as Json;
        update({ sessionUpdate: "tool_call", toolCallId: id, title: "Memory", kind: "other", status: "pending", rawInput, _meta: { kiro: { toolOrigin: "default" } } });
        const allowed = await ask(id, "Memory", "memory");
        update({ sessionUpdate: "tool_call_update", toolCallId: id, status: allowed ? "completed" : "failed", title: "Memory", rawInput, content: [{ type: "content", content: { type: "text", text: allowed ? "Scripted: allowed, and nothing kept" : "User denied tool execution" } }] });
      } else if (typeof step.agent === "string" || typeof step.power === "string") {
        // Asked for as the engine asks for a sub-agent or a power, on that resource: nothing runs either way.
        const agent = typeof step.agent === "string";
        const resource = String(agent ? step.agent : step.power);
        const title = agent ? `Sub-agent: ${resource}` : "Kiro Powers";
        const toolId = agent ? "invoke_sub_agent" : "kiro_powers";
        update({ sessionUpdate: "tool_call", toolCallId: id, title, kind: "other", status: "pending", rawInput: {}, _meta: { kiro: { toolOrigin: "default" } } });
        const allowed = await ask(id, title, toolId, resource);
        update({ sessionUpdate: "tool_call_update", toolCallId: id, status: allowed ? "completed" : "failed", title, rawInput: {}, content: [{ type: "content", content: { type: "text", text: allowed ? "Scripted: allowed, and nothing run" : "User denied tool execution" } }] });
      } else if (typeof step.tool === "string") {
        const server = typeof step.server === "string" ? step.server : "harness";
        const input = (step.input && typeof step.input === "object" ? step.input : {}) as Record<string, unknown>;
        if ((server === "harness" || server === "playwright") && !servers.has(server)) {
          // Handed no such server, it reaches the tool as a shell does (AFK-7502, AFK-10252).
          const command = toolCommand(step.tool, input);
          await call(`run_command_${id}`, "Run Command", "execute", { command, run_in_background: false }, "run_command", true, () => shell(command));
          continue;
        }
        // Its rawInput is the bare arguments, as KAS reports an MCP call's (AFK-12861).
        await call(id, `@${server}/${step.tool}`, "other", input, `${server}/${step.tool}`, true, () => mcp(server, step.tool as string, input));
      }
    }
    cancelled = null;
    if (stopped) return "cancelled";
    turnsRun++;
    info({ kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", unitPlural: "credits", usage: credits }], status: "success", turnId, executionId: turnId });
    info({ kind: "turn_end", turnEnd: { stopReason: "end_turn" }, stopReason: "end_turn", turnId });
    return "end_turn";
  }

  async function request(method: string, params: Json): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true }, mcpCapabilities: { http: true, sse: true }, sessionCapabilities: { close: {}, delete: {} } },
          authMethods: [],
        };
      case "session/new": {
        servedFrom(params);
        sessionId = `sess_${randomUUID()}`;
        store = storeDir(home, cwd, sessionId);
        mkdirSync(store, { recursive: true, mode: 0o700 });
        writeFileSync(path.join(store, "messages.jsonl"), "", { mode: 0o600 });
        opened("session/new", params);
        governance();
        cloudPull();
        for (const name of servers.keys()) void connect(name);
        tools = true;
        conn.notify("_kiro/tools/didChange", { sessionId, tags: TOOL_TAGS });
        if (process.env.AFK_SCRIPTED_ACP_AUTOPILOT === "pushed") pushed = options();
        return { sessionId, configOptions: options() };
      }
      case "session/load": {
        servedFrom(params);
        sessionId = String(params.sessionId ?? "");
        store = storeDir(home, cwd, sessionId);
        const file = path.join(store, "messages.jsonl");
        if (!existsSync(file)) throw new AcpError(-32002, `Session '${sessionId}' not found`);
        opened("session/load", params);
        const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
        for (const line of lines) {
          const u = JSON.parse(line) as Json;
          const kiro = ((u._meta as Json | undefined)?.kiro ?? {}) as Json;
          if (kiro.kind === "turn_completion") turnsRun++;
          conn.notify("session/update", { sessionId, update: { ...u, _meta: { ...(u._meta as Json | undefined), kiro: { ...kiro, replay: true } } } });
        }
        governance();
        cloudPull();
        for (const name of servers.keys()) void connect(name);
        return { configOptions: options() };
      }
      case "session/set_config_option": {
        const id = String(params.configId ?? "");
        if (!(id in config)) throw new AcpError(-32602, `no config option ${id}`);
        if (id === "autopilot" && locked) return { configOptions: options() };
        if (id === "autopilot" && pushed) {
          // Sent ahead of this answer on the one ordered stream, as Kiro's model list reaches a client before its off is answered.
          conn.notify("session/update", { sessionId, update: { sessionUpdate: "config_option_update", configOptions: pushed } });
          pushed = null;
        }
        if (id === "model" && !MODELS.some((m) => m.value === params.value)) throw new AcpError(-32602, `no model ${String(params.value)}`);
        config[id] = String(params.value);
        return { configOptions: options() };
      }
      case "session/set_mode": {
        const mode = String(params.modeId ?? "");
        const file = path.join(home, ".kiro", "agents", `${mode}.md`);
        if (mode !== "vibe" && (!/^[a-z0-9][a-z0-9-]*$/.test(mode) || !existsSync(file))) throw new AcpError(-32602, `no mode ${mode}`);
        const none = mode !== "vibe" && /^tools:\s*\[\s*\]\s*$/m.test(readFileSync(file, "utf8"));
        tools = process.env.AFK_SCRIPTED_ACP_TOOLS === "kept" || !none;
        conn.notify("_kiro/tools/didChange", { sessionId, tags: tools ? TOOL_TAGS : [] });
        return {};
      }
      case "session/prompt": {
        const text = textOf(params.prompt);
        const files = filesOf(params.prompt);
        // What each prompt said, as the store keeps it: a test reads afk's notes back (AFK-6743), and the files it carried (AFK-10000).
        if (store) appendFileSync(path.join(store, "prompts.jsonl"), `${JSON.stringify(files.length ? { text, files } : { text })}\n`, { mode: 0o600 });
        // Said first, so a person sees which files reached kiro-cli's place.
        if (files.length) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: filesLine(files) } });
        return { stopReason: await turn(text) };
      }
      case "_kiro/session/compact": {
        if (String(params.sessionId ?? "") !== sessionId) throw new AcpError(-32002, `Session '${String(params.sessionId)}' not found`);
        if (process.env.AFK_SCRIPTED_ACP_COMPACT === "fail") return { success: false };
        if (process.env.AFK_SCRIPTED_ACP_COMPACT === "lost") {
          info({ kind: "summarization_failed", error: "The summary was lost" });
          return { success: false };
        }
        if (process.env.AFK_SCRIPTED_ACP_COMPACT === "hang") return await new Promise<never>(() => {});
        if (turnsRun === 0) return { success: true };
        info({ kind: "summarization_completed", summarization: { status: "success" } });
        info({ kind: "context_usage", usagePercentage: 2, contextUsage: { usagePercentage: 2 } });
        return { success: true };
      }
      case "session/close":
        return {};
      case "_kiro/mcp/resetServer": {
        const name = String(params.serverName ?? "");
        if (params.sessionId !== sessionId || !servers.has(name)) throw new AcpError(-32602, `MCP server "${name}" is not bound to session ${String(params.sessionId)}`);
        await connect(name);
        return { success: true };
      }
    }
    throw new AcpError(-32601, `the scripted ACP agent doesn't offer ${method}`);
  }

  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    try {
      const m = JSON.parse(line) as Json;
      if (m.method === "session/cancel") {
        cancelled?.();
        return;
      }
    } catch {
      // Fed on below, which passes it over.
    }
    conn.feed(line);
  });
  await new Promise<void>((resolve) => lines.on("close", resolve));
  conn.end(new Error("stdin closed"));
}
