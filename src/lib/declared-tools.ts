import { z } from "zod";
import { getDeliveryTarget } from "./store/bound/deliveries";
import { commandHold, outsideCall } from "./call-via";
import { finishToolCall, getDeclaredTool, interruptToolCalls, recordToolCall } from "./store/bound/tools";
import type { InFlightKind } from "./takeover-types";
import { platformOpsWorld, readOpsPolicy } from "./ops-wakes";
import type { OpsPolicyReading } from "./ops-wakes-types";
import { AFK_TOOLS, type AfkToolName, type AfkToolSpec, type DeclaredTool, type DeclaredToolArg, type DeclaredToolSpec, type ExecToolSpec, type ToolCall } from "./domain/declared-tools";
import { type Product } from "./domain/products";
import { type DeliveryTarget } from "./domain/releases";
import { afkArgs, afkPlaceAt, afkProblem, afkTool, describeAfk, parseConfig, type AfkPlace, type AfkResult } from "./afk-tools";
import { kubeAs } from "./delivery/exec";
import { withHeld } from "./stored-card";
import { askWait, asksOf, callerRefusal, opsManagerOnly, stepJobsProblem, type ToolCaller } from "./tool-callers";
import type { ApproveToolCard, ToolArgs } from "./session-channels";
export type { ToolArgs } from "./session-channels";
export type { ToolCallApproval, ToolDeclarationProposal } from "./session-channels";
export type { ToolCard } from "./session-channels";
export type { ApproveToolCard } from "./session-channels";

/**
 * Declared tools (AFK-991, T8 of AFK-988's plan): a product's own tools,
 * one command each that afk runs for it inside the workload already
 * deployed at a step, as the credential the declaration names. Sessions
 * hold no admin credential for a delivered environment, so a change there
 * that isn't a delivery is one of these.
 *
 * - **Declared in afk's store**, on the user's card (`set_tool`), so no
 *   landing widens one.
 * - **The code already deployed at the step**: the tool execs into the
 *   step's workload, so a session can't land new code and run it there.
 * - **Who may call** is each step's `jobs`, which the user accepted, judged
 *   in `tool-callers.ts`, a guardrail file (AFK-9861). On a
 *   step only the ops manager may deliver to (prd, by the accepted Ops
 *   policy's `deliver:` line), only the ops manager may call a tool:
 *   sessions read prd, and it changes by a delivery or an operation of the
 *   ops manager's. Production actions retired into this (ADR 0049 as
 *   amended): such an operation is a tool on prd.
 * - **An "ask" argument**: a call that supplies it (a boolean, as true)
 *   waits on the user's yes, each time.
 * - **Every attempt is recorded** (`tool_calls`), refusals included: the
 *   evidence a delivery's judge reads, and what an audit reads.
 * - **afk's own tools** (AFK-1001) are declared the same way, by name with a
 *   config (`{ afk: "terraform-plan", config, steps }`): afk's code, run on
 *   afk's server as the step's credential, through the same card, jobs and
 *   record (`afk-tools/`).
 */

/** How long a call holds the session's tool call before it comes back `running`. */
export const CALL_WAIT_MS = 10 * 60_000;
/** How long the exec may run at all. */
const CALL_LIMIT_MS = 60 * 60_000;
/**
 * How many lines of a call's output its record keeps: its first and last
 * half of these, with a line between saying how many it cut (AFK-8984),
 * since a tool's head says what it set out to do and its tail how it ended.
 * The record is a row a delivery's judge and an audit read whole.
 */
export const RECORD_LINES = 200;

