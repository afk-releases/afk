import type { Delivery } from "../domain/declared-tools";
import type { DeliveryChain } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import type { DeliveryRule, OpsSchedule } from "../ops-schedule-types";
import type { personsReasons } from "./gate";
import type { ReleaseHoldReading } from "../release-hold";
import { holdUntilWords } from "../release-hold-words";
import { renderedChart } from "./rendered-chart";
import { valueAt } from "./values";

/**
 * What keeps afk from evaluating or confirming a step that its gates would
 * let go (AFK-9442, part 7 of AFK-9415's plan): the reads the ops manager
 * made before a confirming call that no chain gate can make, since they hang
 * on the role's own judgement, on the chain's shape or on another step.
 *
 * - **The role's target hold** (`hold_releases` with `targets`): afk acts on
 *   none of its targets while it stands. Read by the Promote wake too
 *   (`promotions`), so the role is held as afk is.
 * - **A cell fence waits for its hub** (`fenceWaitsForHub`): at a commit
 *   that moves the release its hub runs, a fence renders the afk-cell chart
 *   of the hub it follows, so evaluated before that hub's step has delivered
 *   the commit it renders a chart that step never runs, and staging records
 *   a render production won't (Ops lessons: cell fences, AFK-9032's case).
 *   Read by the Promote wake too. The fence script's own refusal while the
 *   agent runs another chart covers the agent's upgrade after.
 * - **A production fence waits for staging's render** (`fenceWaitsForStaging`,
 *   AFK-11285): a fence renders the afk-cell chart its live hub names, never
 *   the one its version last ran with, so a staging candidate rendered just
 *   before a release that moves the chart would reach production under a
 *   chart staging's fence never ran. A production fence goes at a version
 *   only where the staging fence before it rendered that version under the
 *   chart the production hub names, and not while a delivery to that hub
 *   runs. Read by the Promote wake too. Staging's side is
 *   `fenceRenderStale`: its candidate rendered under a chart its own hub no
 *   longer names, which frees staging (`stagingHold`) and has afk evaluate
 *   it again at main (`staleStagingFences`).
 * - **The soak's step keeps its gate** (`unsoakedStep`): where the policy
 *   gives the step before a `soak:` line of its own, afk promotes the step
 *   only while the step names `soak`, so a chain changed by `set_chain`
 *   can't leave afk promoting an unsoaked hub. The Ops policy lets a `hub`
 *   promotion go with no approval only while its step names `soak`, and puts
 *   every other to the user, so this one is afk's alone.
 * - **A person's reasons hold afk's own confirming call** (`heldReasons`,
 *   AFK-12544): what the turn's own reasons (`personsReasons`) put to a
 *   person keeps afk from confirming its evaluation, and accepted-items.ts
 *   reads it to tell whether a stored Delivery's Accept is needed.
 */

/** What the holds read, handed in by a test, the store's otherwise. */
export interface AfkHoldWorld {
  /** The role's hold on one target, standing or lifted, or null (AFK-9048: one a target). */
  targetHold: (productId: string, target: string) => Promise<ReleaseHoldReading | null>;
  chains: (productId: string) => Promise<DeliveryChain[]>;
  targets: (productId: string) => Promise<DeliveryTarget[]>;
  /** The target the product's release train delivers its hub through, or null where this hub releases no hub of the product's. */
  releaseTarget: (product: Product) => string | null;
  /** The version a target last delivered, or null. */
  runs: (productId: string, target: string) => Promise<string | null>;
  /** A file's text in a repo at a commit, or null where it isn't there. */
  fileAt: (product: Product, repo: string, sha: string, file: string) => Promise<string | null>;
  /** Whether `a` is `b` or an ancestor of it, in the repo. */
  ancestor: (product: Product, repo: string, a: string, b: string) => Promise<boolean>;
  /** The newest delivered delivery to a target at a version, or null. */
  deliveredAt: (productId: string, target: string, version: string) => Promise<Rendered | null>;
  /** When the newest delivered delivery to a target finished, or null. */
  deliveredWhen: (productId: string, target: string) => Promise<string | null>;
  /** The newest delivered delivery to a target, finished before `before`, that executed something (not `nothingExecuted`, by its change set or its output), or null. */
  executedBefore: (productId: string, target: string, before: string) => Promise<Pick<Delivery, "output"> | null>;
  /** Whether a delivery to a target is running: a hub's flips the chart its Deployment names before the store records the commit. */
  delivering: (productId: string, target: string) => Promise<boolean>;
}

