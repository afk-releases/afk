import { z } from "zod";
import { getProduct, getTodo } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { finishToolCall, recordToolCall } from "../store/bound/tools";
import { sessionPushScope } from "../push-scope";
import { callerOf } from "../tool-callers";
import { COPY_LOG_TOOL, MAX_LINES, MAX_MINUTES, readCopyLog, SCAN_LINES, type CopyLogAsk, type CopyLogDeps } from "../copy-log";
import { notYours, type RunCommandCaller } from "../environments/copy-holder";
import { environmentLogs } from "../environments/deploy";
import type { EnvironmentName } from "../environments/spec";
import type { Product } from "../domain/products";
import { currentRules } from "../redaction-rules";
import { redactText } from "../redaction";
import { hubPeople } from "./hub-log";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * `read_copy_log` (AFK-13434): the newest lines of a copy the session holds,
 * or of its todo's own environment, as `copy-log.ts` reads, redacts and
 * filters them. Each call is a `tool_calls` row under `COPY_LOG_TOOL`, its
 * step the environment, refused and failed ones included, as run_in_copy's
 * are; the row keeps what was asked and how many lines came back, never a
 * line.
 */

export const READ_COPY_LOG_DESCRIPTION = `Read the newest lines of your own environment's log: a copy you hold (pinned_copy) or the one own_environment keeps at your branch, by its name, once deployed; any other is refused. The agent in its cell reads each container of each of its pods, or of those whose name holds \`pod\` (afk-hub for a copy of afk's server, as the pod is named inside its virtual cluster), since \`minutes\` ago (60 unless named, at most ${MAX_MINUTES}), the newest ${SCAN_LINES.toLocaleString("en-GB")} lines of each. Each line comes back led by its timestamp, then \`<pod>/<container>\`, in time order across them. \`grep\` is a text every line must contain, case-blind, matched on the line as it is returned, and \`lines\` how many of the newest matching lines come back (100 unless named, at most ${MAX_LINES}, and at most 256 KB). \`unread\` names each container whose window held more than its ${SCAN_LINES.toLocaleString("en-GB")}, so narrow \`minutes\` to reach older lines. Secrets are taken out as afk's redaction rules now read them, and People is masked as [person]; a line either fails on is withheld and counted in \`dropped\`. A cell whose agent predates this tool gives each container's last 4,000 characters, without timestamps, and the answer's \`older\` says so. Every call is recorded, refusals included.`;

export interface CopyLogToolDeps {
  holds(product: Product, env: string, caller: RunCommandCaller): Promise<string | null>;
  logs: typeof environmentLogs;
  rules: CopyLogDeps["rules"];
  people: CopyLogDeps["people"];
}

const LIVE: CopyLogToolDeps = { holds: notYours, logs: environmentLogs, rules: () => currentRules(), people: hubPeople };

export function copyLogTools(opts: { productId: string; sessionId: string }, deps: CopyLogToolDeps = LIVE): HarnessTool[] {
  return [
    defTool(
      "read_copy_log",
      READ_COPY_LOG_DESCRIPTION,
      {
        environment: z.string().min(1).max(64).describe("Your environment's name: do-copy-<sha7>-<hex>"),
        pod: z.string().regex(/^[a-z0-9][-a-z0-9.]{0,252}$/, "part of a pod's name").optional().describe("Only pods whose name holds this, e.g. afk-hub"),
        minutes: z.number().int().min(1).max(MAX_MINUTES).optional().describe("How far back from now, in minutes (60)"),
        lines: z.number().int().min(1).max(MAX_LINES).optional().describe("How many of the newest matching lines (100)"),
        grep: z.string().min(1).max(200).optional().describe("A text each line must contain, case-blind, e.g. starter wave"),
      },
      async (ask) => {
        const product = await getProduct(opts.productId);
        if (!product) throw new Error("this session's product is gone");
        const session = await getSession(opts.sessionId);
        if (!session) throw new Error("this session is not known to afk");
        const scope = await sessionPushScope(session, getTodo);
        const ref = scope && scope.productId === opts.productId && session.altitude === "todo" ? scope.ref : null;
        const answer = await copyLog(product, ask, { sessionId: opts.sessionId, ref }, deps);
        return JSON.stringify(answer, null, 2);
      },
    ),
  ];
}

/** One read, recorded: refused where the environment isn't the caller's, failed where the cell couldn't be asked or answered nothing it could read. */
export async function copyLog(product: Product, ask: CopyLogAsk, caller: RunCommandCaller, deps: CopyLogToolDeps = LIVE) {
  const { job } = await callerOf(caller.sessionId);
  const base = {
    productId: product.id,
    tool: COPY_LOG_TOOL,
    step: ask.environment,
    args: { ...(ask.pod ? { pod: ask.pod } : {}), ...(ask.minutes ? { minutes: ask.minutes } : {}), ...(ask.lines ? { lines: ask.lines } : {}), ...(ask.grep ? { grep: ask.grep } : {}) },
    command: ["read_copy_log"],
    sessionId: caller.sessionId,
    job,
  };
  const refused = await deps.holds(product, ask.environment, caller);
  if (refused) {
    const call = await recordToolCall({ ...base, state: "refused", reason: refused });
    throw new Error(`read_copy_log: ${refused} (call ${call.id})`);
  }
  const call = await recordToolCall({ ...base, state: "running" });
  try {
    const answer = await readCopyLog(ask, {
      ask: (a) => deps.logs(product, ask.environment as EnvironmentName, a),
      rules: deps.rules,
      people: deps.people,
    });
    await finishToolCall(call.id, { state: "ok", exitCode: null, output: `${answer.lines.length} lines returned, ${answer.cut} more matched, ${answer.dropped} withheld` });
    return { call: call.id, ...answer };
  } catch (e) {
    const why = await redacted((e as Error).message, deps);
    await finishToolCall(call.id, { state: "failed", exitCode: null, output: null, reason: `it could not be read: ${why}` });
    throw new Error(`read_copy_log: ${why} (call ${call.id})`);
  }
}

/** A failure's words as they may be kept and answered: redacted, or withheld where the rules can't be read or the redactor errors. */
async function redacted(text: string, deps: CopyLogToolDeps): Promise<string> {
  try {
    return redactText(text, await deps.rules()).text;
  } catch {
    return "what it said is withheld, since afk's redaction rules couldn't be applied to it";
  }
}