const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const ARG_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const WORKLOAD = /^(deployment|statefulset|daemonset|pod)\/[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const PLACEHOLDER = /\{([a-z][a-z0-9_]{0,39})\}/g;

const argSchema = z.object({
  type: z.enum(["string", "integer", "boolean", "enum"]),
  description: z.string().min(1).max(500),
  required: z.boolean().default(false).describe("A call must supply it. Never with ask: an ask argument is what a call opts into"),
  ask: z.boolean().default(false).describe("A call that supplies it (a boolean, as true) waits on the user's yes, each time: close-venue's commit, not its dry run"),
  pattern: z.string().max(200).nullable().default(null).describe("A string's whole value must match this regular expression"),
  values: z.array(z.string().min(1).max(100)).min(1).max(50).nullable().default(null).describe("An enum's values"),
  flag: z.string().regex(/^-{1,2}[A-Za-z0-9][A-Za-z0-9_-]*$/).max(64).nullable().default(null).describe("A boolean: what its lone {name} token becomes when true; --<name> unless named"),
});

const stepSchema = z.object({
  step: z.string().min(1).max(63).describe("A delivery target of this product, of kind kubernetes (helm too, for a tool that says so)"),
  context: z.string().min(1).max(200).nullable().default(null).describe("The kubectl context; null takes the step's own where afk rolls it out"),
  namespace: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/).max(63).nullable().default(null).describe("The namespace; null takes the step's own where afk rolls it out"),
  credential: z
    .string()
    .min(1)
    .max(500)
    .nullable()
    .describe("A delivery secret holding a kubeconfig scoped to what the tool does (pods/exec on its workload): openbao:delivery/<scope>/clients/<client>/<name>, or on the hub's own cluster a deliverer whose token afk mints, minted:<namespace>/<service account> (AFK-2443). null runs on afk's own access, allowed only where the step's own target already does"),
  jobs: z
    .array(z.string().min(1).max(40))
    .min(1)
    .max(20)
    .describe("The session jobs that may call it on this step: do, ops_manager, tech_lead… On a step only the ops manager may deliver to (prd), ops_manager alone, with afk beside it where afk itself calls it for a soak: line's restarts (AFK-5515)"),
});

/** Whether a declaration is one of afk's own tools rather than a command exec'd into a workload. */
export const isAfkTool = (spec: DeclaredToolSpec): spec is AfkToolSpec => typeof spec.afk === "string";

const afkToolSchema = z.object({
  afk: z.enum(AFK_TOOLS).describe("Which of afk's own tools: afk runs its code on afk's server, as the step's credential"),
  description: z.string().min(1).max(1000).describe("What it is for here, in a line or two, as the card and a briefing say it"),
  config: z.record(z.string(), z.unknown()).default({}).describe("The tool's config, as set_tool's description gives it for each tool"),
  steps: z.array(stepSchema).min(1).max(20).describe("The steps it may target, the credential it runs as on each, and who may call it there"),
});

const execToolSchema = z.object({
  description: z.string().min(1).max(1000).describe("What it does, in a line or two, as the card and a briefing say it"),
  workload: z.string().regex(WORKLOAD, "deployment/<name>, statefulset/<name>, daemonset/<name> or pod/<name>").describe("The deployed workload it execs into: deployment/api"),
  container: z.string().min(1).max(63).nullable().default(null).describe("The container, where the workload has more than one"),
  command: z.array(z.string().min(1).max(1000)).min(1).max(100).describe("The argv, run with no shell: {name} puts an argument in, and a token naming one the call leaves out is left out"),
  args: z.record(z.string().regex(ARG_NAME), argSchema).default({}),
  steps: z.array(stepSchema).min(1).max(20).describe("The steps it may target, where in each it runs, and who may call it there"),
});

/** A declaration: a command exec'd into a step's workload (AFK-991), or one of afk's own tools (AFK-1001). */
export const declaredToolSchema = z.union([afkToolSchema, execToolSchema]);

/** The arguments a declaration takes: its own, or what afk's tool takes. */
export function argsOf(spec: DeclaredToolSpec): Record<string, DeclaredToolArg> {
  return isAfkTool(spec) ? afkArgs(spec) : spec.args;
}

/** The step's target, read for where a tool runs there. */
export type StepTarget = Pick<DeliveryTarget, "name" | "spec"> | null;

/** Where a tool runs at a step: its context and namespace, and the credential. */
export interface ToolPlace {
  context: string;
  namespace: string;
  credential: string | null;
}