/** A fence's delivery as the chart reads take it: its version, its output, where it has finished, when, and where it was read with it, its change set. */
type Rendered = Pick<Delivery, "version" | "output"> & { finishedAt?: string | null; changes?: Delivery["changes"] };

/** The script a cell's fence is delivered by (`CELL_SCRIPT` in `candidates.ts`, which imports this module). */
const FENCE_SCRIPT = "deploy/cell/install.sh";

const short = (sha: string) => sha.slice(0, 7);

/** The role's target hold on `target` while it stands, in words, or null. */
export function targetHoldOn(reading: ReleaseHoldReading | null, target: string): string | null {
  if (!reading || reading.lifted || !reading.hold.targets?.includes(target)) return null;
  return `the ops manager holds ${target} until ${holdUntilWords(reading.hold.until)}: ${reading.hold.why}`;
}

/** Why afk promotes `target` no further while its step names no soak beside the step before's own `soak:` line, or null. */
export function unsoakedStep(chains: readonly DeliveryChain[], schedule: OpsSchedule | null, target: string): string | null {
  for (const chain of chains) {
    const i = chain.spec.steps.findIndex((s) => s.target === target);
    if (i <= 0) continue;
    const before = chain.spec.steps[i - 1].target;
    if (!schedule?.soaks?.some((x) => x.target === before)) return null;
    if (chain.spec.steps[i].gates.some((g) => g.gate === "soak")) return null;
    return `the Ops policy gives ${before} a soak: line of its own and ${chain.name}'s ${target} step names no soak gate, so afk promotes ${target} only once the step names it again`;
  }
  return null;
}

const isFence = (target: DeliveryTarget): boolean => target.spec.kind === "helm" && target.spec.script.trim().split(/\s+/)[0] === FENCE_SCRIPT;

type Lists = { chains: DeliveryChain[]; targets: DeliveryTarget[] };

/** The helm step on `rung` in the chain that holds `hubName`, or undefined. */
function stepOnRung(lists: Lists, hubName: string, rung: string | null | undefined): DeliveryTarget | undefined {
  const chain = lists.chains.find((c) => c.spec.steps.some((s) => s.target === hubName));
  const steps = chain?.spec.steps.map((s) => lists.targets.find((t) => t.name === s.target)) ?? [];
  return steps.find((t) => t?.spec.place?.rung === rung && t?.spec.kind === "helm");
}

/** The hub step a cell fence follows, on the fence's own rung (staging's hub for staging's fence, the hub for production's), with the files it takes its release from; null where it follows none. */
async function hubOf(product: Product, fence: DeliveryTarget, world: AfkHoldWorld, lists?: Lists): Promise<{ hub: DeliveryTarget; from: Record<string, string> } | null> {
  const spec = fence.spec;
  const hubName = world.releaseTarget(product);
  if (spec.kind !== "helm" || !hubName) return null;
  const [chains, targets] = lists ? [lists.chains, lists.targets] : await Promise.all([world.chains(product.id), world.targets(product.id)]);
  const hub = stepOnRung({ chains, targets }, hubName, spec.place?.rung);
  if (hub?.spec.kind !== "helm" || hub.spec.repo !== spec.repo) return null;
  return hub.spec.images?.from ? { hub, from: hub.spec.images.from } : null;
}

/**
 * The afk-cell chart a hub's values name at a commit (`cells.chart.version`,
 * which the hub's Deployment carries as `AFK_CELL_CHART_VERSION` and a
 * fence's script reads back), in the values file its directory's `hub.env`
 * names, as the release train writes it; null where the commit names none.
 */
