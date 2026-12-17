import { beforeEach, describe, expect, it } from "vitest";
import type { ChangeItem, Delivery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { parseOpsSchedule } from "../ops-schedule";
import type { OpsPolicyReading } from "../ops-wakes-types";
import type { DueProposal } from "../proposed-deliveries";
import type { AfkPrepare } from "../proposed-deliveries-prepare";
import type { ReleaseBuild } from "../domain/delivery-chains";
import type { Promotion, StaleStagingFence } from "./candidates";
import { personsReasons } from "./gate";
import { evaluationsOffTick, HELD, heldPromotions, promoteProduct, VERDICT_WAIT, type PromoteWorld } from "./promote";

/**
 * afk's promotion (AFK-9440), tick by tick in a scripted world: what it
 * evaluates and confirms as afk where a `deliver:` line names afk, what it
 * leaves for a person, and that a policy naming afk nowhere changes nothing.
 * `deliver.ts`'s evaluate and confirm, and the gate behind them, are
 * scripted here; the gate's own rows hold what they judge (`gate.test.ts`).
 */

const product = { id: "p1", slug: "acme", name: "Acme" } as Product;

const accepted = (block: string): OpsPolicyReading => ({ status: "accepted", schedule: parseOpsSchedule(`\`\`\`ops-schedule\n${block}\n\`\`\`\n`)!.schedule }) as unknown as OpsPolicyReading;

const LINES = "deliver: stg by afk, ops_manager\ndeliver: prd by afk, ops_manager";

const placed = (name: string, rung: "staging" | "production"): DeliveryTarget => ({ name, spec: { kind: "vercel", place: { installation: "Acme's", rung, group: "acme" } } }) as unknown as DeliveryTarget;

const item = (what: string, o: Partial<ChangeItem> = {}): ChangeItem => ({ adapter: "workload", what, where: "acme/prd", from: "a", to: "b", ...o }) as ChangeItem;

const delivery = (o: Partial<Delivery>): Delivery =>
  ({ id: "d1", productId: "p1", target: "prd", version: "v1aaaaaaaa", state: "evaluated", changes: [item("Deployment/web")], changeText: "~ Deployment/web", job: "afk_promotion", sessionId: null, judgement: null, what: null, ...o }) as Delivery;

/** A world the test scripts, recording every act afk makes on it. */
function world(o: { standing?: "approved" | "declined" | "waiting"; asked?: boolean; policy?: OpsPolicyReading; proposals?: DueProposal[]; promotions?: Promotion[]; staged?: { commit: string; targets: string[]; release: string }; restage?: StaleStagingFence[]; prepare?: AfkPrepare; prepareFails?: Error; own?: Delivery[]; unmet?: string | null; asks?: string | null; told?: string[]; tip?: string; empty?: boolean; confirmed?: string; evaluateFails?: Error; failed?: Delivery[]; climbs?: boolean; evaluatesEmpty?: boolean; stopped?: string; now?: number; held?: Record<string, string>; cluster?: string[]; offTick?: string[]; until?: Record<string, Promise<void>>; rejects?: Record<string, Error> } = {}) {
  const acts: string[] = [];
  const evaluated: Delivery[] = [];
  /** afk's own failed tries on the record, as the store keeps them. */
  const failed: Delivery[] = [...(o.failed ?? [])];
  /** The evaluations the ops manager was told of, as the setting's claim keeps them across ticks. */
  const told: string[] = o.told ?? [];
  /** The work each tick left running past it, as `detach` started it. */
  const detached: Promise<void>[] = [];
  /** A prepare started and not yet ended, as `releasePrep().step` reads it: `prepared` ends it with afk's evaluation of the release target. */
  let preparing = false;
  const w: PromoteWorld = {
    policy: async () => o.policy ?? accepted(LINES),
    proposalsDue: async () => o.proposals ?? [],
    mainTip: async () => o.tip ?? null,
    markProposalDone: async (_p, target, commit) => void acts.push(`done ${target}@${commit}`),
    promotionsDue: async () => o.promotions ?? [],
    restageDue: async () => o.restage ?? [],
    preparedStagingDue: async () => o.staged ?? null,
    prepareDue: async () => o.prepare ?? null,
    prepare: async (_p, due) => {
      acts.push(due.build ? `prepare ${due.build.sha} for ${due.release}` : `hand back ${due.handBack?.build.sha}`);
      if (o.prepareFails) throw o.prepareFails;
      preparing = !!due.build;
    },
    // The release target and its mates in its cluster, as `holdScope` reads them, while a prepare runs.
    preparing: async (_p, target) => preparing && (o.cluster ?? []).includes(target),
    ownEvaluations: async () => [...evaluated, ...(o.own ?? [])],
    // The turn's own reasons, as `personsReasonsNow` reads them: no staging proof, and no rollback, here.
    personsReasons: async (_p, d, rule) => personsReasons(rule, placed(d.target, d.target === "stg" ? "staging" : "production"), d.changes, false, null, { job: "afk_promotion" }),
    // Each verdict as the test sets it (AFK-9443), waiting where it sets none.
    verdictStandings: async (_p, _d, asks) => asks.map((a) => ({ judge: a.judge, state: o.standing ?? "waiting", rule: o.standing ? "Delivery" : null, why: null })),
    askVerdicts: async (_p, d, asks) => {
      acts.push(`ask ${asks.map((a) => a.judge).join(", ")} about ${d.id}`);
      return "waits on a verdict";
    },
    verdictsOpen: async () => o.asked ?? true,
    evidenceNow: async () => ({ unmet: o.unmet ?? null, asks: o.asks ?? null }),
    emptyWanted: async () => o.empty ?? false,
    climbsTo: async () => o.climbs ?? false,
    underWay: () => false,
    evaluate: async (_p, target, version, who) => {
      acts.push(`evaluate ${target}@${version} as ${who.job}`);
      // A stand-in for a scan that takes as long as the test says, or never ends.
      await o.until?.[target];
      if (o.rejects?.[target]) throw o.rejects[target];
      if (o.evaluateFails) throw o.evaluateFails;
      const d = delivery({ id: `e-${target}`, target, version, job: who.job, ...(o.evaluatesEmpty ? { changes: [], changeText: "" } : {}) });
      evaluated.push(d);
      return d;
    },
    offTick: async (_p, target) => (o.offTick ?? []).includes(target),
    detach: (work) => void detached.push(work()),
    confirm: async (_p, id, carried, who) => {
      acts.push(`confirm ${id} as ${who.job}: ${carried.what}`);
      return { state: o.confirmed ?? "running", delivery: delivery({ id, state: "running" }) };
    },
    holdEvaluation: async (id, _what, judgement) => void acts.push(`hold ${id}: ${judgement}`),
    failedTries: async (_p, target, at) =>
      failed
        .filter((d) => d.target === target && ("version" in at ? d.version === at.version : d.createdAt >= at.since))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 3),
    markEvaluatedAgain: async (id, judgement) => {
      acts.push(`refused ${id}: ${judgement}`);
      const was = (o.own ?? []).find((d) => d.id === id);
      if (was) failed.push({ ...was, state: "refused", judgement, finishedAt: new Date(o.now ?? NOW).toISOString() });
    },
    // Told once for each evaluation, as the setting's claim reads it.
    tellStuck: async (_p, d, line, why) => {
      if (told.includes(d.id)) return false;
      told.push(d.id);
      acts.push(`tell ${d.id}: ${line}, and ${why}`);
      return true;
    },
    recordRefusal: async (_p, target, version, _what, why) => {
      acts.push(`refused ${target}@${version}: ${why}`);
      const d = delivery({ id: `r-${target}`, target, version, state: "refused", createdAt: new Date(o.now ?? NOW).toISOString(), finishedAt: new Date(o.now ?? NOW).toISOString() });
      failed.push(d);
      return d;
    },
    stopped: async () => o.stopped ?? null,
    held: async (_p, target) => o.held?.[target] ?? null,
    now: () => o.now ?? NOW,
  };
  /** The prepare's background ends with afk's evaluation of the release target at the commit it landed, as `prepareRelease` records it. */
  const prepared = (target: string, commit: string) => {
    preparing = false;
    evaluated.push(delivery({ id: `e-${target}`, target, version: commit }));
  };
  return { w, acts, failed, prepared, detached };
}