/** Where the tool runs at `step`, or why it can't run there. */
export function placeAt(spec: ExecToolSpec, step: string, target: StepTarget): ToolPlace | string {
  const s = spec.steps.find((x) => x.step === step);
  if (!s) return `it is not declared on the step ${step} (it targets: ${spec.steps.map((x) => x.step).join(", ")})`;
  if (!target) return `the step ${step} is no delivery target of this product`;
  if (target.spec.kind !== "kubernetes") return `the step ${step} is a ${target.spec.kind} target, and a tool execs only into a kubernetes step's workload`;
  const own = target.spec.sync.by === "afk" ? target.spec.sync : null;
  const context = s.context ?? own?.context ?? null;
  const namespace = s.namespace ?? own?.namespace ?? null;
  if (!context || !namespace) return `the step ${step} is synced by ArgoCD, so the declaration names its context and namespace there`;
  if (s.credential === null && !(own && own.credential === null)) {
    return `the step ${step}'s own target names a credential of its own, so a tool there names a scoped one too; only a step afk reaches on its own access (a fixture's, afk's own hub) runs a tool unscoped`;
  }
  return { context, namespace, credential: s.credential };
}

/** Where a declaration runs at a step, as the card and Settings say it, or why it can't run there. */
export function whereAt(spec: DeclaredToolSpec, step: string, target: StepTarget): { where: string | null; context: string | null; credential: string | null } | string {
  if (isAfkTool(spec)) {
    const s = spec.steps.find((x) => x.step === step);
    if (!s) return `it is not declared on the step ${step} (it targets: ${spec.steps.map((x) => x.step).join(", ")})`;
    const place = afkPlaceAt(spec, s, target);
    if (typeof place === "string") return place;
    return { where: place.context && place.namespace ? `${place.context}/${place.namespace}` : null, context: place.context, credential: place.credential };
  }
  const place = placeAt(spec, step, target);
  return typeof place === "string" ? place : { where: `${place.context}/${place.namespace}`, context: place.context, credential: place.credential };
}

/** Why a declaration can't stand on this product, or null where it can. `others` are the product's other tools, for the rules between them. */
export function toolProblem(
  product: Pick<Product, "name">,
  name: string,
  spec: DeclaredToolSpec,
  targets: Map<string, StepTarget>,
  policy: OpsPolicyReading,
  others: Pick<DeclaredTool, "name" | "spec">[] = [],
): string | null {
  if (!NAME.test(name)) return "a tool's name is lower-case letters, digits, '.', '_' or '-'";
  if (isAfkTool(spec)) {
    const problem = afkProblem(spec, targets);
    if (problem) return problem;
    // Plan and apply kept apart (AFK-1001): on one step they never share a credential.
    const pair = spec.afk === "terraform-plan" ? "terraform-apply" : spec.afk === "terraform-apply" ? "terraform-plan" : null;
    for (const o of pair ? others : []) {
      if (o.name === name || !isAfkTool(o.spec) || o.spec.afk !== pair) continue;
      for (const s of spec.steps) {
        const clash = o.spec.steps.find((x) => x.step === s.step && x.credential !== null && x.credential === s.credential);
        if (clash) return `${o.name} (${pair}) on ${s.step} already runs as ${s.credential}: plan and apply name different credentials, so a plan's role can't apply`;
      }
    }
    return stepJobsProblem(product, spec, policy, targets);
  }

  for (const [arg, a] of Object.entries(spec.args)) {
    if (a.type === "enum" && !a.values?.length) return `${arg} is an enum, so it names its values`;
    if (a.type !== "enum" && a.values) return `${arg} names values, which only an enum takes`;
    if (a.pattern !== null) {
      if (a.type !== "string") return `${arg} has a pattern, which only a string takes`;
      try {
        new RegExp(a.pattern);
      } catch {
        return `${arg}'s pattern is not a regular expression`;
      }
    }
    if (a.flag !== null && a.type !== "boolean") return `${arg} names a flag, which only a boolean takes`;
    if (a.ask && a.required) return `${arg} is both required and ask, so every call would ask: an ask argument is what a call opts into`;
  }
  const named = new Set<string>();
  for (const token of spec.command) for (const m of token.matchAll(PLACEHOLDER)) named.add(m[1]);
  for (const n of named) if (!spec.args[n]) return `the command names {${n}}, which is no argument of the tool`;
  for (const arg of Object.keys(spec.args)) if (!named.has(arg)) return `${arg} is an argument the command never puts in`;
  for (const s of spec.steps) {
    const place = placeAt(spec, s.step, targets.get(s.step) ?? null);
    if (typeof place === "string") return place.replace(/^it is/, `${name} is`);
  }
  return stepJobsProblem(product, spec, policy, targets);
}

