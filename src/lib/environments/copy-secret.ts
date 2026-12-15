import type { Product } from "../domain/products";
import type { ToolCall } from "../domain/declared-tools";
import type { EnvSecretArgs, EnvSecretResult } from "../cells/types";
import { commandHold, outsideCall } from "../call-via";
import { CALL_WAIT_MS } from "../declared-tools";
import { callerOf } from "../tool-callers";
import { finishToolCall, recordToolCall } from "../store/bound/tools";
import { notYours, type RunCommandCaller } from "./copy-holder";
import { declaredEnvironment } from "./declared";
import { putSecretInEnvironment } from "./deploy";
import { isCopy, type CopySecret, type EnvironmentName } from "./spec";

/**
 * Values a Do holds put into one Secret of its own copy (AFK-7610): a third
 * party's test-mode key from a credential file its job holds, or a signing
 * secret it made during its drive, for a copy that reads them at runtime.
 * The pod holds no credential for any namespace, so afk writes them,
 * through the cell agent, as the copy's deployer.
 *
 * What bounds it:
 * - the copy is the caller's, as `run_in_copy`'s is (`notYours`), and a
 *   copy alone: never integration, nor an old `do-<ref>`;
 * - the Secret and each key are ones main's `.afk/environment.yaml` names
 *   under `copy_secrets`, the declaration every copy deploys with, so a
 *   branch can't widen what a Do may write;
 * - the values reach this process only as bytes the runner carried beside
 *   the call, held in memory (`holdValues` in `uploads.ts`), and go on to
 *   the cell's task and nowhere else: the record names the Secret and its
 *   keys, never a value.
 *
 * Once written, the workloads the declaration names are restarted, and the
 * call ends once each is rolled out and ready, or says which isn't.
 */

/** The record's tool name: no declaration can take it, since a declared tool's name has no colon. */
export const PUT_IN_COPY_TOOL = "afk:put_in_copy";
/** The most one value may be: a key or a signing secret, never a file of data. */
export const VALUE_MAX_BYTES = 64 * 1024;
/** How long each restarted workload may take to roll out ready. */
export const ROLLOUT_LIMIT_MS = 5 * 60_000;

export interface PutInCopyInput {
  env: string;
  secret: string;
  values: { key: string; bytes: Buffer }[];
}

/** The write, swappable in a test. */
export type EnvSecretPut = (product: Product, env: EnvironmentName, put: Omit<EnvSecretArgs, "clientId" | "product" | "env" | "virtual">) => Promise<EnvSecretResult>;

/** What main's declaration lets a copy be given, swappable in a test. */
export type CopySecretsOf = (product: Product) => Promise<Record<string, CopySecret>>;

async function mainsCopySecrets(product: Product): Promise<Record<string, CopySecret>> {
  const d = await declaredEnvironment(product);
  return d?.spec?.kind === "cluster" ? d.spec.copySecrets : {};
}

/** Why the put is refused, or null where it may go: the environment, the declaration and the values. */
async function refusal(product: Product, input: PutInCopyInput, caller: RunCommandCaller, declared: Record<string, CopySecret>): Promise<string | null> {
  if (!isCopy(input.env)) return `${input.env} is not a copy: values go only into a copy you hold (pinned_copy) or your todo's own environment (own_environment)`;
  const theirs = await notYours(product, input.env, caller);
  if (theirs) return theirs;
  const secret = declared[input.secret];
  if (!secret) {
    const named = Object.keys(declared);
    return `main's .afk/environment.yaml names no copy_secrets.${input.secret}${named.length ? `: it names ${named.join(", ")}` : ", nor any Secret a copy may be given"}`;
  }
  const keys = input.values.map((v) => v.key);
  const undeclared = keys.filter((k) => !secret.keys.includes(k));
  if (undeclared.length) return `copy_secrets.${input.secret} names no key ${undeclared.join(", ")}: it takes ${secret.keys.join(", ")}`;
  const twice = keys.filter((k, i) => keys.indexOf(k) !== i);
  if (twice.length) return `${twice[0]} is given twice`;
  const empty = input.values.find((v) => v.bytes.length === 0);
  if (empty) return `the file for ${empty.key} is empty`;
  const big = input.values.find((v) => v.bytes.length > VALUE_MAX_BYTES);
  if (big) return `the file for ${big.key} is ${big.bytes.length} bytes, past the ${VALUE_MAX_BYTES} a value may be`;
  return null;
}

/** What the record keeps of how it came out: each workload restarted, and whether it rolled out ready. */
function outputOf(r: EnvSecretResult): string {
  return [`wrote ${r.written.join(", ")}`, ...r.restarted.map((w) => `${w.workload}: ${w.ready ? "rolled out, ready" : "not ready"}${w.output ? `\n${w.output}` : ""}`)].join("\n");
}

export interface PutInCopyOutcome {
  state: "refused" | "running" | "ok" | "failed";
  call: ToolCall;
}

/**
 * Put `input.values` into a Secret of the caller's own copy: refused and
 * recorded where the copy, the Secret or a key isn't the caller's to write,
 * else recorded running, written, and finished `ok` once each restarted
 * workload is ready (`failed`, naming those that aren't). Waits as
 * `runCommand` does, then answers `running`.
 */
export async function putInCopy(
  product: Product,
  input: PutInCopyInput,
  caller: RunCommandCaller,
  put: EnvSecretPut = putSecretInEnvironment,
  copySecretsOf: CopySecretsOf = mainsCopySecrets,
  waitMs: number = CALL_WAIT_MS,
): Promise<PutInCopyOutcome> {
  const { job } = await callerOf(caller.sessionId);
  const keys = input.values.map((v) => v.key);
  const declared = await copySecretsOf(product);
  const restart = declared[input.secret]?.restart ?? [];
  const base = {
    productId: product.id,
    tool: PUT_IN_COPY_TOOL,
    step: input.env,
    args: { secret: input.secret, keys: keys.join(",") },
    command: [`secret/${input.secret}`, ...keys],
    sessionId: caller.sessionId,
    job,
  };
  const refused = await refusal(product, input, caller, declared);
  if (refused) return { state: "refused", call: await recordToolCall({ ...base, state: "refused", reason: refused }) };
  const call = await recordToolCall({ ...base, state: "running" });
  const done = outsideCall(async () => {
    try {
      const r = await put(product, input.env as EnvironmentName, {
        secret: input.secret,
        values: input.values.map((v) => ({ key: v.key, data: v.bytes.toString("base64") })),
        restart,
        limitMs: ROLLOUT_LIMIT_MS,
      });
      const unready = r.restarted.filter((w) => !w.ready).map((w) => w.workload);
      return await finishToolCall(call.id, {
        state: unready.length ? "failed" : "ok",
        exitCode: null,
        output: outputOf(r),
        ...(unready.length ? { reason: `written, but ${unready.join(", ")} did not roll out ready in ${ROLLOUT_LIMIT_MS / 60_000} min` } : {}),
      });
    } catch (e) {
      return await finishToolCall(call.id, { state: "failed", exitCode: null, output: null, reason: `it could not be written: ${e instanceof Error ? e.message : String(e)}` });
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ended = await Promise.race([done, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), commandHold(waitMs))))]);
  clearTimeout(timer);
  if (!ended) return { state: "running", call };
  return { state: ended.state === "ok" ? "ok" : "failed", call: ended };
}