const NOW = Date.parse("2026-11-23T12:00:00.000Z");
const MIN = 60_000;
/** One of afk's own failed tries at a step, ended `ago` before now. */
const failure = (target: string, version: string, ago: number, state: Delivery["state"] = "failed"): Delivery =>
  delivery({ id: `f-${target}-${ago}`, target, version, state, createdAt: new Date(NOW - ago - MIN).toISOString(), finishedAt: new Date(NOW - ago).toISOString() });

const proposal = (target: string, commit: string, staging = false): DueProposal => ({ productId: "p1", target, commit, landedAt: "2026-11-23T10:00:00.000Z", wokenAt: null, ...(staging ? { staging: true as const } : {}) }) as DueProposal;
const promotion = (o: Partial<Promotion> = {}): Promotion => ({ chain: "web", target: "prd", from: "stg", version: "v2bbbbbbbb", since: "2026-11-23T09:00:00.000Z", unmet: [], evaluated: null, ...o });

describe("afk's promotion (AFK-9440)", () => {
  it("changes nothing where no line names afk", async () => {
    const { w, acts } = world({ policy: accepted("deliver: stg by ops_manager\ndeliver: prd by ops_manager"), proposals: [proposal("stg", "c1")], promotions: [promotion()] });
    expect(await promoteProduct(product, w)).toEqual([]);
    expect(acts).toEqual([]);
  });

  it("changes nothing where the policy isn't accepted", async () => {
    const { w, acts } = world({ policy: { status: "unaccepted", schedule: null, errors: [] } as unknown as OpsPolicyReading, proposals: [proposal("stg", "c1")] });
    expect(await promoteProduct(product, w)).toEqual([]);
    expect(acts).toEqual([]);
  });

  it("evaluates a landing's proposal on staging at main's tip, and confirms it at once where its evidence is met", async () => {
    const { w, acts } = world({ proposals: [proposal("stg", "c1", true)], tip: "tip9999999" });
    const out = await promoteProduct(product, w);
    expect(acts).toEqual(["evaluate stg@tip9999999 as afk_promotion", "done stg@c1", "confirm e-stg as afk_promotion: afk's promotion: stg to tip9999"]);
    expect(out.map((a) => a.state)).toEqual(["evaluated", "going"]);
  });

  it("evaluates a staging fence whose candidate rendered a chart its hub no longer names at main's tip, and tries again once a refusal's gap has passed (AFK-11285)", async () => {
    const stale = { target: "stg", version: "c49aaaaaaa", why: "stg's candidate c49aaaa rendered afk-cell 0.3.377, and stg-hub names afk-cell 0.3.382 now" };
    const { w, acts } = world({ restage: [stale], tip: "tip9999999" });
    expect((await promoteProduct(product, w))[0]).toMatchObject({ target: "stg", version: "tip9999999", state: "evaluated", why: `stg at tip9999: ${stale.why}` });
    expect(acts[0]).toBe("evaluate stg@tip9999999 as afk_promotion");
    // Refused while staging's agent still runs the old chart: nothing until the gap passes, then one try more.
    const refused = [failure("stg", "tip9999999", 5 * MIN)];
    const early = world({ restage: [stale], tip: "tip9999999", failed: refused });
    await promoteProduct(product, early.w);
    expect(early.acts).toEqual([]);
    const later = world({ restage: [stale], tip: "tip9999999", failed: [failure("stg", "tip9999999", 11 * MIN)] });
    await promoteProduct(product, later.w);
    expect(later.acts[0]).toBe("evaluate stg@tip9999999 as afk_promotion");
    // A line that doesn't name afk leaves it to the ops manager, and a hold keeps afk off it.
    const theirs = world({ policy: accepted("deliver: stg by ops_manager"), restage: [stale], tip: "tip9999999" });
    await promoteProduct(product, theirs.w);
    expect(theirs.acts).toEqual([]);
    const held = world({ restage: [stale], tip: "tip9999999", held: { stg: "held" } });
    await promoteProduct(product, held.w);
    expect(held.acts).toEqual([]);
  });

  it("leaves a proposal on a line that doesn't name afk to the ops manager", async () => {
    const { w, acts } = world({ policy: accepted("deliver: stg by afk\ndeliver: infra by ops_manager"), proposals: [proposal("infra", "c1")] });
    await promoteProduct(product, w);
    expect(acts).toEqual([]);
  });

  it("evaluates a due promotion at the version the step before runs, and confirms it", async () => {
    const { w, acts } = world({ promotions: [promotion()] });
    await promoteProduct(product, w);
    expect(acts).toEqual(["evaluate prd@v2bbbbbbbb as afk_promotion", "confirm e-prd as afk_promotion: afk's promotion: prd to v2bbbbb"]);
  });

  it("leaves a step the ops manager already evaluated, such as a prepared hub release, to it", async () => {
    const { w, acts } = world({ promotions: [promotion({ evaluated: "d-prepared" })] });
    await promoteProduct(product, w);
    expect(acts).toEqual([]);
  });

  it("waits, confirming nothing, while its evaluation's evidence is unmet", async () => {
    const { w, acts } = world({ own: [delivery({})], unmet: "soaked 3h of 24h on stg" });
    expect(await promoteProduct(product, w)).toEqual([]);
    expect(acts).toEqual([]);
  });

  it("holds for a person a production change set carrying a Delivery danger, never confirming it", async () => {
    const { w, acts } = world({ own: [delivery({ changes: [item("NetworkPolicy/default-deny-ingress")] })] });
    const [act] = await promoteProduct(product, w);
    expect(act).toMatchObject({ state: "held", deliveryId: "d1" });
    expect(acts).toEqual([`hold d1: ${HELD}: NetworkPolicy/default-deny-ingress in acme/prd: a NetworkPolicy, which carries the fence. The ops manager confirms it, which puts its change set to the user`]);
  });

  it("holds every delivery on a line with `ask` for a person", async () => {
    const { w, acts } = world({ policy: accepted("deliver: prd by afk, ops_manager, ask"), own: [delivery({})] });
    await promoteProduct(product, w);
    expect(acts).toEqual([`hold d1: ${HELD}: \`deliver: prd by afk, ops_manager, ask\` reserves every delivery to prd to the user. The ops manager confirms it, which puts its change set to the user`]);
  });

  it("holds a destructive change set on a line with `ask-destructive` for a person", async () => {
    const { w, acts } = world({ policy: accepted("deliver: prd by afk, ops_manager, ask-destructive"), own: [delivery({ changes: [item("Deployment/web", { destructive: true })] })] });
    await promoteProduct(product, w);
    expect(acts[0]).toMatch(/^hold d1: .*Deployment\/web in acme\/prd is destructive/);
  });

  describe("on an `ask-data` line, a role's verdict in place of the user's (AFK-9443)", () => {
    const DATA = "deliver: stg by afk, ops_manager\ndeliver: prd by afk, ops_manager, ask-data";
    const danger = item("NetworkPolicy/default-deny-ingress");
    const gone = item("ConfigMap/web", { to: null, destructive: true });
    const claim = item("PersistentVolumeClaim/data-web-0", { to: null, destructive: true });

    it("asks the Security lead about an unproven danger, once, holding nothing for a person", async () => {
      const { w, acts } = world({ policy: accepted(DATA), own: [delivery({ changes: [danger] })] });
      expect(await promoteProduct(product, w)).toMatchObject([{ state: "held", deliveryId: "d1" }]);
      expect(acts).toEqual(["ask security_lead about d1", `hold d1: ${VERDICT_WAIT}: the Security lead's verdict, about NetworkPolicy/default-deny-ingress in acme/prd: a NetworkPolicy, which carries the fence. waits on a verdict`]);
      expect(heldPromotions([delivery({ judgement: `${VERDICT_WAIT}: x` })])).toEqual([]);
      const again = world({ policy: accepted(DATA), own: [delivery({ changes: [danger], judgement: `${VERDICT_WAIT}: x` })] });
      expect(await promoteProduct(product, again.w)).toEqual([]);
      expect(again.acts).toEqual([]);
    });
    it("asks again where its held evaluation's verdict no longer stands open on its digest (AFK-10963)", async () => {
      const { w, acts } = world({ policy: accepted(DATA), asked: false, own: [delivery({ changes: [danger], judgement: `${VERDICT_WAIT}: x` })] });
      expect(await promoteProduct(product, w)).toMatchObject([{ state: "held", deliveryId: "d1" }]);
      expect(acts[0]).toBe("ask security_lead about d1");
    });
    it("asks the ops manager about an unproven destroy afk would make", async () => {
      const { w, acts } = world({ policy: accepted(DATA), own: [delivery({ changes: [gone] })] });
      await promoteProduct(product, w);
      expect(acts[0]).toBe("ask ops_manager about d1");
    });
    it("confirms it once each verdict approves", async () => {
      const { w, acts } = world({ policy: accepted(DATA), standing: "approved", own: [delivery({ changes: [danger, gone], judgement: `${VERDICT_WAIT}: x` })] });
      await promoteProduct(product, w);
      expect(acts).toEqual(["confirm d1 as afk_promotion: afk's promotion: prd to v1aaaaa"]);
    });
    it("lets its confirming call refuse it on a decline", async () => {
      const { w, acts } = world({ policy: accepted(DATA), standing: "declined", confirmed: "refused", own: [delivery({ changes: [danger] })] });
      await promoteProduct(product, w);
      expect(acts).toEqual(["confirm d1 as afk_promotion: afk's promotion: prd to v1aaaaa"]);
    });
    it("holds a data delete for the user, after the verdicts and naming only the delete", async () => {
      const first = world({ policy: accepted(DATA), own: [delivery({ changes: [danger, claim] })] });
      await promoteProduct(product, first.w);
      expect(first.acts[0]).toBe("ask security_lead about d1");
      const after = world({ policy: accepted(DATA), standing: "approved", own: [delivery({ changes: [danger, claim], judgement: `${VERDICT_WAIT}: x` })] });
      await promoteProduct(product, after.w);
      expect(after.acts).toEqual([`hold d1: ${HELD}: prd would delete PersistentVolumeClaim/data-web-0 in acme/prd, which holds data. The ops manager confirms it, which puts its change set to the user`]);
    });
  });

  it("never acts again on an evaluation it held for a person: the ops manager's confirm wake carries it", async () => {
    const held = delivery({ judgement: `${HELD}: something` });
    const { w, acts } = world({ own: [held] });
    await promoteProduct(product, w);
    expect(acts).toEqual([]);
    expect(heldPromotions([held, delivery({ id: "d2" }), delivery({ id: "d3", job: "ops_manager", judgement: `${HELD}: x` })]).map((d) => d.id)).toEqual(["d1"]);
  });

  it("confirms an empty change set only where something wants it", async () => {
    const empty = delivery({ changes: [], changeText: "" });
    const unwanted = world({ own: [empty] });
    await promoteProduct(product, unwanted.w);
    expect(unwanted.acts).toEqual([]);
    const wanted = world({ own: [empty], empty: true });
    await promoteProduct(product, wanted.w);
    expect(wanted.acts).toEqual(["confirm d1 as afk_promotion: afk's promotion: prd to v1aaaaa"]);
  });

  it("confirms an empty evaluation of a climb its promotion asked for, so a fence's check that failed after a full apply runs again (AFK-9950)", async () => {
    // A fence delivery that applied in full ("nothing left to change") and then failed its check: afk's next try reads an empty change set at the same version.
    const failedCheck = failure("prd", "v2bbbbbbbb", 11 * MIN);
    const rerun = world({ promotions: [promotion()], failed: [failedCheck], evaluatesEmpty: true, climbs: true });
    expect((await promoteProduct(product, rerun.w)).map((a) => a.state)).toEqual(["evaluated", "going"]);
    expect(rerun.acts).toEqual(["evaluate prd@v2bbbbbbbb as afk_promotion", "confirm e-prd as afk_promotion: afk's promotion: prd to v2bbbbb"]);
    // Where it isn't a climb, an empty one nobody wants still stays evaluated, as before.
    const not = world({ promotions: [promotion()], failed: [failedCheck], evaluatesEmpty: true });
    await promoteProduct(product, not.w);
    expect(not.acts).toEqual(["evaluate prd@v2bbbbbbbb as afk_promotion"]);
    // An empty climb with no failed try, as a production fence's round that changes nothing there, is confirmed at the next tick too.
    const climb = world({ own: [delivery({ version: "v2bbbbbbbb", changes: [], changeText: "" })], climbs: true });
    await promoteProduct(product, climb.w);
    expect(climb.acts).toEqual(["confirm d1 as afk_promotion: afk's promotion: prd to v2bbbbb"]);
    // Its confirm failing again is a failed try, on the record as any other.
    const again = world({ own: [delivery({ version: "v2bbbbbbbb", changes: [], changeText: "" })], climbs: true, confirmed: "failed" });
    expect(await promoteProduct(product, again.w)).toMatchObject([{ state: "failed", deliveryId: "d1" }]);
  });

  it("reads a confirming call held by a card on a mate in its cluster as still evaluated, to confirm again", async () => {
    const { w } = world({ own: [delivery({})], confirmed: "held" });
    expect(await promoteProduct(product, w)).toMatchObject([{ state: "evaluated", deliveryId: "d1" }]);
  });

  it("records a refusal before anything was recorded, as by a hold met between the read and the call, as a try, and leaves the proposal due", async () => {
    const { w, acts } = world({ proposals: [proposal("stg", "c1")], evaluateFails: new Error("stg is held, so nothing is evaluated") });
    expect(await promoteProduct(product, w)).toMatchObject([{ state: "failed", deliveryId: "r-stg" }]);
    expect(acts).toEqual(["evaluate stg@c1 as afk_promotion", "refused stg@c1: stg is held, so nothing is evaluated"]);
  });

  it("leaves a proposal due where its evaluation failed on the record, for the next try", async () => {
    const { w, acts } = world({ proposals: [proposal("stg", "c1")], evaluateFails: Object.assign(new Error("evaluating stg failed"), { deliveryId: "f1" }) });
    expect(await promoteProduct(product, w)).toMatchObject([{ state: "failed", deliveryId: "f1" }]);
    expect(acts).toEqual(["evaluate stg@c1 as afk_promotion"]);
  });

  it("evaluates and confirms nothing a hold keeps it off, counting no try, and acts once it lifts (AFK-9442)", async () => {
    const holds = { stg: "the ops manager holds stg until AFK-1 lands: the claim grows first.", prd: "the ops manager holds prd until AFK-1 lands: the claim grows first." };
    const { w, acts } = world({ proposals: [proposal("stg", "c1")], promotions: [promotion()], own: [delivery({})], held: holds });
    expect(await promoteProduct(product, w)).toEqual([]);
    expect(acts).toEqual([]);
    const lifted = world({ proposals: [proposal("stg", "c1")], promotions: [promotion()] });
    await promoteProduct(product, lifted.w);
    expect(lifted.acts).toEqual(expect.arrayContaining(["evaluate stg@c1 as afk_promotion", "evaluate prd@v2bbbbbbbb as afk_promotion"]));
  });

  it("tries nothing, and records nothing, while the kill switch is thrown", async () => {
    const { w, acts } = world({ proposals: [proposal("stg", "c1")], promotions: [promotion()], own: [delivery({})], stopped: "A delivery is refused while the kill switch is engaged" });
    expect(await promoteProduct(product, w)).toEqual([]);
    expect(acts).toEqual([]);
  });

  // Verification standard 2.35: a failed try backs off, a longer gap each time, and stops after PROMOTE_TRIES.
  it("backs off a promotion after its delivery failed, doubling the gap, and stops after three failures", async () => {
    // One failure 5 minutes ago: the first gap is 10 minutes, so nothing is tried.
    const early = world({ promotions: [promotion()], failed: [failure("prd", "v2bbbbbbbb", 5 * MIN)] });
    expect(await promoteProduct(product, early.w)).toEqual([]);
    expect(early.acts).toEqual([]);
    // Past it, one try.
    const after = world({ promotions: [promotion()], failed: [failure("prd", "v2bbbbbbbb", 11 * MIN)] });
    await promoteProduct(product, after.w);
    expect(after.acts).toEqual(["evaluate prd@v2bbbbbbbb as afk_promotion", "confirm e-prd as afk_promotion: afk's promotion: prd to v2bbbbb"]);
    // Two failures: the gap is 20 minutes after the newest.
    const two = [failure("prd", "v2bbbbbbbb", 15 * MIN, "interrupted"), failure("prd", "v2bbbbbbbb", 60 * MIN)];
    const waiting = world({ promotions: [promotion()], failed: two });
    await promoteProduct(product, waiting.w);
    expect(waiting.acts).toEqual([]);
    const later = world({ promotions: [promotion()], failed: [failure("prd", "v2bbbbbbbb", 21 * MIN, "interrupted"), failure("prd", "v2bbbbbbbb", 60 * MIN)] });
    await promoteProduct(product, later.w);
    expect(later.acts).toHaveLength(2);
    // Three failures, however long ago: afk stops, and the step is the ops manager's again.
    const three = [failure("prd", "v2bbbbbbbb", 300 * MIN, "refused"), failure("prd", "v2bbbbbbbb", 400 * MIN), failure("prd", "v2bbbbbbbb", 500 * MIN)];
    const stopped = world({ promotions: [promotion()], failed: three });
    expect(await promoteProduct(product, stopped.w)).toEqual([]);
    expect(stopped.acts).toEqual([]);
    // A failure at another version counts nothing here.
    const other = world({ promotions: [promotion()], failed: [failure("prd", "v1aaaaaaaa", 1 * MIN)] });
    await promoteProduct(product, other.w);
    expect(other.acts).toHaveLength(2);
  });

  it("drives a failed confirm and the next tick: nothing until the gap passes, then one try", async () => {
    // Tick 1: evaluated and confirmed, and the delivery fails as it runs.
    const t1 = world({ promotions: [promotion()], confirmed: "failed" });
    expect(await promoteProduct(product, t1.w)).toMatchObject([{ state: "evaluated" }, { state: "failed" }]);
    const ran = failure("prd", "v2bbbbbbbb", 0);
    // Tick 2, five minutes on: the step is due again, and afk waits.
    const t2 = world({ promotions: [promotion()], failed: [ran], now: NOW + 5 * MIN });
    expect(await promoteProduct(product, t2.w)).toEqual([]);
    // Tick 3, past the first gap: one try.
    const t3 = world({ promotions: [promotion()], failed: [ran], now: NOW + 10 * MIN });
    await promoteProduct(product, t3.w);
    expect(t3.acts[0]).toBe("evaluate prd@v2bbbbbbbb as afk_promotion");
  });

  it("backs off a proposal by afk's failed tries since its landing, and a refusal recorded as one counts", async () => {
    const t1 = world({ proposals: [proposal("stg", "c1")], evaluateFails: new Error("stg is held") });
    await promoteProduct(product, t1.w);
    // The next tick, a minute on: the refusal recorded is a try, so afk waits.
    const t2 = world({ proposals: [proposal("stg", "c1")], failed: t1.failed, now: NOW + MIN });
    expect(await promoteProduct(product, t2.w)).toEqual([]);
    expect(t2.acts).toEqual([]);
  });
});