async function chartNamed(product: Product, at: { hub: DeliveryTarget; from: Record<string, string> }, sha: string, world: AfkHoldWorld): Promise<string | null> {
  const file = Object.values(at.from)[0]?.split("#")[0];
  if (!file) return null;
  const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/") + 1) : "";
  const repo = (at.hub.spec as { repo: string }).repo;
  const env = await world.fileAt(product, repo, sha, `${dir}hub.env`);
  const values = (env && /^AFK_HUB_VALUES=("?)([^"\n]+)\1/m.exec(env)?.[2]?.trim()) || "values.yaml";
  const text = await world.fileAt(product, repo, sha, `${dir}${values}`);
  return text === null ? null : valueAt(text, "cells.chart.version");
}

/** The afk-cell chart a hub names at the commit it runs, or null. */
async function hubChart(product: Product, at: { hub: DeliveryTarget; from: Record<string, string> }, world: AfkHoldWorld): Promise<string | null> {
  const runs = await world.runs(product.id, at.hub.name);
  return runs ? chartNamed(product, at, runs, world) : null;
}

/**
 * Whether a delivery executed nothing, so rendered no chart of its own: its
 * change set empty, whether deliver.ts recorded it with nothing executed
 * (AFK-3125) or it went and its deliverer installed nothing, printing that
 * first and then verify's and the check's lines (AFK-14209). Its output's
 * words are read too, for a row read without its change set, the recorded
 * line at its end and the installed line anywhere, since the output keeps
 * only its tail.
 */
export const nothingExecuted = (d: { output?: string | null; changes?: readonly unknown[] }): boolean =>
  d.changes?.length === 0 || /: nothing changes, so nothing was executed$/.test((d.output ?? "").trim()) || /^nothing changes, so nothing is installed$/m.test(d.output ?? "");

/**
 * The afk-cell chart a staging fence's delivery leaves its fence on
 * (AFK-11285): the one its output says it rendered (`renderedChart`). A
 * delivery that executed nothing (`nothingExecuted`) rendered none of its
 * own: one finished after its staging hub's newest delivery read the fence
 * under the chart that hub names now and found nothing to change, so it
 * stands on that chart; one before it stands on the render of the newest
 * delivery before it that executed. `on.at` is the staging fence's hub,
 * where it has one.
 */
async function standingChart(product: Product, delivery: Omit<Rendered, "version">, on: { fence: DeliveryTarget; at: { hub: DeliveryTarget; from: Record<string, string> } | null }, world: AfkHoldWorld): Promise<string | null> {
  const { fence, at } = on;
  if (!nothingExecuted(delivery) || !delivery.finishedAt) return chartOf(delivery.output);
  if (at && (await endedBefore(product, at.hub, delivery.finishedAt, world))) return hubChart(product, at, world);
  return chartOf((await world.executedBefore(product.id, fence.name, delivery.finishedAt))?.output);
}

const chartOf = (output: string | null | undefined) => renderedChart(output ?? "");

/** Whether the newest delivery to `hub` finished before `at`. */
async function endedBefore(product: Product, hub: DeliveryTarget, at: string, world: AfkHoldWorld): Promise<boolean> {
  const ended = await world.deliveredWhen(product.id, hub.name);
  return ended !== null && ended < at;
}

/** The afk-cell chart a hub names at the commit it runs, beside the one a fence rendered, where the two differ; null where they match or the hub names none. */
async function renderGap(product: Product, at: { hub: DeliveryTarget; from: Record<string, string> }, rendered: string | null, world: AfkHoldWorld): Promise<{ named: string; rendered: string | null } | null> {
  const named = await hubChart(product, at, world);
  return !named || rendered === named ? null : { named, rendered };
}

const chartWords = (chart: string | null) => (chart ? `afk-cell ${chart}` : "a chart its output doesn't name");

/**
 * Why a staging fence's candidate no longer renders the chart its own hub
 * names (AFK-11285), or null: the chart its delivery's output says it
 * rendered (`renderedChart`) differs from the one that hub's values name at
 * the commit it runs. Null while a delivery to that hub runs, since the
 * fence refuses until the cell's agent has taken the new chart.
 */
