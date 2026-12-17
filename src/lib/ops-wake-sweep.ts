import { clearExpiryReview, expiryReviewsOwed, oweExpiryReview } from "./store/bound/expiries";
import { forgetOpsWake, markProposalWoken, recordOpsWake, unmarkProposalWoken } from "./store/bound/ops";
import { listProducts } from "./store/bound/products";
import { type DeliveryProposal, type OpsWake, type OpsWakeKind } from "./store/ops";
import { type Delivery } from "./domain/declared-tools";
import { type Product } from "./domain/products";
import { opsHeard, tellOpsManager, type OpsSettled, type OpsTell } from "./ops-tell";
import {
  CONFIRM_DELIVERY_WAKE_TASK,
  EXPIRY_REVIEW_WAKE_TASK,
  EXPIRY_WAKE_TASK,
  PREPARE_RELEASE_WAKE_TASK,
  PROPOSE_DELIVERY_WAKE_TASK,
  RELEASE_TRAIN_WAKE_TASK,
  RESTORE_REHEARSAL_WAKE_TASK,
  ROLLBACK_WAKE_TASK,
  SERVES_WAKE_TASK,
  TARGETS_BREACH_WAKE_TASK,
  prepareStagingTask,
  releaseHoldLiftedTask,
  releaseHoldPastTask,
  stagePreparedTask,
  promoteTask,
  installFailedTask,
  heldCallsTask,
  stageCandidateTask,
  stalledCandidateTask,
  heldPromotionTask,
  restageStoppedTask,
  spentHeldTask,
  stagingFreedTask,
  type PlatformText,
} from "./wakes";
import { platformTargetsWorld, targetsBreachesDue, targetsBreachesRead } from "./delivery/targets-gate";
import { expirySubject, platformOpsWorld, readExpiries, UNMANAGED_EXPIRY_SCHEDULE, readOpsPolicy, readRehearsal, readReleaseTrain, type OpsWorld } from "./ops-wakes";
import type { OpsPolicyReading } from "./ops-wakes-types";
import type { RollbackAct } from "./delivery/rollback";
import { promoteSince, promotionSubject, stalledSubject, type Promotion, type StaleStagingFence } from "./delivery/candidates";
import { FREES_BACK, freedSubject, type StepFrees } from "./delivery/staging-frees";
import { AFK_PROMOTION_JOB, afkLines, FAILED_TRY, promoteTry, PROMOTE_TRIES } from "./afk-jobs";
import type { ConfirmUnderWay, DueProposal, HeldCall, LiveAsking } from "./proposed-deliveries";
import type { SpentHeld } from "./proposed-deliveries-prepare";
import { incidentSubject, type PastHold, type ReleaseHold, type ReleaseHoldLift } from "./release-hold-words";
import type { InstallFailure } from "./release-train";
import type { OpsSchedule } from "./ops-schedule-types";
import type { ClockSpec } from "./clock";
import { withStamp, type ToldStamp } from "./told-stamp";
import { log } from "./log";

/**
 * The ops manager's scheduled wakes (AFK-440): a clock in `instrumentation.ts`'s
 * shape, beside the alert poll, waking `ops_manager` for a measured gate's
 * watch breach, the release train, the expiry register and the
 * restore-rehearsal schedule, each read from the accepted Ops policy's
 * `ops-schedule` block (`ops-wakes.ts` judges them).
 *
 * **One wake per product per tick**, in that order: a place that crossed
 * the Quality register's targets in a `targets` gate's watch (AFK-1752),
 * once per delivery; then on a hub an Install now that failed on the
 * prepared release, once per delivery and failed line (AFK-5422); then the proposal's (AFK-1925): an evaluation of the
 * ops manager's whose evidence is now met, once per delivery and once more
 * for each confirming call on it that came back held (AFK-8400), then targets a
 * landing changed, once per landing, then a staging step free for a new
 * candidate, its proposals at main's tip (AFK-5516), then a step after
 * staging whose gates are met, once per candidate and step and again after a
 * held call on its evaluation, then a staging candidate freed on a soak
 * reading, once per candidate and line (AFK-12803), then on a hub a
 * built release a waiting todo needs, once per build, or, where its chain
 * has a staging step, the newest built release once staging is free; then
 * on a hub a prepared release whose staging hasn't run its afk-deploy
 * commit, once per prepared delivery (AFK-6850); then train, then a candidate whose next step has held a day, once per
 * candidate and step, then the register's one review
 * (AFK-1139), then expiries, then rehearsal, then the one ask for the
 * policy's serving places (AFK-2876). The
 * review alone needs no accepted policy: it is owed once, from migration 83,
 * by every product whose register then held entries, and a product whose
 * register is empty by the time it comes round has it cleared unwoken.
 *
 * **Through the one door** (AFK-4905, on AFK-4671's terms): a live session
 * of the role that hears for it is told, a finishing one at its turn end,
 * and with none, or every live one full, the role is woken with the words.
 * What was not said this tick stays due, and the next tick says it to the
 * same session. `say` reads what is due when it runs, so a run held for a
 * turn end says what stands then, and `settled` stamps exactly what it
 * said, only once told or woken; a refusal stamps nothing, so nothing is
 * lost, and a session that never comes up puts the stamps back.
 *
 * **Five minutes**, the alert poll's grain: a promotion window is hours
 * wide, and a soak is a day.
 */
export const OPS_WAKE_SWEEP_MS = 5 * 60 * 1000;

