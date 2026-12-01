/**
 * afk's hooks on a session whose engine has no slot for them (AFK-6743, the
 * Kiro plan's decision 4): kiro-cli over ACP runs no hook of afk's, so the
 * runner's Kiro engine (`kiro-engine.ts`) runs the session's own hooks
 * itself, the table the runner already builds for Claude Code, each answered
 * by the server across the same crossing.
 *
 * - **Gates go in the permission answer.** Every call reaches the runner as
 *   a permission request, since autopilot is off (decision 27), and
 *   {@link AcpHooks.gate} runs the `PreToolUse` hooks that match the call's
 *   afk name first: the checkout guard, the deny list, the simulator's
 *   refusals and holds, and the Playwright hold. A deny rejects the call.
 * - **Context goes in at the next turn boundary.** ACP's reject carries no
 *   words and a call's result can't be added to, so a refusal's reason and
 *   every hook's `additionalContext` (the WebFetch refusal note, memory
 *   warnings, the simulator and Playwright notes) wait as notes, which
 *   {@link AcpHooks.takeNotes} hands to the next `session/prompt`.
 * - **After a call**, `PostToolUse` or `PostToolUseFailure`, so memory syncs
 *   after a completed edit or shell call as it does under Claude Code; and
 *   `UserPromptSubmit` before each prompt.
 *
 * A hook's `updatedInput` can't change a call a permission answer lets
 * through, so it is dropped and said in the runner's log: the one hook that
 * sets it on a pod's session, the Playwright `filename` strip, runs where the
 * runner hosts the session's browser instead (`browser-host.ts`, AFK-10252).
 *
 * A hook that throws or outlasts its timeout lets the call through, as
 * Claude Code treats a hook's failure, and is logged.
 *
 * Guardrail code: it decides whether a Kiro session's call runs. Only
 * erasable TypeScript, and no runtime import: the runner loads it under
 * node's type stripping.
 */

/** A hook as the runner's table holds it: the server's callback over the crossing, or the runner's own (memory). */
export type AcpHookFn = (input: Record<string, unknown>, toolUseId: string | undefined, opts: { signal: AbortSignal }) => Promise<unknown>;

/** One matcher of the table, as the SDK's `HookCallbackMatcher` is. */
export interface AcpHookMatcher {
  matcher?: string;
  /** Seconds. */
  timeout?: number;
  hooks: AcpHookFn[];
}

/** The session's hooks by event, as the SDK's `Options.hooks`. */
export type AcpHookTable = Partial<Record<string, AcpHookMatcher[]>>;

/** What a hook answers, the fields this reads. */
interface HookAnswer {
  continue?: boolean;
  stopReason?: string;
  decision?: string;
  reason?: string;
  hookSpecificOutput?: {
    permissionDecision?: string;
    permissionDecisionReason?: string;
    additionalContext?: string;
    updatedInput?: unknown;
  };
}

/** Claude Code's own default for a hook with no timeout of its own, in seconds. */
export const ACP_HOOK_TIMEOUT_S = 60;

/**
 * Whether a matcher names a tool, as Claude Code reads one: none, empty or
 * `*` matches every tool; names and `|` alone match exactly; anything else
 * is a regular expression.
 */
export function hookMatches(matcher: string | undefined, toolName: string): boolean {
  if (!matcher || matcher === "*") return true;
  if (/^[A-Za-z0-9_|]+$/.test(matcher)) return matcher.split("|").includes(toolName);
  try {
    return new RegExp(matcher).test(toolName);
  } catch {
    return false;
  }
}

/** The note a refused call leaves for the session's next turn. */
export function refusalNote(toolName: string, reason: string): string {
  return `afk refused your ${toolName} call, so it didn't run. Its reason:\n${reason}`;
}

/** The text a turn's notes go in as, ahead of its prompt. */
export function notesText(notes: readonly string[]): string {
  return [`afk's notes from your last turn, which Kiro had no way to tell you then:`, ...notes].join("\n\n");
}

export interface AcpHooksOptions {
  /** The session's hooks, the table the runner built. */
  hooks: AcpHookTable | undefined;
  /** The session's working directory, which the checkout guard and the deny list resolve against. */
  cwd: string;
  /** Kiro's sessionId, once known. */
  sessionId: () => string;
  /** Aborted when the session closes. */
  signal: AbortSignal;
  log?: (...args: unknown[]) => void;
}

