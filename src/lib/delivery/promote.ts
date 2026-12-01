import type { Delivery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { OpsPolicyReading } from "../ops-wakes-types";
import type { OpsSchedule } from "../ops-schedule-types";
import type { DeliveryRule } from "../ops-schedule-types";
import type { AfkPrepare, DueProposal } from "../proposed-deliveries";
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
  /** `evaluated`: evaluated now, confirmed on a later tick once its evidence is met; `going`: confirmed; `held`: a person's, or a hub build handed to the ops manager's prepare wake; `refused`/`failed`: on the record; `preparing`: a hub build's prepare started, `version` its sha. */
  state: "evaluated" | "going" | "held" | "refused" | "failed" | "preparing";
  deliveryId: string | null;
  why: string;
}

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
  lines: { has: (target: string) => boolean };
  tries: (target: string, at: { version: string }) => Promise<boolean>;
  held: (target: string, version: string) => Promise<boolean>;
  evaluate: (target: string, version: string, what: string) => Promise<PromoteAct>;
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
  const evaluate = async (target: string, version: string, what: string): Promise<PromoteAct> => {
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
  };
  /** Whether afk tries this step now (Verification standard 2.35): not while the gap after a failed try runs, and never past `PROMOTE_TRIES`. */
  const tries = async (target: string, at: { version: string } | { since: string }) => promoteTry(await world.failedTries(product.id, target, at), now) === "go";

  /** Whether a hold keeps afk off the step now (AFK-9442): left due, unlogged every tick, since read_proposals says the hold, and tried once it lifts. */
  const held = async (target: string, version: string) => (await world.held(product, target, version, policy.schedule)) !== null;

  /** The ops manager told once of afk's evaluation `d` that `line` holds, and one `promote` line logged with it (AFK-12481). */
  const stuck = async (d: Delivery, line: string, why: string) => {
    if (await world.tellStuck(product, d, line, why)) log.warn("promote", `afk's evaluation of ${product.slug}/${d.target} at ${short(d.version)} (delivery ${d.id}) holds on "${line}", and ${why}: the ops manager is told`);
  };

  /** afk's evaluation `d` evaluated again at its version, for what only an evaluating call starts (AFK-12481): a try, counted as any other. */
  const evaluateAgain = async (d: Delivery, line: string): Promise<PromoteAct[]> => {
    const turn = promoteTry(await world.failedTries(product.id, d.target, { version: d.version }), now);
    if (turn === "wait") return [];
    if (turn === "stopped") {
      await stuck(d, line, `afk's ${PROMOTE_TRIES} tries at ${short(d.version)} are spent`);
      return [];
    }
    const act = await evaluate(d.target, d.version, `${d.target} at ${short(d.version)} again, for ${line}`);
    if (act.state === "evaluated") await world.markEvaluatedAgain(d.id, `afk's promotion evaluated ${d.target} at ${short(d.version)} again as delivery ${act.deliveryId}, for ${line}`);
    else await stuck(d, line, `afk's evaluation of it again was refused: ${act.why}`);
    return [act];
  };

  /** What `settle` did about afk's evaluation `d`, and its evaluation again where it asks one (AFK-12481). */
  const settled = async (d: Delivery, rule: DeliveryRule): Promise<PromoteAct[]> => {
    const act = await settle(product, d, rule, world);
    if (act && "asks" in act) return await evaluateAgain(d, act.asks);
    return act ? [act] : [];
  };

  for (const p of await world.proposalsDue(product)) {
    if (!lines.has(p.target) || !(await tries(p.target, { since: p.landedAt }))) continue;
    const version = p.staging ? ((await world.mainTip(product, p.target)) ?? p.commit) : p.commit;
    if (await held(p.target, version)) continue;
    const act = await evaluate(p.target, version, `${p.target} at ${short(version)}, proposed by a landing`);
    // Done once afk's evaluation stands; a failed try leaves it due, for the next try or, past the last, the ops manager's wake.
    if (act.state === "evaluated") await world.markProposalDone(product.id, p.target, p.commit);
    acts.push(act);
  }
  for (const p of await world.promotionsDue(product)) {
    // One the ops manager already evaluated, as a hub's prepare is, stays its own: evaluating again would supersede it under Install now.
    if (!lines.has(p.target) || p.evaluated || !(await tries(p.target, { version: p.version })) || (await held(p.target, p.version))) continue;
    acts.push(await evaluate(p.target, p.version, `${p.target} at ${short(p.version)}, which ${p.from} runs`));
  }
  acts.push(...(await restaged(product, world, { lines, tries, held, evaluate })));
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
    if (!rule || d.judgement?.startsWith(HELD) || world.underWay(d.id) || (await held(d.target, d.version)) || (await world.preparing(product, d.target))) continue;
    try {
      acts.push(...(await settled(d, rule)));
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
  const [deliveries, deliver, ops, proposed, candidates, opsWakes, staging, { targetRepo }, { releasePrep, releaseTarget }, verdicts] = await Promise.all([
    import("../store/bound/deliveries"),
    import("./deliver"),
    import("../store/bound/ops"),
    import("../proposed-deliveries"),
    import("./candidates"),
    import("../ops-wakes"),
    import("./staging-rounds"),
    import("./target-repo"),
    import("../release-target"),
    import("./verdict-holds"),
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
      const due = train && (await proposed.preparedStagingDue(product, await trainBuilds(product.id), async () => false, await liveMidTurn()));
      return due && train ? { commit: due.commit, targets: due.targets, release: train.target } : null;
    },
    prepareDue: async (product, lines) => {
      const { trainBuilds } = await import("../store/bound/release-builds");
      return await proposed.afkPrepareDue(product, await trainBuilds(product.id), lines, { woken: (subject, since) => ops.opsWokenFor(product.id, "prepare", subject, since), refused: staging.roundsRefused, midTurn: await liveMidTurn() });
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
        for (const p of due.superseding ?? []) await stamp(proposed.afkSupersedeSubject(p));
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
    // Its delivery runs on past the sweep's tick; the record says how it ends.
    confirm: (product, id, carried, who) => deliver.confirmDelivery(product, id, carried, who, undefined, { waitMs: 2_000 }),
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