/** What a tick needs beyond the readers' world — the suite scripts every one. */
export interface OpsWakeSweepWorld extends OpsWorld {
  listActiveProducts: () => Promise<Product[]>;
  recordOpsWake: (productId: string, kind: OpsWakeKind, subject: string | null, at?: string) => Promise<Pick<OpsWake, "id">>;
  /** A wake whose session never came up: its row goes (AFK-4905). */
  forgetOpsWake: (id: number) => Promise<void>;
  /** Words to the product's ops manager through the one door: `tellOpsManager`. */
  tell: OpsTell;
  expiryReviewsOwed: () => Promise<string[]>;
  clearExpiryReview: (productId: string) => Promise<void>;
  /** The review owed again from `at`, where its wake's session never came up (AFK-5305). */
  oweExpiryReview: (productId: string, at: string) => Promise<unknown>;
  /** Deliveries whose place crossed the Quality register's targets in its watch, unwoken (AFK-1752). */
  targetsBreaches: (product: Product, watchMs: number | null, now: Date) => Promise<string[]>;
  /**
   * afk's own rollback (AFK-5511): each breach in a watch that a
   * `rollback:` line licenses, acted on once, and what was done about each,
   * now or before. Read before the breach wake, which then says what afk did.
   */
  rollBack: (product: Product, schedule: OpsSchedule, now: Date) => Promise<RollbackAct[]>;
  /** The ops manager's evaluations due a wake to confirm (AFK-1925): `confirmDue`. */
  confirmsDue: (product: Product) => Promise<Delivery[]>;
  /** The proposals due a wake to evaluate: `proposalsDue`, a staging step's marked so (AFK-5516), and waiting on the session holding the release it was proposed for (AFK-9626). */
  proposalsDue: (product: Product) => Promise<DueProposal[]>;
  /** Main's tip on the repo a target delivers from, which a staging step's wake names as its candidate (AFK-5516). */
  mainTip: (product: Product, target: string) => Promise<string | null>;
  /**
   * Whether afk has stopped trying a step on a line that names it (AFK-9440): `PROMOTE_TRIES` of its own deliveries of it failed,
   * at the version, or since a proposal's landing. Its wakes then go to the ops manager as on any other line.
   */
  afkStopped: (product: Product, target: string, at: { version: string } | { since: string }) => Promise<boolean>;
  /** The staging fences afk's promotion evaluates again at main's tip (`staleStagingFences`, AFK-11285), read for the ones afk stopped trying (AFK-11802). */
  restageDue: (product: Product) => Promise<StaleStagingFence[]>;
  /** afk's own failed tries at a step at a version, newest first, at most `PROMOTE_TRIES`: what `afkStopped` counts, named in the wake for a restage afk stopped trying (AFK-11802). */
  afkFailedTries: (product: Product, target: string, at: { version: string }) => Promise<Delivery[]>;
  /** Each staging step's candidates freed on a soak reading since the step after it last took a version (`stagingFrees`, AFK-12803). */
  stagingFrees: (product: Product, now: Date) => Promise<StepFrees[]>;
  /** The steps after a staging step a candidate climbs to next: `promotions` (AFK-5516). */
  promotions: (product: Product, now: Date) => Promise<{ due: Promotion[]; stalled: Promotion[] }>;
  /**
   * Whether an evaluation a Promote names is already being confirmed or is
   * with the user (AFK-4844): a confirming call or an Install now press under
   * way on it, or a card or a question naming it standing (`holds`' `card`),
   * or its evaluator still mid-turn within its grace (AFK-8574), or a
   * question the role has out about it (AFK-7555). Its Promote waits, and
   * falls due at the next tick once none stands.
   */
  confirmHeld: (product: Product, deliveryId: string) => Promise<boolean>;
  /**
   * Whether a due step nobody has evaluated waits on the session that
   * delivered the step before at its version, still mid-turn within its
   * grace (`waitsOnDeliverer`, AFK-9220). Its Promote waits, and falls due
   * once that session is idle or ended, or the grace is out.
   */
  delivererHeld: (promotion: Promotion) => Promise<boolean>;
  /**
   * The last confirming call on an evaluation that came back held on lines a wait lifts, and the accepted
   * Delivery item it tried, or null (AFK-8400): `heldCallOf`. Its wakes count only from that call, and name the item.
   */
  heldCallOf: (product: Product, deliveryId: string) => Promise<HeldCall | null>;
  markProposalWoken: (productId: string, target: string, commit: string, at?: string) => Promise<void>;
  /** A proposal's woken mark put back, where it still reads `at`. */
  unmarkProposalWoken: (productId: string, target: string, commit: string, at: string) => Promise<unknown>;
  /**
   * On a hub, the built release a waiting todo needs, none has prepared and the prepared release doesn't already meet: `prepareDue`'s build;
   * or, where the release target's chain has a staging step, the newest built release once staging is free, with that staging target (AFK-5516).
   * `pastHold` names the hold and the incidents' landed commits that let it past, where they did (AFK-8150).
   */
  prepareDue: (product: Product) => Promise<{ build: string; staging: string | null; pastHold?: PastHold } | null>;
  /**
   * Whether `prepareDue`'s build waits on the ops manager's live sessions (`waitsOnRole`, AFK-9327): every one past the warm
   * ceiling and one mid-turn, within its grace. The tick then wakes nothing for the product, and the wake falls due once that
   * session is idle or ended, or the grace is out.
   */
  prepareHeld: (product: Product, build: string) => Promise<boolean>;
  /**
   * On a hub, the prepared release whose staging hasn't run its afk-deploy commit, unwoken for its delivery and with nothing holding
   * that staging target: `preparedStagingDue`, whichever session prepared it (AFK-6850).
   */
  preparedStagingDue: (product: Product) => Promise<{ deliveryId: string; commit: string; targets: string[] } | null>;
  /**
   * On a hub, whether afk prepares and stages its releases itself (AFK-9441): `lines`, the policy's lines that name afk,
   * hold both the release target's and that of the staging step before it. Its prepare and staging wakes then stay off
   * unless afk's try fails (`afkPrepareFailed`) or afk stops trying the staging step (`afkStopped`).
   */
  afkPrepares: (product: Product, lines: ReadonlyMap<string, unknown>) => Promise<boolean>;
  /** Whether afk tried to prepare this build and the try failed (`afkPrepareFailed`, AFK-9441): its prepare wake is the ops manager's again. */
  afkPrepareFailed: (product: Product, buildId: string) => Promise<boolean>;
  /** afk's own staging evaluation holding afk's prepare past its bound while a newer signed build stands (`afkSpentHeld`, AFK-14162). */
  spentHeld: (product: Product, lines: ReadonlyMap<string, unknown>, now: Date) => Promise<SpentHeld | null>;
  /** On a hub, the prepared release Install now failed on (AFK-5422): `installFailure`, woken once per its `subject`. */
  installFailed: (product: Product) => Promise<InstallFailure | null>;
  /** The ops manager's hold on new releases, where it has lifted and no wake has said so yet (AFK-5884): `readReleaseHold`. */
  releaseHoldLifted: (product: Product, now: Date) => Promise<{ hold: ReleaseHold; as: ReleaseHoldLift } | null>;
  /** The lifted hold's row gone once a wake has said so, only where it is still the one set at `setAt`. */
  dropReleaseHold: (productId: string, setAt: string) => Promise<unknown>;
  /** The row put back where that wake's session never came up. */
  restoreReleaseHold: (productId: string, hold: ReleaseHold) => Promise<void>;
}

