import type { Product } from "../domain/products";
import type { ToolCall } from "../domain/declared-tools";
import type { EnvExecResult } from "../cells/types";
import { commandHold, outsideCall } from "../call-via";
import { CALL_WAIT_MS } from "../declared-tools";
import { callerOf } from "../tool-callers";
import { finishToolCall, recordToolCall } from "../store/bound/tools";
import { notYours, type RunCommandCaller } from "./copy-holder";
import { execInEnvironment } from "./deploy";
import type { EnvironmentName } from "./spec";

/**
 * A command in a workload of a session's own environment (AFK-4977): what
 * a Do on a cluster product ran with `kubectl exec` in its own namespace
 * before sessions moved into cells, where its pod holds no credential for
 * any namespace. afk runs it instead, through the cell agent, as the
 * environment's deployer: the hub picks the environment only from those the
 * session holds, and the agent computes the namespace from the product and
 * the environment, so nothing the session says reaches another's.
 *
 * Whose an environment is, `notYours` in `copy-holder.ts` says.
 *
 * Each call is a `tool_calls` row under `RUN_COMMAND_TOOL`, its step the
 * environment, refused ones included, so it reads as a declared tool's call
 * does (`call_tool` with its id, the SIEM's `declared_tool` stream). The
 * command's own exit code is the row's; one that never gave one (no such
 * workload, exec refused, the time limit, a cut stream) fails with
 * `exitCode` null and why.
 */

/** The record's tool name: no declaration can take it, since a declared tool's name has no colon. */
export const RUN_COMMAND_TOOL = "afk:run_in_copy";
/** How long a command may run, as a declared tool's call may. */
export const RUN_COMMAND_LIMIT_MS = 60 * 60_000;
/**
 * How much of the output the record keeps, and the call answers with: its
 * tail. The call's answer carries this output alone, so it may take more
 * than a row's `OUTPUT_TAIL`: 64 KiB is about 16,000 tokens at four
 * characters a token, inside the 25,000 Claude Code holds an MCP tool's
 * answer to (`MAX_MCP_OUTPUT_TOKENS`' default), with room for the rest of the
 * answer (AFK-8998). The lines bound it where they are short.
 */
const RECORD_LINES = 200;
const RECORD_CHARS = 64 * 1024;

export interface RunCommandInput {
  env: string;
  workload: string;
  container?: string | null;
  command: string[];
}

/** The exec, swappable in a test. */
export type EnvExec = (product: Product, env: EnvironmentName, run: { workload: string; container: string | null; command: string[]; limitMs: number }) => Promise<EnvExecResult>;

function tailOf(out: string): { text: string; cut: boolean } {
  const lines = out.split("\n");
  let text = lines.length > RECORD_LINES ? lines.slice(-RECORD_LINES).join("\n") : out;
  if (text.length > RECORD_CHARS) text = text.slice(-RECORD_CHARS);
  return { text, cut: text.length < out.length };
}

/** How the call came out: `running` past the wait, with the row to read again. */
export interface RunCommandOutcome {
  state: "refused" | "running" | "ok" | "failed";
  call: ToolCall;
}

/**
 * Run `input.command` in a workload of the caller's own environment: refused
 * and recorded where it isn't theirs, else recorded running, run, and the
 * row finished with the command's exit code and the output's tail. Waits up
 * to `waitMs`, no longer than a shell call may for a call through afk-tool
 * (`commandHold`, AFK-7504), then answers `running`; the row finishes when
 * the command does.
 */
export async function runCommand(
  product: Product,
  input: RunCommandInput,
  caller: RunCommandCaller,
  exec: EnvExec = execInEnvironment,
  waitMs: number = CALL_WAIT_MS,
): Promise<RunCommandOutcome> {
  const { job } = await callerOf(caller.sessionId);
  const container = input.container ?? null;
  const base = {
    productId: product.id,
    tool: RUN_COMMAND_TOOL,
    step: input.env,
    args: { workload: input.workload, ...(container ? { container } : {}) },
    command: input.command,
    sessionId: caller.sessionId,
    job,
  };
  const refused = await notYours(product, input.env, caller);
  if (refused) return { state: "refused", call: await recordToolCall({ ...base, state: "refused", reason: refused }) };
  const call = await recordToolCall({ ...base, state: "running" });
  // The command is its own work, never a calling afk-tool call's (AFK-7504): only the wait for it is.
  const done = outsideCall(async () => {
    try {
      const r = await exec(product, input.env as EnvironmentName, { workload: input.workload, container, command: input.command, limitMs: RUN_COMMAND_LIMIT_MS });
      const tail = tailOf(r.output);
      const cut = r.cut || tail.cut ? "its output was cut to its tail" : null;
      if (r.exitCode === null) {
        return await finishToolCall(call.id, { state: "failed", exitCode: null, output: tail.text || null, reason: [`it gave no exit code: ${r.error ?? "the cell said nothing"}`, cut].filter(Boolean).join("; ") });
      }
      return await finishToolCall(call.id, { state: r.exitCode === 0 ? "ok" : "failed", exitCode: r.exitCode, output: tail.text || null, ...(cut ? { reason: cut } : {}) });
    } catch (e) {
      return await finishToolCall(call.id, { state: "failed", exitCode: null, output: null, reason: `it could not run: ${e instanceof Error ? e.message : String(e)}` });
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ended = await Promise.race([done, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), commandHold(waitMs))))]);
  clearTimeout(timer);
  if (!ended) return { state: "running", call };
  return { state: ended.state === "ok" ? "ok" : "failed", call: ended };
}
