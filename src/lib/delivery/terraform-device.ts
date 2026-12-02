import type { ChangeItem } from "../domain/declared-tools";
import type { TerraformJobTargetSpec } from "../domain/releases";
import { BY_PLATFORM, type AskStep, type Todo } from "../domain/todos";
import type { ClickOpRun, StoredClickOp } from "../domain/click-ops";
import { runPlan, type RunPlan } from "../click-op-plan";
import { bareRepoPath } from "../git-remote";
import { NeverRan, type DeliveryContext, type Evaluation } from "./types";
import { must, tool } from "./exec";
import { resourceItem } from "./terraform";
import type { RootSpec } from "./terraform-executor";

/**
 * A terraform-job target whose root signs in by device code (AFK-10226,
 * part 7a of the click ops plan): its root's `job/spec.json` names
 * `{ kind: "device-code", provider, account }`, so no Job of the executor's
 * runs it and afk's server holds no credential for it.
 *
 * - **Evaluate** plans nothing: the change set is the target's pinned list
 *   (AFK-7276), which a device-code target must name, read at the version.
 *   The run applies that list or nothing, so it is what the confirming call
 *   is judged on.
 * - **Execute** files a click op, an ask carrying the target, the commit and
 *   the delivery, and waits on it: a person in Production approvers
 *   approves it and signs in by device code, and its run, in the client's
 *   cell, plans, holds the plan to the pin, applies on a match and plans
 *   again (`click-op-terraform.ts`). The click op closing done is the
 *   apply; closing any other way ends the delivery with nothing applied.
 *   A resumed delivery finds its click op again rather than filing another.
 * - **Verify** reads the run's own fresh plan after its apply: nothing left
 *   to change.
 *
 * A root whose run would end the cluster it runs on stays the person's own
 * apply (decision 31): refused where the target names a `cluster`, or the
 * root's spec names `place` or `burst`, pools of the cluster its job runs on.
 *
 * Evaluate and execute build the click op one way, and the click op's own
 * run plan (`runPlan`) alone judges whether a run can sign in and what it
 * reaches (AFK-12271): an AWS root's Identity Center sign-in and service
 * hosts, named in its spec, are refused at evaluate where a run would refuse
 * them, never a day later at Approve.
 */

type Spec = TerraformJobTargetSpec;
type DeviceCode = Extract<RootSpec["credential"], { kind: "device-code" }>;

/** A device-code target: its spec, and its root's spec at the delivered commit. */
export interface DeviceTarget {
  spec: Spec;
  root: RootSpec & { credential: DeviceCode };
}

/** Why a root may not sign in by device code, or null where it may: a root that changes a cluster afk delivers to, the one its run runs on among them (criterion 4). */
export function deviceCodeRefusal(spec: Pick<Spec, "cluster" | "directory">, root: Pick<RootSpec, "place" | "burst">): string | null {
  const why = spec.cluster
    ? `it changes cluster ${spec.cluster}`
    : root.place.length
      ? `its spec names pools of the cluster its job runs on (${root.place.map((p) => p.pool).join(", ")})`
      : root.burst.length
        ? `its spec names burst pools (${root.burst.join(", ")})`
        : null;
  return why ? `${spec.directory} can't sign in by device code: ${why}, and a run that could end the cluster it runs on stays the person's own apply` : null;
}

/**
 * The pinned list's lines as change-set items: each `<actions> <address>`,
 * an import leading with `import`, as expected-changes.sh reads them.
 */
export function pinnedItems(lines: readonly string[], where: string): ChangeItem[] {
  return lines.flatMap((line) => {
    const [acts, ...rest] = line.trim().split(/\s+/);
    const address = rest.join(" ");
    if (!acts || !address) throw new Error(`"${line}" in the pinned list isn't an \`<actions> <address>\` line`);
    const actions = acts.split(",");
    const importing = actions[0] === "import";
    const left = importing ? actions.slice(1) : actions;
    const item = resourceItem({ address, actions: left.length ? left : ["no-op"], ...(importing ? { importing: { id: "" } } : {}) }, where);
    return item ? [item] : [];
  });
}