/** Whether a session is live and mid-turn on this process, the leader, whose live map holds every session (AFK-8574). */
async function evaluatorMidTurn(): Promise<(sessionId: string) => boolean> {
  const [{ liveSessions }, { isMidTurn }] = await Promise.all([import("./live-sessions"), import("./domain/sessions")]);
  return (id) => {
    const live = liveSessions.get(id);
    return !!live && isMidTurn(live.status);
  };
}

/**
 * The questions on screen or out with a role in the live sessions of a role on a product, on this process, the leader,
 * whose live map holds every session's grill (AFK-7555).
 */
export async function liveAsking(): Promise<LiveAsking> {
  const { liveSessions } = await import("./live-sessions");
  return (productId, jobs) =>
    [...liveSessions.live.values()]
      .filter((s) => s.known?.altitude === "product" && s.known.attachId === productId && jobs.includes(s.known.job))
      .flatMap((s) => (s.grillState ? [s.grillState.current, ...s.grillState.upcoming] : []))
      .map((q) => ({ question: q.question, header: q.header ?? null }));
}

/** A confirming call or an Install now press under way on a delivery, on this process, which as the leader serves every call (AFK-4844). */
async function confirmUnderWay(): Promise<ConfirmUnderWay> {
  const [{ confirmingNow }, { pressUnderWay }] = await Promise.all([import("./delivery/deliver"), import("./release-train")]);
  return (id) => confirmingNow(id) !== null || pressUnderWay(id);
}

/** afk's own failed tries at a step, newest first, at most `PROMOTE_TRIES`: at a version, or since a landing. */
async function afkTries(product: Product, target: string, at: { version: string } | { since: string }): Promise<Delivery[]> {
  const { listDeliveries } = await import("./store/bound/deliveries");
  return await listDeliveries(product.id, { target, job: AFK_PROMOTION_JOB, state: [...FAILED_TRY], ...at, limit: PROMOTE_TRIES });
}

