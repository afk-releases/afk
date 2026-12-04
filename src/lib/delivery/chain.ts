import { z } from "zod";
import { listDeliveries, listDeliveryTargets } from "../store/bound/deliveries";
import { routeInstalls } from "../store/bound/route-readings";
import { listToolCalls } from "../store/bound/tools";
import { readQualityTargets } from "../quality-targets";
import { type ReviewedRange, LEFT_TO_RANGE } from "../domain/chrome-status";
import { type Delivery, type DeliveryQuery, type EvidenceItem } from "../domain/declared-tools";
import { type ChainGate, type DeliveryChain, type DeliveryChainSpec, type LiveChainGate, type RollbackFloor } from "../domain/delivery-chains";
import { type Product } from "../domain/products";
import { type DeliveryTarget, type TargetSource, type VerifiedHow } from "../domain/releases";
import type { OpsSchedule } from "../ops-schedule-types";
import { nextWindowOpening, promotionWindowOpen } from "./window";
import { compareBuildNumbers, onSaleBuild } from "./app-store-api";
import { bareRepoPath } from "../git-remote";
import { run, tool } from "./exec";
import { pinAt, targetSource } from "./source";
import { span } from "./span";
import { targetRepo } from "./target-repo";
import { targetsEvidence, watchedEvidence } from "./targets-gate";
import { valueAt } from "./values";
import { commitsBetween, isAncestor, type RangeCommit, type RangeTips } from "./verdicts";
import { HOW_WORDS, judgeRange, rangeReads, type JudgedCommit } from "./verified";
import { coveringReview, rangeLine } from "./range-gate";
import { journeyGateReads, journeyGatesEvidence } from "./journeys-gates";
import { soakEvidence, type SoakWorld } from "./soak";
import { storeChainReads, type ChainReads } from "./chain-reads";
import { alertsItem, noEvalItem, storeAlertGateWorld, NO_EVAL_MS, type AlertGateWorld } from "./alert-gates";
import { checkJudged, checkKey, commitsRun, reposRun, type CheckGate } from "./release-check";
import { checkToolWords } from "./release-check-lines";
import { utcWords } from "../moment-words";
import { publishedEvidence, publishedRepo } from "./published-gate";

/**
 * Delivery chains (AFK-1002, T10 of AFK-988's plan, decision 9): a
 * product's targets in order for one artefact, each step naming the gates a
 * version needs before it may go there. The workshop comes before the first
 * step. A target in no chain is the default chain, the workshop then the
 * target, and its deliveries are judged exactly as they were before chains:
 * every gate is opted into, per step, on the user's card.
 *
 * Code refuses a skipped step: every step after the first needs the version
 * to have reached the step before, and no override lifts that. A rollback, a
 * version this target ran before and an ancestor of what it runs, passes
 * every gate but who may deliver. An ancestor it never ran is a rollback
 * too, but is judged by every gate of its step as a forward move is
 * (AFK-6590). The time gates read the accepted Ops policy's `soak:`,
 * `window:` and `watch:`; a missing number fails closed.
 * Where the step before has a `soak:` line of its own (AFK-5515), `soak`
 * reads that line's floor, counts and readings instead (`soak.ts`).
 * A Production approver may override any other gate for one version on one
 * target, and each override is evidence on the delivery: who, and why.
 *
 * Chains constrain each other through a step's `floor` gate (AFK-1142): the
 * version declares the oldest app build it accepts, and an app-store target,
 * usually another chain's step, says what the App Store sells. A backend
 * whose floor is above the build on sale would refuse every store install,
 * so the step refuses it until the app's chain has put a build that high on
 * sale, or the floor comes down.
 */

const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