export async function fenceRenderStale(product: Product, fence: DeliveryTarget, candidate: Rendered, world: AfkHoldWorld): Promise<string | null> {
  if (!isFence(fence) || fence.spec.place?.rung !== "staging") return null;
  const at = await hubOf(product, fence, world);
  if (!at || (await world.delivering(product.id, at.hub.name))) return null;
  const gap = await renderGap(product, at, await standingChart(product, candidate, { fence, at }, world), world);
  return gap && `${fence.name}'s candidate ${short(candidate.version)} rendered ${chartWords(gap.rendered)}, and ${at.hub.name} names afk-cell ${gap.named} now`;
}

/** The afk-cell chart staging's fence stands on at `version` (`standingChart`), or null where it delivered none there. */
async function stagingRender(product: Product, staging: DeliveryTarget, version: string, world: AfkHoldWorld): Promise<string | null> {
  const delivered = await world.deliveredAt(product.id, staging.name, version);
  return delivered ? standingChart(product, delivered, { fence: staging, at: await hubOf(product, staging, world) }, world) : null;
}

/** The staging fence nearest before `target` in its chain, or undefined, as it is where `target` is on staging itself. */
function stagingFenceBefore(lists: Lists, target: DeliveryTarget): DeliveryTarget | undefined {
  if (target.spec.place?.rung === "staging") return undefined;
  const steps = lists.chains.find((c) => c.spec.steps.some((s) => s.target === target.name))?.spec.steps ?? [];
  const before = steps.slice(0, steps.findIndex((s) => s.target === target.name)).map((s) => lists.targets.find((t) => t.name === s.target));
  return before.reverse().find((t): t is DeliveryTarget => !!t && isFence(t) && t.spec.place?.rung === "staging");
}

/**
 * Why a production fence's step at `version` waits for the staging fence
 * before it in its chain to render the chart the production hub names
 * (AFK-11285), or null where it needn't: while a delivery to that hub runs,
 * and where staging's delivery of the version rendered another chart, or one
 * its output doesn't name. After a hub's rollback to an older chart it waits
 * until the hub moves forward again, since staging's fence renders the chart
 * staging's hub names; a session's own evaluation goes past it.
 */
export async function fenceWaitsForStaging(product: Product, target: DeliveryTarget, version: string, world: AfkHoldWorld): Promise<string | null> {
  if (!isFence(target)) return null;
  const [chains, targets] = await Promise.all([world.chains(product.id), world.targets(product.id)]);
  const staging = stagingFenceBefore({ chains, targets }, target);
  const at = staging ? await hubOf(product, target, world, { chains, targets }) : null;
  if (!staging || !at) return null;
  if (await world.delivering(product.id, at.hub.name)) {
    return `a delivery to ${at.hub.name} runs, which moves the afk-cell chart a fence renders, so ${target.name} goes at ${short(version)} once it has ended`;
  }
  const gap = await renderGap(product, at, await stagingRender(product, staging, version, world), world);
  return gap && `${staging.name} rendered ${short(version)} under ${chartWords(gap.rendered)}, and ${at.hub.name} names afk-cell ${gap.named}, so ${target.name} goes only at a version ${staging.name} has delivered under afk-cell ${gap.named}`;
}

/** Why a cell fence's step at `version` waits for the hub it follows, or null where it needn't. */
export async function fenceWaitsForHub(product: Product, target: DeliveryTarget, version: string, world: AfkHoldWorld): Promise<string | null> {
  const spec = target.spec;
  if (spec.kind !== "helm" || !isFence(target)) return null;
  const at = await hubOf(product, target, world);
  if (!at) return null;
  const hub = at.hub;
  const runs = await world.runs(product.id, hub.name);
  if (runs && (await world.ancestor(product, spec.repo, version, runs))) return null;
  for (const from of Object.values(at.from)) {
    const [file, path] = from.split("#");
    const read = async (sha: string) => {
      const text = await world.fileAt(product, spec.repo, sha, file);
      return text === null ? null : path ? valueAt(text, path) : text.trim();
    };
    const [here, there] = await Promise.all([read(version), runs ? read(runs) : Promise.resolve(null)]);
    if (here !== there) {
      return `${short(version)} moves the release ${hub.name} runs (${from}), so ${target.name} goes at it only once ${hub.name} has delivered it: a fence renders the chart of the hub it follows`;
    }
  }
  return null;
}

