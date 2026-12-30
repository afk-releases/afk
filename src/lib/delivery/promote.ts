import type { Delivery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { OpsPolicyReading } from "../ops-wakes-types";
import type { OpsSchedule } from "../ops-schedule-types";
import type { DeliveryRule } from "../ops-schedule-types";
import type { DueProposal } from "../proposed-deliveries";
import type { AfkPrepare } from "../proposed-deliveries-prepare";
import type { Promotion, StaleStagingFence } from "./candidates";
import { AFK_PROMOTION, AFK_PROMOTION_JOB, type DeliveryAsker, type personsReasons, type VerdictAsk, type VerdictStanding } from "./gate";

/** The turn's reasons a change set is a person's (`personsReasons` in `gate.ts`). */
type PersonsReasons = ReturnType<typeof personsReasons>;
import { afkLines, FAILED_TRY, HELD, promoteTry, PROMOTE_TRIES, VERDICT_WAIT } from "../afk-jobs";
import { heldReasons } from "./afk-holds";

export { afkLines, HELD, heldPromotions, PROMOTE_CLOCK, VERDICT_WAIT } from "../afk-jobs";
import { log } from "../log";

/**
 * afk delivering a chain's next step by itself (AFK-9440, part 4 of
 * AFK-9415's plan): the lander's counterpart from main to production. Where
 * the accepted Ops policy's `deliver:` line for a target names `afk`, what
 * the ops manager was woken to do there is afk's own, with no session:
 *
 * - **A proposal due after a landing** (`proposalsDue`): evaluated at its
 *   commit, or at main's tip on a staging step, as the candidate wake named.
 * - **A promotion due** (`promotions`): the step after staging, evaluated at
 *   the version the step before runs, once every gate of it is met.
 * - **A staging fence's stale render** (`staleStagingFences`, AFK-11285):
 *   evaluated at main's tip once its candidate rendered a chart its hub no
 *   longer names, so the production fence after it takes a render staging ran.
 * - **A prepared release staging hasn't run** (`preparedStagingDue`, AFK-9441):
 *   the first staging step owed the prepared commit, evaluated at it, where
 *   the lines of both that step and the release target name afk.
 * - **A hub's newest signed build** (`afkPrepareDue`, AFK-9441): prepared by
 *   the release train's own prepare, as the ops manager's prepare wake asked,
 *   where both those lines name afk; once per build, and a failed try goes
 *   back to that wake, as does a build adding a store step whose contracts
 *   mark a place doesn't meet yet.
 * - **afk's own evaluations**, each tick: confirmed once their evidence reads
 *   met, as the ops manager's confirm wake did; one in the release target's
 *   cluster waits while a release is being prepared (AFK-9992), so a prepare
 *   started in the same tick evaluates the release target before it runs.
 *   One whose evidence, judged afresh, asks for what only an evaluating call
 *   starts (`evaluationAsks`, AFK-12481) is evaluated again at its version,
 *   as a try like any other; where that is refused or the tries are spent,
 *   the ops manager is told once.
 *
 * An evaluation whose target's kind runs it past the tick (`evaluatesOffTick`,
 * AFK-13895), as a registry copy's release-image scan does for most of an
 * hour, is started and left running: the tick goes on to every other step
 * and product, its delivery records how it ends, and nothing acts on that
 * step again, in this tick or a later one, until it has ended. Every other
 * evaluation is awaited in its tick, so a tick still acts in the order below.
 *
 * Each goes through `deliver.ts`'s evaluate and confirm under job
 * `afk_promotion`, so the gate judges it as it judges every delivery: the
 * kill switch, the line, the cluster queue (AFK-2419), the target's holds
 * and its chain step's gates. A change set the turn would put to a person
 * (`personsReasons`, or a line with `ask`) is never confirmed by afk: it stays
 * evaluated with a judgement that starts `HELD`, and the ops manager is woken
 * once to confirm it, whose call puts the Delivery to the user.
 *
 * What a role judges in place of the user (AFK-9443) is asked for first:
 * the evaluation stays evaluated with a judgement that starts
 * `VERDICT_WAIT`, which no ops manager wake reads, and afk confirms it at a
 * tick after each verdict approves. A decline refuses it. Only what is still
 * the user's then (a data delete, or a line with `ask`) is held for them.
 */


/** What afk did about one target this tick. */
export interface PromoteAct {
  target: string;
  version: string;
  /** `evaluated`: evaluated now, confirmed on a later tick once its evidence is met; `evaluating`: its evaluation started and runs past the tick, its own line logged when it ends; `going`: confirmed; `held`: a person's, or a hub build handed to the ops manager's prepare wake; `refused`/`failed`: on the record; `preparing`: a hub build's prepare started, `version` its sha. */
  state: "evaluated" | "evaluating" | "going" | "held" | "refused" | "failed" | "preparing";
  deliveryId: string | null;
  why: string;
}

/** One act's `promote` line in the server's log. */
export function promoteLine(product: Product, a: PromoteAct): string {
  return `${product.slug}/${a.target} at ${a.version.slice(0, 7)}: afk's promotion ${a.state}${a.deliveryId ? ` (delivery ${a.deliveryId})` : ""}: ${a.why}`;
}

/** afk's evaluations running past their tick, as `<product id>/<target>`: on globalThis, so both bundles read one (Verification standard 2.15). */
const g = globalThis as unknown as { __afkPromoteOffTick?: Set<string> };
export const evaluationsOffTick = (): Set<string> => (g.__afkPromoteOffTick ??= new Set());

export interface PromoteWorld {
  policy: (product: Product) => Promise<OpsPolicyReading>;
  /** The proposals due after a landing (`proposalsDue`). */
  proposalsDue: (product: Product) => Promise<DueProposal[]>;
  /** Main's tip on the repo the target delivers from: a staging step's candidate. */
  mainTip: (product: Product, target: string) => Promise<string | null>;
  /** A proposal acted on, so it isn't due again. */
  markProposalDone: (productId: string, target: string, commit: string) => Promise<void>;
  /** The steps after staging that are due (`promotions`). */
  promotionsDue: (product: Product) => Promise<Promotion[]>;
  /** The staging fences whose candidate rendered a chart their hub no longer names (`staleStagingFences`), read after the proposals this tick evaluated. */
  restageDue: (product: Product) => Promise<StaleStagingFence[]>;
  /** On a hub, the prepared release staging hasn't run (`preparedStagingDue`): its commit, the staging steps owed it in chain order, and the release target. */
  preparedStagingDue: (product: Product) => Promise<{ commit: string; targets: string[]; release: string } | null>;
  /** On a hub, the newest build afk prepares now, where both lines name afk (`afkPrepareDue`). */
  prepareDue: (product: Product, lines: ReadonlyMap<string, DeliveryRule>) => Promise<AfkPrepare | null>;
  /** Stamp the build handed back, afk's try at the build, and the incidents' commits that took it past, then start the release train's prepare as afk, where there is a build; throws where the prepare is refused at once. */
  prepare: (product: Product, due: AfkPrepare) => Promise<void>;
  /** Whether a release is being prepared (`releasePrep().step` or `afkClaim`) and `target` is the release target or a mate in its cluster, whose delivery would refuse the prepare's evaluation (AFK-9992). */
  preparing: (product: Product, target: string) => Promise<boolean>;
  /** afk's own evaluations still waiting on a confirming call, newest first. */
  ownEvaluations: (productId: string) => Promise<Delivery[]>;
  /** What the turn would put to a person or a role in it, read as the turn reads it for afk (`personsReasonsNow`), or a string where it can't be read. */
  personsReasons: (product: Product, d: Delivery, rule: DeliveryRule) => Promise<PersonsReasons | string>;
  /** Where each verdict its change set needs stands (`verdictStandings`, AFK-9443). */
  verdictStandings: (product: Product, d: Delivery, asks: VerdictAsk[]) => Promise<VerdictStanding[]>;
  /** Ask for each verdict where none stands on exactly this change set (`askVerdicts`): what afk records it waits on. */
  askVerdicts: (product: Product, d: Delivery, asks: VerdictAsk[]) => Promise<string>;
  /** Whether each verdict is still asked on exactly this change set (`verdictsOpen`): false sends afk's held evaluation to ask again (AFK-10963). */
  verdictsOpen: (product: Product, d: Delivery, asks: VerdictAsk[]) => Promise<boolean>;
  /** Why its evidence is unmet now, or null where every line is met, and while unmet the line of what only an evaluating call starts and nothing has (`evidenceAsksNow`, AFK-12481). */
  evidenceNow: (product: Product, d: Delivery) => Promise<{ unmet: string | null; asks: string | null }>;
  /** Whether an empty change set is still worth confirming: a staging candidate the step after hasn't taken, or a version a todo waits on. */
  emptyWanted: (product: Product, d: Delivery) => Promise<boolean>;
  /** Whether it is a climb `promotions` asks for (`climbsTo`, AFK-9950): confirmed even with an empty change set, which reruns the step's check and records the version. */
  climbsTo: (product: Product, d: Delivery) => Promise<boolean>;
  /** A confirming call on it already under way. */
  underWay: (deliveryId: string) => boolean;
  evaluate: (product: Product, target: string, version: string, who: DeliveryAsker) => Promise<Delivery>;
  /** Whether the target's evaluation runs past the tick (`evaluatesOffTick`, AFK-13895). */
  offTick: (product: Product, target: string) => Promise<boolean>;
  /** Start work the tick never waits on, as its own rather than the tick's call, request or count. */
  detach: (work: () => Promise<void>) => void;
  /** The confirming call, which runs past this one: how it stood when it came back. */
  confirm: (product: Product, deliveryId: string, carried: { changeSet: string; what: string }, who: DeliveryAsker) => Promise<{ state: string; delivery: Delivery; note?: string }>;
  /** Say on an evaluation why it waits on a person. */
  holdEvaluation: (deliveryId: string, what: string, judgement: string) => Promise<void>;
  /** afk's own failed tries at a step, newest first, at most `PROMOTE_TRIES`: at a version, or since a landing. */
  failedTries: (productId: string, target: string, at: { version: string } | { since: string }) => Promise<Delivery[]>;
  /** afk's evaluation superseded by its evaluation again at the same version (AFK-12481), put on the record as refused, so it counts as a try: only while it is still superseded. */
  markEvaluatedAgain: (deliveryId: string, judgement: string) => Promise<void>;
  /** Tell the ops manager once of afk's evaluation held by `line` (`tellStuckPromotion`): whether this call told it, so it is logged once. */
  tellStuck: (product: Product, d: Delivery, line: string, why: string) => Promise<boolean>;
  /** A refusal before anything was recorded, put on the record, so it counts as a try. */
  recordRefusal: (product: Product, target: string, version: string, what: string, why: string) => Promise<Delivery>;
  /** What keeps afk off a step that its gates would let go (`afkHeld`, AFK-9442): the role's target hold, a fence waiting for its hub, a soak step without its gate. Nothing is tried, and nothing counts as a try. */
  held: (product: Product, target: string, version: string, schedule: OpsSchedule | null) => Promise<string | null>;
  /** The kill switch's refusal, or null while it is released: a thrown switch stops the whole tick, unrecorded. */
  stopped: () => Promise<string | null>;
  now?: () => number;
}

const short = (sha: string) => sha.slice(0, 7);

/** What one tick of `promoteProduct` decides a step by: the lines naming afk, whether afk tries it, whether a hold keeps afk off it, and afk's evaluation. */
interface Tick {
  lines: ReturnType<typeof afkLines>;
  /** Whether afk tries this step now (Verification standard 2.35): not while its evaluation runs past a tick (AFK-13895), nor while the gap after a failed try runs, and never past `PROMOTE_TRIES`. */
  tries: (target: string, at: { version: string } | { since: string }) => Promise<boolean>;
  /** Whether a hold keeps afk off the step this tick (AFK-9442): the step is left due and unlogged, read_proposals saying the hold, and tried once it lifts. */
  held: (target: string, version: string) => Promise<boolean>;
  /** Whether afk's evaluation of the step runs past this tick or an earlier one (AFK-13895): until it ends, nothing else acts on the step. */
  running: (target: string) => boolean;
  /**
   * afk's evaluation of the step, and `then` on what came of it: in this
   * tick, or where the target's kind evaluates past it, once it ends, the
   * tick told `evaluating` meanwhile.
   */
  evaluate: (target: string, version: string, what: string, then?: (act: PromoteAct) => Promise<void>) => Promise<PromoteAct>;
  /** afk's call on its own evaluation `d` (`settle`), with `d` evaluated again where that asks for it (AFK-12481). */
  settled: (d: Delivery, rule: DeliveryRule) => Promise<PromoteAct[]>;
}

/** What every part of one product's tick reads. */
interface TickOn {
  product: Product;
  world: PromoteWorld;
  now: number;
}

const offTickKey = (product: Product, target: string) => `${product.id}/${target}`;

/**
 * Start afk's evaluation of a step past the tick (AFK-13895), unless one of
 * its runs already: the step's `run` evaluates it and `then` follows on what came of it,
 * its `promote` line logged once both end, and the step is claimed until
 * then. The tick is told `evaluating`.
 */
function evaluateOffTick(product: Product, world: PromoteWorld, step: { target: string; version: string; what: string; run: () => Promise<PromoteAct>; then: (act: PromoteAct) => Promise<void> }): PromoteAct {
  const { target, version, what, run, then } = step;
  // Checked and claimed in one step, after the caller's last await (Verification standard 2.6).
  const off = evaluationsOffTick();
  const k = offTickKey(product, target);
  if (off.has(k)) return { target, version, state: "evaluating", deliveryId: null, why: `${what}: an evaluation of ${target} started earlier still runs` };
  off.add(k);
  world.detach(() =>
    run()
      .then(async (act) => {
        await then(act);
        log.info("promote", promoteLine(product, act));
      })
      .catch((e: unknown) => log.error("promote", `afk's evaluation of ${product.slug}/${target} at ${short(version)} past its tick`, e))
      .finally(() => off.delete(k)),
  );
  return { target, version, state: "evaluating", deliveryId: null, why: `${what}: its evaluation runs past the tick, and its delivery records how it ends` };
}

/** afk's evaluation of a step in the tick: what it recorded, or a refusal before anything was recorded, put on the record so it is a try that backs off. */
async function evaluateNow(on: TickOn, target: string, version: string, what: string): Promise<PromoteAct> {
  const { product, world } = on;
  try {
    const d = await world.evaluate(product, target, version, AFK_PROMOTION);
    return { target, version: d.version, state: "evaluated", deliveryId: d.id, why: what };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    // A refusal before anything was recorded, such as a hold met between the read and the call, goes on the record, so it is a try that backs off.
    const recorded = (e as { deliveryId?: string }).deliveryId ?? (await world.recordRefusal(product, target, version, `afk's promotion: ${what}`, why)).id;
    log.warn("promote", `afk's evaluation of ${product.slug}/${target} at ${short(version)}: ${why}`);
    return { target, version, state: "failed", deliveryId: recorded, why };
  }
}

/** A landing's proposal done once afk's evaluation stands; a failed try leaves it due, for the next try or, past the last, the ops manager's wake. */
const proposalDone = (world: PromoteWorld, productId: string, p: DueProposal) => async (a: PromoteAct) => {
  if (a.state === "evaluated") await world.markProposalDone(productId, p.target, p.commit);
};

/** The ops manager told once of afk's evaluation `d` that `line` holds, and one `promote` line logged with it (AFK-12481). */
async function stuck(on: TickOn, d: Delivery, line: string, why: string): Promise<void> {
  if (await on.world.tellStuck(on.product, d, line, why)) log.warn("promote", `afk's evaluation of ${on.product.slug}/${d.target} at ${short(d.version)} (delivery ${d.id}) holds on "${line}", and ${why}: the ops manager is told`);
}

/** afk's evaluation `d` evaluated again at its version, for what only an evaluating call starts (AFK-12481): a try, counted as any other. */
async function evaluateAgain(on: TickOn, tick: Tick, d: Delivery, line: string): Promise<PromoteAct[]> {
  const turn = promoteTry(await on.world.failedTries(on.product.id, d.target, { version: d.version }), on.now);
  if (turn === "wait") return [];
  if (turn === "stopped") {
    await stuck(on, d, line, `afk's ${PROMOTE_TRIES} tries at ${short(d.version)} are spent`);
    return [];
  }
  const marked = async (a: PromoteAct) => {
    if (a.state === "evaluated") await on.world.markEvaluatedAgain(d.id, `afk's promotion evaluated ${d.target} at ${short(d.version)} again as delivery ${a.deliveryId}, for ${line}`);
    else await stuck(on, d, line, `afk's evaluation of it again was refused: ${a.why}`);
  };
  return [await tick.evaluate(d.target, d.version, `${d.target} at ${short(d.version)} again, for ${line}`, marked)];
}

/** One product's tick, as `promoteProduct` walks it (`Tick`). */
function tickOf(on: TickOn, policy: OpsPolicyReading, lines: ReturnType<typeof afkLines>): Tick {
  const { product, world, now } = on;
  const running = (target: string) => evaluationsOffTick().has(offTickKey(product, target));
  const tick: Tick = {
    lines,
    running,
    tries: async (target, at) => !running(target) && promoteTry(await world.failedTries(product.id, target, at), now) === "go",
    held: async (target, version) => (await world.held(product, target, version, policy.schedule)) !== null,
    evaluate: async (target, version, what, then = async () => {}) => {
      const run = () => evaluateNow(on, target, version, what);
      if (await world.offTick(product, target)) return evaluateOffTick(product, world, { target, version, what, run, then });
      const act = await run();
      await then(act);
      return act;
    },
    settled: async (d, rule) => {
      const act = await settle(product, d, rule, world);
      if (act && "asks" in act) return await evaluateAgain(on, tick, d, act.asks);
      return act ? [act] : [];
    },
  };
  return tick;
}

/** afk's evaluation at main's tip of each staging fence whose candidate rendered a chart its hub no longer names (`restageDue`, AFK-11285), on a line naming afk, as a try like any other. */
async function restaged(product: Product, world: PromoteWorld, tick: Tick): Promise<PromoteAct[]> {
  const acts: PromoteAct[] = [];
  for (const f of await world.restageDue(product)) {
    if (!tick.lines.has(f.target)) continue;
    const version = (await world.mainTip(product, f.target)) ?? f.version;
    if (!(await tick.tries(f.target, { version })) || (await tick.held(f.target, version))) continue;
    acts.push(await tick.evaluate(f.target, version, `${f.target} at ${short(version)}: ${f.why}`));
  }
  return acts;
}

/**
 * One product's tick: act on every proposal and promotion due on a line that
 * names afk, then confirm afk's own evaluations whose evidence is met.
 * Never throws for one target: a failure is logged and the rest go on.
 */
export async function promoteProduct(product: Product, world: PromoteWorld): Promise<PromoteAct[]> {
  const policy = await world.policy(product);
  const lines = afkLines(policy);
  if (lines.size === 0) return [];
  // The kill switch stops afk's promotion as it stops a session (AFK-1062): nothing is tried, and nothing counts as a try.
  if (await world.stopped()) return [];
  const now = (world.now ?? Date.now)();
  const acts: PromoteAct[] = [];
  const tick = tickOf({ product, world, now }, policy, lines);
  const { tries, held, evaluate } = tick;

  for (const p of await world.proposalsDue(product)) {
    if (!lines.has(p.target) || !(await tries(p.target, { since: p.landedAt }))) continue;
    const version = p.staging ? ((await world.mainTip(product, p.target)) ?? p.commit) : p.commit;
    if (await held(p.target, version)) continue;
    acts.push(await evaluate(p.target, version, `${p.target} at ${short(version)}, proposed by a landing`, proposalDone(world, product.id, p)));
  }
  for (const p of await world.promotionsDue(product)) {
    // One the ops manager already evaluated, as a hub's prepare is, stays its own: evaluating again would supersede it under Install now.
    if (!lines.has(p.target) || p.evaluated || !(await tries(p.target, { version: p.version })) || (await held(p.target, p.version))) continue;
    acts.push(await evaluate(p.target, p.version, `${p.target} at ${short(p.version)}, which ${p.from} runs`));
  }
  acts.push(...(await restaged(product, world, tick)));
  // A prepared release goes to staging first (AFK-9441): before a newer prepare, so a prepare never supersedes one afk is about to stage.
  const stage = await world.preparedStagingDue(product);
  const first = stage?.targets[0];
  if (stage && first && lines.has(first) && lines.has(stage.release) && (await tries(first, { version: stage.commit })) && !(await held(first, stage.commit))) {
    acts.push(await evaluate(first, stage.commit, `${first} at ${short(stage.commit)}, the prepared release of ${stage.release}`));
  }
  const prepare = await world.prepareDue(product, lines);
  if (prepare?.handBack) {
    const { build, step } = prepare.handBack;
    acts.push({ target: prepare.release, version: build.sha, state: "held", deliveryId: null, why: `afk ${short(build.sha)} adds ${step}, whose contracts mark names a store step ${prepare.release} or ${prepare.staging} doesn't run yet: the ops manager's prepare wake takes it` });
  }
  if (prepare) {
    const sha = prepare.build?.sha;
    try {
      await world.prepare(product, prepare);
      if (sha) acts.push({ target: prepare.release, version: sha, state: "preparing", deliveryId: null, why: `afk ${short(sha)} prepared for ${prepare.release}, then ${prepare.staging}` });
    } catch (e) {
      // Stamped already: the ops manager's prepare wake takes the build (`afkPrepareFailed`).
      const why = e instanceof Error ? e.message : String(e);
      log.warn("promote", `afk's prepare of ${product.slug}'s afk ${sha ? short(sha) : "(none)"}: ${why}`);
      acts.push({ target: prepare.release, version: sha ?? "", state: "failed", deliveryId: null, why });
    }
  }

  for (const d of await world.ownEvaluations(product.id)) {
    const rule = lines.get(d.target);
    // A line that no longer names afk leaves afk's evaluation to whoever its line names; one held for a person is the ops manager's.
    // One in the release target's cluster waits out a prepare under way (AFK-9992): run now, it would refuse the prepare's evaluation.
    // One whose step afk is evaluating again past the tick waits for that evaluation (AFK-13895), which supersedes it where it stands.
    if (!rule || tick.running(d.target) || d.judgement?.startsWith(HELD) || world.underWay(d.id) || (await held(d.target, d.version)) || (await world.preparing(product, d.target))) continue;
    try {
      acts.push(...(await tick.settled(d, rule)));
    } catch (e) {
      log.error("promote", `afk's confirming call on ${product.slug}/${d.target} at ${short(d.version)} (delivery ${d.id})`, e);
    }
  }
  return acts;
}

/** Where a role's verdict stands for afk's evaluation: `given` once each approves or one declines, else the hold it asked, or null while it waits on one still asked. */
async function verdictTurn(product: Product, d: Delivery, asks: VerdictAsk[], world: PromoteWorld): Promise<PromoteAct | null | "given"> {
  if (!asks.length || !d.changes.length) return "given";
  const standings = await world.verdictStandings(product, d, asks);
  // A decline refuses it at the turn, naming the rule: the confirming call says so.
  if (standings.some((v) => v.state === "declined") || standings.every((v) => v.state === "approved")) return "given";
  // Held already, it waits, unless no open verdict stands on its digest any more: then it asks again (AFK-10963).
  if (d.judgement?.startsWith(VERDICT_WAIT) && (await world.verdictsOpen(product, d, asks))) return null;
  const said = await world.askVerdicts(product, d, asks);
  // Whose verdict leads, so a reader of the judgement's first line names the role (row W5).
  const whose = asks.map((v) => `${v.judge === "security_lead" ? "the Security lead's" : "the ops manager's"} verdict`).join(" and ");
  const why = `${VERDICT_WAIT}: ${whose}, about ${asks.map((v) => v.lines.join("; ")).join("; ")}. ${said}`;
  await world.holdEvaluation(d.id, `afk's promotion: ${d.target} to ${short(d.version)}`, why);
  return { target: d.target, version: d.version, state: "held", deliveryId: d.id, why };
}

/** What an unmet evaluation asks of afk's promotion: its evaluation again where only that starts what it waits on (AFK-12481), else nothing while it waits. */
const askedOf = (e: { asks: string | null }): { asks: string } | null => (e.asks ? { asks: e.asks } : null);

/** Confirm one of afk's evaluations where afk may, or hold it for a person; null while its evidence is unmet, and `asks` where it is unmet on what only an evaluating call starts (AFK-12481). */
async function settle(product: Product, d: Delivery, rule: DeliveryRule, world: PromoteWorld): Promise<PromoteAct | { asks: string } | null> {
  const what = `afk's promotion: ${d.target} to ${short(d.version)}`;
  const read = await world.personsReasons(product, d, rule);
  if (typeof read === "string") return null;
  // A role's verdict before anything else (AFK-9443): asked once, then read each tick until each is given.
  const verdict = await verdictTurn(product, d, read.verdicts, world);
  if (verdict !== "given") return verdict;
  const reasons = heldReasons(rule, d, read);
  if (reasons.length) {
    const why = `${HELD}: ${reasons.join("; ")}. The ops manager confirms it, which puts its change set to the user`;
    await world.holdEvaluation(d.id, what, why);
    return { target: d.target, version: d.version, state: "held", deliveryId: d.id, why };
  }
  if (d.changes.length === 0 && !(await world.emptyWanted(product, d)) && !(await world.climbsTo(product, d))) return null;
  const evidence = await world.evidenceNow(product, d);
  if (evidence.unmet !== null) return askedOf(evidence);
  const o = await world.confirm(product, d.id, { changeSet: d.changeText, what }, AFK_PROMOTION);
  // Held by a card on a mate in its cluster (AFK-2419): nothing ran, and the next tick confirms it again once that is answered.
  if (o.state === "held") return { target: d.target, version: d.version, state: "evaluated", deliveryId: d.id, why: o.note ?? "held" };
  if (o.state === "refused" || o.state === "declined") return { target: d.target, version: d.version, state: "refused", deliveryId: o.delivery.id, why: o.delivery.judgement ?? o.state };
  if (o.state === "failed" || o.state === "interrupted") return { target: d.target, version: d.version, state: "failed", deliveryId: o.delivery.id, why: o.delivery.output?.split("\n").at(-1) ?? o.state };
  return { target: d.target, version: d.version, state: "going", deliveryId: o.delivery.id, why: what };
}


/** Whether a session is live and mid-turn on this process, the leader, as the ops wake sweep reads it (AFK-8574). */
async function liveMidTurn(): Promise<(sessionId: string) => boolean> {
  const [{ liveSessions }, { isMidTurn }] = await Promise.all([import("../live-sessions"), import("../domain/sessions")]);
  return (id) => {
    const live = liveSessions.get(id);
    return !!live && isMidTurn(live.status);
  };
}

/** The world afk's promotion runs in: the store, the proposals and promotions as the ops wake sweep reads them, and `deliver.ts`. */
export async function platformPromoteWorld(): Promise<PromoteWorld> {
  const [deliveries, deliver, ops, proposed, prepares, candidates, opsWakes, staging, { targetRepo }, { releasePrep, releaseTarget }, verdicts, { outsideCall }, { outsideRequest }, { outsideCount }, { spawnsAs }] = await Promise.all([
    import("../store/bound/deliveries"),
    import("./deliver"),
    import("../store/bound/ops"),
    import("../proposed-deliveries"),
    import("../proposed-deliveries-prepare"),
    import("./candidates"),
    import("../ops-wakes"),
    import("./staging-rounds"),
    import("./target-repo"),
    import("../release-target"),
    import("./verdict-holds"),
    import("../call-via"),
    import("../request-note"),
    import("../store/connection"),
    import("../spawn-holds"),
  ]);
  return {
    // From the policies' one read across products, kept until a document is written (AFK-2129), so a tick where no line names afk costs one read.
    policy: (product) => opsWakes.opsPolicyAcross(product.id),
    proposalsDue: (product) => proposed.proposalsDue(product, undefined, { refused: staging.roundsRefused }),
    mainTip: async (product, name) => {
      const t = await deliveries.getDeliveryTarget(product.id, name);
      if (!t) return null;
      const [{ bareOf }, { run, tool }, { mainRefOf }] = await Promise.all([import("./verdicts"), import("./exec"), import("../main-ref")]);
      const git = await bareOf(product, targetRepo(t));
      const main = await mainRefOf(git);
      if (!main) return null;
      const r = await run(tool("git"), ["rev-parse", "--verify", `${main}^{commit}`], { cwd: git });
      return r.ok ? r.stdout.trim() : null;
    },
    markProposalDone: (productId, target, commit) => ops.markProposalWoken(productId, target, commit),
    promotionsDue: async (product) => (await candidates.promotions(product, (p, step) => deliver.evidenceItemsNow(p, step))).due,
    restageDue: (product) => candidates.staleStagingFences(product),
    preparedStagingDue: async (product) => {
      const { trainBuilds } = await import("../store/bound/release-builds");
      const train = releaseTarget();
      // afk has no session, so the mid-turn grace reads only the sessions that prepared or staged before it; afk wakes nobody, so nothing is woken.
      const due = train && (await prepares.preparedStagingDue(product, await trainBuilds(product.id), async () => false, await liveMidTurn()));
      return due && train ? { commit: due.commit, targets: due.targets, release: train.target } : null;
    },
    prepareDue: async (product, lines) => {
      const { trainBuilds } = await import("../store/bound/release-builds");
      return await prepares.afkPrepareDue(product, await trainBuilds(product.id), lines, { woken: (subject, since) => ops.opsWokenFor(product.id, "prepare", subject, since), stamp: async (subject) => void (await ops.recordOpsWake(product.id, "prepare", subject)), refused: staging.roundsRefused, midTurn: await liveMidTurn() });
    },
    prepare: async (product, due) => {
      const [{ afkPrepareSubject }, { incidentSubject }, { prepareRelease }] = await Promise.all([import("../afk-jobs"), import("../release-hold"), import("../release-train")]);
      // A build handed back reads as a failed try (`afkPrepareFailed`), so the ops manager's prepare wake takes it.
      if (due.handBack) await ops.recordOpsWake(product.id, "prepare", afkPrepareSubject(due.handBack.build.id));
      if (!due.build) return;
      // Claimed before the first await, and held until prepareRelease has set its step or refused: until then the ops wake sweep reads no failure in the stamp (Verification standard 2.6).
      const prep = releasePrep();
      const id = due.build.id;
      prep.afkClaim = id;
      /** The rows this try writes, so a try a hold refused late is forgotten whole (AFK-9992). */
      const wrote: number[] = [];
      const stamp = async (subject: string) => void wrote.push((await ops.recordOpsWake(product.id, "prepare", subject)).id);
      try {
        // Stamped before the call, so a prepare refused at once, or one that fails later, is a try the ops manager's wake takes back.
        await stamp(afkPrepareSubject(id));
        for (const p of due.pastHold?.incidents ?? []) await stamp(incidentSubject(p));
        for (const p of due.superseding ?? []) await stamp(prepares.afkSupersedeSubject(p));
        // A hold met only at the prepare's evaluation isn't a try (AFK-9992): its rows go, and `afkPrepareDue` offers the build again once the hold ends.
        await prepareRelease(id, AFK_PROMOTION, {
          heldBack: async () => {
            for (const row of wrote) await ops.forgetOpsWake(row);
          },
        });
      } finally {
        if (prep.afkClaim === id) prep.afkClaim = null;
      }
    },
    preparing: async (product, target) => {
      const prep = releasePrep();
      const train = releaseTarget();
      if (!(prep.step || prep.afkClaim) || !train || train.product !== product.slug) return false;
      if (target === train.target) return true;
      const [{ holdScope }, mine, release] = await Promise.all([import("../target-holds"), deliveries.getDeliveryTarget(product.id, target), deliveries.getDeliveryTarget(product.id, train.target)]);
      return !!mine && !!release && holdScope(product.id, mine) === holdScope(product.id, release);
    },
    ownEvaluations: async (productId) => (await deliveries.evaluatedDeliveries(productId)).filter((d) => d.job === AFK_PROMOTION_JOB),
    evidenceNow: (product, d) => deliver.evidenceAsksNow(product, d),
    personsReasons: (product, d, rule) => deliver.personsReasonsNow(product, d, rule, AFK_PROMOTION),
    verdictStandings: (product, d, asks) => verdicts.verdictStandings(product.id, d, asks),
    askVerdicts: (product, d, asks) => verdicts.askVerdicts(product, d, asks, AFK_PROMOTION),
    verdictsOpen: (product, d, asks) => verdicts.verdictsOpen(product.id, d, asks),
    emptyWanted: (product, d) => proposed.emptyWanted(product, d),
    climbsTo: (product, d) => candidates.climbsTo(product, d),
    underWay: (id) => deliver.confirmingNow(id) !== null,
    evaluate: (product, target, version, who) => deliver.evaluateDelivery(product, target, version, who),
    offTick: (product, target) => deliver.evaluatesOffTick(product, target),
    // Its own work, never the tick's (Verification standard 2.44): no call mark, request note or count of the tick's, and its processes afk's promotion's.
    detach: (work) => void outsideCall(() => outsideRequest(() => outsideCount(() => spawnsAs("afk's promotion", work)))),
    // Its delivery runs on past the sweep's tick; the record says how it ends.
    confirm: async (product, id, carried, who) => {
      const o = await deliver.confirmDelivery(product, id, carried, who, undefined, { waitMs: 2_000 });
      // Held on the release target by stored items alone: each is stamped the first time, as Releases and its pane date it (AFK-15253).
      if (o.state === "held") await prepares.stampPromotionItems(product, o.delivery.target, { woken: (subject) => ops.opsWokenFor(product.id, "promote", subject), stamp: async (subject) => void (await ops.recordOpsWake(product.id, "promote", subject)) });
      return o;
    },
    holdEvaluation: async (id, what, judgement) => {
      await deliveries.updateDelivery(id, { what, judgement });
    },
    failedTries: (productId, target, at) => deliveries.listDeliveries(productId, { target, job: AFK_PROMOTION_JOB, state: [...FAILED_TRY], ...at, limit: PROMOTE_TRIES }),
    markEvaluatedAgain: async (id, judgement) => {
      if ((await deliveries.getDelivery(id))?.state !== "superseded") return;
      await deliveries.updateDelivery(id, { state: "refused", judgement, finishedAt: new Date().toISOString() });
    },
    tellStuck: async (product, d, line, why) => (await import("./promote-stuck")).tellStuckPromotion(product, d, { line, why }),
    recordRefusal: async (product, target, version, what, why) => {
      const d = await deliveries.recordEvaluation({ productId: product.id, target, version, changes: [], changeText: "(not evaluated: afk's promotion was refused first)", pins: {}, sessionId: null, job: AFK_PROMOTION_JOB });
      return (await deliveries.updateDelivery(d.id, { state: "refused", what, judgement: why, finishedAt: new Date().toISOString() }))!;
    },
    stopped: async () => (await import("../kill-switch")).killSwitchRefusal("A delivery"),
    held: async (product, target, version, schedule) => {
      const { afkHeld, storeAfkHoldWorld } = await import("./afk-holds");
      return afkHeld(product, target, version, schedule, await storeAfkHoldWorld());
    },
  };
}