describe("afk's evaluation held by what only an evaluating call starts (AFK-12481)", () => {
  const ASKS = "range review: no release Verify has read 1 commit since a0 yet; evaluating the delivery asks for one";
  const stuckOne = (o: Partial<Delivery> = {}) => delivery({ createdAt: new Date(NOW - 30 * MIN).toISOString(), ...o });

  it("evaluates it again at its version on the next tick, superseding it and counting it as a try (criterion 2)", async () => {
    const { w, acts, failed } = world({ own: [stuckOne()], unmet: "prd's chain step isn't met", asks: ASKS });
    expect(await promoteProduct(product, w)).toMatchObject([{ target: "prd", version: "v1aaaaaaaa", state: "evaluated", deliveryId: "e-prd", why: `prd at v1aaaaa again, for ${ASKS}` }]);
    expect(acts).toEqual(["evaluate prd@v1aaaaaaaa as afk_promotion", `refused d1: afk's promotion evaluated prd at v1aaaaa again as delivery e-prd, for ${ASKS}`]);
    expect(failed.map((d) => [d.id, d.state])).toEqual([["d1", "refused"]]);

    // The new evaluation still asking waits out the gap after that try, and goes again once it has passed.
    const early = world({ own: [stuckOne({ id: "e-prd" })], unmet: "x", asks: ASKS, failed: [failure("prd", "v1aaaaaaaa", 5 * MIN, "refused")] });
    await promoteProduct(product, early.w);
    expect(early.acts).toEqual([]);
    const later = world({ own: [stuckOne({ id: "e-prd" })], unmet: "x", asks: ASKS, failed: [failure("prd", "v1aaaaaaaa", 11 * MIN, "refused")] });
    await promoteProduct(product, later.w);
    expect(later.acts[0]).toBe("evaluate prd@v1aaaaaaaa as afk_promotion");
  });

  it("evaluates nothing again for an unmet line that asks no evaluation, and stays silent (criterion 3)", async () => {
    const { w, acts } = world({ own: [stuckOne()], unmet: "prd's chain step isn't met: soaked 3h of 24h on stg", asks: null });
    expect(await promoteProduct(product, w)).toEqual([]);
    expect(acts).toEqual([]);
  });

  it("tells the ops manager once, logging one promote line, once its tries at the version are spent (criterion 5)", async () => {
    const spent = [failure("prd", "v1aaaaaaaa", 90 * MIN, "refused"), failure("prd", "v1aaaaaaaa", 60 * MIN, "refused"), failure("prd", "v1aaaaaaaa", 30 * MIN, "refused")];
    const warned: string[] = [];
    const { log } = await import("../log");
    const warn = log.warn;
    log.warn = (area: string, msg: string) => void warned.push(`${area}: ${msg}`);
    try {
      const told: string[] = [];
      const first = world({ own: [stuckOne()], unmet: "x", asks: ASKS, failed: spent, told });
      expect(await promoteProduct(product, first.w)).toEqual([]);
      expect(first.acts).toEqual([`tell d1: ${ASKS}, and afk's 3 tries at v1aaaaa are spent`]);
      expect(warned).toEqual([`promote: afk's evaluation of acme/prd at v1aaaaa (delivery d1) holds on "${ASKS}", and afk's 3 tries at v1aaaaa are spent: the ops manager is told`]);
      // A later tick tells nobody again, and logs nothing more.
      const later = world({ own: [stuckOne()], unmet: "x", asks: ASKS, failed: spent, told });
      await promoteProduct(product, later.w);
      expect(later.acts).toEqual([]);
      expect(warned).toHaveLength(1);
    } finally {
      log.warn = warn;
    }
  });

  it("tells the ops manager once where its evaluation again is refused (criterion 5)", async () => {
    const { w, acts } = world({ own: [stuckOne()], unmet: "x", asks: ASKS, evaluateFails: new Error("prd is held by a person's card") });
    expect((await promoteProduct(product, w))[0]).toMatchObject({ state: "failed", deliveryId: "r-prd" });
    expect(acts).toEqual([
      "evaluate prd@v1aaaaaaaa as afk_promotion",
      "refused prd@v1aaaaaaaa: prd is held by a person's card",
      `tell d1: ${ASKS}, and afk's evaluation of it again was refused: prd is held by a person's card`,
    ]);
  });

  it("asks no role again for the new evaluation where the verdict on its digest stands (criterion 4)", async () => {
    const DATA = "deliver: stg by afk, ops_manager\ndeliver: prd by afk, ops_manager, ask-data";
    const danger = item("NetworkPolicy/default-deny-ingress");
    const first = world({ policy: accepted(DATA), standing: "approved", own: [stuckOne({ changes: [danger], judgement: `${VERDICT_WAIT}: x` })], unmet: "x", asks: ASKS });
    await promoteProduct(product, first.w);
    expect(first.acts[0]).toBe("evaluate prd@v1aaaaaaaa as afk_promotion");
    const next = world({ policy: accepted(DATA), standing: "approved", own: [stuckOne({ id: "e-prd", changes: [danger] })] });
    await promoteProduct(product, next.w);
    expect(next.acts).toEqual(["confirm e-prd as afk_promotion: afk's promotion: prd to v1aaaaa"]);
  });
});

