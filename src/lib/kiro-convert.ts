/**
 * Kiro's ACP updates as the SDK-shaped messages afk already stores (AFK-6741,
 * the Kiro plan's decision 13). A Kiro session's runner turns what kiro-cli
 * sends into `init`, `stream_event`, `assistant`, `user` and `result`
 * messages, so every reader of stored `sdk` events (the pump, the ledger,
 * delta-prune, turn ends, release proof, the SIEM export and the fold on the
 * server and in the browser) reads it as it reads a Claude Code session.
 *
 * **The contract**, which those readers rely on:
 *
 * - **One `init` per turn**, as Claude Code sends one. Its `session_id` is
 *   Kiro's sessionId, which `setSessionCliId` keeps as the resume handle. Its
 *   `messaging_socket_path` is {@link KiroConverterOptions.processKey}, the
 *   same for the life of one kiro-cli process and new for the next, which is
 *   what `startsNewProcess` reads as a process boundary. It carries
 *   `afk_engine: "kiro"`, which the session screen reads, and no
 *   `permissionMode`: a Kiro session runs with autopilot off and every call
 *   asked, which `kiro-engine.ts` holds to.
 * - **`result.total_cost_usd` is that process's cumulative dollars**: the
 *   credits of every turn it ran, from `turn_completion`, times the
 *   account's price per credit. A new process starts at zero, and
 *   updates replayed on `session/load` (`_meta.kiro.replay`, or anything
 *   that arrives while a load is under way) are dropped, so a revive never
 *   charges the history again.
 * - **`modelUsage[<model>]`** carries `provider: "kiro"` and that model's
 *   share of the cumulative `costUSD`. Kiro reports no tokens, so none are
 *   given: nothing is synthesised, and an `assistant` message carries no
 *   `usage`.
 * - **Chunks stream** as `stream_event` deltas while they arrive, a text or
 *   thinking block each, and each run of one kind ends in one whole
 *   `assistant` message, which the fold and delta-prune wait for.
 * - **Tools** keep the names afk's readers know (`kiro-tools.ts`). A call's
 *   `assistant` `tool_use` goes out once its input is whole: when it is asked
 *   about, or starts, or ends, whichever comes first. Its result goes out as
 *   a `user` `tool_result` when it ends.
 * - **A call afk refuses** in its permission answer (AFK-6743) gets a
 *   `permission_denied` message, as Claude Code's denial does, and its
 *   `tool_result` says afk's reason. Every call that ran is handed to
 *   `toolEnded` as it ends, under its afk name, for the hooks after a call.
 * - **Context** goes as a `system` message of afk's own, `afk_context`,
 *   with Kiro's percentage and the model's window, which the fold reads into
 *   the pie and the Vitals meter. It never goes into usage.
 *
 * Only erasable TypeScript here: the runner loads it under node's type
 * stripping.
 */
import { randomUUID } from "node:crypto";
import { mapKiroTool, type KiroCall, type MappedTool } from "./kiro-tools.ts";

type Json = Record<string, unknown>;

export interface KiroConverterOptions {
  /** Where each message goes, in order. */
  emit: (message: Json) => void;
  /** Names this kiro-cli process: the `init`'s `messaging_socket_path`. */
  processKey: string;
  /** Dollars per Kiro credit, the account's price. */
  creditPrice: number;
  cwd: string;
  /** The MCP servers the session was given, by name, for the `init`. */
  mcpServers: string[];
  /** Now, in ms; a test's clock. */
  now?: () => number;
  /** Told as each call afk let run ends, under its afk name, so the session's PostToolUse hooks run (AFK-6743). */
  toolEnded?: (call: EndedCall) => void;
}

/** A call that ran and ended, as the hooks after a call are told it. */
export interface EndedCall {
  toolUseId: string;
  name: string;
  input: Record<string, unknown>;
  ok: boolean;
  /** Its result as the `tool_result` says it: the error, where it failed. */
  text: string;
  output: unknown;
}

interface CallState extends KiroCall {
  status?: string;
  rawOutput?: unknown;
  content?: unknown;
  /** The `tool_use` that went out for it, once it has. */
  sent: MappedTool | null;
  done: boolean;
  /** Why afk refused it, where it did (AFK-6743): its result says so, since Kiro's says nothing of afk's reason. */
  refused?: string;
}

