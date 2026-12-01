import { z } from "zod";
import { getProduct, getTodo } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { getToolCall } from "../store/bound/tools";
import { sessionPushScope } from "../push-scope";
import { runCommand, RUN_COMMAND_TOOL } from "../environments/command";
import { putInCopy, PUT_IN_COPY_TOOL } from "../environments/copy-secret";
import { SECRET_KEY, SECRET_NAME } from "../environments/spec";
import { onHub } from "../hub";
import { readFile } from "node:fs/promises";
import { takeHeld } from "../uploads";
import type { ToolCall } from "../domain/declared-tools";
import { defTool, type HarnessTool } from "../harness-tool";

const WORKLOAD = /^(deployment|statefulset|daemonset|pod)\/[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const CONTAINER = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** A call as `run_in_copy` answers with it: the command's exit code apart from how the call came out. */
function report(c: ToolCall) {
  return {
    call: c.id,
    environment: c.step,
    workload: c.args.workload,
    ...(c.args.container ? { container: c.args.container } : {}),
    command: c.command,
    state: c.state,
    ...(c.exitCode !== null ? { exit_code: c.exitCode } : {}),
    ...(c.reason ? { reason: c.reason } : {}),
    ...(c.output ? { output: c.output } : {}),
    started_at: c.startedAt,
    ...(c.endedAt ? { ended_at: c.endedAt } : {}),
  };
}

/** A call as `put_in_copy` answers with it: the Secret and keys, and how the restarts went, never a value. */
function putReport(c: ToolCall) {
  return {
    call: c.id,
    environment: c.step,
    secret: c.args.secret,
    keys: String(c.args.keys ?? "").split(",").filter(Boolean),
    state: c.state,
    ...(c.reason ? { reason: c.reason } : {}),
    ...(c.output ? { output: c.output } : {}),
    started_at: c.startedAt,
    ...(c.endedAt ? { ended_at: c.endedAt } : {}),
  };
}

/**
 * A value's bytes, by the path the session named: on a hub, only what its
 * runner carried with this call and the hub holds in memory for it
 * (AFK-7610); on a Mac, the session's own file.
 */
async function valueBytes(sessionId: string, file: string): Promise<Buffer> {
  const held = takeHeld(sessionId, file);
  if (held) return held;
  if (onHub()) throw new Error(`${file} came with no value: name a file on your own machine, and your runner sends it with the call`);
  return readFile(/*turbopackIgnore: true*/ file);
}

/**
 * `run_in_copy` (AFK-4977): a command in a workload of the session's own
 * environment, run by afk through its cell, recorded (`environments/command.ts`).
 * `put_in_copy` (AFK-7610): values the session holds into a Secret of its
 * own copy, written by afk through its cell (`environments/copy-secret.ts`).
 */
export function envCommandTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [
    defTool(
      "run_in_copy",
      "Run one command in a workload of your own environment, as `kubectl exec` would, and read its exit code and output: to make what your drive needs with the product's own setup script, or read what your act wrote with psql in its Postgres pod. Your own environment is a copy you hold (pinned_copy) or the one own_environment keeps at your branch, by its name, once deployed; any other is refused. afk runs it through the cell, as that environment's deployer, so your pod needs no kubeconfig. The command is an argv with no shell: pass `[\"sh\", \"-c\", \"…\"]` for one. No stdin. The answer's exit_code is the command's own; where it never gave one (no such workload or container, exec refused, the hour's limit, a cut stream) the call is `failed` with no exit_code, and its reason says why. The answer holds the output's last 200 lines, and its reason says where it was cut. A command still running after ten minutes comes back `running` with its id: call again with just `call` to read it. Every call is recorded, refusals included.",
      {
        environment: z.string().min(1).max(64).optional().describe("Your environment's name: do-copy-<sha7>-<hex>"),
        workload: z.string().regex(WORKLOAD, "deployment/<name>, statefulset/<name>, daemonset/<name> or pod/<name>").optional().describe("The workload: deployment/api, or pod/<name> for a pod no Deployment or StatefulSet owns, such as CloudNativePG's instance pod. In an environment that runs in a virtual cluster, its name inside that cluster"),
        container: z.string().regex(CONTAINER).optional().describe("The container, where the pod has more than one"),
        command: z.array(z.string().max(8000)).min(1).max(200).optional().describe("The argv: [\"psql\", \"-U\", \"app\", \"-c\", \"select 1\"]"),
        call: z.string().min(1).max(64).optional().describe("Instead: a call's id, to read it again"),
      },
      async ({ environment, workload, container, command, call }) => {
        const product = await getProduct(opts.productId);
        if (!product) throw new Error("this session's product is gone");
        if (call !== undefined) {
          const c = await getToolCall(call);
          if (!c || c.productId !== product.id || c.tool !== RUN_COMMAND_TOOL) throw new Error(`${product.name} has no run_in_copy call ${call}`);
          return JSON.stringify(report(c));
        }
        if (!environment || !workload || !command) throw new Error("name the environment, the workload and the command (or a call, to read one again)");
        const session = await getSession(opts.sessionId);
        if (!session) throw new Error("this session is not known to afk");
        const scope = await sessionPushScope(session, getTodo);
        const ref = scope && scope.productId === opts.productId && session.altitude === "todo" ? scope.ref : null;
        const outcome = await runCommand(product, { env: environment, workload, container: container ?? null, command }, { sessionId: opts.sessionId, ref });
        return JSON.stringify({
          ...report(outcome.call),
          ...(outcome.state === "running" ? { next: "It is still running. Call run_in_copy with just this call's id to read it again." } : {}),
        });
      },
    ),
    defTool(
      "put_in_copy",
      "Put values you hold into one Secret of your own copy, for a copy that reads them at runtime: a third party's test-mode key from a credential file your job holds, or a signing secret you made during your drive (write it to a mode-600 file, never to your output). Only a Secret, and keys of it, that main's .afk/environment.yaml names under copy_secrets; and only in a copy you hold (pinned_copy) or your todo's own environment (own_environment), once deployed. Each value is a file on your own machine, named by its absolute path: afk reads it beside the call and never shows it, in the call, its record or its answer. afk writes the keys you give through the cell, as the copy's deployer, making the Secret where none stands and leaving its other keys as they are, then restarts the workloads copy_secrets names for it and waits for them to be ready. A redeploy whose chart renders that Secret puts it back as the chart has it: call again. Past ten minutes the answer is `running` with its id: call again with just `call` to read it. Every call is recorded by Secret and key, refusals included.",
      {
        environment: z.string().min(1).max(64).optional().describe("Your copy's name: do-copy-<sha7>-<hex>"),
        secret: z.string().regex(SECRET_NAME).optional().describe("The Secret, as copy_secrets names it"),
        values: z
          .array(
            z.object({
              key: z.string().regex(SECRET_KEY).describe("The key in the Secret, as copy_secrets lists it"),
              file: z.string().min(1).max(1024).describe("The absolute path of a file on your own machine holding the value, such as the one a credential's variable names"),
            }),
          )
          .min(1)
          .max(20)
          .optional()
          .describe("Each key and the file holding its value"),
        call: z.string().min(1).max(64).optional().describe("Instead: a call's id, to read it again"),
      },
      async ({ environment, secret, values, call }) => {
        const product = await getProduct(opts.productId);
        if (!product) throw new Error("this session's product is gone");
        if (call !== undefined) {
          const c = await getToolCall(call);
          if (!c || c.productId !== product.id || c.tool !== PUT_IN_COPY_TOOL) throw new Error(`${product.name} has no put_in_copy call ${call}`);
          return JSON.stringify(putReport(c));
        }
        if (!environment || !secret || !values) throw new Error("name the environment, the Secret and the values (or a call, to read one again)");
        const session = await getSession(opts.sessionId);
        if (!session) throw new Error("this session is not known to afk");
        const scope = await sessionPushScope(session, getTodo);
        const ref = scope && scope.productId === opts.productId && session.altitude === "todo" ? scope.ref : null;
        const read = await Promise.all(values.map(async (v) => ({ key: v.key, bytes: await valueBytes(opts.sessionId, v.file) })));
        const outcome = await putInCopy(product, { env: environment, secret, values: read }, { sessionId: opts.sessionId, ref });
        return JSON.stringify({
          ...putReport(outcome.call),
          ...(outcome.state === "running" ? { next: "Its workloads are still rolling out. Call put_in_copy with just this call's id to read it again." } : {}),
        });
      },
    ),
  ];
}