const managerWorld: OpsWakeSweepWorld = {
  ...platformOpsWorld,
  listActiveProducts: async () => await listProducts("active"),
  recordOpsWake,
  forgetOpsWake,
  expiryReviewsOwed,
  clearExpiryReview,
  oweExpiryReview,
  targetsBreaches: async (product, watchMs, now) => {
    const db = { ...(await import("./store/bound/chains")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/ops")) };
    return await targetsBreachesDue(product, watchMs, now, {
      ...platformTargetsWorld,
      listDeliveryChains: db.listDeliveryChains,
      listDeliveryTargets: db.listDeliveryTargets,
      listDeliveries: db.listDeliveries,
      opsWokenFor: db.opsWokenFor,
    });
  },
  rollBack: async (product, schedule, now) => {
    const db = { ...(await import("./store/bound/chains")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/ops")) };
    const breaches = await targetsBreachesRead(product, schedule.watchMs, now, {
      ...platformTargetsWorld,
      listDeliveryChains: db.listDeliveryChains,
      listDeliveryTargets: db.listDeliveryTargets,
      listDeliveries: db.listDeliveries,
      opsWokenFor: db.opsWokenFor,
    });
    if (breaches.length === 0) return [];
    const { platformRollbackWorld, rollBackBreaches } = await import("./delivery/rollback");
    return await rollBackBreaches(product, schedule, breaches, await platformRollbackWorld());
  },
  confirmsDue: async (product) => {
    const [{ confirmDue }, { evidenceNow }, db] = await Promise.all([import("./proposed-deliveries"), import("./delivery/deliver"), import("./store/bound/ops")]);
    return await confirmDue(product, { underWay: await confirmUnderWay(), evidenceNow: (p, d) => evidenceNow(p, d), woken: (id, since) => db.opsWokenFor(product.id, "confirm", id, since) }, { midTurn: await evaluatorMidTurn(), asking: await liveAsking() });
  },
  proposalsDue: async (product) => {
    const [{ proposalsDue }, { roundsRefused }] = await Promise.all([import("./proposed-deliveries"), import("./delivery/staging-rounds")]);
    return await proposalsDue(product, undefined, { refused: roundsRefused, midTurn: await evaluatorMidTurn() });
  },
  mainTip: async (product, target) => {
    const [{ getDeliveryTarget }, { bareOf }, { targetRepo }] = await Promise.all([import("./store/bound/deliveries"), import("./delivery/verdicts"), import("./delivery/target-repo")]);
    const t = await getDeliveryTarget(product.id, target);
    if (!t) return null;
    const [{ run, tool }, { mainRefOf }] = await Promise.all([import("./delivery/exec"), import("./main-ref")]);
    const git = await bareOf(product, targetRepo(t));
    const main = await mainRefOf(git);
    if (!main) return null;
    const r = await run(tool("git"), ["rev-parse", "--verify", `${main}^{commit}`], { cwd: git });
    return r.ok ? r.stdout.trim() : null;
  },
  afkStopped: async (product, target, at) => promoteTry(await afkTries(product, target, at), Date.now()) === "stopped",
  restageDue: async (product) => await (await import("./delivery/candidates")).staleStagingFences(product),
  afkFailedTries: afkTries,
  promotions: async (product, now) => {
    const [cand, { evidenceItemsNow }, { roundsRefused }, { listDeliveryChains }, { listDeliveryTargets }] = await Promise.all([
      import("./delivery/candidates"),
      import("./delivery/deliver"),
      import("./delivery/staging-rounds"),
      import("./store/bound/chains"),
      import("./store/bound/deliveries"),
    ]);
    const climbs = await cand.promotions(product, (p, step) => evidenceItemsNow(p, step), now.getTime());
    if (!climbs.stalled.length) return climbs;
    // A stalled candidate whose staging is free anyway, as after a crossing past its re-soaks, says so in its wake (AFK-12235).
    const [chains, targets] = await Promise.all([listDeliveryChains(product.id), listDeliveryTargets(product.id)]);
    const stalled = await Promise.all(
      climbs.stalled.map(async (p) => {
        const step = cand.stagingStepFor(chains, targets, p.from);
        const hold = step ? await cand.stagingHold(product, step, roundsRefused) : null;
        return hold?.free && hold.candidate?.version === p.version ? { ...p, stagingFree: hold.why } : p;
      }),
    );
    return { ...climbs, stalled };
  },
  stagingFrees: async (product, now) => {
    const { stagingFrees, storeStagingFreesWorld } = await import("./delivery/staging-frees");
    return await stagingFrees(product, now, await storeStagingFreesWorld());
  },
  confirmHeld: async (product, deliveryId) => {
    const { confirmHeld } = await import("./proposed-deliveries");
    return await confirmHeld(product, deliveryId, await confirmUnderWay(), { midTurn: await evaluatorMidTurn(), asking: await liveAsking() });
  },
  delivererHeld: async (promotion) => (await import("./proposed-deliveries")).waitsOnDeliverer(promotion, await evaluatorMidTurn(), Date.now()),
  heldCallOf: async (product, deliveryId) => await (await import("./proposed-deliveries")).heldCallOf(product, deliveryId),
  markProposalWoken,
  unmarkProposalWoken,
  prepareDue: async (product) => {
    const [{ prepareDue }, { evidenceItemsNow }, { roundsRefused }, releaseBuilds, deliveries, ops] = await Promise.all([
      import("./proposed-deliveries-prepare"),
      import("./delivery/deliver"),
      import("./delivery/staging-rounds"),
      import("./store/bound/release-builds"),
      import("./store/bound/deliveries"),
      import("./store/bound/ops"),
    ]);
    const db = { ...releaseBuilds, ...deliveries, ...ops };
    const builds = await db.trainBuilds(product.id);
    const prepared = async (b: { id: string; deliveryId: string | null }) => {
      if (!b.deliveryId) return false;
      const d = await db.getDelivery(b.deliveryId);
      return d?.state === "evaluated" || d?.state === "running" || d?.state === "delivered";
    };
    const due = await prepareDue(product, builds, { prepared, woken: (subject, since) => db.opsWokenFor(product.id, "prepare", subject, since), itemsNow: (p, d) => evidenceItemsNow(p, d), refused: roundsRefused, midTurn: await evaluatorMidTurn() });
    return due && { build: due.build.id, staging: due.staging, ...(due.pastHold ? { pastHold: due.pastHold } : {}) };
  },
  prepareHeld: async (product, build) => {
    const [{ waitsOnRole }, { liveRoles }, { isMidTurn }] = await Promise.all([import("./proposed-deliveries"), import("./role-sessions"), import("./domain/sessions")]);
    const lives = await liveRoles.findLiveRoleSessions({ altitude: "product", id: product.id }, "ops_manager");
    const read = await Promise.all(lives.map(async (live) => ({ hears: await liveRoles.hearsForRole(live, product.id, "ops_manager"), midTurn: isMidTurn(live.status) })));
    return waitsOnRole(build, read, Date.now());
  },
  preparedStagingDue: async (product) => {
    const [{ preparedStagingDue }, { trainBuilds }, { opsWokenFor }] = await Promise.all([
      import("./proposed-deliveries-prepare"),
      import("./store/bound/release-builds"),
      import("./store/bound/ops"),
    ]);
    const due = await preparedStagingDue(product, await trainBuilds(product.id), (id) => opsWokenFor(product.id, "prepare", id), await evaluatorMidTurn());
    return due && { deliveryId: due.deliveryId, commit: due.commit, targets: due.targets };
  },
  afkPrepares: async (product, lines) => {
    const [{ releaseTarget }, { afkPreparesHub }, { listDeliveryChains }, { listDeliveryTargets }] = await Promise.all([
      import("./release-target"),
      import("./delivery/candidates"),
      import("./store/bound/chains"),
      import("./store/bound/deliveries"),
    ]);
    const train = releaseTarget();
    if (!train || train.product !== product.slug || !lines.has(train.target)) return false;
    return afkPreparesHub(lines, await listDeliveryChains(product.id), await listDeliveryTargets(product.id), train.target);
  },
  afkPrepareFailed: async (product, buildId) => {
    const [{ afkPrepareFailed }, { getReleaseBuild }, { opsWokenFor }] = await Promise.all([import("./proposed-deliveries-prepare"), import("./store/bound/release-builds"), import("./store/bound/ops")]);
    const build = await getReleaseBuild(buildId);
    return !!build && (await afkPrepareFailed(build, (subject) => opsWokenFor(product.id, "prepare", subject)));
  },
  spentHeld: async (product, lines, now) => {
    const [{ afkSpentHeld }, { trainBuilds }] = await Promise.all([import("./proposed-deliveries-prepare"), import("./store/bound/release-builds")]);
    return await afkSpentHeld(product, await trainBuilds(product.id), lines, now.getTime());
  },
  installFailed: async (product) => await (await import("./release-train")).installFailure(product),
  releaseHoldLifted: async (product, now) => {
    const { readReleaseHold } = await import("./release-hold");
    const r = await readReleaseHold(product.id, now.getTime());
    return r?.lifted ? { hold: r.hold, as: r.lifted.as } : null;
  },
  dropReleaseHold: async (productId, setAt) => await (await import("./release-hold")).dropReleaseHold(productId, setAt),
  restoreReleaseHold: async (productId, hold) => await (await import("./release-hold")).restoreReleaseHold(productId, hold),
  tell: tellOpsManager,
};

/** A due wake: its label and task, and the subjects it stamps once it has gone out. */
interface DueWake {
  kind: OpsWakeKind;
  label: string;
  task: PlatformText;
  subjects: (string | null)[];
  /** The register's one review: cleared once it has gone out. */
  review?: boolean;
  /** The proposals it carries, marked woken once it has gone out (AFK-1925). */
  proposals?: DeliveryProposal[];
  /** The ops manager's lifted hold its words tell of, cleared once it has gone out (AFK-5884). */
  liftedHold?: ReleaseHold;
}

/**
 * A wake for a new release after the ops manager's hold lifted (AFK-5884):
 * its words say so, once, under its label as it stands.
 */
async function afterHold(product: Product, now: Date, world: OpsWakeSweepWorld, due: DueWake): Promise<DueWake> {
  const lifted = await world.releaseHoldLifted(product, now);
  return lifted ? { ...due, task: releaseHoldLiftedTask(due.task, lifted), liftedHold: lifted.hold } : due;
}

const REVIEW: DueWake = { kind: "review", label: "Expiry review", task: EXPIRY_REVIEW_WAKE_TASK, subjects: [null], review: true };

async function dueWakeFor(
  product: Product,
  now: Date,
  world: OpsWakeSweepWorld,
  reviewOwed: boolean,
): Promise<DueWake | null> {
  // On a product afk doesn't manage it holds the Working agreement and the expiry register, and operates nothing (AFK-2659).
  if (product.managed === false) {
    const expiries = (await readExpiries(product.id, UNMANAGED_EXPIRY_SCHEDULE, now, world)).filter((e) => e.due);
    return expiries.length > 0 ? { kind: "expiry", label: "Expiry", task: EXPIRY_WAKE_TASK, subjects: expiries.map(expirySubject) } : null;
  }
  const policy = await readOpsPolicy(product.id, world);
  if (policy.status !== "accepted") return reviewOwed ? REVIEW : await servesDue(product, policy, world);

  // A place that crossed its targets in a watch comes first: rolling back is harm stopped, by afk itself where a `rollback:` line licenses it (AFK-5511).
  // Read before afk acts, so a rollback that delivers at once still has its breach woken.
  const breaches = await world.targetsBreaches(product, policy.schedule?.watchMs ?? null, now);
  const acts = breaches.length && policy.schedule?.rollbacks.length ? await world.rollBack(product, policy.schedule, now) : [];
  if (breaches.length > 0) {
    if (acts.some((a) => breaches.includes(a.breach))) return { kind: "targets", label: "Rolled back", task: ROLLBACK_WAKE_TASK, subjects: breaches };
    return { kind: "targets", label: "Targets breach", task: TARGETS_BREACH_WAKE_TASK, subjects: breaches };
  }

  // An Install now that failed (AFK-5422): the release a person would press next can't install, so it comes before new work.
  const install = await world.installFailed(product);
  if (install && !(await world.opsWokenFor(product.id, "install", install.subject))) {
    return { kind: "install", label: "Install now failed", task: installFailedTask({ productName: product.name, ...install }), subjects: [install.subject] };
  }

  // Where a target's line names afk, afk proposes, promotes and confirms there itself (AFK-9440): those wakes leave it out.
  const byAfk = afkLines(policy);
  // What work waits on (AFK-1925): finishing an evaluation before starting another.
  const ready = await world.confirmsDue(product);
  // afk's own evaluation reaches the role only where it is held for a person, whose Delivery only a session's confirming call puts.
  const confirms = ready.filter((d) => d.job !== AFK_PROMOTION_JOB);
  const heldByAfk = ready.filter((d) => d.job === AFK_PROMOTION_JOB);
  if (confirms.length === 0 && heldByAfk.length > 0) {
    return {
      kind: "confirm",
      label: "Delivery ready",
      task: heldPromotionTask({ productName: product.name, held: heldByAfk.map((d) => ({ target: d.target, version: d.version, deliveryId: d.id, judgement: d.judgement })) }),
      subjects: heldByAfk.map((d) => d.id),
    };
  }
  if (confirms.length > 0) {
    // One whose confirming call came back held is named, with its accepted item, so the identical call spends that Accept (AFK-8400).
    const held = await heldCalls(product, world, confirms.map((d) => d.id));
    return { kind: "confirm", label: "Delivery ready", task: heldCallsTask(CONFIRM_DELIVERY_WAKE_TASK, held), subjects: confirms.map((d) => d.id) };
  }
  // A step afk has stopped trying (AFK-9440) is the ops manager's again.
  const due: DueProposal[] = [];
  for (const p of await world.proposalsDue(product)) if (!byAfk.has(p.target) || (await world.afkStopped(product, p.target, { since: p.landedAt }))) due.push(p);
  const proposals = due.filter((p) => !p.staging);
  if (proposals.length > 0) {
    return { kind: "propose", label: "Delivery proposed", task: PROPOSE_DELIVERY_WAKE_TASK, subjects: proposals.map((p) => `${p.target}@${p.commit}`), proposals };
  }
  // A staging step free for a new candidate (AFK-5516): main's tip, named in the words.
  const staging = due.filter((p) => p.staging);
  if (staging.length > 0) {
    const candidates: { target: string; tip: string }[] = [];
    for (const target of [...new Set(staging.map((p) => p.target))]) candidates.push({ target, tip: (await world.mainTip(product, target)) ?? staging.find((p) => p.target === target)!.commit });
    const wake: DueWake = { kind: "propose", label: "Candidate for staging", task: stageCandidateTask({ productName: product.name, candidates }), subjects: staging.map((p) => `${p.target}@${p.commit}`), proposals: staging };
    return staging.some((p) => p.release) ? await afterHold(product, now, world, wake) : wake;
  }
  // A step after staging whose gates are all met, once per candidate and step (AFK-5516).
  const climbs = await world.promotions(product, now);
  // Then a candidate staging freed on a soak reading, once per candidate and line (AFK-12803): afk stages a newer build by itself, so nothing else tells of it.
  const climbed = (await promoteWake(product, world, byAfk, climbs.due)) ?? (await freedWake(product, world, now));
  if (climbed) return climbed;
  // Where afk prepares and stages the hub's releases itself (AFK-9441), these two wakes come only once afk's own try fails.
  const afkPrepares = await world.afkPrepares(product, byAfk);
  const read = await world.prepareDue(product);
  const prepare = read && (!afkPrepares || (await world.afkPrepareFailed(product, read.build))) ? read : null;
  // A session past the warm ceiling, mid-turn, may be preparing it on no wake: nothing wakes beside it within its grace (AFK-9327).
  if (prepare && (await world.prepareHeld(product, prepare.build))) return null;
  if (prepare) {
    // A build past a standing hold says why, and stamps each incident's commit, so the next build carrying it stays held (AFK-8150).
    const past = prepare.pastHold;
    const said = (task: PlatformText) => (past ? releaseHoldPastTask(task, past) : task);
    const subjects = [prepare.build, ...(past?.incidents.map(incidentSubject) ?? [])];
    if (prepare.staging) return await afterHold(product, now, world, { kind: "prepare", label: "Candidate for staging", task: said(prepareStagingTask({ productName: product.name, staging: prepare.staging, held: !!past })), subjects });
    return await afterHold(product, now, world, { kind: "prepare", label: "Release to prepare", task: said(PREPARE_RELEASE_WAKE_TASK), subjects });
  }
  // A prepared release waiting on staging, once per prepared delivery, whichever session prepared it (AFK-6850).
  const stage = await world.preparedStagingDue(product);
  if (stage && (!afkPrepares || (await world.afkStopped(product, stage.targets[0], { version: stage.commit })))) {
    return { kind: "prepare", label: "Staging for a prepared release", task: stagePreparedTask({ productName: product.name, targets: stage.targets, commit: stage.commit }), subjects: [stage.deliveryId] };
  }
  const train = await readReleaseTrain(product, now, world);
  if (train.due && train.candidate) {
    return { kind: "train", label: "Release train", task: RELEASE_TRAIN_WAKE_TASK, subjects: [train.candidate.build] };
  }
  const held = await stalledWake(product, world, { now, byAfk, stalled: climbs.stalled });
  if (held) return held;
  if (reviewOwed) return REVIEW;
  const expiries = (await readExpiries(product.id, policy.schedule, now, world)).filter((e) => e.due);
  if (expiries.length > 0) {
    return { kind: "expiry", label: "Expiry", task: EXPIRY_WAKE_TASK, subjects: expiries.map(expirySubject) };
  }
  if ((await readRehearsal(product.id, policy, now, world)).due) {
    return { kind: "rehearsal", label: "Restore rehearsal", task: RESTORE_REHEARSAL_WAKE_TASK, subjects: [null] };
  }
  return await servesDue(product, policy, world);
}

/**
 * The wake for what stands still on a line, told once: a staging fence afk
 * stopped evaluating again at main (AFK-11802), whose production fence
 * waits for it held and never stalled, so this is its one wake; else a
 * candidate whose next step has held a day (AFK-5516).
 */
async function stalledWake(product: Product, world: OpsWakeSweepWorld, line: { now: Date; byAfk: ReadonlyMap<string, unknown>; stalled: Promotion[] }): Promise<DueWake | null> {
  const restages = await restagesStopped(product, line.now, world, line.byAfk);
  if (restages.length > 0) {
    return { kind: "stalled", label: "Restage stopped", task: restageStoppedTask({ productName: product.name, restages }), subjects: restages.map((r) => restageSubject(r.target, r.version)) };
  }
  const spent = await spentHeldWake(product, world, line);
  if (spent) return spent;
  const stalled: Promotion[] = [];
  for (const p of line.stalled) if (!(await world.opsWokenFor(product.id, "stalled", stalledSubject(p)))) stalled.push(p);
  return stalled.length > 0 ? { kind: "stalled", label: "Candidate held", task: stalledCandidateTask({ productName: product.name, stalled }), subjects: stalled.map(stalledSubject) } : null;
}

/** afk's prepare held behind its own spent staging evaluation (AFK-14162), told once per evaluation under kind `stalled`. */
async function spentHeldWake(product: Product, world: OpsWakeSweepWorld, line: { now: Date; byAfk: ReadonlyMap<string, unknown> }): Promise<DueWake | null> {
  const held = await world.spentHeld(product, line.byAfk, line.now);
  if (!held || (await world.opsWokenFor(product.id, "stalled", spentSubject(held.deliveryId)))) return null;
  return { kind: "stalled", label: "Release held", task: spentHeldTask({ productName: product.name, ...held }), subjects: [spentSubject(held.deliveryId)] };
}

/** afk's own spent staging evaluation's subject on `ops_wakes`, under kind `stalled` (AFK-14162): once per evaluation. */
export const spentSubject = (deliveryId: string): string => `spent:${deliveryId}`;

/** The Promote wake for each step after staging whose gates are all met (AFK-5516), once per candidate and step, or null. */
async function promoteWake(product: Product, world: OpsWakeSweepWorld, byAfk: ReadonlyMap<string, unknown>, due: Promotion[]): Promise<DueWake | null> {
  const promote: Promotion[] = [];
  for (const p of due) {
    // A step the ops manager already evaluated, as its prepare of a hub's release does, stays its own to confirm; afk's prepare (AFK-9441) is afk's evaluation.
    if (byAfk.has(p.target) && !p.evaluated && !(await world.afkStopped(product, p.target, { version: p.version }))) continue;
    // An evaluation being confirmed, or with the user, is never named again meanwhile (AFK-4844).
    if (p.evaluated && (await world.confirmHeld(product, p.evaluated))) continue;
    // Nor, unevaluated, while the session whose delivery of the step before made it due is mid-turn within its grace (AFK-9220).
    if (!p.evaluated && (await world.delivererHeld(p))) continue;
    // Once more for each confirming call on it that came back held (AFK-8400), and after each hold on it ends (AFK-7776).
    const since = promoteSince(p, p.evaluated ? ((await world.heldCallOf(product, p.evaluated))?.at ?? null) : null);
    if (!(await world.opsWokenFor(product.id, "promote", promotionSubject(p), since))) promote.push(p);
  }
  if (promote.length === 0) return null;
  const held = await heldCalls(product, world, promote.flatMap((p) => (p.evaluated ? [p.evaluated] : [])));
  return { kind: "promote", label: "Promote", task: heldCallsTask(promoteTask({ productName: product.name, promotions: promote }), held), subjects: promote.map(promotionSubject) };
}

/**
 * The wake for each candidate staging freed on a soak reading not yet told
 * (AFK-12803), with the run of frees on its line since the step after staging
 * last took a version. Under kind `stalled`, by `freedSubject`, so a candidate
 * replaced within the day is told once per line, never as *Candidate held*.
 */
async function freedWake(product: Product, world: OpsWakeSweepWorld, now: Date): Promise<DueWake | null> {
  const steps = (await world.stagingFrees(product, now)).map((s) => ({ ...s, fresh: s.frees.filter((f) => f.why !== null), cap: s.capped ? FREES_BACK : null }));
  const fresh = steps.flatMap((s) => s.fresh);
  if (fresh.length === 0) return null;
  return { kind: "stalled", label: "Staging freed", task: stagingFreedTask({ productName: product.name, steps: steps.filter((s) => s.fresh.length > 0) }), subjects: fresh.map(freedSubject) };
}

/** A restage afk stopped trying's subject on `ops_wakes`, under kind `stalled` (AFK-11802): once per fence and main's tip, apart from a stalled candidate's `<target>@<version>`. */
export const restageSubject = (target: string, version: string): string => `restage:${target}@${version}`;

/**
 * The most a try's reason takes of the restage wake, in characters: a failed
 * run's last output line can be a long log line, and the wake names up to
 * `PROMOTE_TRIES` tries a fence, so 300 keeps a reason to a sentence or two
 * and the three to about a screen, while each try's whole output stays one
 * `list_deliveries` call away, as the wake says.
 */
export const TRY_WHY_MAX = 300;

/** What a failed try of afk's says went wrong: a refusal's judgement, or the last line of what a run that failed printed, else its judgement. */
export function tryWhy(d: Pick<Delivery, "state" | "output" | "judgement">): string {
  const tail = d.state === "refused" ? null : (d.output ?? "").trimEnd().split("\n").pop()?.trim() || null;
  const why = tail ?? d.judgement ?? "no reason recorded";
  return why.length > TRY_WHY_MAX ? `${why.slice(0, TRY_WHY_MAX - 1)}…` : why;
}

/**
 * Each staging fence on a line naming afk whose restage afk stopped trying at main's tip (AFK-11802): `PROMOTE_TRIES`
 * of afk's own deliveries of it there failed (`promoteTry`), and no wake has named that fence at that tip, with each try.
 */
async function restagesStopped(product: Product, now: Date, world: OpsWakeSweepWorld, byAfk: ReadonlyMap<string, unknown>) {
  const out: { target: string; version: string; why: string; tries: { deliveryId: string; state: string; at: string; why: string }[] }[] = [];
  for (const f of await world.restageDue(product)) {
    if (!byAfk.has(f.target)) continue;
    // At the tip afk's restage evaluates, so a newer commit on main counts its tries afresh.
    const version = (await world.mainTip(product, f.target)) ?? f.version;
    const tries = await world.afkFailedTries(product, f.target, { version });
    if (promoteTry(tries, now.getTime()) !== "stopped" || (await world.opsWokenFor(product.id, "stalled", restageSubject(f.target, version)))) continue;
    out.push({ target: f.target, version, why: f.why, tries: tries.map((d) => ({ deliveryId: d.id, state: d.state, at: d.finishedAt ?? d.createdAt, why: tryWhy(d) })) });
  }
  return out;
}

/** The held confirming calls on these evaluations, each with its delivery's id (AFK-8400). */
async function heldCalls(product: Product, world: OpsWakeSweepWorld, ids: string[]): Promise<(HeldCall & { deliveryId: string })[]> {
  const out: (HeldCall & { deliveryId: string })[] = [];
  for (const deliveryId of ids) {
    const held = await world.heldCallOf(product, deliveryId);
    if (held) out.push({ ...held, deliveryId });
  }
  return out;
}

/**
 * The one ask for the places a product serves people from (AFK-2876): due
 * where the accepted policy has no `serves:` line, a policy with no
 * ops-schedule block included, until it has gone out once. Last of all,
 * since nothing waits on it.
 */
async function servesDue(product: Product, policy: OpsPolicyReading, world: OpsWakeSweepWorld): Promise<DueWake | null> {
  if (policy.status !== "accepted" && policy.status !== "no-schedule") return null;
  if (policy.schedule && (policy.schedule.serves.length > 0 || policy.schedule.servesNone)) return null;
  if (await world.lastOpsWake(product.id, "serves")) return null;
  return { kind: "serves", label: "Serving places", task: SERVES_WAKE_TASK, subjects: [null] };
}

/**
 * What is due on a product at `at`: its one wake, or null. A review owed
 * on a register now empty is cleared unwoken here, so a run held for a
 * turn end clears it too.
 */
async function readDue(product: Product, at: Date, world: OpsWakeSweepWorld, reviewOwed: boolean): Promise<DueWake | null> {
  if (reviewOwed && (await world.listExpiries(product.id)).length === 0) {
    await world.clearExpiryReview(product.id);
    reviewOwed = false;
  }
  return await dueWakeFor(product, at, world, reviewOwed);
}

/**
 * The wake as its event names it (AFK-4905): its kind and subjects, since
 * `ops_wakes` keeps no session, and what `settled` stamps for it at `at`
 * (AFK-5305), which a restart's boot sweep puts back where its session never
 * reached a first turn.
 */
const opsWakeEvent = (due: DueWake, at: Date) => {
  const proposals = (due.proposals ?? []).map((p) => ({ target: p.target, commit: p.commit }));
  const told: ToldStamp = { kind: "ops-wake", wake: due.kind, subjects: due.subjects, at: at.toISOString(), proposals, review: !!due.review };
  return withStamp("ops_wake", { kind: due.kind, subjects: due.subjects }, told);
};

/**
 * One tick over every active product with the ops manager on. A product
 * without the role is skipped before anything is read, as the alert poll
 * skips one; so is a policy not accepted, whose block nothing acts on.
 */
export async function sweepOpsWakes(
  now: Date = new Date(),
  world: OpsWakeSweepWorld = managerWorld,
  log: (msg: string) => void = () => {},
): Promise<void> {
  const reviews = new Set(await world.expiryReviewsOwed());
  for (const product of await world.listActiveProducts()) {
    if (!product.rolesOn.includes("ops_manager")) continue;
    let due: DueWake | null;
    try {
      due = await readDue(product, now, world, reviews.has(product.id));
    } catch (e) {
      log(`ops wakes: reading ${product.name} failed: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    if (!due) continue;
    await tellProduct(product, due, world, now, log);
  }
}

/**
 * Say the product's due wake through the one door (AFK-4905). Within the
 * tick `say` says the wake the tick read; a run held for a turn end reads
 * again, at the clock, what is due then, and hands its label back to title
 * a wake. `settled` stamps exactly what that `say` said, once told or
 * woken, and puts the stamps back should the session never come up.
 */
async function tellProduct(product: Product, first: DueWake, world: OpsWakeSweepWorld, now: Date, log: (msg: string) => void): Promise<void> {
  let ticking = true;
  let said: { due: DueWake; at: Date } | null = null;
  let stamped: { at: string; wakes: Pick<OpsWake, "id">[]; proposals: DeliveryProposal[]; review: boolean; liftedHold?: ReleaseHold } | null = null;
  const result = await world.tell(
    product.id,
    { key: "ops-wake", label: first.label, scheduled: true },
    async () => {
      const at = ticking ? now : new Date();
      const due = ticking ? first : await readDue(product, at, world, (await world.expiryReviewsOwed()).includes(product.id));
      said = due ? { due, at } : null;
      return due ? { message: due.task, event: opsWakeEvent(due, at), label: due.label } : null;
    },
    async (r: OpsSettled) => {
      if ("refused" in r && r.refused === "start-failed") {
        // The session these words woke or were told to never came up: the wake goes again (AFK-4905).
        const s = stamped;
        stamped = null;
        if (!s) return;
        for (const w of s.wakes) await world.forgetOpsWake(w.id);
        for (const p of s.proposals) await world.unmarkProposalWoken(product.id, p.target, p.commit, s.at);
        if (s.review) await world.oweExpiryReview(product.id, s.at);
        if (s.liftedHold) await world.restoreReleaseHold(product.id, s.liftedHold);
        log(`ops wakes: ${product.name}'s ops manager never came up, so its wake goes again`);
        return;
      }
      const s: { due: DueWake; at: Date } | null = said;
      said = null;
      if ("refused" in r) {
        log(`ops wakes: ${product.name} is due a ${first.label.toLowerCase()} wake (${r.refused}) — retrying next tick`);
        return;
      }
      if (!s || !opsHeard(r)) return;
      const at = s.at.toISOString();
      const wakes: Pick<OpsWake, "id">[] = [];
      for (const subject of s.due.subjects) wakes.push(await world.recordOpsWake(product.id, s.due.kind, subject, at));
      if (s.due.review) await world.clearExpiryReview(product.id);
      for (const p of s.due.proposals ?? []) await world.markProposalWoken(product.id, p.target, p.commit, at);
      if (s.due.liftedHold) await world.dropReleaseHold(product.id, s.due.liftedHold.setAt);
      stamped = { at, wakes, proposals: s.due.proposals ?? [], review: !!s.due.review, liftedHold: s.due.liftedHold };
      const label = s.due.label.toLowerCase();
      log("told" in r ? `ops wakes: told the live ops_manager ${r.told} on ${product.name} of a ${label}` : `ops wakes: woke ops_manager ${r.woke ?? "(quietly)"} on ${product.name} for ${label}`);
    },
  );
  ticking = false;
  if ("held" in result) log(`ops wakes: ${product.name}'s ops manager is finishing, so its ${first.label.toLowerCase()} wake is said at its turn end`);
}

/** The sweep's clock, started from `instrumentation.ts` beside the others. */
export const opsWakeClock: ClockSpec = {
  name: "ops wake sweep",
  everyMs: OPS_WAKE_SWEEP_MS,
  tick: (now) => sweepOpsWakes(now, managerWorld, log.said("ops-wake-sweep")),
};