/** The declaration as the card and Settings say it, one line per thing it decides. */
export function describeTool(name: string, spec: DeclaredToolSpec, targets: Map<string, StepTarget>): string[] {
  const args = Object.entries(argsOf(spec)).map(([n, a]) => {
    const kind = a.type === "enum" ? `one of ${a.values!.join(" | ")}` : a.type;
    const marks = [a.required ? "required" : null, a.pattern ? `matching ${a.pattern}` : null, a.ask ? "ASK: a call that supplies it waits on your yes" : null].filter(Boolean);
    return `  ${n} (${kind}${marks.length ? `; ${marks.join("; ")}` : ""}): ${a.description}`;
  });
  return [
    `${name}: ${spec.description}`,
    ...(isAfkTool(spec)
      ? describeAfk(spec)
      : [`runs \`${spec.command.join(" ")}\` in ${spec.workload}${spec.container ? `, container ${spec.container}` : ""}: the code already deployed at the step, with no shell`]),
    ...spec.steps.map((s) => {
      const place = whereAt(spec, s.step, targets.get(s.step) ?? null);
      if (typeof place === "string") return `on ${s.step}: can't run (${place})`;
      return `on ${s.step}: ${place.where ? `${place.where}, ` : ""}as ${place.credential ?? `afk's own access${place.context ? ` to ${place.context}` : ""}, not scoped`}; callable by ${s.jobs.join(", ")}`;
    }),
    ...(args.length ? ["arguments:", ...args] : ["no arguments"]),
  ];
}

/** The argv a call runs, its arguments put in, or why the arguments don't fit the declaration. */
export function buildCommand(spec: DeclaredToolSpec, args: ToolArgs): { argv: string[]; asks: string[] } | string {
  const declared = argsOf(spec);
  for (const key of Object.keys(args)) if (!declared[key]) return `${key} is no argument of the tool (it takes: ${Object.keys(declared).join(", ") || "none"})`;
  for (const [n, a] of Object.entries(declared)) {
    const v = args[n];
    if (v === undefined) {
      if (a.required) return `${n} is required`;
      continue;
    }
    if (a.type === "boolean") {
      if (typeof v !== "boolean") return `${n} is a boolean`;
      continue;
    }
    if (a.type === "integer") {
      if (typeof v !== "number" || !Number.isInteger(v)) return `${n} is an integer`;
    } else if (typeof v !== "string") return `${n} is a string`;
    if (a.type === "enum" && !a.values!.includes(v as string)) return `${n} is one of ${a.values!.join(", ")}`;
    if (a.type === "string" && a.pattern !== null && !new RegExp(`^(?:${a.pattern})$`).test(v as string)) return `${n} must match ${a.pattern}`;
  }
  const asks = asksOf(declared, args);
  // afk's own tool: the record's argv is its name and the arguments it was given.
  if (isAfkTool(spec)) return { argv: [`afk:${spec.afk}`, ...Object.entries(args).map(([k, v]) => `${k}=${v}`)], asks };
  const argv: string[] = [];
  for (const token of spec.command) {
    const names = [...token.matchAll(PLACEHOLDER)].map((m) => m[1]);
    if (names.length === 0) {
      argv.push(token);
      continue;
    }
    // A token naming an argument the call leaves out (or a boolean left false) is left out whole.
    if (names.some((n) => args[n] === undefined || (spec.args[n].type === "boolean" && args[n] === false))) continue;
    const lone = token.match(/^\{([a-z][a-z0-9_]{0,39})\}$/);
    if (lone && spec.args[lone[1]].type === "boolean") {
      argv.push(spec.args[lone[1]].flag ?? `--${lone[1].replace(/_/g, "-")}`);
      continue;
    }
    argv.push(token.replace(PLACEHOLDER, (_, n: string) => String(args[n])));
  }
  return { argv, asks };
}