/** What holds a step for every asker's Promote: the role's target hold, a fence waiting for its hub, and a production fence waiting for staging's render. */
export async function promotionHeld(product: Product, target: DeliveryTarget | undefined, version: string, world: AfkHoldWorld): Promise<string | null> {
  if (!target) return null;
  return targetHoldOn(await world.targetHold(product.id, target.name), target.name) ?? (await fenceWaitsForHub(product, target, version, world)) ?? (await fenceWaitsForStaging(product, target, version, world));
}

/** What keeps afk itself off a step now: what holds every Promote, and the soak's step keeping its gate. */
export async function afkHeld(product: Product, targetName: string, version: string, schedule: OpsSchedule | null, world: AfkHoldWorld): Promise<string | null> {
  const target = (await world.targets(product.id)).find((t) => t.name === targetName);
  return (await promotionHeld(product, target, version, world)) ?? unsoakedStep(await world.chains(product.id), schedule, targetName);
}

/** The store's world, with git read from the product's bare repos. */
export async function storeAfkHoldWorld(): Promise<AfkHoldWorld> {
  const [{ readTargetHold }, { listDeliveryChains }, { listDeliveryTargets, lastDelivered, listDeliveries }, { releaseTarget }, { bareOf, isAncestor }, { run, tool }] = await Promise.all([
    import("../release-hold"),
    import("../store/bound/chains"),
    import("../store/bound/deliveries"),
    import("../release-target"),
    import("./verdicts"),
    import("./exec"),
  ]);
  return {
    targetHold: (productId, target) => readTargetHold(productId, target),
    chains: (productId) => listDeliveryChains(productId),
    targets: (productId) => listDeliveryTargets(productId),
    releaseTarget: (product) => {
      const train = releaseTarget();
      return train && train.product === product.slug ? train.target : null;
    },
    runs: async (productId, target) => (await lastDelivered(productId, target))?.version ?? null,
    fileAt: async (product, repo, sha, file) => {
      const r = await run(tool("git"), ["show", `${sha}:${file}`], { cwd: await bareOf(product, repo) });
      return r.ok ? r.stdout : null;
    },
    ancestor: async (product, repo, a, b) => isAncestor(await bareOf(product, repo), a, b),
    deliveredAt: async (productId, target, version) => (await listDeliveries(productId, { target, version, state: "delivered", limit: 1 }))[0] ?? null,
    delivering: async (productId, target) => (await listDeliveries(productId, { target, state: "running", limit: 1 })).length > 0,
    deliveredWhen: async (productId, target) => (await lastDelivered(productId, target))?.finishedAt ?? null,
    // Paged back until a delivery that executed, or none is left, so no run of empty records changes the answer; a page is listDeliveries' own default.
    executedBefore: async (productId, target, before) => {
      const page = (beforeId?: string) => listDeliveries(productId, { target, state: "delivered", finishedBefore: before, ...(beforeId ? { beforeId } : {}) });
      for (let rows = await page(); rows.length; rows = await page(rows[rows.length - 1].id)) {
        const executed = rows.find((d) => !nothingExecuted(d));
        if (executed) return executed;
      }
      return null;
    },
  };
}

/** Why afk's evaluation is a person's at its turn, a line each, from the turn's own reasons (`personsReasons`); empty where afk may confirm it. */
export function heldReasons(rule: DeliveryRule, d: Pick<Delivery, "target">, r: Pick<ReturnType<typeof personsReasons>, "rollback" | "dangers" | "destructive" | "restarts" | "deletes" | "requests" | "kept">): string[] {
  if (rule.ask) return [`\`deliver: ${rule.text}\` reserves every delivery to ${d.target} to the user`, ...r.kept];
  return [...r.kept, ...r.rollback, ...r.dangers, ...r.destructive, ...r.restarts, ...r.deletes, ...r.requests];
}