/** What a delivery's click op needs beyond the store, which the suite scripts. */
export interface DeviceWorld {
  clickOpsOn: () => Promise<boolean>;
  /** The run plan a click op would start, or why none would: `runPlan` on this AFK. */
  plan: (clickOp: StoredClickOp) => RunPlan | { refused: string };
  clickOpOf: (productId: string, deliveryId: string) => Promise<string | null>;
  file: (o: { productId: string; title: string; body: string; steps: AskStep[]; clickOp: StoredClickOp; working: { wall: "named_person"; platform: string; why: string; tried: string } }) => Promise<Todo>;
  getTodo: (id: string) => Promise<Todo | null>;
  runs: (todoId: string) => Promise<ClickOpRun[]>;
  close: (todoId: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** How long a delivery waits for its click op to be approved and run: a day, then it ends with nothing applied and the click op closes. */
export const CLICK_OP_WAIT_MS = 24 * 3600_000;

/** How often a delivery reads its click op while it waits: every ten seconds, settable so a test needn't wait them out. */
const readEveryMs = () => Number(process.env.AFK_TF_CLICK_OP_READ_MS) || 10_000;

async function realWorld(): Promise<DeviceWorld> {
  const { clickOpsOn } = await import("../click-ops-switch");
  const { clickOpOfDelivery, listClickOpRuns } = await import("../store/bound/click-op-runs");
  const { getTodo } = await import("../store/bound/products");
  const { fileHold, setTodoState } = await import("../store/bound/todo-writes");
  return {
    clickOpsOn,
    plan: (clickOp) => runPlan(clickOp),
    clickOpOf: clickOpOfDelivery,
    file: async (o) =>
      (
        await fileHold({
          productId: o.productId,
          hold: "ask",
          title: o.title,
          body: o.body,
          action: null,
          check: null,
          working: o.working,
          steps: o.steps,
          clickOp: o.clickOp,
          filedBy: { creator: "agent", part: "delivery" },
          forTodos: [],
        })
      ).hold,
    getTodo,
    runs: (todoId) => listClickOpRuns(todoId, 1),
    close: async (todoId) => {
      await setTodoState(BY_PLATFORM, todoId, "closed", "wont_do", "check", null);
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
  };
}

const short = (ctx: DeliveryContext) => ctx.version.slice(0, 7);

/** Refuse a target no click op may deliver, before its pin is read: a run that could end its own cluster, no pin, or Click ops off. */
async function refuseUndeliverable(ctx: DeliveryContext, { spec, root }: DeviceTarget, w: DeviceWorld): Promise<void> {
  const refused = deviceCodeRefusal(spec, root);
  if (refused) throw new Error(refused);
  if (!spec.expectedChanges) throw new Error(`${ctx.target.name} signs in by device code, so it names the changes a run may apply in \`expectedChanges\`: nothing is planned or applied until it does`);
  if (!(await w.clickOpsOn())) throw new Error(`${ctx.target.name} signs in by device code, which a click op does, and Click ops are off on this AFK: an Admin at All clients turns them on in Settings`);
}

/** The lines a pinned list names, as expected-changes.sh reads it and the change set shows it (click-op-terraform.ts's run holds its plan to the same lines): blank lines and `#` comments skipped, trailing blanks dropped. */
export function pinnedLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.replace(/\r$/, "").replace(/\s+$/, ""))
    .filter((l) => l.trim() !== "" && !/^\s*#/.test(l));
}

/** Evaluate a device-code target at the version: its pinned list as the change set, with nothing planned. */
export async function evaluateDeviceCode(ctx: DeliveryContext, { spec, root }: DeviceTarget, o: { world?: DeviceWorld; recheck?: boolean } = {}): Promise<Evaluation> {
  const w = o.world ?? (await realWorld());
  await refuseUndeliverable(ctx, { spec, root }, w);
  const pinned = `${spec.directory}/${spec.expectedChanges}`;
  const text = await must(tool("git"), ["show", `${ctx.version}:${pinned}`], `reading ${pinned} at ${short(ctx)}`, { cwd: bareRepoPath(ctx.product.slug, spec.repo) });
  const lines = pinnedLines(text);
  const judged = judgedClickOp({ ...ctx, deliveryId: ctx.deliveryId ?? "" }, { spec, root }, lines.length, w);
  if ("refused" in judged) throw new Error(judged.refused);
  const said = `${lines.length} line${lines.length === 1 ? "" : "s"} pinned in ${pinned}`;
  // The confirming call reads the pin again, to judge it unmoved: said once as the change set, then as the recheck.
  ctx.log(o.recheck ? `read ${pinned} again at ${short(ctx)}: ${said}` : `${spec.directory} signs in by device code, so afk plans nothing here: the change set is the ${said}, which a click op's run applies or applies nothing`);
  return { items: pinnedItems(lines, `${spec.directory} (by device code)`), pins: { expected: pinned, expectedLines: String(lines.length), signIn: root.credential.provider } };
}

type ClickOpContext = Pick<DeliveryContext, "target" | "version"> & { deliveryId: string };

/**
 * The click op a delivery files, as its run plan judges it: hosts the run's
 * own, its provider's then the root's, and the provider named as afk keeps
 * it; or why no run of it could start, naming the target and the root.
 */
function judgedClickOp(ctx: ClickOpContext, target: DeviceTarget, lines: number, w: Pick<DeviceWorld, "plan">): { clickOp: StoredClickOp; plan: RunPlan } | { refused: string } {
  const drafted = deliveryClickOp(ctx, target, lines);
  const plan = w.plan(drafted);
  if ("refused" in plan) return { refused: `${ctx.target.name} can't run ${target.spec.directory} by click op: ${plan.refused}` };
  const name = plan.provider.name;
  return { clickOp: { ...drafted, platform: name, hosts: plan.hosts, signIn: { ...drafted.signIn, provider: name } }, plan };
}

/** The click op a delivery files, before its run plan judges it: its effect and facts worded by afk from the target, as the pane leads with them. */
function deliveryClickOp(ctx: ClickOpContext, { spec, root }: DeviceTarget, lines: number): StoredClickOp & { signIn: { kind: "device_code" } } {
  const c = root.credential;
  return {
    effect: `${ctx.target.name} runs ${spec.directory} at ${ctx.version.slice(0, 7)}: the ${lines} change${lines === 1 ? "" : "s"} pinned in ${spec.expectedChanges} applied, and nothing else.`,
    reach: `What ${spec.directory} in ${spec.repo} manages`,
    undo: `Deliver ${ctx.target.name} again at a commit with the change taken out`,
    platform: c.provider,
    account: c.account,
    hosts: [...(c.hosts ?? [])],
    signIn: { kind: "device_code", provider: c.provider, ...(c.aws ? { aws: c.aws } : {}) },
    keeps: [],
    uses: [],
    run: { repo: spec.repo, commit: ctx.version, path: spec.directory },
    terraform: { target: ctx.target.name, directory: spec.directory, expected: spec.expectedChanges!, delivery: ctx.deliveryId },
    approvers: "production",
    settings: null,
    approved: null,
  };
}

/** The steps Do it myself opens: the same run, in the person's own terminal. */
function myselfSteps(ctx: Pick<DeliveryContext, "version">, spec: Spec, c: DeviceCode, provider: string): AskStep[] {
  // An AWS root's own sign-in, so the person's run reaches the account and role a click op's would.
  const at = c.aws ? ` through IAM Identity Center at ${c.aws.startUrl} (region ${c.aws.region}), to account ${c.aws.accountId} as role ${c.aws.role}` : "";
  return [
    { text: `Sign in to ${provider} as ${c.account} in your own terminal${at}, and check out ${spec.repo} at \`${ctx.version}\`.` },
    { text: `In \`${spec.directory}\`, run \`terraform init\` and \`terraform plan -out=plan\`.` },
    { text: `Check the plan makes exactly the changes \`${spec.expectedChanges}\` lists, and stop if it makes any other.` },
    { text: "Run `terraform apply plan`." },
  ];
}

/**
 * Execute: file the click op, or find the one a lifetime before filed, and
 * wait until it closes. Done is the apply; any other close, or a day with
 * no run going, ends the delivery with nothing applied.
 */
export async function executeDeviceCode(ctx: DeliveryContext, target: DeviceTarget, judged: Evaluation, world?: DeviceWorld): Promise<void> {
  const w = world ?? (await realWorld());
  const deliveryId = ctx.deliveryId;
  if (!deliveryId) throw new Error(`${ctx.target.name} signs in by device code, which only a delivery's click op does`);
  if (judged.items.length === 0) {
    ctx.log(`${target.spec.expectedChanges} pins no change, so there is nothing for a run to apply`);
    return;
  }
  const found = await w.clickOpOf(ctx.product.id, deliveryId);
  if (found) ctx.log(`the click op this delivery filed before afk restarted is still its run: waiting on it, never filing another`);
  const id = found ?? (await fileClickOp({ ...ctx, deliveryId }, target, judged.items.length, w));
  await waitOnClickOp(ctx, target.spec, id, w);
}

/** File the delivery's click op, and say so. */
async function fileClickOp(ctx: DeliveryContext & { deliveryId: string }, target: DeviceTarget, lines: number, w: DeviceWorld): Promise<string> {
  const { spec, root } = target;
  if (!(await w.clickOpsOn())) throw new NeverRan(`Click ops are off on this AFK, so no click op can run ${spec.directory}: nothing was applied`);
  const judged = judgedClickOp(ctx, target, lines, w);
  if ("refused" in judged) throw new NeverRan(`${judged.refused}: nothing was applied`);
  const provider = judged.plan.provider;
  const filed = await w.file({
    productId: ctx.product.id,
    title: `Apply ${spec.directory} at ${short(ctx)} for ${ctx.target.name}`,
    body: `Delivery ${ctx.deliveryId} of ${ctx.target.name} waits on it: ${spec.directory} signs in by device code, so afk holds no credential to plan or apply it.`,
    steps: myselfSteps(ctx, spec, root.credential, provider.name),
    clickOp: judged.clickOp,
    working: {
      wall: "named_person",
      platform: provider.name,
      why: `Only ${root.credential.account}'s own sign-in reaches what ${spec.directory} manages`,
      tried: `${spec.directory}'s job spec names a device-code sign-in, so afk holds no key of its own for it`,
    },
  });
  ctx.log(`filed click op ${filed.ref}: a Production approver approves it and signs in as ${root.credential.account}, and its run applies the plan only where it matches ${spec.expectedChanges}`);
  return filed.id;
}

/** Read the click op until it closes: done returns, any other close throws, and a day with no run going closes it. */
async function waitOnClickOp(ctx: DeliveryContext, spec: Spec, id: string, w: DeviceWorld): Promise<void> {
  const until = w.now() + CLICK_OP_WAIT_MS;
  for (;;) {
    const todo = await w.getTodo(id);
    if (!todo) throw new Error(`the click op for delivery ${ctx.deliveryId} is gone`);
    const [run] = await w.runs(id);
    if (todo.state === "closed") return closedWith(ctx, spec, todo, run);
    if (!runGoing(run) && w.now() >= until) {
      await w.close(id);
      throw new NeverRan(`${todo.ref} waited a day with no run applying ${spec.directory}, so afk closed it: nothing was applied`);
    }
    await w.sleep(readEveryMs());
  }
}

const runGoing = (run: ClickOpRun | undefined) => !!run && ["starting", "signing_in", "doing"].includes(run.state);

/** A closed click op: done is the apply, said with who signed in; anything else applied nothing. */
function closedWith(ctx: DeliveryContext, spec: Spec, todo: Todo, run: ClickOpRun | undefined): void {
  if (todo.outcome !== "done") throw new NeverRan(`${todo.ref} closed without its run applying ${spec.directory}: nothing was applied`);
  const as = run?.accountFound ? `, signed in as ${run.accountFound}` : "";
  ctx.log(`${todo.ref} applied ${spec.directory}${as}: ${run?.result ?? "its run ended with exit 0"}`);
}

/** Verify: the run's own fresh plan after its apply changed nothing. */
export async function verifyDeviceCode(ctx: DeliveryContext, spec: Spec, judged: Evaluation, world?: DeviceWorld): Promise<void> {
  if (judged.items.length === 0 || !ctx.deliveryId) return;
  const w = world ?? (await realWorld());
  const id = await w.clickOpOf(ctx.product.id, ctx.deliveryId);
  const [run] = id ? await w.runs(id) : [];
  const verified = run?.plan?.verified;
  if (!verified) throw new Error(`${spec.directory}'s run planned nothing after its apply, so afk can't say it left nothing to change`);
  if (!verified.clean) throw new Error(`a fresh plan of ${spec.directory} after the apply still changes something: drift after the apply`);
  ctx.log("the run's fresh plan after its apply changes nothing");
}