describe("afk prepares and stages a hub's release itself (AFK-9441)", () => {
  const HUB_LINES = accepted("deliver: stg-hub by afk, ops_manager\ndeliver: hub by afk, ops_manager");
  const due: AfkPrepare = { build: { id: "b1", sha: "abc1234567" } as ReleaseBuild, release: "hub", staging: "stg-hub" };

  it("starts the release train's prepare for the build afkPrepareDue names", async () => {
    const { w, acts } = world({ policy: HUB_LINES, prepare: due });
    const out = await promoteProduct(product, w);
    expect(acts).toEqual(["prepare abc1234567 for hub"]);
    expect(out).toEqual([{ target: "hub", version: "abc1234567", state: "preparing", deliveryId: null, why: "afk abc1234 prepared for hub, then stg-hub" }]);
  });

  it("says where it hands a build to the ops manager for a contracting store step, and prepares the one before it", async () => {
    const handBack = { build: { id: "b2", sha: "def4567890" } as ReleaseBuild, step: "src/lib/store/pg-migrations/20261123000000_drop.sql" };
    const { w, acts } = world({ policy: HUB_LINES, prepare: { ...due, handBack } });
    const out = await promoteProduct(product, w);
    expect(acts).toEqual(["prepare abc1234567 for hub"]);
    expect(out.map((a) => [a.state, a.version])).toEqual([["held", "def4567890"], ["preparing", "abc1234567"]]);
    expect(out[0].why).toMatch(/adds src\/lib\/store\/pg-migrations\/20261123000000_drop\.sql, whose contracts mark names a store step hub or stg-hub doesn't run yet/);
    const none = world({ policy: HUB_LINES, prepare: { ...due, build: null, handBack } });
    expect((await promoteProduct(product, none.w)).map((a) => a.state)).toEqual(["held"]);
    expect(none.acts).toEqual(["hand back def4567890"]);
  });

  it("says a prepare refused at once failed, and goes on", async () => {
    const { w, acts } = world({ policy: HUB_LINES, prepare: due, prepareFails: new Error("a release is already being prepared") });
    const out = await promoteProduct(product, w);
    expect(acts).toEqual(["prepare abc1234567 for hub"]);
    expect(out).toMatchObject([{ target: "hub", state: "failed", why: "a release is already being prepared" }]);
  });

  it("delivers the staging step at the prepared commit before any newer prepare, and confirms it once its evidence is met", async () => {
    const { w, acts } = world({ policy: HUB_LINES, staged: { commit: "dep9999999", targets: ["stg-hub"], release: "hub" }, prepare: due });
    await promoteProduct(product, w);
    expect(acts).toEqual(["evaluate stg-hub@dep9999999 as afk_promotion", "prepare abc1234567 for hub", "confirm e-stg-hub as afk_promotion: afk's promotion: stg-hub to dep9999"]);
  });

  it("leaves the prepared release's staging to the ops manager where the release target's line doesn't name afk", async () => {
    const { w, acts } = world({ policy: accepted("deliver: stg-hub by afk, ops_manager\ndeliver: hub by ops_manager"), staged: { commit: "dep9999999", targets: ["stg-hub"], release: "hub" } });
    await promoteProduct(product, w);
    expect(acts).toEqual([]);
  });

  it("evaluates no prepared release at a staging step a target hold names, and stages it once the hold lifts (AFK-9656)", async () => {
    const staged = { commit: "dep9999999", targets: ["stg-hub"], release: "hub" };
    const { w, acts } = world({ policy: HUB_LINES, staged, held: { "stg-hub": "the ops manager holds stg-hub until AFK-1 lands: the claim grows first." } });
    expect(await promoteProduct(product, w)).toEqual([]);
    expect(acts).toEqual([]);
    const lifted = world({ policy: HUB_LINES, staged });
    await promoteProduct(product, lifted.w);
    expect(lifted.acts[0]).toBe("evaluate stg-hub@dep9999999 as afk_promotion");
  });

  it("confirms nothing in the release target's cluster while its prepare runs, and confirms it at the tick after (AFK-9992)", async () => {
    // A hub install leaves a newer build and frees staging, and acme's fence's promotion falls due in the same tick.
    const lines = accepted(["stg-hub", "hub", "acme-cell-fence", "hub-bundle", "globex-cell-fence"].map((t) => `deliver: ${t} by afk, ops_manager`).join("\n"));
    const own = [delivery({ id: "d-bundle", target: "hub-bundle" }), delivery({ id: "d-hub", target: "hub", version: "old0000000" }), delivery({ id: "d-far", target: "globex-cell-fence" })];
    const { w, acts, prepared } = world({ policy: lines, promotions: [promotion({ target: "acme-cell-fence", from: "stg-cell-fence" })], prepare: due, own, cluster: ["hub", "acme-cell-fence", "hub-bundle"] });
    const out = await promoteProduct(product, w);
    // The fence is evaluated, the prepare starts, and only the evaluation outside the hub's cluster is confirmed.
    expect(acts).toEqual(["evaluate acme-cell-fence@v2bbbbbbbb as afk_promotion", "prepare abc1234567 for hub", "confirm d-far as afk_promotion: afk's promotion: globex-cell-fence to v1aaaaa"]);
    expect(out.map((a) => [a.target, a.state])).toEqual([["acme-cell-fence", "evaluated"], ["hub", "preparing"], ["globex-cell-fence", "going"]]);
    // Nothing ran in the hub's cluster, so the prepare's evaluation of hub stands at the commit it landed, afk's own.
    prepared("hub", "dep1234567");
    // The next tick: the prepare superseded afk's older evaluation of hub, and the confirm already going is under way.
    const standing = (await w.ownEvaluations(product.id)).filter((d) => d.id !== "d-hub" && d.id !== "d-far");
    expect(standing.find((d) => d.target === "hub")).toMatchObject({ version: "dep1234567", job: "afk_promotion" });
    const next = world({ policy: lines, own: standing, cluster: ["hub", "acme-cell-fence", "hub-bundle"] });
    await promoteProduct(product, next.w);
    expect(next.acts).toEqual([
      "confirm e-acme-cell-fence as afk_promotion: afk's promotion: acme-cell-fence to v2bbbbb",
      "confirm e-hub as afk_promotion: afk's promotion: hub to dep1234",
      "confirm d-bundle as afk_promotion: afk's promotion: hub-bundle to v1aaaaa",
    ]);
  });

  it("stops staging the prepared commit after its third failed try", async () => {
    const failed = [1, 2, 3].map((i) => failure("stg-hub", "dep9999999", i * 60 * MIN));
    const { w, acts } = world({ policy: HUB_LINES, staged: { commit: "dep9999999", targets: ["stg-hub"], release: "hub" }, failed });
    await promoteProduct(product, w);
    expect(acts).toEqual([]);
  });
});

describe("an evaluation that runs past the tick, as a registry copy's image scan does (AFK-13895)", () => {
  beforeEach(() => evaluationsOffTick().clear());

  const never = new Promise<void>(() => {});
  /** The tick, or "still running" where it hasn't ended within a second. */
  const within = (p: Promise<unknown>) => Promise.race([p, new Promise((r) => setTimeout(() => r("still running"), 1_000))]);
  const older = delivery({ id: "old-ghcr", target: "ghcr", version: "v0aaaaaaaa" });
  const LINES3 = `${LINES}\ndeliver: ghcr by afk, ops_manager`;

  it("evaluates every other due step while its scan never ends, and neither starts it again nor confirms its older evaluation, in that tick or the next (criterion 1)", async () => {
    const { w, acts } = world({ policy: accepted(LINES3), offTick: ["ghcr"], until: { ghcr: never }, proposals: [proposal("ghcr", "c1")], promotions: [promotion()], own: [older] });
    const out = await within(promoteProduct(product, w));
    expect(out).not.toBe("still running");
    expect((out as { target: string; state: string }[]).map((a) => `${a.target} ${a.state}`)).toEqual(["ghcr evaluating", "prd evaluated", "prd going"]);
    expect(acts).toEqual(["evaluate ghcr@c1 as afk_promotion", "evaluate prd@v2bbbbbbbb as afk_promotion", "confirm e-prd as afk_promotion: afk's promotion: prd to v2bbbbb"]);
    // The next tick, the proposal still due and the older evaluation still standing: nothing on ghcr.
    const next = world({ policy: accepted(LINES3), offTick: ["ghcr"], until: { ghcr: never }, proposals: [proposal("ghcr", "c1")], own: [older] });
    expect(await within(promoteProduct(product, next.w))).toEqual([]);
    expect(next.acts).toEqual([]);
  });

  it("marks the proposal done only once the evaluation ends, and acts on the step again after it", async () => {
    let end = () => {};
    const ended = new Promise<void>((r) => (end = r));
    const { w, acts, detached } = world({ policy: accepted(LINES3), offTick: ["ghcr"], until: { ghcr: ended }, proposals: [proposal("ghcr", "c1")] });
    expect((await promoteProduct(product, w)).map((a) => a.state)).toEqual(["evaluating"]);
    expect(acts).toEqual(["evaluate ghcr@c1 as afk_promotion"]);
    expect(evaluationsOffTick().has("p1/ghcr")).toBe(true);
    end();
    await Promise.all(detached);
    expect(acts).toEqual(["evaluate ghcr@c1 as afk_promotion", "done ghcr@c1"]);
    expect(evaluationsOffTick().size).toBe(0);
    // Ended, its evaluation is afk's own, confirmed at the next tick as any other.
    const next = world({ policy: accepted(LINES3), offTick: ["ghcr"], own: [delivery({ id: "e-ghcr", target: "ghcr", version: "c1" })] });
    await promoteProduct(product, next.w);
    expect(next.acts).toEqual(["confirm e-ghcr as afk_promotion: afk's promotion: ghcr to c1"]);
  });

  it("records a rejected evaluation once as a refused try, leaves the proposal due, and tries the step again once the gap has passed", async () => {
    const { w, acts, detached, failed } = world({ policy: accepted(LINES3), offTick: ["ghcr"], rejects: { ghcr: new Error("the images' tree holds 3 fewer files than the scan read") }, proposals: [proposal("ghcr", "c1")] });
    await promoteProduct(product, w);
    await Promise.all(detached);
    expect(acts).toEqual(["evaluate ghcr@c1 as afk_promotion", "refused ghcr@c1: the images' tree holds 3 fewer files than the scan read"]);
    expect(evaluationsOffTick().size).toBe(0);
    const later = world({ policy: accepted(LINES3), offTick: ["ghcr"], until: { ghcr: never }, proposals: [proposal("ghcr", "c1")], failed, now: NOW + 11 * MIN });
    await promoteProduct(product, later.w);
    expect(later.acts).toEqual(["evaluate ghcr@c1 as afk_promotion"]);
  });

  it("evaluates a step whose kind runs in the tick as it always has, awaiting it", async () => {
    const { w, acts } = world({ policy: accepted(LINES3), proposals: [proposal("ghcr", "c1")] });
    expect((await promoteProduct(product, w)).map((a) => a.state)).toEqual(["evaluated", "going"]);
    expect(acts.slice(0, 2)).toEqual(["evaluate ghcr@c1 as afk_promotion", "done ghcr@c1"]);
  });
});