/** How a call came out, as `call_tool` hands it back. */
export type CallOutcome =
  | { state: "stored"; call: ToolCall; note: string }
  | { state: "refused" | "declined" | "running" | "ok" | "failed"; call: ToolCall; reply?: Record<string, unknown> };

/** The product's Ops policy as the gate reads it, swappable in a test. */
let readOps = (productId: string) => readOpsPolicy(productId, platformOpsWorld);
export function setOpsPolicyReader(fn: typeof readOps): void {
  readOps = fn;
}

/** The exec, swappable in a test. */
export type ToolExec = (place: ToolPlace, spec: ExecToolSpec, argv: string[]) => Promise<{ code: number | null; out: string }>;

/** One of afk's own tools, run: swappable in a test. */
export type AfkRunner = (r: { tool: AfkToolName; product: Product; config: unknown; place: AfkPlace; target: DeliveryTarget | null; args: ToolArgs; opsOnly: boolean; callId?: string }) => Promise<AfkResult>;

let runAfkImpl: AfkRunner | null = null;
/** For the suite: run afk's tools with a stand-in. */
export function setAfkRunnerForTests(fn: AfkRunner | null): void {
  runAfkImpl = fn;
}

const runAfk: AfkRunner = (r) => (runAfkImpl ? runAfkImpl(r) : afkTool(r.tool).run(r));

export const kubectlExec: ToolExec = (place, spec, argv) =>
  kubeAs({ context: place.context, credential: place.credential }, async (k) => {
    const r = await k(["exec", "-n", place.namespace, spec.workload, ...(spec.container ? ["-c", spec.container] : []), "--", ...argv], undefined, CALL_LIMIT_MS);
    return { code: r.code, out: r.out };
  });

/** A call's output as its record keeps it: whole up to `RECORD_LINES`, else its head and tail and how many lines between them it cut. */
export function keptOutput(out: string): string {
  const lines = out.split("\n");
  if (lines.length <= RECORD_LINES) return out;
  const half = RECORD_LINES / 2;
  return [...lines.slice(0, half), `… ${(lines.length - RECORD_LINES).toLocaleString("en-GB")} lines cut here; the first and last ${half} are kept …`, ...lines.slice(-half)].join("\n");
}

/**
 * Call a declared tool as `caller`: judged, recorded, and run in the step's
 * deployed workload. Every attempt leaves a row. Throws nothing a caller
 * did: a refusal comes back as `refused` with why, and is on record.
 */