const gateSchema = z.discriminatedUnion("gate", [
  z.object({ gate: z.literal("soak") }).describe("The version reached the step before at least the Ops policy's soak: ago"),
  z.object({ gate: z.literal("window") }).describe("One of the Ops policy's promotion windows is open"),
  z.object({ gate: z.literal("watch") }).describe("The Ops policy's watch: has passed since this step's last delivery"),
  z
    .object({
      gate: z.literal("targets"),
      watch: z
        .boolean()
        .optional()
        .describe("false: hold only the before-half, while this board keeps no readings of the place itself. The after-half, read where absent, keeps the next delivery waiting until the place has been within target for the Ops policy's watch:"),
      before: z
        .boolean()
        .optional()
        .describe(
          "false: hold only the after-half, on a first step whose step before holds no version for a soak (afk's hub, after afk-integration, which redeploys on every landing). The hub serving this board is watched through the board's own route readings. Never with watch: false",
        ),
    })
    .describe(
      "Measured (AFK-1752): the version ran on the step before for the Ops policy's soak: and that place stayed within the targets its Quality register signs on its targets: line, read from route timings past the warm-up; for the first step, the workshop is this board, read by the install that ran the afk commit the version runs. A missing reading holds",
    ),
  z
    .object({ gate: z.literal("watched") })
    .describe(
      "Ordered places (AFK-5511): the version reached the step before, and that step's watch after delivering it ended within the targets the Quality register signs, read from its probes, or from this board's own route readings where it is this board. A breach, a watch a later delivery there cut short, or a missing reading holds. Never on the first step",
    ),
  z
    .object({
      gate: z.literal("tool"),
      tool: z.string().regex(NAME).describe("A declared tool"),
      step: z.string().regex(NAME).nullable().optional().describe("The step its call ran on; this step where absent"),
    })
    .describe("A passing call of a declared tool since the version reached the step before: a migration replay, a fold-parity check, a backup, a rehearsal"),
  z
    .object({ gate: z.literal("verdicts") })
    .describe("Retired (AFK-1751): no role records a verdict on each commit any more. A stored chain naming it is read as verified and range; name those instead"),
  z
    .object({ gate: z.literal("verified") })
    .describe(
      "Every commit in the range, and of the code it runs at a pin, was verified at its Do, read through the landing that carried it; any other commit is read by the step's range review, so a step naming verified names range too",
    ),
  z.object({ gate: z.literal("range") }).describe("A release Verify read the delivered range as a whole, with the code it runs at a pin, for how its changes interact, and passed it"),
  z
    .object({
      gate: z.literal("floor"),
      target: z.string().regex(NAME).describe("An app-store target, usually a step of another chain: the build of its app on sale on the App Store"),
      from: z
        .string()
        .regex(/^[^#\s]+#[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/)
        .max(300)
        .describe("<file>#<dotted.path> in the version: the oldest app build it accepts, e.g. packages/contracts/shell-floor.json#minimumShellBuild"),
    })
    .describe("Another chain constrains this step: the version's floor is no higher than the build the App Store sells of the target's app"),
  z
    .object({ gate: z.literal("journeys-accepted") })
    .describe(
      "Journeys (AFK-1867): every complete journey the version declares in .afk/journeys.yaml, or the code it runs at a pin declares, has its newest recording accepted by a person, and nothing changed the journey since. With no complete journey it holds",
    ),
  z
    .object({ gate: z.literal("journeys-replayed") })
    .describe("Journeys (AFK-1867): every complete journey the version declares was replayed against its commit, in the place it runs on, and passed. With no complete journey, or no replay yet, it holds"),
  z
    .object({
      gate: z.literal("alerts"),
      groups: z
        .array(z.string().regex(/^[A-Za-z0-9_.:-]+\*?$/).max(200))
        .min(1)
        .max(20)
        .describe("Alert group keys, as read_alerts names them, or a prefix ending * for every group it begins (cell-disk:*); cell-start:<cell id> is the cell-start watch's alert"),
    })
    .describe(
      "Alerts (AFK-9442): no alert group it names reads bad, read as the alert poll last read it; a key named exactly with no reading yet holds. What the ops manager read before confirming, such as the hub's node disk",
    ),
  z
    .object({ gate: z.literal("no-eval"), cell: z.string().min(1).max(64).describe("The cell's id, as Settings › Cells names it") })
    .describe("No eval (AFK-9442): no eval ran in the cell for the last 15 minutes, read from its gateway and from the evals afk runs there, since a fence's apply restarts the cell's agent, which ends a running eval"),
  z
    .object({
      gate: z.literal("changes"),
      match: z
        .array(
          z
            .object({
              kind: z.string().min(1).max(100).optional().describe("A workload's kind (Service, PersistentVolumeClaim) or a Terraform resource type (azurerm_lb), as a glob"),
              name: z.string().min(1).max(200).optional().describe("The object's name, or a Terraform resource's, as a glob"),
              key: z.string().min(1).max(200).optional().describe("A values key a release's line names where its stored values differ (pool.*), as a glob; a list cut at 'and N more' matches"),
              line: z.string().min(1).max(200).optional().describe("Text a detail line of the item holds anywhere in it (LoadBalancer), as a glob"),
            })
            .strict()
            .refine((p) => p.kind !== undefined || p.name !== undefined || p.key !== undefined || p.line !== undefined, "a pattern names at least one of kind, name, key and line"),
        )
        .min(1)
        .max(20)
        .describe("Patterns over the change set's items: every field a pattern gives must hold, * matching any run of characters"),
    })
    .describe(
      "Changes kept for the user (AFK-9593): a change set with an item a pattern names waits for the user as a Delivery on every deliver: line, whatever staging proved and whatever a role's verdict says; it never holds the step otherwise. A cell's base (kind Service with line LoadBalancer, kind PersistentVolumeClaim) or a move onto another pool (key pool.*)",
    ),
  z
    .object({
      gate: z.literal("check"),
      check: z.string().regex(NAME).describe("A check the repo's .afk/checks.yaml declares, as it names it: suite"),
      repo: z.string().regex(NAME).describe("The repo whose check it is: the chain's own, or one its target runs at a pin or builds images from (afk, for a hub installed from afk-deploy)"),
    })
    .describe(
      "A whole check (AFK-11878): the check passed, run whole with no changed-paths list, at the exact commit of the repo the version runs, at each where the version names two. Evaluating the step starts the run, and one run serves every step at that commit; a run the line lost runs again up to three times, and a red one holds the step, frees staging for a newer build and files an incident",
    ),
  z
    .object({
      gate: z.literal("published"),
      target: z.string().regex(NAME).nullable().optional().describe("The publish target it reads; absent or null for the product's one publishing the repo"),
    })
    .describe(
      "Published (AFK-12419): the product's publish target has published the commit the version runs (a registry target's, the one its release file names), read from its mirror; met where nothing of the product publishes that repo. Time meets it, so it holds the step rather than refusing it: a registry target's, ghcr after hub",
    ),
]);

export const chainSpecSchema = z.object({
  artefact: z.string().min(1).max(100).describe("What the chain carries, in a few words: backend, iOS app, infrastructure"),
  steps: z
    .array(
      z.object({
        target: z.string().regex(NAME).describe("A delivery target of the product"),
        gates: z.array(gateSchema).max(12),
        rollbackFloors: z
          .array(
            z.object({
              release: z.string().regex(/^[0-9a-f]{7,40}$/).describe("A commit the target is never rolled back past: a rollback to a version without it, from one with it, crosses it"),
              repo: z.string().regex(NAME).optional().describe("The repo it is a commit of: the step's own where absent, or the repo its target runs at a pin (afk, for a hub installed from afk-deploy)"),
              why: z.string().min(1).max(300).describe("One line: what breaks below it, as the Delivery shows it"),
            }),
          )
          .max(12)
          .optional()
          .describe(
            "Rollback floors (AFK-11123): afk's own rollback past one is refused with its line, and a person's rollback shows the line as a reason on its Delivery, as one past a store step's contracts mark is. A forward delivery never reads them",
          ),
      }),
    )
    .min(1)
    .max(8)
    .describe("In order. The workshop comes before the first"),
  rollback: z
    .number()
    .int()
    .min(0)
    .max(20)
    .optional()
    .describe("How many earlier versions each step keeps on afk's Zot besides what it runs, so a rollback finds its image (AFK-1144); 3 where absent"),
});

/** How many earlier versions a step keeps where its chain doesn't say, or for a target in no chain. */
export const DEFAULT_ROLLBACK = 3;

/** How many earlier versions each of a chain's steps keeps besides what it runs (AFK-1144). */
export function rollbackDepth(spec: Pick<DeliveryChainSpec, "rollback">): number {
  return spec.rollback ?? DEFAULT_ROLLBACK;
}

/** One step of a chain as `chainProblem` reads its gates: the chain, the product's targets, the step, its target and the repo it delivers. */
interface StepRead {
  spec: DeliveryChainSpec;
  targets: DeliveryTarget[];
  step: DeliveryChainSpec["steps"][number];
  target: DeliveryTarget;
  repo: string;
}

/** What could be wrong with each kind of gate that names something, by kind. */
const GATE_PROBLEMS: Partial<{ [K in ChainGate["gate"]]: (at: StepRead, g: Extract<ChainGate, { gate: K }>) => string | null }> = {
  tool: toolProblem,
  check: checkProblem,
  floor: floorProblem,
  published: publishedProblem,
};

/** What's wrong with a step's tool, check, floor and published gates, the first found, or null. */
function gatesProblem(at: StepRead): string | null {
  for (const g of at.step.gates) {
    const why = (GATE_PROBLEMS[g.gate] as ((at: StepRead, g: ChainGate) => string | null) | undefined)?.(at, g) ?? null;
    if (why) return why;
  }
  return null;
}

/** A tool gate naming a step the chain lacks. */
function toolProblem({ spec, step }: StepRead, g: { tool: string; step?: string | null }): string | null {
  if (!g.step || spec.steps.some((s) => s.target === g.step)) return null;
  return `${step.target}'s tool:${g.tool} names step ${g.step}, which isn't in the chain`;
}

/** A check gate naming a repo the step's target neither delivers nor runs (AFK-11878). */
function checkProblem({ step, target, repo }: StepRead, g: CheckGate): string | null {
  const runs = reposRun(target, repo);
  if (runs.includes(g.repo)) return null;
  return `${step.target}'s check ${g.check} names ${g.repo}, which ${step.target} neither delivers nor runs at a pin or builds images from: a whole check runs at the commit of ${runs.join(" or ")} the version runs`;
}

/** A floor gate naming no target, or one that isn't an app-store target. */
function floorProblem({ targets, step }: StepRead, g: { target: string }): string | null {
  const of = targets.find((t) => t.name === g.target);
  if (!of) return `${step.target}'s floor names ${g.target}, and there is no delivery target ${g.target}`;
  return of.spec.kind === "app-store" ? null : `${step.target}'s floor names ${g.target}, a ${of.spec.kind} target: a floor is held against an app-store target's build on sale`;
}

/** A published gate naming a target that isn't a publish target of the repo the step's version runs (AFK-12419). */
function publishedProblem({ targets, step, target }: StepRead, g: { target?: string | null }): string | null {
  if (!g.target) return null;
  const of = targets.find((t) => t.name === g.target);
  if (!of) return `${step.target}'s published names ${g.target}, and there is no delivery target ${g.target}`;
  if (of.spec.kind !== "publish") return `${step.target}'s published names ${g.target}, a ${of.spec.kind} target: it reads what a publish target published`;
  const repo = publishedRepo(target);
  return of.spec.repo === repo ? null : `${step.target}'s published names ${g.target}, which publishes ${of.spec.repo}, where ${step.target}'s version runs a commit of ${repo}`;
}

/** Why a chain can't stand on this product, or null where it can. */
export function chainProblem(name: string, spec: DeliveryChainSpec, targets: DeliveryTarget[], others: DeliveryChain[]): string | null {
  if (!NAME.test(name)) return "a chain's name is lower-case letters, digits, '.', '_' or '-'";
  const seen = new Set<string>();
  let repo: string | null = null;
  for (const step of spec.steps) {
    const target = targets.find((t) => t.name === step.target);
    if (!target) return `there is no delivery target ${step.target}; set_target declares one first`;
    if (seen.has(step.target)) return `${step.target} is in the chain twice`;
    seen.add(step.target);
    const r = targetRepo(target);
    if (repo && r !== repo) return `${step.target} delivers commits of ${r}, and the chain's earlier steps deliver commits of ${repo}: a chain carries one artefact, so every step's version is a commit of one repo`;
    repo = r;
    if (step.gates.some((g) => g.gate === "verdicts")) return `${step.target} names verdicts, which retired with per-commit review (AFK-1751): name verified and range instead`;
    if (step.gates.some((g) => g.gate === "verified") && !step.gates.some((g) => g.gate === "range")) {
      return `${step.target} names verified without range: a commit no Verify read at its Do is read by the step's range review, so verified needs range beside it`;
    }
    if (step.gates.some((g) => g.gate === "targets" && g.watch === false && g.before === false)) return `${step.target}'s targets names before: false and watch: false, so it reads nothing`;
    if (step === spec.steps[0] && step.gates.some((g) => g.gate === "watched")) return `${step.target} is the chain's first step, so it has no step before whose watch watched could read`;
    const keys = step.gates.map(gateKey);
    const twice = keys.find((k, i) => keys.indexOf(k) !== i);
    if (twice) return `${step.target} names ${twice} twice`;
    const gate = gatesProblem({ spec, targets, step, target, repo: r });
    if (gate) return gate;
  }
  const staging = stepsProblem(spec, targets);
  if (staging) return staging;
  for (const other of others) {
    if (other.name === name) continue;
    const shared = other.spec.steps.find((s) => seen.has(s.target));
    if (shared) return `${shared.target} is a step of the chain ${other.name} already: a target is in one chain`;
  }
  return null;
}

/** Why the chain's steps can't stand together, read once every step's target is known: one skips staging, or declares a rollback floor that can't stand. */
const stepsProblem = (spec: Pick<DeliveryChainSpec, "steps">, targets: Pick<DeliveryTarget, "name" | "spec">[]): string | null => stagingProblem(spec, targets) ?? floorsProblem(spec, targets);

/** Why a step's rollback floors can't stand (AFK-11123): each is a commit of the repo it delivers, or of the one its target runs at a pin, and none is named twice. */
function floorsProblem(spec: Pick<DeliveryChainSpec, "steps">, targets: Pick<DeliveryTarget, "name" | "spec">[]): string | null {
  for (const step of spec.steps) {
    const target = targets.find((t) => t.name === step.target)!;
    const repo = targetRepo(target);
    const pinned = targetSource(target)?.repo;
    const stray = (step.rollbackFloors ?? []).find((f) => f.repo !== undefined && f.repo !== repo && f.repo !== pinned);
    if (stray) return `${step.target}'s rollback floor ${stray.release.slice(0, 7)} names ${stray.repo}, which ${step.target} neither delivers nor runs at a pin: a floor is a commit of ${repo}${pinned ? ` or ${pinned}` : ""}`;
    const keys = (step.rollbackFloors ?? []).map((f) => `${f.repo ?? repo}@${f.release}`);
    const twice = keys.find((k, i) => keys.indexOf(k) !== i);
    if (twice) return `${step.target} names the rollback floor ${twice} twice`;
  }
  return null;
}

/**
 * Why a chain skips staging, or null where it doesn't (AFK-5506): where the
 * group of its first production step has a staging place, a staging step of
 * the same kind, in that group, comes earlier in the chain. A group with no
 * staging place yet asks nothing, so a chain goes on as it was until its
 * product declares one. Checked as a chain is declared, never as a target
 * is, so a staging place can be declared before the chains gain its step.
 */
export function stagingProblem(spec: Pick<DeliveryChainSpec, "steps">, targets: Pick<DeliveryTarget, "name" | "spec">[]): string | null {
  const steps = spec.steps.map((s) => targets.find((t) => t.name === s.target)).filter((t) => t !== undefined);
  const first = steps.findIndex((t) => t.spec.place?.rung === "production");
  if (first < 0) return null;
  const production = steps[first];
  const group = production.spec.place!.group;
  const isStaging = (t: Pick<DeliveryTarget, "spec">) => t.spec.place?.rung === "staging" && t.spec.place.group === group;
  if (!targets.some(isStaging)) return null;
  const kind = production.spec.kind;
  if (steps.slice(0, first).some((t) => isStaging(t) && t.spec.kind === kind)) return null;
  const fits = targets.filter((t) => isStaging(t) && t.spec.kind === kind).map((t) => t.name);
  return `${production.name} is the chain's first production step, and group ${group} has a staging place, so a ${kind} staging step of group ${group} comes before it: ${
    fits.length ? `put ${fits.join(" or ")} earlier in the chain` : `the group has no ${kind} target on staging yet, so declare one (set_target) first`
  }`;
}

/**
 * A step's gates as they are judged: a stored `verdicts`, retired with
 * per-commit review (AFK-1751), reads as `verified` and `range`, since
 * `verified` leaves what no Verify read at its Do to the range review.
 */
export function liveGates(gates: DeliveryChainSpec["steps"][number]["gates"]): LiveChainGate[] {
  const out = gates.filter((g): g is LiveChainGate => g.gate !== "verdicts");
  if (out.length === gates.length) return out;
  if (!out.some((g) => g.gate === "verified")) out.push({ gate: "verified" });
  if (!out.some((g) => g.gate === "range")) out.push({ gate: "range" });
  return out;
}

/** The chain's repo, read from its first step's target. */
export function chainRepo(spec: DeliveryChainSpec, targets: DeliveryTarget[]): string {
  return targetRepo(targets.find((t) => t.name === spec.steps[0].target)!);
}

export function gateKey(g: DeliveryChainSpec["steps"][number]["gates"][number]): string {
  if (g.gate === "tool") return `tool:${g.tool}${g.step ? `@${g.step}` : ""}`;
  if (g.gate === "floor") return `floor:${g.target}`;
  if (g.gate === "no-eval") return `no-eval:${g.cell}`;
  if (g.gate === "check") return checkKey(g);
  return g.gate;
}

/** What the published gate needs, as the card says it (AFK-12419). */
const publishedGateWords = (g: { target?: string | null }) => (g.target ? `${g.target} published the version's commit` : "the product's publish target published the version's commit, where it has one");

/** What a step's gate needs, as the card says it: one case a kind, so a new kind needs its words. */
function gateWords(g: LiveChainGate, target: string): string {
  switch (g.gate) {
    case "soak":
      return "soaked the Ops policy's soak: on the step before, or met that step's own soak: line";
    case "window":
      return "inside one of the Ops policy's windows";
    case "watch":
      return "the Ops policy's watch: passed since this step's last delivery";
    case "targets":
      if (g.before === false) return "the place has been within the Quality register's targets for the Ops policy's watch: since this step's last delivery";
      return g.watch === false
        ? "ran on the step before for the Ops policy's soak: within the Quality register's targets"
        : "ran on the step before for the Ops policy's soak: within the Quality register's targets, and the place has been within them for the watch: since this step's last delivery";
    case "watched":
      return "the step before was watched for the Ops policy's watch: after taking it, within the Quality register's targets";
    case "tool":
      return `a passing ${g.tool} on ${g.step ?? target}`;
    case "floor":
      return `the version's floor at ${g.from} no higher than the build of ${g.target}'s app on sale on the App Store`;
    case "verified":
      return "every commit, and every commit of the code it runs at a pin, was verified at its Do, or is read by the range review";
    case "range":
      return "a release Verify passed the range as a whole, with the code it runs at a pin";
    case "journeys-accepted":
      return "every complete journey's newest recording accepted by a person, with nothing changed since";
    case "journeys-replayed":
      return "every complete journey replayed against the version in its place, and passed";
    case "alerts":
      return `no alert group of ${g.groups.join(", ")} reading bad`;
    case "no-eval":
      return `no eval in cell ${g.cell} for ${span(NO_EVAL_MS)}`;
    case "changes":
      return `a person's Accept of any change it names (${g.match.map((p) => Object.entries(p).map(([f, v]) => `${f} ${v}`).join(", ")).join("; ")})`;
    case "check":
      return `${g.check} passed whole at the commit of ${g.repo} it runs`;
    case "published":
      return publishedGateWords(g);
    default: {
      const unjudged: never = g;
      return `the ${String((unjudged as { gate?: unknown }).gate)} gate, which this build has no judge for`;
    }
  }
}

/** The chain as the card says it, one line per step. */
export function describeChain(name: string, spec: DeliveryChainSpec): string[] {
  return [
    `${name}: ${spec.artefact}, the workshop then ${spec.steps.map((s) => s.target).join(" then ")}`,
    ...spec.steps.map((s, i) => {
      const needs = [
        i === 0 ? "on main" : `passed ${spec.steps[i - 1].target}`,
        ...liveGates(s.gates).map((g) => gateWords(g, s.target)),
      ];
      const floors = (s.rollbackFloors ?? []).map((f) => `${f.release.slice(0, 7)}${f.repo ? ` of ${f.repo}` : ""} (${f.why})`);
      return `${i + 1}. ${s.target} needs: ${needs.join("; ")}${floors.length ? `; never rolled back past ${floors.join(", ")}` : ""}`;
    }),
    "a rollback to a version a step ran before passes every gate but who may deliver; a Production approver may override a gate other than a skipped step, and the override is recorded",
    `on afk's Zot each step keeps what it runs and the ${rollbackDepth(spec)} version${rollbackDepth(spec) === 1 ? "" : "s"} it ran before, and a verified delivery frees the rest`,
  ];
}

/** The chain a target is a step of, and where; null for a target in no chain. */
export async function chainOf(productId: string, target: string, reads: ChainReads = storeChainReads): Promise<{ chain: DeliveryChain; index: number } | null> {
  for (const chain of await reads.chains(productId)) {
    const index = chain.spec.steps.findIndex((s) => s.target === target);
    if (index >= 0) return { chain, index };
  }
  return null;
}

/** What judging a version against its chain step found. */
export interface ChainJudgement {
  chain: DeliveryChain;
  evidence: EvidenceItem[];
  /** The commit the target's checks run from: what it runs, or the chain's baseline before it has run anything. */
  checksFrom: string;
  /**
   * Each range the verified or range gate judged, per repo: every commit in
   * it, and those judged by the roles' past verdicts (`judged`), what
   * `judgementReads` reads their landings and verdicts by (AFK-1672, AFK-3027).
   */
  ranges: { repo: string; shas: string[]; judged: string[] }[];
  /**
   * How long its evidence stands by the clock alone, from `at` (AFK-3027):
   * a minute at most where a gate counts time, sooner at an edge the evidence
   * names (a soak's or watch's end, a window's opening). Absent where nothing
   * counts time, so only what it read moving changes it.
   */
  standsMs?: number;
  /** Where the `range` gate found no release Verify covering what it read (AFK-1749): what the evaluating call asks for. */
  askRange?: { chain: string; ranges: ReviewedRange[]; counted: string };
  /** The first range the `range` gate read, what `judgementReads` reads the chain's reviews by. */
  rangeKey?: { repo: string; to: string };
  /**
   * Each `check` gate's commits (AFK-11878): every commit of its repo the
   * version runs, which `judgementReads` reads the runs at, and `ask`, those
   * the evaluating call starts a run at.
   */
  checks?: { repo: string; check: string; shas: string[]; ask: string[] }[];
}

export interface ChainInput {
  product: Product;
  target: DeliveryTarget;
  version: string;
  /** What the target last received through a delivery. */
  prior: Delivery | null;
  /** The accepted policy's numbers, null where it has no block. */
  schedule: OpsSchedule | null;
  /** The bare repo the version is a commit of. */
  git: string;
  at?: Date;
  /**
   * What a step's own soak reads (AFK-5515): the caller hands in the
   * platform's (`soak-world.ts`), which this module never imports, since that
   * world reaches back here through `soak-runs.ts`. Absent, an own soak holds.
   */
  soakWorld?: SoakWorld;
  /** What the `alerts` and `no-eval` gates read (AFK-9442): the store's and this server's where absent. */
  alertWorld?: AlertGateWorld;
  /** What it reads of the chains, deliveries, overrides, range reviews, landings and verdicts (AFK-10890): the store's where absent. */
  reads?: ChainReads;
  /** What a rollback's floors read (AFK-11123): the product's bare repos where absent. */
  floorWorld?: FloorWorld;
}

const short = (sha: string) => sha.slice(0, 7);

/** How long a gate that counts time stands: its line counts in minutes. */
const COUNTING_MS = 60_000;

/** The evidence a gate's unmet line would be, unless a Production approver overrode it. */
function item(key: string, label: string, met: boolean, detail?: string[], untilReevaluated = false): EvidenceItem {
  return { key, label, met, overridable: key !== "step", ...(detail?.length ? { detail } : {}), ...(untilReevaluated ? { untilReevaluated: true as const } : {}) };
}

/**
 * Whether taking a target to `version` rolls it back (AFK-5511, AFK-6590):
 * `runs`, what it runs, is another version, and `version` is an ancestor of
 * it, whether or not the target ran `version` before. `history` is the
 * target's deliveries newest first, and `ranBefore` says whether it delivered
 * `version` among them: only such a rollback skips its step's gates. Null
 * where it isn't one. The one decider: `judgeChain` reads it, and gate.ts's
 * `rollbackFactsOf`, so the chain and the card never call a move two things.
 */
export async function rollbackRead(
  runs: Pick<Delivery, "version"> | null,
  history: readonly Pick<Delivery, "state" | "version">[],
  version: string,
  ancestor: (a: string, b: string) => Promise<boolean>,
): Promise<{ ranBefore: boolean } | null> {
  if (!runs || runs.version === version || !(await ancestor(version, runs.version))) return null;
  return { ranBefore: history.some((d) => d.state === "delivered" && d.version === version) };
}

/**
 * The target's newest delivery that delivered `version`, as a list of none
 * or one (AFK-8983): what `rollbackRead`'s `history` and the step gate ask
 * of a target's record, read for that row alone, however long the record.
 */
export async function ranOn(productId: string, target: string, version: string, reads: ChainReads = storeChainReads): Promise<Delivery[]> {
  return reads.ranOn(productId, target, version);
}

/**
 * A target's newest delivered delivery that meets `q` (AFK-8983), by when it
 * was evaluated, or null: a rollback reads its target's record by asking for
 * the row it judges, however long that record is. `deliveredOn` reads the
 * store's.
 */
export type NewestDelivered = (q?: Pick<DeliveryQuery, "version" | "notVersion" | "before">) => Promise<Delivery | null>;

/** The store's `NewestDelivered` on one target (AFK-8983): its newest delivered delivery meeting the query, asked for alone. */
export function deliveredOn(productId: string, target: string): NewestDelivered {
  return async (q = {}) => (await listDeliveries(productId, { target, state: "delivered", ...q, limit: 1 }))[0] ?? null;
}

/**
 * What the `watched` gate reads of the step before (AFK-8983), newest first:
 * its newest delivery of `version`, and before it a later delivered one
 * that finished inside that delivery's watch, where there is one. Empty
 * where it never delivered `version`.
 */
export async function watchedOn(productId: string, target: string, version: string, watchMs: number | null, reads: ChainReads = storeChainReads): Promise<Delivery[]> {
  const [passed] = await ranOn(productId, target, version, reads);
  if (!passed) return [];
  if (!watchMs || !passed.finishedAt) return [passed];
  const ends = new Date(Date.parse(passed.finishedAt) + watchMs).toISOString();
  const cut = (await listDeliveries(productId, { target, state: "delivered", since: passed.createdAt, finishedBefore: ends, limit: 2 })).filter((d) => d.id !== passed.id);
  return [...cut.slice(0, 1), passed];
}

/**
 * Judge a version against its target's chain step, or null for a target in
 * no chain. Pure apart from what it reads; the evaluating call records what
 * it returns, and the confirming call reads it afresh and refuses while a
 * line is unmet.
 */
export async function judgeChain(input: ChainInput): Promise<ChainJudgement | null> {
  const { product, target, version, prior, schedule, git, reads } = input;
  const place = await chainOf(product.id, target.name, reads);
  if (!place) return null;
  const { chain, index } = place;
  const at = input.at ?? new Date();
  const step = chain.spec.steps[index];
  const evidence: EvidenceItem[] = [];
  const checksFrom = prior?.version ?? chain.baseline;
  const hasChecks = target.spec.kind === "kubernetes" && !!target.spec.migrations;
  const checksLine = item("checks", `checks run from ${prior ? `the deployed version ${short(prior.version)}` : `the chain's signed baseline ${short(chain.baseline)}, since ${target.name} runs nothing yet`}`, true);

  // A rollback the target ran before, or the version it runs already: it passed once, and nothing but who may deliver is judged again.
  const ran = await ranOn(product.id, target.name, version, reads);
  // A rollback past a floor the step declares (AFK-11123) adds a line that informs, which afk's own rollback is refused on and a person's card shows.
  const back = await rollbackWithFloors(input, chain, ran, evidence);
  const redelivers = prior?.version === version && ran.length > 0;
  if (redelivers || back?.ranBefore) {
    evidence.push(item("rollback", redelivers ? `redelivers ${short(version)}, which ${target.name} runs` : `a rollback to ${short(version)}, which ${target.name} ran before`, true));
    if (hasChecks) evidence.push(checksLine);
    return { chain, evidence, checksFrom, ranges: [] };
  }
  // A rollback to a version it never ran (AFK-6590): read as one for its card, and judged by every gate of its step, since it never passed here.
  if (back) evidence.push(item("rollback", `a rollback to ${short(version)}, an ancestor of ${short(prior!.version)}, which ${target.name} runs; ${target.name} never ran it, so every gate of the step still holds it`, true));

  // Having passed the step before: never overridden.
  const { line: stepLine, passedAt } = await passedBefore(input, chain, index);
  evidence.push(stepLine);

  const read: ChainJudgement["ranges"] = [];
  let delivered: Promise<DeliveredRanges> | undefined;
  let judged: Promise<Map<string, JudgedCommit[]>> | undefined;
  // What each range read, recorded once per judgement, whichever of `verified` and `range` asks.
  const judgedOf = async (d: DeliveredRanges) =>
    (judged ??= judgeDelivered(product.id, d, reads).then((of) => {
      for (const r of d.ranges) {
        const commits = of.get(r.repo) ?? [];
        read.push({ repo: r.repo, shas: commits.map((c) => c.sha), judged: commits.filter((c) => c.how !== "do" && c.how !== "export").map((c) => c.sha) });
      }
      return of;
    }));
  let standsMs: number | undefined;
  /** A gate that counts time: it stands a minute, or until `edge`, an instant its evidence names, where that comes sooner. */
  const counts = (edge: number | null = null) => {
    standsMs = Math.min(standsMs ?? COUNTING_MS, edge === null ? COUNTING_MS : Math.max(0, edge - at.getTime()));
  };
  const gates = liveGates(step.gates);
  let askRange: ChainJudgement["askRange"];
  let rangeKey: ChainJudgement["rangeKey"];
  const checks: NonNullable<ChainJudgement["checks"]> = [];
  // Both journey gates read once, whichever comes first.
  let journeyItems: Promise<EvidenceItem[]> | undefined;
  const journeyItem = async (key: "journeys-accepted" | "journeys-replayed") =>
    (await (journeyItems ??= journeyGatesEvidence(
      { product, target, repo: chain.repo, git, version },
      { accepted: gates.some((x) => x.gate === "journeys-accepted"), replayed: gates.some((x) => x.gate === "journeys-replayed") },
    ))).find((e) => e.key === key)!;
  for (const g of gates) {
    const key = gateKey(g);
    switch (g.gate) {
      case "soak": {
        // The step before's own soak: a time floor and what must happen there (AFK-5515).
        const before = index > 0 ? chain.spec.steps[index - 1].target : null;
        const own = before ? schedule?.soaks?.find((x) => x.target === before) : undefined;
        if (own && before) {
          const place = (await listDeliveryTargets(product.id)).find((t) => t.name === before);
          if (!place) {
            evidence.push(item(key, `soak: ${before} is no longer a delivery target, so its soak can't be read`, false));
            break;
          }
          if (!input.soakWorld) {
            evidence.push(item(key, `soak: ${before}'s own soak line can't be read where nothing hands this judgement a soak world`, false));
            break;
          }
          const lines = await soakEvidence(
            { product, line: own, place, version, since: passedAt, probeUrls: (schedule?.probes ?? []).filter((p) => p.target === before).map((p) => p.url), at, running: runningOn(target, prior) },
            input.soakWorld,
          );
          // The floor ends at an instant; the events and readings move on their own, so the minute catches them.
          counts(passedAt && passedAt.getTime() + own.floorMs > at.getTime() ? passedAt.getTime() + own.floorMs : null);
          evidence.push(...lines);
          break;
        }
        if (!schedule?.soakMs) evidence.push(item(key, "soak: the accepted Ops policy names no soak: to judge it by", false));
        else if (!passedAt) evidence.push(item(key, `soak: it hasn't reached the step before, so it hasn't soaked`, false));
        else {
          const soaked = at.getTime() - passedAt.getTime();
          counts(soaked < schedule.soakMs ? passedAt.getTime() + schedule.soakMs : null);
          evidence.push(item(key, `soaked ${span(soaked)} of the policy's ${span(schedule.soakMs)}${soaked >= schedule.soakMs ? "" : `: ${span(schedule.soakMs - soaked)} to go`}`, soaked >= schedule.soakMs));
        }
        break;
      }
      case "window": {
        if (!schedule?.windows.length) evidence.push(item(key, "window: the accepted Ops policy names no window:", false));
        else {
          const open = promotionWindowOpen(schedule, at);
          const next = open ? null : nextWindowOpening(schedule, at);
          // A window's close names no edge here: the minute catches it, and a delivery judges afresh.
          counts(next ? next.getTime() : null);
          evidence.push(item(key, open ? "inside a promotion window" : `outside every promotion window${next ? `: the next opens ${utcWords(next)}` : ""}`, open, schedule.windows.map((w) => w.text)));
        }
        break;
      }
      case "watch": {
        if (!schedule?.watchMs) evidence.push(item(key, "watch: the accepted Ops policy names no watch:", false));
        else if (!prior?.finishedAt) evidence.push(item(key, `no watch open: ${target.name} has had no delivery`, true));
        else {
          const since = at.getTime() - new Date(prior.finishedAt).getTime();
          counts(since < schedule.watchMs ? new Date(prior.finishedAt).getTime() + schedule.watchMs : null);
          evidence.push(item(key, since >= schedule.watchMs ? `the watch after ${short(prior.version)} ended` : `${target.name} is in the watch after ${short(prior.version)}: ${span(schedule.watchMs - since)} to go`, since >= schedule.watchMs));
        }
        break;
      }
      case "tool": {
        const on = g.step ?? target.name;
        const since = passedAt ?? new Date(at.getTime() - 24 * 3_600_000);
        // Its line says when the call passed and how long before this reading, and the day it looks back over slides.
        counts();
        const [call] = await listToolCalls(product.id, { tool: g.tool, step: on, state: "ok", endedSince: since.toISOString(), limit: 1 });
        evidence.push(
          item(key, call ? `${g.tool} passed on ${on} at ${utcWords(call.endedAt!)}, ${span(at.getTime() - new Date(call.endedAt!).getTime())} before this reading` : `no passing ${g.tool} on ${on} since ${utcWords(since)}: call the tool, then deliver again`, !!call),
        );
        break;
      }
      case "verified": {
        const d = await (delivered ??= deliveredRanges(input, chain));
        const of = await judgedOf(d);
        const lines: string[] = [];
        const all: JudgedCommit[] = [];
        for (const r of d.ranges) {
          const commits = of.get(r.repo) ?? [];
          all.push(...commits);
          for (const c of commits) lines.push(`${d.ranges.length > 1 ? `${r.repo} ` : ""}${judgedLine(c)}`);
        }
        const left = all.filter((c) => LEFT_TO_RANGE[c.how]).length;
        const reviewed = gates.some((x) => x.gate === "range");
        const ok = !d.unread && (left === 0 || reviewed);
        const counted = countedLine(d.ranges);
        evidence.push(
          item(
            key,
            d.unread
              ? `${counted}: ${d.unread}`
              : ok
                ? `${counted}: ${verifiedSummary(all)}`
                : `${counted}: ${left} not verified at ${left === 1 ? "its" : "their"} Do, and this step names no range review to read ${left === 1 ? "it" : "them"}`,
            ok,
            lines.slice(0, 200),
          ),
        );
        break;
      }
      case "range": {
        const d = await (delivered ??= deliveredRanges(input, chain));
        const { ranges, unread } = d;
        if (unread) {
          evidence.push(item(key, `range review: ${unread}`, false));
          break;
        }
        const of = await judgedOf(d);
        const reviewed = reviewedRanges(ranges, of);
        if (reviewed.length === 0) {
          evidence.push(item(key, `range review: ${countedLine(ranges)}, so there is nothing to review`, true));
          break;
        }
        rangeKey = { repo: reviewed[0].repo, to: reviewed[0].to };
        const gits = new Map(ranges.map((r) => [r.repo, r.git]));
        const review = await coveringReview(product.id, chain.name, reviewed, gits, reads);
        if (!review) askRange = { chain: chain.name, ranges: reviewed, counted: countedLine(ranges) };
        const line = rangeLine(review, countedLine(ranges));
        evidence.push(item(key, line.label, line.met, line.detail, line.untilReevaluated));
        break;
      }
      case "targets": {
        // A measured gate counts its soak and watch, and reads the register's hours.
        counts();
        evidence.push(...(await targetsEvidence({ product, chain, index, target, version, prior, schedule, passedAt, git, at, watch: g.watch !== false, before: g.before !== false })));
        break;
      }
      case "watched": {
        // The step before's watch counts time, and reads the register's hours.
        counts();
        const before = index > 0 ? chain.spec.steps[index - 1].target : null;
        const there = before ? await watchedOn(product.id, before, version, schedule?.watchMs ?? null, reads) : [];
        const beforeTarget = before ? (await listDeliveryTargets(product.id)).find((t) => t.name === before) : undefined;
        evidence.push(await watchedEvidence({ product, chain, before, beforeTarget, deliveries: there, version, schedule, git, at }));
        break;
      }
      case "floor": {
        // What the App Store sells is read outside the store.
        counts();
        evidence.push(await floorItem(product.id, key, g, version, git));
        break;
      }
      case "journeys-accepted":
      case "journeys-replayed": {
        evidence.push(await journeyItem(g.gate));
        break;
      }
      case "alerts": {
        // An alert clears on its own, so the minute catches it.
        counts();
        const world = input.alertWorld ?? (await storeAlertGateWorld());
        evidence.push(alertsItem(key, g.groups, await world.alertGroups(product.id)));
        break;
      }
      case "no-eval": {
        const world = input.alertWorld ?? (await storeAlertGateWorld());
        const cell = await world.cellName(g.cell);
        if (!cell) {
          evidence.push(item(key, `no eval in cell ${g.cell}: afk knows no such cell, so its evals can't be read`, false));
          break;
        }
        const seen = await world.evalsIn(g.cell, new Date(at.getTime() - NO_EVAL_MS).toISOString());
        const words = new Map(await Promise.all([...new Set(seen.map((e) => e.sessionId))].map(async (id) => [id, await world.sessionWords(id)] as const)));
        const { item: line, clearsAt } = noEvalItem(key, cell, seen, (id) => words.get(id) ?? "an eval", at);
        // A run here ends unannounced, and a last request ages out at an instant.
        counts(clearsAt);
        evidence.push(line);
        break;
      }
      case "published":
        // A publication lands at the Security lead's wake, so the minute catches it.
        counts();
        evidence.push(await publishedEvidence({ product, target, targets: await listDeliveryTargets(product.id), named: g.target, git, version }));
        break;
      case "changes":
        // Read against the change set, which the chain never sees: the delivery's own judge reads it (`keptLine`, `personsReasons`, AFK-9593).
        break;
      case "check":
        // The commits the version runs, and the runs at them; what no run serves yet, the evaluating call starts (AFK-11878).
        checks.push(await judgeCheck(input, chain, g, evidence));
        break;
      default: {
        // tsc refuses a kind with no case here; one stored by a later build, or any row this build can't read, is held rather than passed, and no override lifts it, since nothing judged it.
        const unjudged: never = g;
        const kind = (unjudged as { gate?: unknown }).gate;
        evidence.push({ key, label: `no judge for the ${String(kind)} gate in this build: deliver from a build that judges it, or drop it from the chain with set_chain`, met: false, overridable: false });
      }
    }
  }
  if (hasChecks) evidence.push(checksLine);

  // A Production approver's override lets one version past one gate on one target, and stays on the record.
  const overrides = await overridesOn(product.id, target.name, version, reads);
  for (const e of evidence) {
    if (e.met || !e.overridable) continue;
    const o = overrides.filter((x) => x.gate === e.key).at(-1);
    if (!o) continue;
    e.met = true;
    e.override = { by: o.by?.name ?? "someone", reason: o.reason, at: o.createdAt };
    if (e.key === "range") askRange = undefined;
  }
  return { chain, evidence, checksFrom, ranges: read, ...(askRange ? { askRange } : {}), ...(rangeKey ? { rangeKey } : {}), ...(standsMs !== undefined ? { standsMs } : {}), ...checksAsked(checks, evidence) };
}

/** The step line: whether the version passed the step before, or, on the first step, came from the workshop; and when. Never overridden. */
async function passedBefore(input: ChainInput, chain: DeliveryChain, index: number): Promise<{ line: EvidenceItem; passedAt: Date | null }> {
  const { product, version, git, reads } = input;
  if (index === 0) {
    const [c] = await commitsBetween(git, null, version, 1);
    return { line: item("step", `comes from the workshop: ${short(version)} is on ${chain.repo}'s main`, true), passedAt: c ? new Date(c.at) : null };
  }
  const before = chain.spec.steps[index - 1].target;
  const [passed] = await ranOn(product.id, before, version, reads);
  const passedAt = passed?.finishedAt ? new Date(passed.finishedAt) : null;
  const words = passedAt ? `passed ${before}, delivered there ${utcWords(passedAt)}` : `hasn't passed ${before}: ${chain.name} delivers ${input.target.name} only what reached ${before} first`;
  return { line: item("step", words, !!passed), passedAt };
}

/** One `check` gate judged (AFK-11878): its line pushed onto `evidence`, and the commits it read and asks a run at. */
async function judgeCheck(input: ChainInput, chain: DeliveryChain, g: CheckGate, evidence: EvidenceItem[]): Promise<NonNullable<ChainJudgement["checks"]>[number]> {
  const { product, target, git, version, reads } = input;
  const commits = await commitsRun({ slug: product.slug, target, chainRepo: chain.repo, git, version, repo: g.repo });
  const shas = typeof commits === "string" ? [] : commits;
  const judged = checkJudged(g, commits, await (reads ?? storeChainReads).releaseRunsAt(product.id, g.repo, g.check, shas));
  evidence.push(judged.item);
  return { repo: g.repo, check: g.check, shas, ask: judged.ask };
}

/** The judgement's `checks`, where a gate named any: an overridden one asks for no run, since the override is what passes it. */
function checksAsked(checks: NonNullable<ChainJudgement["checks"]>, evidence: EvidenceItem[]): Pick<ChainJudgement, "checks"> {
  if (!checks.length) return {};
  return { checks: checks.map((c) => (evidence.find((e) => e.key === checkKey(c))?.override ? { ...c, ask: [] } : c)) };
}

/** What each `check` gate's runs at the commits it judged read as, for `judgementReads`. */
async function checkRunReads(productId: string, j: Pick<ChainJudgement, "checks">, reads: ChainReads): Promise<unknown[]> {
  const runsOf = async (c: NonNullable<ChainJudgement["checks"]>[number]) => (await reads.releaseRunsAt(productId, c.repo, c.check, c.shas)).map((r) => [r.id, r.sha, r.state, r.waitsFor ?? null, r.startedAt, r.endedAt, r.incident ?? null, r.failedFiles?.length ?? null]);
  return Promise.all((j.checks ?? []).map(runsOf));
}

/** A Production approver's overrides of one version's gates on one target, through `reads`, the store's where absent. */
const overridesOn = (productId: string, target: string, version: string, reads: ChainReads = storeChainReads) => reads.overrides(productId, target, version);

/** One judged commit's line under the `verified` gate. */
export function judgedLine(c: JudgedCommit): string {
  return `${short(c.sha)} ${c.subject.slice(0, 80)} — ${HOW_WORDS[c.how]}${c.note ? `; ${c.note}` : ""}`;
}

/**
 * "11 verified at their Do, 1 is the lander's export of the store and 3 read
 * by the range review, 1 of which is the lander's regeneration of what its
 * checks handed back": every commit LEFT_TO_RANGE leaves to the range review
 * counts in the last figure, whatever its kind (AFK-2916).
 */
export function verifiedSummary(commits: { how: VerifiedHow }[]): string {
  const n = (how: VerifiedHow) => commits.filter((c) => c.how === how).length;
  const left = commits.filter((c) => LEFT_TO_RANGE[c.how]).length;
  const regenerated = n("regenerated");
  const be = (k: number) => (k === 1 ? "is" : "are");
  const parts = [
    n("do") ? `${n("do")} verified at ${n("do") === 1 ? "its" : "their"} Do` : "",
    n("export") ? `${n("export")} ${be(n("export"))} the lander's export of the store` : "",
    n("role") ? `${n("role")} passed by the roles before per-commit review retired` : "",
    left
      ? `${left} read by the range review${
          regenerated === 0 ? "" : `, ${regenerated === left ? "which" : `${regenerated} of which`} ${be(regenerated)} the lander's regeneration of what its checks handed back`
        }`
      : "",
  ].filter(Boolean);
  if (parts.length === 0) return "nothing to verify";
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** Each delivered range's commits, judged once per judgement. */
async function judgeDelivered(productId: string, d: DeliveredRanges, reads?: ChainReads): Promise<Map<string, JudgedCommit[]>> {
  const tips: RangeTips = new Map(d.ranges.map((r) => [r.repo, { git: r.git, tip: r.to }]));
  const out = new Map<string, JudgedCommit[]>();
  for (const r of d.ranges) out.set(r.repo, await judgeRange(productId, r.repo, r.git, r.range, tips, reads));
  return out;
}

/** The ranges a release Verify reads, each naming the commits no Verify read at their Do (AFK-1751). */
export function reviewedRanges(ranges: { repo: string; from: string; to: string; range: RangeCommit[] }[], of: Map<string, JudgedCommit[]>): ReviewedRange[] {
  return ranges
    .filter((r) => r.range.length > 0)
    .map((r) => {
      const unverified = (of.get(r.repo) ?? []).filter((c) => LEFT_TO_RANGE[c.how]).map((c) => ({ sha: c.sha, ...(c.note ? { note: c.note } : {}) }));
      return { repo: r.repo, from: r.from, to: r.to, commits: r.range.length, ...(unverified.length ? { unverified } : {}) };
    });
}

export interface DeliveredRanges {
  ranges: { repo: string; from: string; to: string; range: RangeCommit[]; git: string }[];
  /** Why the code the target runs at a pin can't be read, where it can't. */
  unread: string | null;
}

/**
 * The commits a delivery carries (AFK-1327): the version's own repo since
 * what the target ran before (`prior`), or the chain's baseline where that
 * isn't an ancestor, and the code it runs from another repo at the commit its
 * pin names. Read whole, however long, so no commit meets a gate unjudged
 * (AFK-2299). The one decider (AFK-4182): the `verified` and `range` gates
 * read a judgement's range by it, and the record of changes
 * (`change-record.ts`) each delivered delivery's. `git` is the bare copy of
 * the version's repo, `chain.repo`.
 */
export async function deliveryCarried(o: {
  slug: string;
  target: DeliveryTarget;
  chain: Pick<DeliveryChain, "repo" | "baseline">;
  git: string;
  version: string;
  prior: string | null;
}): Promise<DeliveredRanges> {
  const { slug, target, chain, git, version, prior } = o;
  const from = prior && (await isAncestor(git, prior, version)) ? prior : chain.baseline;
  const ranges: DeliveredRanges["ranges"] = [{ repo: chain.repo, from, to: version, range: await commitsBetween(git, from, version, null), git }];
  const source = targetSource(target);
  let unread: string | null = null;
  if (source) {
    const s = await sourceRange(slug, git, source, from, version);
    if (typeof s === "string") unread = s;
    else ranges.push({ ...s, git: bareRepoPath(slug, s.repo) });
  }
  return { ranges, unread };
}

/** Once per judgement, whichever of `verified` and `range` asks. */
function deliveredRanges(input: ChainInput, chain: DeliveryChain): Promise<DeliveredRanges> {
  const { product, target, version, prior, git } = input;
  return deliveryCarried({ slug: product.slug, target, chain, git, version, prior: prior?.version ?? null });
}

/** "4 commits since 44977b2 and 97 commits of afk since d7b2a2e". */
function countedLine(ranges: { repo: string; from: string; range: RangeCommit[] }[]): string {
  return ranges.map((r, i) => `${r.range.length} ${i ? `commit${r.range.length === 1 ? "" : "s"} of ${r.repo}` : `commit${r.range.length === 1 ? "" : "s"}`} since ${short(r.from)}`).join(" and ");
}

/**
 * What a judgement read of the store, as one string (AFK-1672): the chain,
 * the step's and the step before's deliveries, the overrides on the version,
 * the landings and the roles' past verdicts on the ranges it read
 * (`rangeReads`, AFK-3027), and what its tool,
 * floor, targets, journey and check gates read. It changes exactly when `judgeChain` on the
 * same version could read differently, bar the clock and App Store Connect,
 * so Releases keeps a judgement while this reads the same. Its chain,
 * deliveries, overrides, ranges, reviews and check runs are read through
 * `reads`, the store's where absent: a cold Releases read hands in the
 * chain reads its judgements share, so stamping each costs no statement of
 * its own, and each answer is what the store's own call would give
 * (AFK-11946).
 */
export async function judgementReads(input: Pick<ChainInput, "product" | "target" | "version">, j: ChainJudgement, reads: ChainReads = storeChainReads): Promise<string> {
  const { product, target, version } = input;
  const chain = (await reads.chains(product.id)).find((c) => c.name === j.chain.name) ?? null;
  const index = chain ? chain.spec.steps.findIndex((s) => s.target === target.name) : -1;
  const step = chain?.spec.steps[index];
  const targets = [target.name, ...(chain && index > 0 ? [chain.spec.steps[index - 1].target] : [])];
  // What the gates read of each record (AFK-8983): its delivery of this version, and the newest delivered there, which a later delivery moves.
  const [deliveries, overrides, ranges] = await Promise.all([
    Promise.all(targets.map(async (t) => [...(await ranOn(product.id, t, version, reads)), ...(await reads.newestDelivered(product.id, t))])),
    reads.overrides(product.id, target.name, version),
    Promise.all(j.ranges.map((r) => rangeReads(product.id, r.repo, r.shas, r.judged, reads))),
  ]);
  const gates = liveGates(step?.gates ?? []);
  const tools = await Promise.all(gates.filter((g) => g.gate === "tool").map((g) => listToolCalls(product.id, { tool: g.tool, step: g.step ?? target.name, state: "ok", limit: 1 })));
  const floors = gates.some((g) => g.gate === "floor") ? await listDeliveryTargets(product.id) : [];
  const reviews = j.rangeKey ? await reads.rangeReviewsTo(product.id, j.rangeKey.repo, j.rangeKey.to, j.chain.name) : [];
  // A measured gate reads the register and the installs' hours: a reading for a new hour moves an install's last.
  const measured = gates.some((g) => g.gate === "targets" || g.gate === "watched") ? await Promise.all([readQualityTargets(product.id), routeInstalls()]) : null;
  // The journey gates read journeys, their recordings, acceptances, redirects and replays.
  const journeys = gates.some((g) => g.gate === "journeys-accepted" || g.gate === "journeys-replayed") ? await journeyGateReads(product.id) : null;
  // A step before's own soak (AFK-5515) reads its rounds, its soak events and its place's readings and probes:
  // only where the judgement read one, which the policy it was judged by (in the keep's key) decides.
  const ownSoak = index > 0 && j.evidence.some((e) => e.key.startsWith("soak:"));
  const before = ownSoak ? chain!.spec.steps[index - 1].target : null;
  const arrived = before ? (deliveries[1].find((d) => d.state === "delivered" && d.version === version)?.finishedAt ?? null) : null;
  const soaked = before ? await soakReads(product.id, before, version, arrived, !journeys) : null;
  // A check gate's runs at the commits it judged (AFK-11878): a run starting, waiting for room, ending, or told of an incident changes its line.
  const checkRuns = await checkRunReads(product.id, j, reads);
  return JSON.stringify([
    chain && [chain.spec, chain.baseline, chain.repo],
    deliveries.map((ds) => ds.map((d) => [d.id, d.state, d.version, d.finishedAt])),
    overrides.map((o) => [o.id, o.gate]),
    ranges,
    tools.map((cs) => cs.map((c) => [c.id, c.state, c.step, c.endedAt])),
    floors.map((t) => [t.name, t.spec]),
    reviews.map((r) => [r.id, r.state, r.fixTodos]),
    measured,
    checkRuns,
    journeys,
    soaked,
  ]);
}

/**
 * What a step before's own soak reads, as `judgementReads` keeps it: its
 * events and re-soaks, its place's readings and its rounds unless the
 * journey gates already read them; and each probe as `soak.ts` judges it,
 * failing with its status, or read since the candidate arrived or was soaked
 * again, never its time, which moves each minute.
 */
async function soakReads(productId: string, place: string, version: string, arrived: string | null, rounds: boolean): Promise<unknown> {
  const [{ soakEventsOf }, { listPlaceProbes }, { resoaksOf }] = await Promise.all([import("../store/bound/soak-events"), import("../store/bound/place-readings"), import("../store/bound/resoaks")]);
  const [events, probes, register, installs, journeys, resoaks] = await Promise.all([
    soakEventsOf(productId, place, version),
    listPlaceProbes(productId),
    readQualityTargets(productId),
    routeInstalls(),
    rounds ? journeyGateReads(productId) : null,
    resoaksOf(productId, place, version),
  ]);
  // A re-soak moves where the probes are read from (AFK-12235).
  const from = arrived === null ? null : Math.max(Date.parse(arrived), ...resoaks.map((r) => Date.parse(r.startedAt)));
  return [
    events.map((e) => [e.id, e.state, e.endedAt]),
    resoaks.map((r) => [r.n, r.startedAt]),
    probes.filter((p) => p.target === place).map((p) => (p.failures > 0 ? [p.url, p.status, p.failingSince ?? p.at] : [p.url, from !== null && Date.parse(p.at) >= from])),
    register,
    installs,
    journeys,
  ];
}

/**
 * The floor gate's line (AFK-1142): the version's floor read at `from`, held
 * against the build the App Store sells of the target's app. Anything it
 * can't read fails closed; nothing on sale strands no store install.
 */
async function floorItem(productId: string, key: string, g: { target: string; from: string }, version: string, git: string): Promise<EvidenceItem> {
  const [file, dotted] = g.from.split("#");
  const shown = await run(tool("git"), ["show", `${version}:${file}`], { cwd: git });
  const floor = shown.ok ? valueAt(shown.stdout, dotted) : null;
  if (!shown.ok) return item(key, `floor: ${file} isn't in ${short(version)}, so its floor can't be read`, false);
  if (!floor || !/^\d+(\.\d+)*$/.test(floor)) return item(key, `floor: ${g.from} in ${short(version)} ${floor ? `is ${floor}, not a build number` : "names nothing"}`, false);
  const target = (await listDeliveryTargets(productId)).find((t) => t.name === g.target);
  if (target?.spec.kind !== "app-store") return item(key, `floor: ${g.target} is no longer an app-store target, so what the App Store sells can't be read`, false);
  const bundle = target.spec.bundleId;
  let live: string | null;
  try {
    live = await onSaleBuild(target.spec);
  } catch (e) {
    return item(key, `floor: what the App Store sells of ${bundle} couldn't be read (${(e as Error).message}), so a floor of ${floor} can't be judged`, false);
  }
  if (live === null) return item(key, `floor ${floor}: nothing of ${bundle} (${g.target}) is on sale on the App Store yet, so no store install is stranded`, true);
  const ok = compareBuildNumbers(floor, live) <= 0;
  return item(
    key,
    ok
      ? `floor ${floor}: the App Store sells build ${live} of ${bundle} (${g.target}), which it accepts`
      : `floor ${floor} is above build ${live}, which the App Store sells of ${bundle} (${g.target}): every store install would be refused until ${g.target}'s chain puts build ${floor} or later on sale`,
    ok,
    [`${g.from} at ${short(version)} reads ${floor}`],
  );
}

/**
 * The source repo's commits a delivery moves its target across (AFK-1327):
 * after the pin at `from` up to the pin at the version. A pin that moves back
 * runs code the target ran before, so its range is empty; one that can't be
 * read, or that moves sideways, fails closed with why.
 */
async function sourceRange(slug: string, git: string, source: TargetSource, from: string, version: string): Promise<{ repo: string; from: string; to: string; range: RangeCommit[] } | string> {
  const to = await pinAt(git, source, version);
  if (!to) return `${source.pin} at ${short(version)} names no commit of ${source.repo}, so what it runs can't be reviewed`;
  const before = await pinAt(git, source, from);
  if (!before) return `${source.pin} at ${short(from)} names no commit of ${source.repo}, so where its range starts can't be read`;
  const sgit = bareRepoPath(slug, source.repo);
  if (await isAncestor(sgit, to, before)) return { repo: source.repo, from: before, to, range: [] };
  if (!(await isAncestor(sgit, before, to))) return `${source.pin} moves ${source.repo} from ${short(before)} to ${short(to)}, which isn't after it, so its range can't be read`;
  return { repo: source.repo, from: before, to, range: await commitsBetween(sgit, before, to, null) };
}

/** Why the confirming call is refused, from evidence with an unmet line; null where every line is met. `chained` false: a target in no chain whose hosted targets (AFK-1141) are the only lines. */
export function unmetEvidence(target: string, evidence: EvidenceItem[], chained = true): string | null {
  // A reading that informs, staging's proof (AFK-9439), holds nothing.
  const unmet = evidence.filter((e) => !e.met && !e.informs);
  if (unmet.length === 0) return null;
  const overridable = unmet.some((e) => e.overridable);
  return `${target}'s ${chained ? "chain step" : "hosted targets"} ${chained ? "isn't" : "aren't"} met: ${unmet.map((e) => (e.key.startsWith("check:") ? `✗ ${lineWords(e)}` : e.label)).join("; ")}.${overridable ? " A Production approver may override a gate on its line on Releases, with a reason." : ""}`;
}

/** An evidence line as the tools say it (AFK-11878): a whole check's in its tool words, read back from its label, any other as its label. */
export function lineWords(e: Pick<EvidenceItem, "key" | "label">): string {
  return e.key.startsWith("check:") ? checkToolWords(e.label) : e.label;
}

/**
 * A step's rollback floors (AFK-11123): releases a target may not be rolled
 * back past, each with a line of why, declared beside its chain as a store
 * step's `contracts:` mark is declared beside its step (AFK-2607). A floor
 * is a commit of the step's own repo, or of the repo its target runs at a
 * pin (afk, for a hub). A move crosses it where what the target runs holds
 * the floor and the version doesn't: only a rollback can, so a forward
 * delivery is never read. A read that fails counts as crossed.
 *
 * What crossing one reads: whether `floor` is in `commit` of `repo` (null
 * where git can't say), and the commit a version pins, where the floor is of
 * the pinned repo.
 */
export interface FloorWorld {
  /** The step's own repo, whose commits versions are. */
  repo: string;
  contains: (repo: string, commit: string, floor: string) => Promise<boolean | null>;
  pinAt: (version: string) => Promise<string | null>;
}

/** A rollback, from what the target runs to the version. */
export interface FloorMove {
  version: string;
  running: string;
}

export const FLOOR_KEY = "rollback-floor:";

/**
 * The floors a rollback of `target` crosses, as
 * evidence that informs: unmet lines, one each, that afk's own rollback is
 * refused on and a person's Delivery shows as reasons. Empty where it crosses
 * none. The caller asks only for a rollback.
 */
export async function floorLines(target: string, floors: readonly RollbackFloor[], move: FloorMove, world: FloorWorld): Promise<EvidenceItem[]> {
  const pins = new Map<string, Promise<string | null>>();
  const pin = (v: string) => pins.get(v) ?? pins.set(v, world.pinAt(v)).get(v)!;
  const lines = await Promise.all(floors.map((f) => floorLine(target, f, move, { ...world, pinAt: pin })));
  return lines.filter((l): l is EvidenceItem => l !== null);
}

/** One floor's line where the rollback crosses it, or null where it doesn't. */
async function floorLine(target: string, f: RollbackFloor, { version, running }: FloorMove, world: FloorWorld): Promise<EvidenceItem | null> {
  const repo = f.repo ?? world.repo;
  const at = (v: string) => (repo === world.repo ? Promise.resolve(v) : world.pinAt(v));
  const read = async (v: string) => {
    const commit = await at(v);
    return commit ? world.contains(repo, commit, f.release) : null;
  };
  const holds = await read(running);
  if (holds === false) return null;
  const lacks = await read(version);
  if (lacks === true) return null;
  const of = repo === world.repo ? "" : ` of ${repo}`;
  const past = `goes past its floor ${short(f.release)}${of}`;
  const label = holds === null || lacks === null ? `git couldn't read whether a rollback of ${target} to ${short(version)} ${past}, so it counts as past it: ${f.why}` : `a rollback of ${target} to ${short(version)} ${past}: ${f.why}`;
  return { key: `${FLOOR_KEY}${f.release}`, label, met: false, overridable: false, informs: true };
}

/** Whether the move rolls the target back (`rollbackRead`), adding to `evidence` the line of each floor its step declares that the rollback crosses. */
async function rollbackWithFloors(input: ChainInput, chain: DeliveryChain, ran: Delivery[], evidence: EvidenceItem[]): Promise<{ ranBefore: boolean } | null> {
  const { product, target, version, prior, git } = input;
  const back = await rollbackRead(prior, ran, version, (a, b) => isAncestor(git, a, b));
  const floors = chain.spec.steps.find((s) => s.target === target.name)?.rollbackFloors ?? [];
  if (!back || floors.length === 0) return back;
  evidence.push(...(await floorLines(target.name, floors, { version, running: prior!.version }, input.floorWorld ?? gitFloorWorld(product.slug, chain.repo, git, target))));
  return back;
}

/** The floor lines a rollback crosses, among a delivery's evidence (AFK-11123). */
export const crossedFloors = (evidence: readonly EvidenceItem[] = []): EvidenceItem[] => evidence.filter((e) => e.key.startsWith(FLOOR_KEY) && !e.met);

/** Whether `floor` is an ancestor of `commit`, or null where git can't say: a commit this copy doesn't have reads so. */
async function gitContains(git: string, commit: string, floor: string): Promise<boolean | null> {
  const r = await run(tool("git"), ["merge-base", "--is-ancestor", floor, commit], { cwd: git });
  return r.code === 0 ? true : r.code === 1 ? false : null;
}

/** The floor world on the product's bare repos: `git` is the step's own repo's. */
export function gitFloorWorld(slug: string, repo: string, git: string, target: Pick<DeliveryTarget, "spec">): FloorWorld {
  const source = targetSource(target);
  return {
    repo,
    contains: (r, commit, floor) => gitContains(r === repo ? git : bareRepoPath(slug, r), commit, floor),
    pinAt: (v) => (source ? pinAt(git, source, v) : Promise.resolve(null)),
  };
}

/** The step's own target and the version its newest finished delivery put there, a rollback included, as a soak's build reads it (AFK-12718). */
function runningOn(target: DeliveryTarget, prior: Delivery | null): { target: string; version: string | null } {
  return { target: target.name, version: prior?.version ?? null };
}