export class AcpHooks {
  private readonly o: AcpHooksOptions;
  private readonly log: (...args: unknown[]) => void;
  private notes: string[] = [];

  constructor(o: AcpHooksOptions) {
    this.o = o;
    this.log = o.log ?? (() => {});
  }

  /**
   * The gate a permission request goes through, under the call's afk name:
   * each matching `PreToolUse` hook, run together as Claude Code runs them.
   * The reason it is refused, or null where it may run. A refusal's reason
   * is kept as a note for the next turn, beside any hook's context.
   */
  async gate(toolName: string, toolInput: Record<string, unknown>, toolUseId: string): Promise<string | null> {
    const answers = await this.run("PreToolUse", toolName, { tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId }, toolUseId);
    let refused: string | null = null;
    for (const a of answers) {
      const out = a.hookSpecificOutput;
      if (out?.updatedInput !== undefined) this.log(`a PreToolUse hook changed ${toolName}'s input, which a Kiro session's permission answer can't carry: the call runs as Kiro sent it`);
      const why =
        out?.permissionDecision === "deny"
          ? (out.permissionDecisionReason ?? "")
          : a.decision === "block"
            ? (a.reason ?? "")
            : a.continue === false
              ? (a.stopReason ?? "")
              : null;
      if (why !== null && refused === null) refused = why.trim() || "afk's hook refused it, and gave no reason";
    }
    if (refused !== null) this.notes.push(refusalNote(toolName, refused));
    return refused;
  }

  /** A call ended: `PostToolUse`, or `PostToolUseFailure` with its error. Its hooks' context waits for the next turn. */
  async ended(toolName: string, toolInput: Record<string, unknown>, toolUseId: string, outcome: { ok: true; response: unknown } | { ok: false; error: string }): Promise<void> {
    const base = { tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId };
    if (outcome.ok) await this.run("PostToolUse", toolName, { ...base, tool_response: outcome.response }, toolUseId);
    else await this.run("PostToolUseFailure", toolName, { ...base, error: outcome.error, is_interrupt: false }, toolUseId);
  }

  /** A prompt is about to go: `UserPromptSubmit`, whose context joins the notes it goes with. */
  async promptSubmit(prompt: string): Promise<void> {
    await this.run("UserPromptSubmit", null, { prompt }, undefined);
  }

  /** A note for the next turn from outside the hooks: a refusal the server's own answer gave. */
  note(text: string): void {
    if (text.trim()) this.notes.push(text.trim());
  }

  /** The notes waiting for the next turn, each once, or null where there are none. */
  takeNotes(): string | null {
    if (this.notes.length === 0) return null;
    const text = notesText(this.notes);
    this.notes = [];
    return text;
  }

  /** Each matching hook of one event, run together; what each answered, its context kept as a note. */
  private async run(event: string, toolName: string | null, fields: Record<string, unknown>, toolUseId: string | undefined): Promise<HookAnswer[]> {
    const matchers = (this.o.hooks?.[event] ?? []).filter((m) => toolName === null || hookMatches(m.matcher, toolName));
    if (matchers.length === 0) return [];
    const input = { hook_event_name: event, session_id: this.o.sessionId(), transcript_path: "", cwd: this.o.cwd, permission_mode: "default", ...fields };
    const runs = matchers.flatMap((m) => m.hooks.map((hook) => this.one(hook, input, toolUseId, m.timeout ?? ACP_HOOK_TIMEOUT_S, event)));
    const answers = (await Promise.all(runs)).filter((a): a is HookAnswer => a !== null);
    for (const a of answers) {
      const context = a.hookSpecificOutput?.additionalContext;
      if (typeof context === "string" && context.trim()) this.notes.push(context.trim());
    }
    return answers;
  }

  private async one(hook: AcpHookFn, input: Record<string, unknown>, toolUseId: string | undefined, timeoutS: number, event: string): Promise<HookAnswer | null> {
    const signal = AbortSignal.any([this.o.signal, AbortSignal.timeout(timeoutS * 1000)]);
    let onAbort: (() => void) | null = null;
    const aborted = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      if (signal.aborted) resolve(null);
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const answer = await Promise.race([hook(input, toolUseId, { signal }), aborted]);
      if (answer === null && signal.aborted) this.log(`a ${event} hook didn't answer within ${timeoutS} s: let through`);
      return answer && typeof answer === "object" ? (answer as HookAnswer) : null;
    } catch (e) {
      this.log(`a ${event} hook failed, let through:`, e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
}