/** The `_meta.kiro` blob of a frame, or null. */
export function kiroMeta(frame: unknown): Json | null {
  const meta = frame && typeof frame === "object" ? (frame as Json)._meta : null;
  const kiro = meta && typeof meta === "object" ? (meta as Json).kiro : null;
  return kiro && typeof kiro === "object" ? (kiro as Json) : null;
}

/** The credits a `turn_completion` reports: its `credit` entries, summed. */
export function turnCredits(kiro: Json): number {
  const summaries = Array.isArray(kiro.promptTurnSummaries) ? kiro.promptTurnSummaries : [];
  let total = 0;
  for (const s of summaries as Json[]) {
    if (s && s.unit === "credit" && typeof s.usage === "number" && Number.isFinite(s.usage) && s.usage > 0) total += s.usage;
  }
  return total;
}

/** A model's context window, from Kiro's description of it ("… with 1M context window"), or null. */
export function windowFromDescription(description: unknown): number | null {
  const m = typeof description === "string" ? /(\d+(?:\.\d+)?)\s*([MK])\b[^.]*context window/i.exec(description) : null;
  if (!m) return null;
  return Math.round(Number(m[1]) * (m[2].toUpperCase() === "M" ? 1_000_000 : 1_000));
}

export class KiroConverter {
  private readonly o: KiroConverterOptions;
  private readonly now: () => number;
  /** Kiro's sessionId, once `session/new` or `session/load` named it. */
  sessionId = "";
  /** The model the session runs on, as Kiro names it. */
  model = "";
  /** That model's window, where Kiro described it. */
  contextWindow: number | null = null;
  /** The tool tags Kiro reported for one of afk's own calls once its mode had none (AFK-7306): on its `init`, as `afk_tool_tags`. */
  toolTags: unknown[] | null = null;
  /** How many summaries Kiro has said it ended, kept or failed, in this process: a `/compact`'s turn reads whether its own said so (AFK-10254). */
  summaries = 0;
  /** True while `session/load` replays the history: nothing that arrives then is this process's. */
  replaying = false;

  private readonly costByModel = new Map<string, number>();
  private readonly calls = new Map<string, CallState>();
  private open: { kind: "text" | "thinking"; text: string; id: string } | null = null;
  private turn: { began: number; steps: number; last: string; credits: number } | null = null;

  constructor(o: KiroConverterOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  /** This process's cumulative dollars so far. */
  get cumulativeUsd(): number {
    let total = 0;
    for (const v of this.costByModel.values()) total += v;
    return total;
  }

  get inTurn(): boolean {
    return this.turn !== null;
  }

  /** A turn begins: its `init`. */
  beginTurn(): void {
    this.turn = { began: this.now(), steps: 0, last: "", credits: 0 };
    this.emit({
      type: "system",
      subtype: "init",
      session_id: this.sessionId,
      model: this.model,
      cwd: this.o.cwd,
      tools: [],
      mcp_servers: this.o.mcpServers.map((name) => ({ name, status: "connected" })),
      apiKeySource: "none",
      slash_commands: [],
      output_style: "default",
      messaging_socket_path: this.o.processKey,
      afk_engine: "kiro",
      ...(this.toolTags ? { afk_tool_tags: this.toolTags } : {}),
    });
  }

  /** One `session/update`'s `update`. */
  update(update: Json): void {
    const kiro = kiroMeta(update);
    if (this.replaying || kiro?.replay === true) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const content = update.content as Json | undefined;
        const text = content && content.type === "text" && typeof content.text === "string" ? content.text : "";
        if (text) this.chunk(update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking", text);
        return;
      }
      case "tool_call":
      case "tool_call_update":
        this.toolFrame(update);
        return;
      case "usage_update": {
        const used = typeof update.used === "number" ? update.used : null;
        const size = typeof update.size === "number" && update.size > 0 ? update.size : null;
        if (used !== null && size !== null) {
          this.contextWindow = size;
          this.context((used / size) * 100);
        }
        return;
      }
      case "session_info_update":
        if (kiro) this.info(kiro);
        return;
    }
  }

  /**
   * A permission request for a call: its `tool_use` goes out now if it
   * hasn't, so the transcript shows what is being asked about, and the call
   * as afk's readers name it is handed back for `canUseTool`.
   */
  permission(toolCall: Json, toolId: string | undefined): MappedTool {
    const id = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : randomUUID();
    const call = this.callOf(id);
    if (toolId) call.toolId = toolId;
    if (call.title === undefined && typeof toolCall.title === "string") call.title = toolCall.title;
    if (toolCall.rawInput !== undefined && toolCall.rawInput !== null) call.rawInput = toolCall.rawInput;
    return this.send(call);
  }