export async function callTool(
  product: Product,
  input: { tool: string; step: string; args: ToolArgs },
  caller: ToolCaller,
  approve: ApproveToolCard | undefined,
  exec: ToolExec = kubectlExec,
  waitMs: number = CALL_WAIT_MS,
): Promise<CallOutcome> {
  const base = { productId: product.id, tool: input.tool, step: input.step, args: input.args, sessionId: caller.sessionId, job: caller.job };
  const refuse = async (reason: string, command: string[] = []): Promise<CallOutcome> => ({
    state: "refused",
    call: await recordToolCall({ ...base, command, state: "refused", reason }),
  });
  const declared = await getDeclaredTool(product.id, input.tool);
  if (!declared) return refuse(`${product.name} declares no tool ${input.tool}`);
  const spec = declared.spec;
  const at = spec.steps.find((s) => s.step === input.step);
  if (!at) return refuse(`${input.tool} is not declared on the step ${input.step} (it targets: ${spec.steps.map((s) => s.step).join(", ")})`);
  // Who may call, checked first, so nothing else is said to a caller it doesn't allow.
  const notCaller = callerRefusal(input.tool, input.step, at.jobs, await readOps(product.id), caller);
  if (notCaller) return refuse(notCaller);
  const built = buildCommand(spec, input.args);
  if (typeof built === "string") return refuse(`${input.tool}'s arguments don't fit its declaration: ${built}`);
  const target = await getDeliveryTarget(product.id, input.step);
  let job: (callId: string) => Promise<{ code: number | null; out: string; reply?: Record<string, unknown> }>;
  let lines: string[];
  if (isAfkTool(spec)) {
    const parsed = parseConfig(spec);
    if (typeof parsed === "string") return refuse(`${input.tool} can't run: ${parsed}`, built.argv);
    const place = afkPlaceAt(spec, at, target);
    if (typeof place === "string") return refuse(`${input.tool} can't run there: ${place}`, built.argv);
    const why = afkTool(spec.afk).check?.(parsed.config, place);
    if (why) return refuse(`${input.tool} can't run there: ${why}`, built.argv);
    const opsOnly = opsManagerOnly(input.step, await readOps(product.id));
    lines = [
      `${input.tool} on ${input.step}: afk's ${spec.afk}${place.context && place.namespace ? `, in ${place.context}/${place.namespace}` : ""}`,
      ...describeAfk(spec).slice(1),
      `with: ${built.argv.slice(1).join(" ") || "no arguments"}`,
      `as ${place.credential ?? "afk's own access, not scoped"}`,
    ];
    job = (callId) => runAfk({ tool: spec.afk, product, config: parsed.config, place, target, args: input.args, opsOnly, callId });
  } else {
    const place = placeAt(spec, input.step, target);
    if (typeof place === "string") return refuse(`${input.tool} can't run there: ${place}`, built.argv);
    lines = [
      `${input.tool} on ${input.step}: ${place.context}/${place.namespace}, ${spec.workload}${spec.container ? `, container ${spec.container}` : ""}`,
      `runs: ${built.argv.join(" ")}`,
      `as ${place.credential ?? `afk's own access to ${place.context}, not scoped`}`,
    ];
    job = () => exec(place, spec, built.argv);
  }
  const asked = await askWait({ product: product.name, tool: input.tool, step: input.step, args: input.args, asks: built.asks, lines }, approve);
  if ("refused" in asked) return refuse(asked.refused, built.argv);
  if ("stored" in asked) return { state: "stored", note: asked.stored, call: await recordToolCall({ ...base, command: built.argv, state: "stored", reason: asked.reason }) };
  if ("declined" in asked) return { state: "declined", call: await recordToolCall({ ...base, command: built.argv, state: "declined", reason: asked.declined }) };
  const verdict = asked.run;
  // A stored card's Accept is spent as the call is recorded started (AFK-2452), and put back where it never gets there.
  const call = await withHeld(verdict, (spend) => spend(() => recordToolCall({ ...base, command: built.argv, state: "running" })));
  let reply: Record<string, unknown> | undefined;
  // The run is its own work, never the call's (AFK-7504): only the wait for it is.
  const done = outsideCall(async () => {
    try {
      const r = await job(call.id);
      // What only the caller gets (a minted token) is held here, never written to the record.
      reply = r.reply;
      return await finishToolCall(call.id, { state: r.code === 0 ? "ok" : "failed", exitCode: r.code, output: keptOutput(r.out) });
    } catch (e) {
      return await finishToolCall(call.id, { state: "failed", exitCode: null, output: null, reason: `it could not run: ${e instanceof Error ? e.message : String(e)}` });
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  // No longer than a shell call may, for a call through afk-tool (AFK-7504): its `call` id reads it after.
  const ended = await Promise.race([done, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), commandHold(waitMs))))]);
  clearTimeout(timer);
  if (!ended) return { state: "running", call };
  return { state: ended.state === "ok" ? "ok" : "failed", call: ended, ...(reply ? { reply } : {}) };
}

/** Declared tools' calls in flight (AFK-991, AFK-2013): one a previous lifetime was running never finished, and its record says so rather than reading as running. */
export const toolCallsInFlight: InFlightKind = {
  name: "declared tools' calls",
  on: "both",
  takeOver: async () => ({ resumed: 0, lost: await interruptToolCalls() }),
};