  /**
   * afk refused a call in its permission answer (AFK-6743): the row says so
   * as Claude Code's denial does, and its result carries afk's reason.
   */
  refuse(toolCallId: string, reason: string): void {
    const call = this.callOf(toolCallId);
    call.refused = reason;
    this.send(call);
    this.emit({ type: "system", subtype: "permission_denied", tool_use_id: toolCallId, decision_reason_type: "hook", decision_reason: reason, session_id: this.sessionId });
  }

  /**
   * The turn ends: whatever still streams is closed, a call still open is
   * ended as cut off, and its `result` goes out. `error` is a turn that
   * ended without Kiro's answer (a watchdog, or kiro-cli gone).
   */
  endTurn(stopReason: string, error?: string): void {
    if (!this.turn) this.beginTurn();
    this.close();
    for (const call of this.calls.values()) {
      if (call.done) continue;
      this.send(call);
      this.finish(call, "failed", error ?? "the turn ended before this call did");
    }
    this.calls.clear();
    const turn = this.turn!;
    this.turn = null;
    const cancelled = stopReason === "cancelled";
    const failed = cancelled || error !== undefined || (stopReason !== "end_turn" && stopReason !== "max_turn_requests");
    const modelUsage: Record<string, Json> = {};
    for (const [model, costUSD] of this.costByModel) modelUsage[model] = { costUSD, provider: "kiro" };
    this.emit({
      type: "result",
      subtype: failed ? "error_during_execution" : "success",
      is_error: failed,
      duration_ms: this.now() - turn.began,
      duration_api_ms: 0,
      num_turns: turn.steps,
      result: error ?? turn.last,
      ...(error ? { errors: [error] } : {}),
      stop_reason: stopReason,
      session_id: this.sessionId,
      total_cost_usd: this.cumulativeUsd,
      modelUsage,
      permission_denials: [],
      afk_credits: turn.credits,
    });
  }

  /** A line of the session's own (a failure, a watchdog), as Claude Code's `system` status messages are. */
  status(status: string | null, extra: Json = {}): void {
    this.emit({ type: "system", subtype: "status", status, ...extra, session_id: this.sessionId });
  }

  private info(kiro: Json): void {
    switch (kiro.kind) {
      case "turn_completion": {
        const credits = turnCredits(kiro);
        if (credits <= 0) return;
        const model = this.model || "kiro";
        this.costByModel.set(model, (this.costByModel.get(model) ?? 0) + credits * this.o.creditPrice);
        if (this.turn) this.turn.credits += credits;
        return;
      }
      case "context_usage": {
        const usage = kiro.contextUsage as Json | undefined;
        const pct = typeof kiro.usagePercentage === "number" ? kiro.usagePercentage : typeof usage?.usagePercentage === "number" ? usage.usagePercentage : null;
        if (pct !== null) this.context(pct);
        return;
      }
      case "summarization_started":
        this.close();
        this.status("compacting");
        return;
      case "summarization_completed":
        this.summaries++;
        this.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto" }, session_id: this.sessionId });
        this.status(null, { compact_result: "success" });
        return;
      case "summarization_failed":
        this.summaries++;
        this.status(null, { compact_result: "failed", compact_error: typeof kiro.error === "string" ? kiro.error : "Kiro's summary failed" });
        return;
    }
  }

  private context(percent: number): void {
    if (!Number.isFinite(percent)) return;
    this.emit({
      type: "system",
      subtype: "afk_context",
      percent: Math.max(0, Math.min(100, percent)),
      ...(this.contextWindow ? { context_window: this.contextWindow } : {}),
      session_id: this.sessionId,
    });
  }

  private chunk(kind: "text" | "thinking", text: string): void {
    if (this.open && this.open.kind !== kind) this.close();
    if (!this.open) {
      this.open = { kind, text: "", id: `msg_kiro_${randomUUID()}` };
      this.stream({ type: "content_block_start", index: 0, content_block: kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" } });
    }
    this.open.text += text;
    this.stream({ type: "content_block_delta", index: 0, delta: kind === "text" ? { type: "text_delta", text } : { type: "thinking_delta", thinking: text } });
  }

  /** The block streaming now ends, in one whole `assistant` message. */
  private close(): void {
    const open = this.open;
    if (!open) return;
    this.open = null;
    this.stream({ type: "content_block_stop", index: 0 });
    if (open.kind === "text") {
      if (this.turn && open.text.trim()) this.turn.last = open.text;
      this.assistant(open.id, [{ type: "text", text: open.text }]);
    } else {
      this.assistant(open.id, [{ type: "thinking", thinking: open.text, signature: "" }]);
    }
  }

  private toolFrame(update: Json): void {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : null;
    if (!id) return;
    const call = this.callOf(id);
    if (call.done) return;
    if (typeof update.title === "string" && (call.title === undefined || update.sessionUpdate === "tool_call")) call.title = update.title;
    if (typeof update.kind === "string") call.kind = update.kind;
    if (update.rawInput !== undefined && update.rawInput !== null) call.rawInput = update.rawInput;
    if (update.rawOutput !== undefined) call.rawOutput = update.rawOutput;
    if (update.content !== undefined) call.content = update.content;
    const status = typeof update.status === "string" ? update.status : undefined;
    if (status) call.status = status;
    if (status === "in_progress") this.send(call);
    if (status === "completed" || status === "failed") {
      this.send(call);
      this.finish(call, status, null);
    }
  }

  private callOf(id: string): CallState {
    let call = this.calls.get(id);
    if (!call) this.calls.set(id, (call = { toolCallId: id, sent: null, done: false }));
    return call;
  }

  /** The call's `tool_use`, sent once. */
  private send(call: CallState): MappedTool {
    if (call.sent) return call.sent;
    this.close();
    const mapped = mapKiroTool(call);
    call.sent = mapped;
    if (this.turn) this.turn.steps++;
    this.assistant(`msg_kiro_${randomUUID()}`, [{ type: "tool_use", id: call.toolCallId, name: mapped.name, input: mapped.input, ...(mapped.via ? { via: mapped.via } : {}) }]);
    return mapped;
  }

  private finish(call: CallState, status: "completed" | "failed", why: string | null): void {
    call.done = true;
    const failed = status === "failed" || call.refused !== undefined;
    const text = call.refused ?? why ?? resultText(call);
    this.emit({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: call.toolCallId, content: [{ type: "text", text }], is_error: failed }] },
      parent_tool_use_id: null,
      session_id: this.sessionId,
      ...(call.rawOutput !== undefined ? { tool_use_result: call.rawOutput } : {}),
    });
    // A call afk refused never ran, so nothing after a call is told of it.
    if (call.refused === undefined && call.sent) {
      this.o.toolEnded?.({ toolUseId: call.toolCallId, name: call.sent.name, input: call.sent.input, ok: !failed, text, output: call.rawOutput });
    }
  }

  private assistant(id: string, content: Json[]): void {
    this.emit({
      type: "assistant",
      message: { id, type: "message", role: "assistant", model: this.model, content, stop_reason: null, stop_sequence: null },
      parent_tool_use_id: null,
      session_id: this.sessionId,
    });
  }

  private stream(event: Json): void {
    this.emit({ type: "stream_event", event, parent_tool_use_id: null, session_id: this.sessionId });
  }

  private emit(message: Json): void {
    this.o.emit({ ...message, uuid: randomUUID() });
  }
}

/**
 * What a call's result says, as a `tool_result`'s text: its output's own
 * words where it gives them (a shell's `output` and exit code, or its
 * `message`), else its text content, else its output whole.
 */
export function resultText(call: { content?: unknown; rawOutput?: unknown }): string {
  const out = call.rawOutput;
  if (typeof out === "string" && out) return out;
  if (out && typeof out === "object" && !Array.isArray(out)) {
    const o = out as Json;
    if (typeof o.output === "string") return typeof o.exitCode === "number" && o.exitCode !== 0 ? `${o.output}\n(exit ${o.exitCode})` : o.output;
    if (typeof o.message === "string") return o.message;
  }
  const parts: string[] = [];
  for (const block of Array.isArray(call.content) ? (call.content as Json[]) : []) {
    const inner = block?.type === "content" ? (block.content as Json | undefined) : block;
    if (inner?.type === "text" && typeof inner.text === "string") parts.push(inner.text);
    else if (block?.type === "diff" && typeof block.path === "string") parts.push(`Changed ${block.path.replace(/^file:\/\//, "")}`);
  }
  if (parts.length) return parts.join("\n");
  return out === undefined || out === null ? "" : JSON.stringify(out);
}
