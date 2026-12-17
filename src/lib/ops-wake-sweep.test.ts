import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openConnection, storeOver } from "./store";
import { preparedState } from "./store/prepared-state";
import {
  EXPIRY_REVIEW_WAKE_TASK,
  EXPIRY_WAKE_TASK,
  isPlatformPrompt,
  RELEASE_TRAIN_WAKE_TASK,
  RESTORE_REHEARSAL_WAKE_TASK,
  SERVES_WAKE_TASK,
  TARGETS_BREACH_WAKE_TASK,
  ROLLBACK_WAKE_TASK,
  CONFIRM_DELIVERY_WAKE_TASK,
  PREPARE_RELEASE_WAKE_TASK,
  PROPOSE_DELIVERY_WAKE_TASK,
} from "./wakes";
import { liveAsking, sweepOpsWakes, tryWhy, TRY_WHY_MAX, type OpsWakeSweepWorld } from "./ops-wake-sweep";
import { liveSessions } from "./live-sessions";
import type { LiveSessionFace } from "./live-session-face";
import type { OpsSettled, OpsTold } from "./ops-tell";
import { readExpiries, readOpsPolicy, readReleaseTrain } from "./ops-wakes";
import { TEST_DB } from "./store/test-store";
import { putBackLostTells } from "./lost-tells";
import { LOST_TELLS, sweepLostTells, type LostTellsSweepWorld } from "./lost-tells-sweep";
import { log } from "./log";
import type { Delivery } from "./domain/declared-tools";
import type { Promotion, StaleStagingFence } from "./delivery/candidates";
import { promoteProduct, type PromoteWorld } from "./delivery/promote";
import { AFK_PROMOTION_JOB, FAILED_TRY, PROMOTE_TRIES } from "./afk-jobs";
import type { HeldCall } from "./proposed-deliveries";
import type { SpentHeld } from "./proposed-deliveries-prepare";
import { incidentSubject, type PastHold, type ReleaseHold, type ReleaseHoldLift } from "./release-hold-words";
import type { InstallFailure } from "./release-train";
import { ROLE_COPY } from "./role-copy";
import { stagingFrees } from "./delivery/staging-frees";
import type { SoakFreeRead } from "./delivery/staging-targets";
import type { StagingStep } from "./delivery/staging";

const DAY = 86_400_000;

const STG = "https://stg.example/health";

/**
 * A policy whose window is always open — a 24-hour window, since its end is
 * not after its start. It says it serves nobody, so the one serves ask
 * (AFK-2876) stays out of every case but its own.
 */
const ALWAYS = `\`\`\`ops-schedule
soak: 24h
window: daily 00:00-00:00 UTC
stg_health: ${STG}
expiry_lead: 30d
serves: none
\`\`\``;

/** `ALWAYS` with a weekly restore rehearsal. */
const WITH_REHEARSAL = ALWAYS.replace("expiry_lead: 30d\n", "expiry_lead: 30d\nrehearsal: 7d\n");

/** One store for the file, put back to its migrated state before each case (AFK-3332). */
const connection = openConnection(TEST_DB);
const store = storeOver(connection);
let restore: () => Promise<void>;
beforeAll(async () => {
  restore = await preparedState(connection);
});
beforeEach(async () => await restore());

let scratches = 0;

/** A landing's proposal, on a target the product has: a proposal stands only while its target does (AFK-6683). */
async function propose(productId: string, target: string, commit: string): Promise<void> {
  if (!(await store.getDeliveryTarget(productId, target))) {
    await store.putDeliveryTarget(productId, target, { kind: "terraform-job", repo: "deploy", directory: target, context: "colima", namespace: "afk-terraform", credential: null, health: null });
  }
  expect(await store.proposeDelivery(productId, target, commit)).toBe(true);
}
/** The ops manager's hold on new releases as `scratch` scripts it: lifted where a case says so, dropped and put back by its `setAt`. */
function releaseHoldWorld(releaseHold: { stored: ReleaseHold | null; lifted: ReleaseHoldLift | null }): Pick<OpsWakeSweepWorld, "releaseHoldLifted" | "dropReleaseHold" | "restoreReleaseHold"> {
  return {
    releaseHoldLifted: async () => (releaseHold.stored && releaseHold.lifted ? { hold: releaseHold.stored, as: releaseHold.lifted } : null),
    dropReleaseHold: async (_p, setAt) => {
      if (releaseHold.stored?.setAt === setAt) releaseHold.stored = null;
    },
    restoreReleaseHold: async (_p, hold) => {
      releaseHold.stored ??= hold;
    },
  };
}

async function scratch(opts: { policy?: string; accepted?: boolean; role?: boolean; managed?: boolean } = {}) {
  // A case may build more than one, and names are unique.
  const product = await store.createProduct(`Ops scratch ${++scratches}`, { managed: opts.managed });
  if (opts.role !== false) await store.setProductRole(product.id, "ops_manager", true);
  const doc = await store.createDoc(
    { productId: product.id, roleJob: "ops_manager" },
    opts.managed === false ? "Working agreement" : "Ops policy",
    `stg is disposable.\n\n${opts.policy ?? ALWAYS}\n`,
  );
  if (opts.accepted !== false) await store.setDocAccepted(doc.id, true);
  const wakes: { label: string; task: string }[] = [];
  /** Who heard each of `wakes`: the live session told, or null for a wake; and the event the words carried. */
  const heard: { live: string | null; event: { type: string; payload: unknown } }[] = [];
  const door: OpsTold[] = [];
  let held: ((r: OpsSettled) => Promise<void>) | null = null;
  const health: Record<string, string | null> = {};
  const breached: string[] = [];
  const ready: Delivery[] = [];
  const busy = new Set<string>();
  const preparable: { build: string | null; staging?: string; pastHold?: PastHold } = { build: null };
  /** The prepared release staging hasn't run, scripted: `proposed-deliveries.test.ts` proves what `preparedStagingDue` finds (AFK-6850). */
  const stageable: { deliveryId: string | null; commit: string; targets: string[] } = { deliveryId: null, commit: "d24c01f".padEnd(40, "0"), targets: ["stg-hub"] };
  /** Proposals on a staging step free for a candidate (AFK-5516), by target; and what a step after staging reads, scripted: `candidates.test.ts` proves what each finds. */
  const staging = new Set<string>();
  const climbs: { due: Promotion[]; stalled: Promotion[] } = { due: [], stalled: [] };
  /** Evaluations being confirmed or with the user, scripted: `proposed-deliveries.test.ts` proves what holds one (AFK-4844). */
  const confirming = new Set<string>();
  /** Due steps whose step before's deliverer is mid-turn within its grace, as target@version, scripted: `proposed-deliveries-evaluator.test.ts` proves what `waitsOnDeliverer` reads (AFK-9220). */
  const delivering = new Set<string>();
  /** Builds whose prepare wake waits on a full ops manager mid-turn within its grace, scripted: `proposed-deliveries-evaluator.test.ts` proves what `waitsOnRole` reads (AFK-9327). */
  const preparing = new Set<string>();
  /** Confirming calls that came back held, scripted: `proposed-deliveries.test.ts` proves what `heldCallOf` reads (AFK-8400). */
  const heldCalls = new Map<string, HeldCall>();
  /** The ops manager's hold on new releases, scripted: `proposed-deliveries.test.ts` proves when one lifts (AFK-5884). */
  const releaseHold: { stored: ReleaseHold | null; lifted: ReleaseHoldLift | null } = { stored: null, lifted: null };
  /** Proposals on the release chain's staging target, marked so. */
  const release = new Set<string>();
  /** The hub's prepared release Install now failed on, scripted: `release-install-failure.test.ts` proves what `installFailure` finds (AFK-5422). */
  const installFailed: { now: InstallFailure | null } = { now: null };
  /** Targets afk has stopped trying on a line that names it, scripted: `promote.test.ts` proves when it stops (AFK-9440). */
  const afkStopped = new Set<string>();
  /** Builds afk tried to prepare and failed, scripted: `proposed-deliveries.test.ts` proves what `afkPrepareFailed` reads (AFK-9441). */
  const afkFailed = new Set<string>();
  /** Staging fences whose candidate rendered a chart their hub no longer names, scripted: `candidates.test.ts` proves what `staleStagingFences` finds (AFK-11285). */
  const restage: StaleStagingFence[] = [];
  /** afk's prepare held behind its own spent staging evaluation, scripted: `proposed-deliveries-prepare.test.ts` proves what `afkSpentHeld` reads (AFK-14162). */
  const spentHeld: { now: SpentHeld | null } = { now: null };
  const world: OpsWakeSweepWorld = {
    opsPolicyFor: store.opsPolicyFor,
    getDoc: store.getDoc,
    noteStgCommit: store.noteStgCommit,
    opsWokenFor: store.opsWokenFor,
    opsWokenAmong: store.opsWokenAmong,
    lastOpsWake: store.lastOpsWake,
    listExpiries: store.listExpiries,
    listProducts: async () => await store.listProducts(),
    lastRehearsal: store.lastRehearsal,
    lastPassedRehearsal: store.lastPassedRehearsal,
    readHealthCommit: async (url) => health[url] ?? null,
    carriesCommit: async (deployed, awaited) => deployed.startsWith(awaited) || awaited.startsWith(deployed),
    listActiveProducts: async () => await store.listProducts("active"),
    recordOpsWake: store.recordOpsWake,
    expiryReviewsOwed: store.expiryReviewsOwed,
    clearExpiryReview: store.clearExpiryReview,
    oweExpiryReview: store.oweExpiryReview,
    // Deliveries whose place crossed its targets in a watch, unwoken: what `targetsBreachesDue` finds, scripted here.
    targetsBreaches: async (p, _watchMs, _now) => {
      const due: string[] = [];
      for (const id of breached) if (!(await store.opsWokenFor(p.id, "targets", id))) due.push(id);
      return due;
    },
    rollBack: async () => [],
    // The proposal's reads (AFK-1925), scripted: `proposed-deliveries.test.ts` proves what each finds.
    confirmsDue: async (p) => {
      const due = [];
      for (const d of ready) if (!(await store.opsWokenFor(p.id, "confirm", d.id, heldCalls.get(d.id)?.at))) due.push(d);
      return due;
    },
    proposalsDue: async (p) =>
      (await store.listDeliveryProposals(p.id)).filter((x) => !x.wokenAt && !busy.has(x.target)).map((x) => (staging.has(x.target) ? { ...x, staging: true as const, ...(release.has(x.target) ? { release: true as const } : {}) } : x)),
    mainTip: async (_p, target) => (staging.has(target) ? "f00dfeed0123456789" : null),
    promotions: async () => climbs,
    // No staging frees but where a case reads them (`withFrees`, AFK-12803).
    stagingFrees: async () => [],
    afkStopped: async (_p, target) => afkStopped.has(target),
    restageDue: async () => restage,
    // afk's own failed tries as the store keeps them, as the platform reads them.
    afkFailedTries: async (p, target, at) => await store.listDeliveries(p.id, { target, job: AFK_PROMOTION_JOB, state: [...FAILED_TRY], ...at, limit: PROMOTE_TRIES }),
    confirmHeld: async (_p, id) => confirming.has(id),
    delivererHeld: async (p) => delivering.has(`${p.target}@${p.version}`),
    heldCallOf: async (_p, id) => heldCalls.get(id) ?? null,
    markProposalWoken: store.markProposalWoken,
    prepareDue: async (p) => {
      if (!preparable.build || (await store.opsWokenFor(p.id, "prepare", preparable.build))) return null;
      const past = preparable.pastHold;
      if (!past) return { build: preparable.build, staging: preparable.staging ?? null };
      // As `pastTheHold` reads them: each commit told under this hold lets nothing past again.
      const incidents = [];
      for (const i of past.incidents) if (!(await store.opsWokenFor(p.id, "prepare", incidentSubject(i), past.hold.setAt))) incidents.push(i);
      return incidents.length ? { build: preparable.build, staging: preparable.staging ?? null, pastHold: { ...past, incidents } } : null;
    },
    prepareHeld: async (_p, build) => preparing.has(build),
    preparedStagingDue: async (p) =>
      stageable.deliveryId && !(await store.opsWokenFor(p.id, "prepare", stageable.deliveryId)) ? { deliveryId: stageable.deliveryId, commit: stageable.commit, targets: stageable.targets } : null,
    // As the platform reads it on a hub whose release target is hub, after stg-hub (AFK-9441).
    afkPrepares: async (_p, lines) => lines.has("hub") && lines.has("stg-hub"),
    afkPrepareFailed: async (_p, build) => afkFailed.has(build),
    spentHeld: async () => spentHeld.now,
    installFailed: async () => installFailed.now,
    ...releaseHoldWorld(releaseHold),
    forgetOpsWake: store.forgetOpsWake,
    unmarkProposalWoken: store.unmarkProposalWoken,
    // The one door (AFK-4905), scripted: each tick takes the next answer queued in `door`, and with none queued wakes a fresh session.
    tell: async (_productId, how, say, settled) => {
      const run = async (r: OpsSettled): Promise<OpsTold> => {
        if (!("told" in r || "woke" in r)) {
          await settled(r);
          return r;
        }
        const live = "told" in r ? r.told : null;
        const said = await say(live);
        if (!said) {
          await settled({ dropped: true });
          return { dropped: true };
        }
        wakes.push({ label: said.label ?? how.label, task: said.message });
        heard.push({ live, event: said.event });
        await settled(r);
        return r;
      };
      const r = door.shift() ?? { woke: `s${wakes.length + 1}` };
      if ("held" in r) {
        held ??= async (end) => void (await run(end));
        return r;
      }
      return await run(r);
    },
  };
  /** The turn end a held run waits for: what the door does then. */
  const turnEnds = async (r: OpsSettled) => {
    const run = held;
    held = null;
    await run?.(r);
  };
  /** Put `build` on stg, first seen there now: the train's candidate from here, its soak counted from now. */
  const onStg = async (build: string) => {
    health[STG] = build;
    await store.noteStgCommit(product.id, build, new Date().toISOString());
  };
  return { store, product: (await store.getProduct(product.id))!, world, wakes, heard, door, turnEnds, health, onStg, breached, ready, busy, preparable, stageable, staging, climbs, confirming, delivering, preparing, heldCalls, releaseHold, release, installFailed, afkStopped, afkFailed, restage, spentHeld };
}

/**
 * A scratch whose sweep reads staging's frees (AFK-12803): `stagingFrees` over the store's deliveries on stg-hub,
 * before hub, with each candidate's soak scripted by version in `soaked` (`staging-targets.test.ts` proves what it
 * reads), and each read it made, the version and the instant, in `soakReads`.
 */
async function withFrees(opts: Parameters<typeof scratch>[0] = {}) {
  const s = await scratch(opts);
  const soaked = new Map<string, SoakFreeRead>();
  const soakReads: { version: string; at: string }[] = [];
  s.world.stagingFrees = async (p, now) =>
    await stagingFrees(p, now, {
      steps: async () => [FREE_STEP],
      deliveries: async (productId, target, limit) => await store.listDeliveries(productId, { target, state: ["running", "delivered"], limit }),
      lastTaken: async (productId, target) => (await store.listDeliveries(productId, { target, state: "delivered", limit: 1 }))[0] ?? null,
      taken: async (prod, step, version) => (await store.listDeliveries(prod.id, { target: step.next!, state: "delivered", version, limit: 1 })).length > 0,
      soakFree: async (q) => {
        soakReads.push({ version: q.candidate.version, at: q.at.toISOString() });
        return soaked.get(q.candidate.version) ?? { free: null, soak: null };
      },
      told: async (productId, subject) => await store.opsWokenFor(productId, "stalled", subject),
    });
  return { ...s, soaked, soakReads };
}

/** The staging step the frees are read on (AFK-12803): stg-hub, before hub. */
const FREE_STEP = { chain: { name: "hub", repo: "afk", spec: { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [{ gate: "soak" }] }] } }, staging: { name: "stg-hub" }, next: "hub" } as unknown as StagingStep;

const later = (ms: number) => new Date(Date.now() + ms);

describe("a measured gate's watch breach (AFK-1752)", () => {
  it("wakes ahead of the release train, once per delivery, rollback first", async () => {
    const { world, wakes, onStg, store, product, breached } = await scratch();
    await onStg("abc1234");
    breached.push("delivery-1");
    await sweepOpsWakes(later(DAY + 60_000), world);
    expect(wakes).toEqual([{ label: "Targets breach", task: TARGETS_BREACH_WAKE_TASK }]);
    expect(await store.recentOpsWakes(product.id)).toMatchObject([{ kind: "targets", subject: "delivery-1" }]);
    await sweepOpsWakes(later(DAY + 120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Targets breach", "Release train"]);
  });
  it("says what afk did where a rollback line had afk roll the place back itself (AFK-5511)", async () => {
    const policy = ALWAYS.replace("serves: none\n", "serves: none\ndeliver: prd by ops_manager\nwatch: 30m\nrollback: prd\n");
    const { world, wakes, breached } = await scratch({ policy });
    const asked: string[] = [];
    world.rollBack = async (_p, schedule) => {
      asked.push(schedule.rollbacks.join(","));
      return [{ breach: "delivery-1", target: "prd", state: "going", deliveryId: "d-afk", why: "afk's rollback" }];
    };
    breached.push("delivery-1");
    await sweepOpsWakes(later(60_000), world);
    expect(asked[0]).toBe("prd");
    expect(wakes[0]).toEqual({ label: "Rolled back", task: ROLLBACK_WAKE_TASK });
  });

  it("asks afk to roll nothing back where the policy names no rollback line", async () => {
    const { world, breached } = await scratch();
    let asked = false;
    world.rollBack = async () => ((asked = true), []);
    breached.push("delivery-1");
    await sweepOpsWakes(later(60_000), world);
    expect(asked).toBe(false);
  });
});

describe("the proposal's wakes (AFK-1925)", () => {
  it("wakes to evaluate a target a landing changed, once per landing, and again for a newer one", async () => {
    const { world, wakes, store, product } = await scratch();
    await propose(product.id, "hub-infra", "a".repeat(40));
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([{ label: "Delivery proposed", task: PROPOSE_DELIVERY_WAKE_TASK }]);
    expect(await store.recentOpsWakes(product.id)).toMatchObject([{ kind: "propose", subject: `hub-infra@${"a".repeat(40)}` }]);
    expect((await store.listDeliveryProposals(product.id))[0].wokenAt).not.toBeNull();
    await sweepOpsWakes(later(60_000), world);
    expect(wakes).toHaveLength(1);
    await propose(product.id, "hub-infra", "b".repeat(40));
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Delivery proposed", "Delivery proposed"]);
  });

  it("waits while a delivery runs on the target, and wakes once it ends", async () => {
    const { world, wakes, store, product, busy } = await scratch();
    await propose(product.id, "hub-infra", "a".repeat(40));
    busy.add("hub-infra");
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([]);
    expect((await store.listDeliveryProposals(product.id))[0].wokenAt).toBeNull();
    busy.delete("hub-infra");
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Delivery proposed"]);
  });

  it("wakes to confirm an evaluation whose evidence is met before proposing more, once per delivery", async () => {
    const { world, wakes, store, product, ready } = await scratch();
    await propose(product.id, "gcp-infra", "c".repeat(40));
    ready.push({ id: "delivery-9" } as Delivery);
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([{ label: "Delivery ready", task: CONFIRM_DELIVERY_WAKE_TASK }]);
    expect(await store.recentOpsWakes(product.id)).toMatchObject([{ kind: "confirm", subject: "delivery-9" }]);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Delivery ready", "Delivery proposed"]);
  });

  it("wakes to confirm once more for each confirming call that came back held, past the wake it spent, naming the accepted Delivery (AFK-8400)", async () => {
    const { world, wakes, store, product, ready, heldCalls } = await scratch();
    ready.push({ id: "delivery-9" } as Delivery);
    await sweepOpsWakes(later(0), world);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Delivery ready"]);
    // Its call came back held on a range review reading, which reads met now (case 2).
    // Read once: a second read of the clock can cross a minute the words name (AFK-9508).
    const heldAt = later(90_000).toISOString();
    heldCalls.set("delivery-9", { at: heldAt, item: null });
    await sweepOpsWakes(later(120_000), world);
    await sweepOpsWakes(later(180_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Delivery ready", "Delivery ready"]);
    expect(wakes[1].task).toContain(`Your confirming call on delivery delivery-9 at ${heldAt.slice(0, 16).replace("T", " ")} UTC came back held on lines a wait lifts, and they read met now: make the identical call with deliver`);
    expect(wakes[1].task.endsWith(CONFIRM_DELIVERY_WAKE_TASK.slice(CONFIRM_DELIVERY_WAKE_TASK.lastIndexOf("\n\n")))).toBe(true);
    // The identical call an Accept brought came back held too (case 1): the words name that Delivery.
    heldCalls.set("delivery-9", { at: later(200_000).toISOString(), item: { id: "q-7", header: "Deliver fence" } });
    await sweepOpsWakes(later(240_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Delivery ready", "Delivery ready", "Delivery ready"]);
    expect(wakes[2].task).toContain('The user accepted its Delivery "Deliver fence" (q-7) and that Accept is still unspent: make the identical call with deliver');
    expect((await store.recentOpsWakes(product.id)).map((w) => [w.kind, w.subject])).toEqual([
      ["confirm", "delivery-9"],
      ["confirm", "delivery-9"],
      ["confirm", "delivery-9"],
    ]);
  });

  it("wakes on a hub to prepare a built release a todo waits on, once per build", async () => {
    const { world, wakes, store, product, preparable } = await scratch();
    preparable.build = "build-1";
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([{ label: "Release to prepare", task: PREPARE_RELEASE_WAKE_TASK }]);
    expect(await store.recentOpsWakes(product.id)).toMatchObject([{ kind: "prepare", subject: "build-1" }]);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes).toHaveLength(1);
  });

  it("are platform turns, never drawn as someone's words", () => {
    for (const t of [PROPOSE_DELIVERY_WAKE_TASK, CONFIRM_DELIVERY_WAKE_TASK, PREPARE_RELEASE_WAKE_TASK]) expect(isPlatformPrompt(t)).toBe(true);
  });
});

describe("an Install now that failed on a hub's prepared release (AFK-5422)", () => {
  const failure = (subject: string): InstallFailure => ({
    subject,
    sha: "0123456789ab".padEnd(40, "c"),
    deliveryId: subject.split(":")[0],
    state: "evaluated",
    why: subject.split(":").slice(1).join(":"),
    tail: ["Error: looks like the chart repository is not valid", "✗ deploy/hub/install.sh hub (diff) exited 1"],
    holds: ["ops_manager's evaluation of hub at d24c01f waits on the user's card, and an evaluation now would void it (delivery d-1)"],
  });

  it("wakes ahead of a confirm, once per delivery and cause, naming the tail and the holds, and again for a new cause", async () => {
    const { world, wakes, store, product, ready, installFailed } = await scratch();
    installFailed.now = failure("d-1:deploy/hub/install.sh hub (diff) exited 1");
    ready.push({ id: "d-2" } as Delivery);
    await sweepOpsWakes(later(0), world);
    expect(wakes.map((w) => w.label)).toEqual(["Install now failed"]);
    expect(wakes[0].task).toContain("afk 0123456789ab (delivery d-1), before anything ran");
    expect(wakes[0].task).toContain("✗ deploy/hub/install.sh hub (diff) exited 1");
    expect(wakes[0].task).toContain("- ops_manager's evaluation of hub at d24c01f waits on the user's card");
    expect(await store.recentOpsWakes(product.id)).toMatchObject([{ kind: "install", subject: "d-1:deploy/hub/install.sh hub (diff) exited 1" }]);

    // Pressed again for the same cause: nothing new, so the next tick says what else is due.
    await sweepOpsWakes(later(5 * 60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Install now failed", "Delivery ready"]);

    // A press that fails for another reason is a new finding.
    installFailed.now = failure("d-1:the Zot port-forward didn't come up");
    await sweepOpsWakes(later(10 * 60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Install now failed", "Delivery ready", "Install now failed"]);
  });

  it("tells again where a restart took the woken session before its first turn", async () => {
    const { world, wakes, heard, store, product, installFailed } = await scratch();
    installFailed.now = failure("d-1:deploy/hub/install.sh hub (diff) exited 1");
    await sweepOpsWakes(later(0), world);
    const row = await store.createSession("product", product.id, "Ops manager", "ops_manager");
    await store.appendSessionEvent(row.id, heard[0].event.type, heard[0].event.payload);
    await store.recordSessionStatus(row.id, "starting");
    const { ended, errored } = await store.reconcileDeadSessions([]);
    expect(await putBackLostTells([...ended, ...errored], store)).toBe(1);
    await sweepOpsWakes(later(5 * 60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Install now failed", "Install now failed"]);
  });
});

describe("the wake after the ops manager's hold on new releases lifts (AFK-5884)", () => {
  const hold: ReleaseHold = { until: { kind: "lands", ref: "AFK-1234" }, why: "Every recording fails in its cell.", setAt: "2026-11-15T18:00:00.000Z", setBy: "s-ops" };
  const LIFTED = "The hold you set at 2026-11-15 18:00 UTC, until AFK-1234 lands, lifted as AFK-1234 landed: read why it stood before you prepare.";

  it("says the lift once, under the wake's label as it stands, and clears the hold once said", async () => {
    const { world, wakes, preparable, releaseHold } = await scratch();
    releaseHold.stored = hold;
    releaseHold.lifted = "landed";
    preparable.build = "build-1";
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([{ label: "Release to prepare", task: PREPARE_RELEASE_WAKE_TASK.replace("\n\n**One todo", `\n\n${LIFTED}\n\n**One todo`) }]);
    expect(wakes[0].task).not.toBe(PREPARE_RELEASE_WAKE_TASK);
    expect(releaseHold.stored).toBeNull();
    preparable.build = "build-2";
    await sweepOpsWakes(later(60_000), world);
    expect(wakes[1]).toEqual({ label: "Release to prepare", task: PREPARE_RELEASE_WAKE_TASK });
  });

  it("says it on the staging candidate's wakes, the train's and a landing's on the release chain, never on another chain's", async () => {
    const { world, wakes, store, product, preparable, releaseHold, staging, release } = await scratch();
    releaseHold.stored = hold;
    releaseHold.lifted = "bound";
    staging.add("stg-cell");
    await propose(product.id, "stg-cell", "a".repeat(40));
    await sweepOpsWakes(later(0), world);
    expect(wakes[0].label).toBe("Candidate for staging");
    expect(wakes[0].task).not.toContain("The hold you set");
    staging.add("stg-hub");
    release.add("stg-hub");
    await propose(product.id, "stg-hub", "b".repeat(40));
    await sweepOpsWakes(later(60_000), world);
    expect(wakes[1].label).toBe("Candidate for staging");
    expect(wakes[1].task).toContain("lifted at its 7-day bound: read why it stood before you prepare.");
    releaseHold.stored = { ...hold, setAt: "2026-11-15T19:00:00.000Z" };
    releaseHold.lifted = "time";
    preparable.build = "build-1";
    preparable.staging = "stg-hub";
    await sweepOpsWakes(later(120_000), world);
    expect(wakes[2].label).toBe("Candidate for staging");
    expect(wakes[2].task).toContain("lifted at its time: read why it stood before you prepare.");
  });

  it("says the hold and the incident that took a build past it on both labels, and stamps the incident's commit beside the build, put back where the session never came up (AFK-8150)", async () => {
    const { world, wakes, preparable, store, product } = await scratch();
    const sha = "d3a1f70".padEnd(40, "0");
    preparable.build = "build-1";
    preparable.staging = "stg-hub";
    preparable.pastHold = { hold, standing: true, incidents: [{ ref: "AFK-8178", repoName: "afk", sha, by: "landed" }] };
    const tell = world.tell;
    let failed: (() => Promise<void>) | null = null;
    world.tell = async (productId, how, say, settled) => {
      const r = await tell(productId, how, say, settled);
      failed = async () => await settled({ refused: "start-failed" });
      return r;
    };
    await sweepOpsWakes(later(0), world);
    expect(wakes[0].label).toBe("Candidate for staging");
    const PAST =
      "Your hold on new releases still stands, set at 2026-11-15 18:00 UTC until AFK-1234 lands. Its why: Every recording fails in its cell. This build came past it only on an incident's commit the release target doesn't run yet: AFK-8178's landed fix, afk d3a1f70. This is the one wake that commit gets under the hold: no later build carrying it wakes you past it, so where you mean to prepare a build still building, wait for it in this session.";
    expect(wakes[0].task).toContain(PAST);
    expect(wakes[0].task).toContain("Where none does, prepare nothing and say so. Where one does, prepare it, and stage it only as far as the hold's why allows.");
    expect(wakes[0].task).toContain("deliver stg-hub at that commit only as far as the hold below allows");
    expect(wakes[0].task).not.toContain("deliver stg-hub at that commit, as your Ops policy's");
    expect((await store.recentOpsWakes(product.id)).map((w) => [w.kind, w.subject]).sort()).toEqual([["prepare", "build-1"], ["prepare", `incident@afk:${sha}`]]);
    // The next build carrying it wakes nobody.
    preparable.build = "build-2";
    await sweepOpsWakes(later(60_000), world);
    expect(wakes).toHaveLength(1);
    // The session never came up: both stamps go, so the next look wakes it past the hold again.
    await failed!();
    expect(await store.recentOpsWakes(product.id)).toEqual([]);
    world.tell = tell;
    preparable.staging = undefined;
    preparable.pastHold = { hold, standing: true, incidents: [{ ref: "AFK-8140", repoName: "afk", sha, by: "waits" }] };
    await sweepOpsWakes(later(120_000), world);
    expect(wakes[1].label).toBe("Release to prepare");
    expect(wakes[1].task).toContain("This build came past it only on an incident's commit the release target doesn't run yet: the afk d3a1f70 that AFK-8140 waits for.");
    expect(wakes[1].task.indexOf("This is the one wake")).toBeLessThan(wakes[1].task.indexOf("**One todo"));
  });

  it("says it beside the lifted-hold sentence, where a hold lifted as its todo landed holds a build that lacks the landing (AFK-8150)", async () => {
    const { world, wakes, preparable, releaseHold } = await scratch();
    releaseHold.stored = hold;
    releaseHold.lifted = "landed";
    preparable.build = "build-1";
    preparable.staging = "stg-hub";
    preparable.pastHold = { hold, standing: false, incidents: [{ ref: "AFK-8178", repoName: "afk", sha: "d3a1f70".padEnd(40, "0"), by: "landed" }] };
    await sweepOpsWakes(later(0), world);
    expect(wakes[0].task).toContain("Your hold on new releases, set at 2026-11-15 18:00 UTC until AFK-1234 lands, holds this build all the same, since the build doesn't carry what its todo landed.");
    expect(wakes[0].task).toContain(LIFTED);
    expect(wakes[0].task).not.toContain("still stands");
  });

  it("puts the hold back where the wake that said so never came up, so the next wake says it again", async () => {
    const { world, wakes, preparable, releaseHold, store, product } = await scratch();
    releaseHold.stored = hold;
    releaseHold.lifted = "closed";
    preparable.build = "build-1";
    const tell = world.tell;
    let failed: (() => Promise<void>) | null = null;
    world.tell = async (productId, how, say, settled) => {
      const r = await tell(productId, how, say, settled);
      failed = async () => await settled({ refused: "start-failed" });
      return r;
    };
    await sweepOpsWakes(later(0), world);
    expect(releaseHold.stored).toBeNull();
    await failed!();
    expect(releaseHold.stored).toEqual(hold);
    expect(await store.recentOpsWakes(product.id)).toEqual([]);
    world.tell = tell;
    await sweepOpsWakes(later(5 * 60_000), world);
    expect(wakes.map((w) => w.task.includes("lifted as AFK-1234 closed: read why it stood before you prepare."))).toEqual([true, true]);
  });
});

describe("candidates onto staging and promotion from it (AFK-5516)", () => {
  const promotion = (o: Partial<Promotion> = {}): Promotion => ({ chain: "site", target: "prd", from: "stg", version: "c".repeat(40), since: new Date(Date.now() - 2 * 3_600_000).toISOString(), unmet: [], evaluated: null, ...o });

  it("wakes for a staging step free for a candidate naming main's tip, after the other proposals, once per landing", async () => {
    const { world, wakes, store, product, staging } = await scratch();
    staging.add("stg");
    await propose(product.id, "stg", "a".repeat(40));
    await propose(product.id, "hub-infra", "b".repeat(40));
    await sweepOpsWakes(later(0), world);
    await sweepOpsWakes(later(60_000), world);
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Delivery proposed", "Candidate for staging"]);
    expect(wakes[1].task).toMatch(/^Ops scratch \d+'s staging is free for a new candidate: stg at main's tip f00dfeed0123\./);
    expect(await store.recentOpsWakes(product.id)).toMatchObject([
      { kind: "propose", subject: `stg@${"a".repeat(40)}` },
      { kind: "propose", subject: `hub-infra@${"b".repeat(40)}` },
    ]);
  });

  it("wakes to promote a step whose gates are met once per candidate and step, in chain order, and a second tick wakes nothing", async () => {
    const { world, wakes, store, product, climbs } = await scratch();
    climbs.due.push(promotion(), promotion({ target: "fence-b", from: "prd" }));
    await sweepOpsWakes(later(0), world);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote"]);
    expect(wakes[0].task).toContain(`prd at ${"c".repeat(12)}, which stg runs; fence-b at ${"c".repeat(12)}, which prd runs`);
    expect((await store.recentOpsWakes(product.id)).map((w) => [w.kind, w.subject]).sort()).toEqual([
      ["promote", `fence-b@${"c".repeat(40)}`],
      ["promote", `prd@${"c".repeat(40)}`],
    ]);
    // The next candidate is a wake of its own.
    climbs.due.splice(0, 2, promotion({ version: "d".repeat(40) }));
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote", "Promote"]);
  });

  it("wakes once more to confirm the ops manager's own evaluation of a step it was told to promote, as a hub's prepare makes", async () => {
    const { world, wakes, store, product, climbs } = await scratch();
    climbs.due.push(promotion({ target: "hub", from: "stg-hub" }));
    await sweepOpsWakes(later(0), world);
    climbs.due.splice(0, 1, promotion({ target: "hub", from: "stg-hub", evaluated: "delivery-7" }));
    await sweepOpsWakes(later(60_000), world);
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote", "Promote"]);
    expect((await store.recentOpsWakes(product.id)).map((w) => w.subject).sort()).toEqual([`hub@${"c".repeat(40)}`, `hub@${"c".repeat(40)}#delivery-7`]);
  });

  it("names no evaluation a confirming call is on, or a card stands on, and names it at the next tick once neither does (AFK-4844)", async () => {
    const { world, wakes, store, product, climbs, confirming } = await scratch();
    // The candidate's own Promote went out, and the ops manager evaluated the step and began confirming it (row 957's case).
    climbs.due.push(promotion({ target: "hub", from: "stg-hub" }));
    await sweepOpsWakes(later(0), world);
    climbs.due.splice(0, 1, promotion({ target: "hub", from: "stg-hub", evaluated: "delivery-8" }));
    confirming.add("delivery-8");
    await sweepOpsWakes(later(60_000), world);
    // The call ended by storing the user's card (row 959's case): still nothing.
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote"]);
    expect((await store.recentOpsWakes(product.id)).map((w) => w.subject)).toEqual([`hub@${"c".repeat(40)}`]);
    // The card was withdrawn, or the call threw, with the delivery still evaluated: due again.
    confirming.delete("delivery-8");
    await sweepOpsWakes(later(180_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote", "Promote"]);
    expect((await store.recentOpsWakes(product.id)).map((w) => w.subject).sort()).toEqual([`hub@${"c".repeat(40)}`, `hub@${"c".repeat(40)}#delivery-8`]);
  });

  it("names no unevaluated step while the session that delivered the step before waits within its grace, and names it once it doesn't (AFK-9220)", async () => {
    const { world, wakes, store, product, climbs, delivering } = await scratch();
    // Wake 1165's case: stg-hub-infra delivered by a session still mid-turn, hub-infra due with no evaluation.
    climbs.due.push(promotion({ target: "hub", from: "stg-hub", deliveredBy: "s-ops" }));
    delivering.add(`hub@${"c".repeat(40)}`);
    await sweepOpsWakes(later(0), world);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes).toEqual([]);
    // That session evaluated the step: the deliverer's grace no longer applies, and `confirmHeld` judges it.
    climbs.due.splice(0, 1, promotion({ target: "hub", from: "stg-hub", deliveredBy: "s-ops", evaluated: "delivery-9" }));
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote"]);
    expect((await store.recentOpsWakes(product.id)).map((w) => w.subject)).toEqual([`hub@${"c".repeat(40)}#delivery-9`]);
    // A candidate whose deliverer went idle, ended or ran out its grace: due at once.
    climbs.due.splice(0, 1, promotion({ target: "hub", from: "stg-hub", deliveredBy: "s-ops", version: "d".repeat(40) }));
    await sweepOpsWakes(later(180_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote", "Promote"]);
  });

  it("names an evaluation it was told to promote once more after its confirming call came back held, with the accepted Delivery (AFK-8400)", async () => {
    const { world, wakes, store, product, climbs, heldCalls } = await scratch();
    climbs.due.push(promotion({ target: "hub", from: "stg-hub", evaluated: "delivery-8" }));
    await sweepOpsWakes(later(0), world);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote"]);
    expect(wakes[0].task).not.toContain("came back held");
    heldCalls.set("delivery-8", { at: later(90_000).toISOString(), item: { id: "q-8", header: null } });
    await sweepOpsWakes(later(120_000), world);
    await sweepOpsWakes(later(180_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote", "Promote"]);
    expect(wakes[1].task).toContain("Your confirming call on delivery delivery-8 at");
    expect(wakes[1].task).toContain("The user accepted its Delivery (q-8) and that Accept is still unspent");
    expect((await store.recentOpsWakes(product.id)).map((w) => w.subject)).toEqual([`hub@${"c".repeat(40)}#delivery-8`, `hub@${"c".repeat(40)}#delivery-8`]);
  });

  it("names a step once more after a hold on it ends, whether or not a wake named it before, and not again at the next tick (AFK-7776)", async () => {
    const { world, wakes, store, product, climbs } = await scratch();
    // Woken before the prepare, as devsquad-cell-fence was at row 1007.
    climbs.due.push(promotion({ target: "devsquad-cell-fence", from: "stg-cell-fence" }));
    await sweepOpsWakes(later(0), world);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote"]);
    // The press delivered, after that wake: the step is due again, re-armed at its end.
    climbs.due.splice(0, 1, promotion({ target: "devsquad-cell-fence", from: "stg-cell-fence", rearmedAt: later(90_000).toISOString() }));
    await sweepOpsWakes(later(120_000), world);
    await sweepOpsWakes(later(180_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote", "Promote"]);
    expect((await store.recentOpsWakes(product.id)).map((w) => w.subject)).toEqual([`devsquad-cell-fence@${"c".repeat(40)}`, `devsquad-cell-fence@${"c".repeat(40)}`]);
  });

  it("names no step again when a mate's delivery that never held it ends, as promotions leaves its rearmedAt alone (AFK-9048)", async () => {
    const { world, wakes, climbs } = await scratch();
    climbs.due.push(promotion({ target: "hub-bundle", from: "stg-hub-bundle" }));
    await sweepOpsWakes(later(0), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote"]);
    // 9ae250db failed 18 ms after it was made, holding nothing: the step reads as it did, with no rearmedAt, so wake 1151 never goes.
    climbs.due.splice(0, 1, promotion({ target: "hub-bundle", from: "stg-hub-bundle", rearmedAt: null }));
    await sweepOpsWakes(later(60_000), world);
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote"]);
  });

  it("names no step while the ops manager's hold on it stands, whatever ends in its cluster, and names it once when the hold lifts (AFK-9048)", async () => {
    const { world, wakes, store, product, climbs } = await scratch();
    climbs.due.push(promotion({ target: "hub-bundle", from: "stg-hub-bundle" }));
    await sweepOpsWakes(later(0), world);
    // Left until a todo closes: promotions reads the step held, never due, so mates' ends meanwhile wake nobody.
    climbs.due.splice(0, 1);
    await sweepOpsWakes(later(60_000), world);
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote"]);
    // The todo closes: due again, re-armed at the close, so one wake goes, and none at the tick after.
    climbs.due.push(promotion({ target: "hub-bundle", from: "stg-hub-bundle", rearmedAt: later(150_000).toISOString() }));
    await sweepOpsWakes(later(180_000), world);
    await sweepOpsWakes(later(240_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote", "Promote"]);
    expect((await store.recentOpsWakes(product.id)).map((w) => w.subject)).toEqual([`hub-bundle@${"c".repeat(40)}`, `hub-bundle@${"c".repeat(40)}`]);
  });

  it("tells a candidate held a day once, naming what holds it", async () => {
    const { world, wakes, store, product, climbs } = await scratch();
    climbs.stalled.push(promotion({ since: "2026-11-08T09:30:00.000Z", unmet: ["soak: rounds 1 of 3", "journeys-replayed: round 2 couldn't run"] }));
    await sweepOpsWakes(later(0), world);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Candidate held"]);
    expect(wakes[0].task).toContain(`${"c".repeat(12)} has waited on stg since 2026-11-08 09:30 UTC for prd, which holds on: soak: rounds 1 of 3; journeys-replayed: round 2 couldn't run`);
    expect(await store.recentOpsWakes(product.id)).toMatchObject([{ kind: "stalled", subject: `prd@${"c".repeat(40)}` }]);
  });

  it("on a hub whose chain has a staging step, wakes to prepare the newest built release and deliver staging at its commit, once per build", async () => {
    const { world, wakes, store, product, preparable } = await scratch();
    preparable.build = "build-2";
    preparable.staging = "stg-hub";
    await sweepOpsWakes(later(0), world);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Candidate for staging"]);
    expect(wakes[0].task).toMatch(/new candidate for its staging step stg-hub/);
    expect(wakes[0].task).toMatch(/Prepare it with prepare_release[\s\S]*deliver stg-hub at that commit/);
    expect(await store.recentOpsWakes(product.id)).toMatchObject([{ kind: "prepare", subject: "build-2" }]);
  });

  it("wakes nothing beside a full ops manager mid-turn within its grace, bar the wakes read before prepare, and prepares once it isn't (AFK-9327)", async () => {
    const { world, wakes, store, product, preparable, stageable, preparing, ready } = await scratch();
    // Wake 1184's case: build b65bb505 due while the only live session, past the ceiling, is mid-turn.
    preparable.build = "build-5";
    preparable.staging = "stg-hub";
    preparing.add("build-5");
    // A wake beneath it, which would start the same fresh session, waits too.
    stageable.deliveryId = "delivery-7";
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([]);
    expect(await store.recentOpsWakes(product.id)).toEqual([]);
    // A confirm is read before prepare, and goes as ever.
    ready.push({ id: "delivery-9" } as Delivery);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Delivery ready"]);
    // That session went idle, ended or ran out its grace without preparing it: the wake goes at the next tick.
    preparing.delete("build-5");
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Delivery ready", "Candidate for staging"]);
    expect((await store.recentOpsWakes(product.id)).map((w) => [w.kind, w.subject])).toEqual(expect.arrayContaining([["prepare", "build-5"]]));
  });

  it("wakes once per prepared delivery to put a person's Prepare on staging, though the build's own prepare wake has gone (AFK-6850)", async () => {
    const { world, wakes, store, product, preparable, stageable } = await scratch();
    // The build's own wake went first, as build 34ef1ccf's did at 18:15, and nobody delivered staging then.
    preparable.build = "build-4";
    preparable.staging = "stg-hub";
    await sweepOpsWakes(later(0), world);
    // A person presses Prepare: the hub delivery is evaluated, held on stg-hub.
    stageable.deliveryId = "delivery-580f";
    await sweepOpsWakes(later(60_000), world);
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Candidate for staging", "Staging for a prepared release"]);
    expect(wakes[1].task).toContain(`afk-deploy ${"d24c01f".padEnd(12, "0")} names it`);
    expect(wakes[1].task).toMatch(/Deliver stg-hub at that commit/);
    expect(wakes[1].task).toMatch(/Confirm nothing on the release target/);
    expect((await store.recentOpsWakes(product.id)).map((w) => [w.kind, w.subject])).toEqual(expect.arrayContaining([["prepare", "build-4"], ["prepare", "delivery-580f"]]));
    // Staging already runs the commit, so nothing is due: no wake.
    stageable.deliveryId = null;
    await sweepOpsWakes(later(180_000), world);
    expect(wakes).toHaveLength(2);
    // Each staging target the chain puts before the release target, in chain order.
    stageable.deliveryId = "delivery-2";
    stageable.targets = ["stg-a", "stg-b"];
    await sweepOpsWakes(later(240_000), world);
    expect(wakes[2].task).toMatch(/Deliver stg-a, then stg-b at that commit, in that order/);
  });

  it("delivers nothing itself: every candidate wake only records the wake, and no delivery is made", async () => {
    const { world, wakes, store, product, staging, climbs, preparable } = await scratch();
    staging.add("stg");
    await propose(product.id, "stg", "a".repeat(40));
    climbs.due.push(promotion());
    preparable.build = "build-3";
    preparable.staging = "stg-hub";
    for (let i = 0; i < 4; i++) await sweepOpsWakes(later(i * 60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Candidate for staging", "Promote", "Candidate for staging"]);
    expect(await store.listDeliveries(product.id, { limit: 50 })).toEqual([]);
  });
});

describe("lines that name afk (AFK-9440)", () => {
  const promotion = (o: Partial<Promotion> = {}): Promotion => ({ chain: "site", target: "prd", from: "stg", version: "c".repeat(40), since: new Date(Date.now() - 2 * 3_600_000).toISOString(), unmet: [], evaluated: null, ...o });
  const BY_AFK = ALWAYS.replace("serves: none\n", "serves: none\ndeliver: stg by afk, ops_manager\ndeliver: prd by afk, ops_manager\ndeliver: hub-infra by ops_manager\n");

  it("wakes the ops manager for no proposal, staging candidate or promotion afk carries, and still for a line that leaves afk out", async () => {
    const { world, wakes, store, product, staging, climbs } = await scratch({ policy: BY_AFK });
    staging.add("stg");
    await propose(product.id, "stg", "a".repeat(40));
    await propose(product.id, "prd", "b".repeat(40));
    climbs.due.push(promotion());
    await sweepOpsWakes(later(0), world);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes).toEqual([]);
    await propose(product.id, "hub-infra", "c".repeat(40));
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Delivery proposed"]);
    expect(await store.recentOpsWakes(product.id)).toMatchObject([{ kind: "propose", subject: `hub-infra@${"c".repeat(40)}` }]);
  });

  it("still wakes it to confirm a step it evaluated itself, as a hub's prepare does, on a line that names afk", async () => {
    const { world, wakes, climbs } = await scratch({ policy: BY_AFK });
    climbs.due.push(promotion({ evaluated: "delivery-7" }));
    await sweepOpsWakes(later(0), world);
    expect(wakes.map((w) => w.label)).toEqual(["Promote"]);
  });

  it("wakes it once to confirm a promotion afk held for a person, naming why, so its call puts the Delivery", async () => {
    const { world, wakes, store, product, ready } = await scratch({ policy: BY_AFK });
    ready.push({ id: "delivery-held", target: "prd", version: "e".repeat(40), job: "afk_promotion", judgement: "afk's promotion waits on a person: NetworkPolicy/x in acme/prd: a NetworkPolicy, which carries the fence" } as Delivery);
    await sweepOpsWakes(later(0), world);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Delivery ready"]);
    expect(wakes[0].task).toContain(`prd at ${"e".repeat(12)} (delivery delivery-held): afk's promotion waits on a person: NetworkPolicy/x`);
    expect(wakes[0].task).toContain("confirm it with deliver, carrying its change set back exactly");
    expect(await store.recentOpsWakes(product.id)).toMatchObject([{ kind: "confirm", subject: "delivery-held" }]);
  });

  it("wakes it for a proposal and a promotion afk has stopped trying, as on any other line", async () => {
    const { world, wakes, product, staging, climbs, afkStopped } = await scratch({ policy: BY_AFK });
    staging.add("stg");
    await propose(product.id, "stg", "a".repeat(40));
    climbs.due.push(promotion());
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([]);
    afkStopped.add("stg");
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Candidate for staging"]);
    afkStopped.add("prd");
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Candidate for staging", "Promote"]);
  });

  it("still tells it of a candidate held a day on a line that names afk", async () => {
    const { world, wakes, climbs } = await scratch({ policy: BY_AFK });
    climbs.stalled.push(promotion({ unmet: ["soaked 3h of 24h on stg"], since: new Date(Date.now() - 2 * DAY).toISOString() }));
    await sweepOpsWakes(later(0), world);
    expect(wakes.map((w) => w.label)).toEqual(["Candidate held"]);
  });
});

describe("a staging fence's restage afk stops trying (AFK-11802)", () => {
  const FENCES = ALWAYS.replace("serves: none\n", "serves: none\ndeliver: stg-cell-fence by afk, ops_manager\ndeliver: devsquad-cell-fence by afk\n");
  const MIN = 60_000;
  /** The chart-moving `stg-hub` delivery has finished, so staging's candidate reads stale (`staleStagingFences`). */
  const stale: StaleStagingFence = { target: "stg-cell-fence", version: "c49d46f".padEnd(40, "0"), why: "stg-cell-fence's candidate c49d46f rendered afk-cell 0.3.377, and stg-hub names afk-cell 0.3.382 now" };
  const TIP = "f00dfeed0123456789";

  /** afk's promotion over the same store, its restage refused at evaluate as a hold met after the read would refuse it, recorded as `recordRefusal` records one. */
  function promoter(s: typeof store, world: OpsWakeSweepWorld, restage: StaleStagingFence[], clock: { now: number }): PromoteWorld {
    const refuse = async (product: { id: string }, target: string, version: string, what: string, why: string) => {
      const d = await s.recordEvaluation({ productId: product.id, target, version, changes: [], changeText: "(not evaluated: afk's promotion was refused first)", pins: {}, sessionId: null, job: AFK_PROMOTION_JOB });
      return (await s.updateDelivery(d.id, { state: "refused", what, judgement: why, finishedAt: new Date(clock.now).toISOString() }))!;
    };
    const none = async () => [];
    return {
      policy: (p) => readOpsPolicy(p.id, world),
      stopped: async () => null,
      proposalsDue: none,
      promotionsDue: none,
      restageDue: async () => restage,
      mainTip: world.mainTip,
      failedTries: (productId, target, at) => s.listDeliveries(productId, { target, job: AFK_PROMOTION_JOB, state: [...FAILED_TRY], ...at, limit: PROMOTE_TRIES }),
      held: async () => null,
      evaluate: async (_p, target) => {
        throw new Error(`${target}'s agent still runs afk-cell 0.3.377 at try ${clock.now}`);
      },
      offTick: async () => false,
      recordRefusal: refuse,
      preparedStagingDue: async () => null,
      prepareDue: async () => null,
      ownEvaluations: none,
      now: () => clock.now,
    } as Partial<PromoteWorld> as PromoteWorld;
  }

  it("wakes the ops manager once at afk's third refused try, naming the fence, each try and its refusal, and tells again after a restart before its first turn", async () => {
    const { world, wakes, heard, store, product, staging, restage } = await scratch({ policy: FENCES });
    staging.add("stg-cell-fence");
    restage.push(stale);
    const clock = { now: Date.now() };
    const afk = promoter(store, world, restage, clock);
    // Tries 10 and 20 minutes apart (`promoteTry`): after two refusals afk still tries, so nothing wakes.
    for (const gap of [0, 11 * MIN]) {
      clock.now += gap;
      expect((await promoteProduct(product, afk)).map((a) => [a.target, a.version, a.state])).toEqual([["stg-cell-fence", TIP, "failed"]]);
      await sweepOpsWakes(new Date(clock.now), world);
    }
    expect(wakes).toEqual([]);
    clock.now += 21 * MIN;
    expect((await promoteProduct(product, afk)).map((a) => a.state)).toEqual(["failed"]);
    await sweepOpsWakes(new Date(clock.now), world);
    expect(wakes.map((w) => w.label)).toEqual(["Restage stopped"]);
    const tries = await store.listDeliveries(product.id, { target: "stg-cell-fence", job: AFK_PROMOTION_JOB, state: [...FAILED_TRY], limit: null });
    expect(tries).toHaveLength(3);
    expect(wakes[0].task).toContain(`stg-cell-fence at ${TIP.slice(0, 12)}, where ${stale.why}. afk's tries, newest first:`);
    for (const d of tries) expect(wakes[0].task).toContain(`- delivery ${d.id}, refused at ${d.finishedAt!.slice(0, 16).replace("T", " ")} UTC: ${d.judgement}`);
    expect(wakes[0].task).toContain("read_proposals' `promotions.held`");
    expect(wakes[0].task).toContain("deliver it at main's tip to evaluate it");
    expect(await store.recentOpsWakes(product.id)).toMatchObject([{ kind: "stalled", subject: `restage:stg-cell-fence@${TIP}` }]);

    // afk tries no more, and the wake tells once.
    clock.now += 60 * MIN;
    expect(await promoteProduct(product, afk)).toEqual([]);
    await sweepOpsWakes(new Date(clock.now), world);
    expect(wakes.map((w) => w.label)).toEqual(["Restage stopped"]);

    // A restart that takes the woken session before its first turn puts the stamp back, so the next tick tells again.
    const row = await store.createSession("product", product.id, "Ops manager", "ops_manager");
    await store.appendSessionEvent(row.id, heard[0].event.type, heard[0].event.payload);
    await store.recordSessionStatus(row.id, "starting");
    const { ended, errored } = await store.reconcileDeadSessions([]);
    expect(await putBackLostTells([...ended, ...errored], store)).toBe(1);
    await sweepOpsWakes(new Date(clock.now + MIN), world);
    expect(wakes.map((w) => w.label)).toEqual(["Restage stopped", "Restage stopped"]);
  });

  it("wakes nothing for a fence whose line leaves afk out, or once the fence no longer reads stale", async () => {
    const { world, wakes, store, product, staging, restage } = await scratch({ policy: ALWAYS.replace("serves: none\n", "serves: none\ndeliver: stg-cell-fence by ops_manager\n") });
    staging.add("stg-cell-fence");
    restage.push(stale);
    for (let i = 0; i < PROMOTE_TRIES; i++) {
      const d = await store.recordEvaluation({ productId: product.id, target: "stg-cell-fence", version: TIP, changes: [], changeText: "", pins: {}, sessionId: null, job: AFK_PROMOTION_JOB });
      await store.updateDelivery(d.id, { state: "refused", judgement: "refused", finishedAt: new Date().toISOString() });
    }
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([]);
    // A fence afk stopped trying at the tip that no longer reads stale: no stale fence, so no wake.
    const ours = await scratch({ policy: FENCES });
    ours.staging.add("stg-cell-fence");
    for (let i = 0; i < PROMOTE_TRIES; i++) {
      const d = await ours.store.recordEvaluation({ productId: ours.product.id, target: "stg-cell-fence", version: TIP, changes: [], changeText: "", pins: {}, sessionId: null, job: AFK_PROMOTION_JOB });
      await ours.store.updateDelivery(d.id, { state: "refused", judgement: "refused", finishedAt: new Date().toISOString() });
    }
    await sweepOpsWakes(later(0), ours.world);
    expect(ours.wakes).toEqual([]);
    // The same tries with the fence stale again: the wake comes, so the empty list is what kept it away.
    ours.restage.push(stale);
    await sweepOpsWakes(later(0), ours.world);
    expect(ours.wakes.map((w) => w.label)).toEqual(["Restage stopped"]);
  });

  it("names a failed run's last output line, else its judgement, and cuts a long reason to TRY_WHY_MAX", () => {
    const long = "x".repeat(TRY_WHY_MAX + 50);
    expect([
      tryWhy({ state: "failed", output: "helm upgrade afk-cell\nError: timed out waiting for the condition  \n\n", judgement: "failed" }),
      tryWhy({ state: "interrupted", output: "  \n", judgement: "the hub restarted under it" }),
      tryWhy({ state: "failed", output: null, judgement: null }),
      tryWhy({ state: "refused", output: "a line printed before the refusal", judgement: "the fence is held" }),
      tryWhy({ state: "failed", output: long, judgement: null }),
    ]).toEqual([
      "Error: timed out waiting for the condition",
      "the hub restarted under it",
      "no reason recorded",
      "the fence is held",
      `${long.slice(0, TRY_WHY_MAX - 1)}…`,
    ]);
  });
});

describe("afk prepares and stages the hub's releases where both lines name it (AFK-9441)", () => {
  const BOTH = ALWAYS.replace("serves: none\n", "serves: none\ndeliver: stg-hub by afk, ops_manager\ndeliver: hub by afk, ops_manager\n");
  const HUB_ONLY = ALWAYS.replace("serves: none\n", "serves: none\ndeliver: stg-hub by ops_manager\ndeliver: hub by afk, ops_manager\n");

  it("sends no prepare wake for a build afk prepares, and the build's usual wake once afk's try fails", async () => {
    const { world, wakes, store, product, preparable, afkFailed } = await scratch({ policy: BOTH });
    preparable.build = "build-9";
    preparable.staging = "stg-hub";
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([]);
    afkFailed.add("build-9");
    await sweepOpsWakes(later(60_000), world);
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Candidate for staging"]);
    expect(wakes[0].task).toMatch(/Prepare it with prepare_release/);
    expect(await store.recentOpsWakes(product.id)).toMatchObject([{ kind: "prepare", subject: "build-9" }]);
  });

  it("sends no staging wake for a prepared release afk stages, and the usual one once afk stops trying it", async () => {
    const { world, wakes, stageable, afkStopped } = await scratch({ policy: BOTH });
    stageable.deliveryId = "delivery-afk";
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([]);
    afkStopped.add("stg-hub");
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Staging for a prepared release"]);
  });

  it("reads afk's prepare gate before AFK-9327's hold, so a held build afk prepares leaves the staging wake going (AFK-9633)", async () => {
    const { world, wakes, store, product, preparable, stageable, preparing, afkStopped } = await scratch({ policy: BOTH });
    preparable.build = "build-9";
    preparable.staging = "stg-hub";
    preparing.add("build-9");
    stageable.deliveryId = "delivery-afk";
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([]);
    afkStopped.add("stg-hub");
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Staging for a prepared release"]);
    expect((await store.recentOpsWakes(product.id)).map((w) => [w.kind, w.subject])).toEqual([["prepare", "delivery-afk"]]);
  });

  it("wakes the ops manager once for afk's prepare held behind its own spent staging evaluation, naming the review, its fixes and the newest build (AFK-14162)", async () => {
    const { world, wakes, heard, store, product, spentHeld } = await scratch({ policy: BOTH });
    spentHeld.now = { deliveryId: "delivery-stg", target: "stg-hub", release: "hub", commit: "acf41bc".padEnd(40, "0"), reviewId: "review-1", fixTodos: ["AFK-1", "AFK-2"], newest: { id: "build-17", sha: "b6694f3".padEnd(40, "0") }, since: "2026-12-14T09:35:00.000Z" };
    await sweepOpsWakes(later(0), world);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Release held"]);
    const says = [
      "afk has prepared nothing on",
      "since 2026-12-14 09:35 UTC. Its own evaluation of stg-hub at acf41bc00000 (delivery delivery-stg) stands on a failed release Verify (range review review-1)",
      "each fix todo, AFK-1, AFK-2, has closed done or waits open on a delivery of stg-hub or hub carrying a commit the prepared build lacks",
      "The newest signed build is build-17 (afk b6694f300000).",
      "prepare the newest signed build carrying it",
    ];
    expect(says.filter((line) => !wakes[0].task.includes(line))).toEqual([]);
    expect(await store.recentOpsWakes(product.id)).toMatchObject([{ kind: "stalled", subject: "spent:delivery-stg" }]);
    // A restart that takes the woken session before its first turn puts the stamp back, so the next tick tells again.
    const row = await store.createSession("product", product.id, "Ops manager", "ops_manager");
    await store.appendSessionEvent(row.id, heard[0].event.type, heard[0].event.payload);
    await store.recordSessionStatus(row.id, "starting");
    const { ended, errored } = await store.reconcileDeadSessions([]);
    expect(await putBackLostTells([...ended, ...errored], store)).toBe(1);
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Release held", "Release held"]);
  });

  it("wakes the ops manager as before where the staging step's line leaves afk out", async () => {
    const { world, wakes, preparable, stageable } = await scratch({ policy: HUB_ONLY });
    preparable.build = "build-9";
    preparable.staging = "stg-hub";
    stageable.deliveryId = "delivery-1";
    await sweepOpsWakes(later(0), world);
    await sweepOpsWakes(later(60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Candidate for staging", "Staging for a prepared release"]);
  });
});

describe("the release-train wake (AFK-440)", () => {
  it("wakes once stg's commit has soaked inside the window, and once per candidate", async () => {
    const { world, wakes, onStg, store, product } = await scratch();
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY / 2), world);
    expect(wakes).toEqual([]);

    await sweepOpsWakes(later(DAY + 60_000), world);
    expect(wakes).toEqual([{ label: "Release train", task: RELEASE_TRAIN_WAKE_TASK }]);
    expect(await store.recentOpsWakes(product.id)).toMatchObject([{ kind: "train", subject: "abc1234" }]);

    await sweepOpsWakes(later(DAY + 120_000), world);
    expect(wakes.filter((w) => w.label === "Release train")).toHaveLength(1);
  });

  it("holds a soaked build outside the promotion window", async () => {
    const { world, wakes, onStg, product } = await scratch({
      policy: `\`\`\`ops-schedule\nsoak: 1h\nwindow: Mon-Fri 22:00-06:00 Europe/London\nstg_health: ${STG}\nserves: none\n\`\`\``,
    });
    await onStg("abc1234");
    // A Wednesday at noon in London, well past the soak.
    const noon = new Date("2099-06-03T11:00:00Z");
    await sweepOpsWakes(noon, world);
    expect(wakes).toEqual([]);
    const train = await readReleaseTrain(product, noon, world);
    expect(train).toMatchObject({ soaked: true, windowOpen: false, due: false, why: "The promotion window is closed." });
    // 23:30 the same night, inside the window that opened at 22:00.
    await sweepOpsWakes(new Date("2099-06-03T22:30:00Z"), world);
    expect(wakes).toHaveLength(1);
  });

  it("does not wake for a build prod already carries", async () => {
    const { world, wakes, onStg, health, product } = await scratch({
      policy: ALWAYS.replace("expiry_lead: 30d\n", "prod_health: https://prod.example/health\n"),
    });
    await onStg("abc1234");
    health["https://prod.example/health"] = "abc1234def";
    await sweepOpsWakes(later(2 * DAY), world);
    expect(wakes).toEqual([]);
    expect((await readReleaseTrain(product, later(2 * DAY), world)).prodCarries).toBe(true);
  });

  it("takes stg's own /health as the candidate, soaking from first sight, and a held sitting's build changes nothing (AFK-1868)", async () => {
    const { world, wakes, health, store, product } = await scratch();
    // A held sitting: no longer a candidate, nor what the soak counts from.
    await store.createDeck(product.id);
    await store.holdCurrentDeck(product.id);
    health[STG] = "fff0001";
    const t0 = later(0);
    await sweepOpsWakes(t0, world);
    expect(wakes).toEqual([]);
    // stg moves on: the new commit's soak starts when it is first seen.
    health[STG] = "fff0002";
    await sweepOpsWakes(new Date(t0.getTime() + DAY / 2), world);
    await sweepOpsWakes(new Date(t0.getTime() + DAY + 60_000), world);
    expect(wakes).toEqual([]);
    await sweepOpsWakes(new Date(t0.getTime() + 1.5 * DAY + 60_000), world);
    expect(wakes).toEqual([{ label: "Release train", task: RELEASE_TRAIN_WAKE_TASK }]);
    expect((await readReleaseTrain(product, new Date(t0.getTime() + 1.5 * DAY + 60_000), world)).candidate).toMatchObject({ build: "fff0002", source: "stg" });
  });

  it("on a product whose production step names the journey gates, holds stg's commit on the gates (AFK-1867)", async () => {
    const { world, wakes, health, product } = await scratch();
    health[STG] = "fff0001";
    const holds: Record<string, string | null> = { fff0001: "journeys accepted: no complete journey yet" };
    world.journeyHold = async () => async (build) => holds[build] ?? null;
    const t0 = later(0);
    await sweepOpsWakes(t0, world);
    const soaked = new Date(t0.getTime() + DAY + 60_000);
    const held = await readReleaseTrain(product, soaked, world);
    expect(held).toMatchObject({ candidate: { build: "fff0001", source: "stg" }, journeys: "journeys accepted: no complete journey yet", due: false });
    expect(held.why).toBe("fff0001 waits on its journey gates: journeys accepted: no complete journey yet.");
    await sweepOpsWakes(soaked, world);
    expect(wakes).toEqual([]);

    holds.fff0001 = null;
    await sweepOpsWakes(new Date(soaked.getTime() + 60_000), world);
    expect(wakes).toEqual([{ label: "Release train", task: RELEASE_TRAIN_WAKE_TASK }]);
  });

  it("wakes nothing on a policy that is not accepted, has no block, or a product without the role", async () => {
    for (const opts of [{ accepted: false }, { policy: "no schedule here" }, { role: false }]) {
      const { world, wakes, onStg } = await scratch(opts);
      await onStg("abc1234");
      await sweepOpsWakes(later(30 * DAY), world);
      // A policy with no block is still asked where it serves people (AFK-2876), and nothing else.
      expect(wakes.map((w) => w.label)).toEqual(opts.policy ? ["Serving places"] : []);
    }
  });

  it("stamps nothing when the wake is refused, so the next tick retries", async () => {
    const { world, wakes, onStg, store, product } = await scratch();
    await onStg("abc1234");
    world.tell = async (_p, _how, _say, settled) => {
      await settled({ refused: "paused" });
      return { refused: "paused" };
    };
    await sweepOpsWakes(later(2 * DAY), world);
    expect(await store.recentOpsWakes(product.id)).toEqual([]);
    expect(wakes).toEqual([]);
  });
});

describe("the expiry sweep (AFK-440)", () => {
  it("wakes a lead time ahead of each expiry, once per expiry date, and re-arms on renewal", async () => {
    const { world, wakes, store, product } = await scratch({ policy: ALWAYS.replace("soak: 24h\n", "") });
    const cert = await store.upsertExpiry({
      service: "apple",
      whatLapses: "distribution certificate",
      productId: product.id,
      expiresAt: later(40 * DAY).toISOString(),
    });
    // A row with its own lead time, longer than the policy's.
    await store.upsertExpiry({
      service: "apple",
      whatLapses: "program renewal",
      productId: product.id,
      expiresAt: later(50 * DAY).toISOString(),
      leadDays: 60,
    });
    // Another product's expiry is not this ops manager's.
    const other = await store.createProduct("Elsewhere");
    await store.upsertExpiry({ service: "tls", whatLapses: "cert", productId: other.id, expiresAt: later(DAY).toISOString() });

    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([{ label: "Expiry", task: EXPIRY_WAKE_TASK }]);
    const entries = await readExpiries(product.id, { expiryLeadDays: 30 } as never, later(0), world);
    expect(entries.map((e) => [e.whatLapses, e.due, e.woken])).toEqual([
      ["distribution certificate", false, false],
      ["program renewal", false, true],
    ]);

    await sweepOpsWakes(later(11 * DAY), world);
    expect(wakes).toHaveLength(2);
    await sweepOpsWakes(later(12 * DAY), world);
    expect(wakes).toHaveLength(2);

    // Renewed: a new expiry date re-arms the row.
    await store.upsertExpiry({
      service: cert.service,
      whatLapses: cert.whatLapses,
      productId: product.id,
      expiresAt: later(13 * DAY).toISOString(),
    });
    await sweepOpsWakes(later(12 * DAY + 60_000), world);
    expect(wakes).toHaveLength(3);
  });
});

describe("an unmanaged product's ops manager (AFK-2659)", () => {
  it("is woken only for an expiry, 14 days ahead, and never with the serves ask its agreement can't answer", async () => {
    const { world, wakes, store, product } = await scratch({ managed: false, policy: "## Terms\n\nThe team's terms." });
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([]);

    await store.upsertExpiry({ service: "jira", whatLapses: "tracker key", productId: product.id, expiresAt: later(20 * DAY).toISOString() });
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([]);
    await sweepOpsWakes(later(7 * DAY), world);
    expect(wakes).toEqual([{ label: "Expiry", task: EXPIRY_WAKE_TASK }]);
    await sweepOpsWakes(later(8 * DAY), world);
    expect(wakes).toHaveLength(1);
    expect((await readExpiries(product.id, { expiryLeadDays: 14 }, later(0), world))[0]!.woken).toBe(true);
  });
});

describe("the expiry register's one review (AFK-1139)", () => {
  it("wakes once with the review task, ahead of the expiries, and needs no accepted policy", async () => {
    const { world, wakes, store, product } = await scratch({ accepted: false });
    await store.upsertExpiry({ service: "hcp", whatLapses: "resources — cap 500", productId: product.id });
    let owed = [product.id];
    world.expiryReviewsOwed = async () => owed;
    world.clearExpiryReview = vi.fn(async (id: string) => {
      owed = owed.filter((o) => o !== id);
    });

    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([{ label: "Expiry review", task: EXPIRY_REVIEW_WAKE_TASK }]);
    expect(world.clearExpiryReview).toHaveBeenCalledWith(product.id);
    expect((await store.recentOpsWakes(product.id)).map((w) => w.kind)).toEqual(["review"]);
    await sweepOpsWakes(later(DAY), world);
    expect(wakes).toHaveLength(1);
  });

  it("clears an owed review unwoken where the register is already empty", async () => {
    const { world, wakes, product } = await scratch();
    world.expiryReviewsOwed = async () => [product.id];
    world.clearExpiryReview = vi.fn(async () => {});
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([]);
    expect(world.clearExpiryReview).toHaveBeenCalledWith(product.id);
  });

  it("keeps it owed while the wake is refused", async () => {
    const { world, product, store } = await scratch();
    await store.upsertExpiry({ service: "hcp", whatLapses: "x", productId: product.id });
    world.expiryReviewsOwed = async () => [product.id];
    world.clearExpiryReview = vi.fn(async () => {});
    world.tell = async (_p, _how, _say, settled) => {
      await settled({ refused: "paused" });
      return { refused: "paused" };
    };
    await sweepOpsWakes(later(0), world);
    expect(world.clearExpiryReview).not.toHaveBeenCalled();
  });

  it("is registered, so its session's prompt is the platform's", () => {
    expect(isPlatformPrompt(EXPIRY_REVIEW_WAKE_TASK)).toBe(true);
  });
});

describe("the restore-rehearsal schedule (AFK-440)", () => {
  it("wakes until a rehearsal passes, daily rather than every tick, then on the cadence", async () => {
    const { world, wakes, store, product } = await scratch({ policy: WITH_REHEARSAL });
    const t0 = Date.now();
    const at = (ms: number) => new Date(t0 + ms);

    await sweepOpsWakes(at(0), world);
    expect(wakes).toEqual([{ label: "Restore rehearsal", task: RESTORE_REHEARSAL_WAKE_TASK }]);
    await sweepOpsWakes(at(60 * 60_000), world);
    expect(wakes).toHaveLength(1);

    await store.recordRehearsal(product.id, "failed", "no backup reachable", null, at(2 * 60 * 60_000).toISOString());
    await sweepOpsWakes(at(DAY + 60_000), world);
    expect(wakes).toHaveLength(2);

    await store.recordRehearsal(product.id, "passed", "restored into scratch", null, at(DAY + 2 * 60_000).toISOString());
    await sweepOpsWakes(at(3 * DAY), world);
    expect(wakes).toHaveLength(2);
    await sweepOpsWakes(at(8 * DAY + 3 * 60_000), world);
    expect(wakes).toHaveLength(3);
  });
});

describe("the one ask for the places a product serves people from (AFK-2876)", () => {
  const NO_SERVES = ALWAYS.replace("serves: none\n", "");

  it("wakes once where the accepted policy has no serves line, and never again", async () => {
    const { world, wakes, store, product } = await scratch({ policy: NO_SERVES });
    await sweepOpsWakes(later(60_000), world);
    expect(wakes).toEqual([{ label: "Serving places", task: SERVES_WAKE_TASK }]);
    expect((await store.recentOpsWakes(product.id)).map((w) => [w.kind, w.subject])).toEqual([["serves", null]]);
    // The ops manager's amendment waits on the user's card, so the policy still has no line.
    await sweepOpsWakes(later(10 * 60_000), world);
    await sweepOpsWakes(later(DAY), world);
    expect(wakes).toHaveLength(1);
  });

  it("wakes nothing where the policy names a place or says none, or isn't accepted", async () => {
    for (const opts of [
      { policy: ALWAYS },
      { policy: NO_SERVES.replace("expiry_lead", "deliver: prd by ops_manager, ask\nserves: prd\nexpiry_lead") },
      { policy: NO_SERVES, accepted: false },
      { policy: NO_SERVES, role: false },
    ]) {
      const { world, wakes } = await scratch(opts);
      await sweepOpsWakes(later(60_000), world);
      expect(wakes).toEqual([]);
    }
  });

  it("waits behind every other wake, and stamps nothing while the wake is refused", async () => {
    const { world, wakes, onStg, store, product, door } = await scratch({ policy: NO_SERVES });
    await onStg("abc1234");
    await sweepOpsWakes(later(2 * DAY), world);
    expect(wakes.map((w) => w.label)).toEqual(["Release train"]);
    door.push({ refused: "paused" });
    await sweepOpsWakes(later(2 * DAY + 60_000), world);
    expect((await store.recentOpsWakes(product.id)).map((w) => w.kind)).toEqual(["train"]);
    await sweepOpsWakes(later(2 * DAY + 120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Release train", "Serving places"]);
  });

  it("is registered, so its session's prompt is the platform's", () => {
    expect(isPlatformPrompt(SERVES_WAKE_TASK)).toBe(true);
  });

  it("tells the ops manager that prd stands beside deliver lines, in the wake and its brief (AFK-9224)", () => {
    for (const words of [SERVES_WAKE_TASK, ROLE_COPY.ops_manager.docShape!]) {
      expect(words).toContain("`prd` where the block names prod_health (the production a person releases outside afk, beside any deliver lines)");
      expect(words).not.toContain("no deliver lines");
    }
  });
});

describe("one wake per product per tick", () => {
  it("takes the train first, and leaves the rest due for a later tick", async () => {
    const { world, wakes, onStg } = await scratch({ policy: WITH_REHEARSAL });
    await onStg("abc1234");
    await sweepOpsWakes(later(2 * DAY), world);
    expect(wakes.map((w) => w.label)).toEqual(["Release train"]);
    await sweepOpsWakes(later(2 * DAY + 60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Release train", "Restore rehearsal"]);
  });

  it("registers every task, so promptBeneath recognises them", () => {
    for (const task of [RELEASE_TRAIN_WAKE_TASK, EXPIRY_WAKE_TASK, RESTORE_REHEARSAL_WAKE_TASK]) {
      expect(isPlatformPrompt(task)).toBe(true);
    }
  });
});

/* AFK-4905: the sweep says its wakes through the one door, so a live session of the role is told rather than the wake refused until every session has ended. */
/**
 * A candidate staging freed on a soak reading (AFK-12803): since AFK-12789
 * staging frees once memory reads rising past its window or any crash or
 * stall is reported, as after a crossing of the register's targets past its
 * re-soaks, and afk stages the newest build in its place by itself.
 */
describe("a staging candidate freed on a soak reading (AFK-12803)", () => {
  const MIN = 60_000;
  const v = (c: string) => c.repeat(40);
  /** A delivery to `target` at `version`, delivered unless said otherwise, by afk's promotion unless said otherwise. */
  async function staged(productId: string, target: string, version: string, o: { state?: "delivered" | "running" | "failed"; job?: string | null } = {}): Promise<Delivery> {
    const d = await store.recordEvaluation({ productId, target, version, changes: [], changeText: "", pins: {}, sessionId: null, job: o.job === undefined ? AFK_PROMOTION_JOB : o.job });
    return (await store.updateDelivery(d.id, { state: o.state ?? "delivered", ...(o.state === "running" ? {} : { finishedAt: new Date().toISOString() }) }))!;
  }
  /** Each line's free as `soakFree` renders it on stg-hub, with what its reading reported. */
  const FREES: Record<string, SoakFreeRead> = {
    "soak:memory": { free: "stg-hub's soak of aaaaaaa can't meet its soak:memory line: memory: rising on stg-hub, 636 MiB to 804 MiB over 6 runs in the 2h from its warm run, more than 25% over the warm run's", soak: null, line: { key: "soak:memory", detail: [] } },
    "soak:crashes": { free: "stg-hub's soak of aaaaaaa can't meet its soak:crashes line: crashes: 7 on stg-hub", soak: null, line: { key: "soak:crashes", detail: ["after round 6: 1", "after round 7: 2", "after round 8: 2", "after round 9: 2"] } },
    "soak:stalls": { free: "stg-hub's soak of aaaaaaa can't meet its soak:stalls line: stalls: 3 on stg-hub", soak: null, line: { key: "soak:stalls", detail: ["after round 4: 3"] } },
    "soak:targets": { free: "stg-hub's soak of aaaaaaa crossed the register's targets again after afk soaked it again: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%", soak: { state: "crossed-again", from: "2026-11-29T13:00:00.000Z" }, line: { key: "soak:targets", detail: ["GET /api/x: 9 of 1,254 requests failed"] } },
  };

  it("wakes once for a free on each of the four lines, naming the place, the version, the hold's why, what it reported and the build afk staged in its place", async () => {
    for (const [line, read] of Object.entries(FREES)) {
      const { world, wakes, store: s, product, soaked } = await withFrees();
      await staged(product.id, "stg-hub", v("a"));
      await staged(product.id, "stg-hub", v("b"));
      soaked.set(v("a"), read);
      await sweepOpsWakes(later(0), world);
      expect(wakes.map((w) => w.label)).toEqual(["Staging freed"]);
      const said = [
        `stg-hub freed ${v("a").slice(0, 12)} at `,
        `: ${read.free}. In its place: ${v("b").slice(0, 12)}, delivered, staged by afk.`,
        ...read.line!.detail.map((d) => `  - ${d}`),
        `Frees on stg-hub's ${line} line while hub has never taken one, oldest first: ${v("a").slice(0, 12)} (`,
        "the store keeps the candidate's load runs in its soak events table, by place and version, which query_history reads",
        "in the staging place's own store, which the hub's server readings don't hold",
        "or add a dated Seen again line where a todo already holds it",
        "hub takes no release: staging frees each newer build in turn until the cause is fixed on main, or a Production approver overrides that line on hub",
      ];
      expect(said.filter((w) => !wakes[0].task.includes(w))).toEqual([]);
      expect(await s.recentOpsWakes(product.id)).toMatchObject([{ kind: "stalled", subject: `freed:stg-hub@${v("a")}#${line}` }]);
      // A second read of the same free draws none.
      await sweepOpsWakes(later(MIN), world);
      expect(wakes).toHaveLength(1);
    }
  });

  it("reads a replaced candidate at the instant the build in its place started, and the one staging holds at the tick", async () => {
    const { world, product, soakReads } = await withFrees();
    await staged(product.id, "stg-hub", v("a"));
    const b = await staged(product.id, "stg-hub", v("b"), { state: "running" });
    const at = later(MIN);
    await sweepOpsWakes(at, world);
    expect(soakReads).toEqual([{ version: v("a"), at: b.createdAt }]);
    await store.updateDelivery(b.id, { state: "delivered", finishedAt: new Date().toISOString() });
    soakReads.length = 0;
    await sweepOpsWakes(at, world);
    expect(soakReads).toEqual([
      { version: v("b"), at: at.toISOString() },
      { version: v("a"), at: b.createdAt },
    ]);
  });

  it("wakes for none while staging still holds its candidate, and none for a failed release proof, whose proof files its own fix todo", async () => {
    const { world, wakes, product, soaked } = await withFrees();
    await staged(product.id, "stg-hub", v("a"));
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([]);
    soaked.set(v("a"), { free: "stg-hub's release proof of aaaaaaa failed (AFK-1)", soak: null, line: { key: "soak:proof", detail: [] } });
    await sweepOpsWakes(later(MIN), world);
    expect(wakes).toEqual([]);
  });

  it("tells at once where nothing is staged in the candidate's place yet, and not again once a build is", async () => {
    const { world, wakes, product, soaked } = await withFrees();
    await staged(product.id, "stg-hub", v("a"));
    soaked.set(v("a"), FREES["soak:crashes"]);
    await sweepOpsWakes(later(0), world);
    expect(wakes[0].task).toContain(`: ${FREES["soak:crashes"].free}. Nothing is staged in its place yet.`);
    await staged(product.id, "stg-hub", v("b"));
    await sweepOpsWakes(later(MIN), world);
    expect(wakes).toHaveLength(1);
  });

  it("names both candidates freed on memory in a row in the second wake, the first by its stamp where its targets no longer read, and only since hub last took a version", async () => {
    const { world, wakes, product, soaked, soakReads } = await withFrees();
    // hub took z, so z and what staging ran before it are outside the run.
    await staged(product.id, "stg-hub", v("y"));
    await staged(product.id, "stg-hub", v("z"));
    const took = await staged(product.id, "hub", v("z"), { job: "ops_manager" });
    soaked.set(v("y"), FREES["soak:memory"]);
    await staged(product.id, "stg-hub", v("a"));
    await staged(product.id, "stg-hub", v("b"));
    soaked.set(v("a"), FREES["soak:memory"]);
    await sweepOpsWakes(later(0), world);
    expect(wakes.map((w) => w.label)).toEqual(["Staging freed"]);
    expect(wakes[0].task).not.toContain(v("y").slice(0, 12));
    // b frees on memory too, and a's free now reads null at a fresh read, as a probe failing now holds a targets verdict.
    await staged(product.id, "stg-hub", v("c"));
    soaked.set(v("b"), { ...FREES["soak:memory"], free: FREES["soak:memory"].free!.replace("aaaaaaa", "bbbbbbb") });
    soaked.delete(v("a"));
    soakReads.length = 0;
    await sweepOpsWakes(later(MIN), world);
    expect(wakes.map((w) => w.label)).toEqual(["Staging freed", "Staging freed"]);
    expect([`stg-hub freed ${v("b").slice(0, 12)} at `, `stg-hub freed ${v("a").slice(0, 12)}`].map((w) => wakes[1].task.includes(w))).toEqual([true, false]);
    expect(wakes[1].task).toMatch(new RegExp(`Frees on stg-hub's soak:memory line since hub last took a version, at ${(took.finishedAt ?? took.createdAt).slice(0, 16).replace("T", " ")} UTC, oldest first: ${v("a").slice(0, 12)} \\([^)]*\\), ${v("b").slice(0, 12)} \\(`));
    // a is kept in the run by its stamp, never read again.
    expect(soakReads.map((r) => r.version)).toEqual([v("c"), v("b")]);
  });

  it("names each version once where staging ran it more than once, and never a failed try as the build in its place", async () => {
    const { world, wakes, product, soaked } = await withFrees();
    await staged(product.id, "stg-hub", v("a"));
    await staged(product.id, "stg-hub", v("a"));
    await staged(product.id, "stg-hub", v("d"), { state: "failed" });
    await staged(product.id, "stg-hub", v("b"));
    soaked.set(v("a"), FREES["soak:stalls"]);
    await sweepOpsWakes(later(0), world);
    expect(wakes[0].task).toContain(`In its place: ${v("b").slice(0, 12)}, delivered, staged by afk.`);
    // a once, and d, the failed try, nowhere.
    expect([wakes[0].task.split(`stg-hub freed ${v("a").slice(0, 12)}`).length, wakes[0].task.includes(v("d").slice(0, 12))]).toEqual([2, false]);
  });

  it("tells again after a restart takes the woken session before its first turn", async () => {
    const { world, wakes, heard, store: s, product, soaked } = await withFrees();
    await staged(product.id, "stg-hub", v("a"));
    await staged(product.id, "stg-hub", v("b"));
    soaked.set(v("a"), FREES["soak:stalls"]);
    await sweepOpsWakes(later(0), world);
    expect(wakes.map((w) => w.label)).toEqual(["Staging freed"]);
    const row = await s.createSession("product", product.id, "Ops manager", "ops_manager");
    await s.appendSessionEvent(row.id, heard[0].event.type, heard[0].event.payload);
    await s.recordSessionStatus(row.id, "starting");
    const { ended, errored } = await s.reconcileDeadSessions([]);
    expect(await putBackLostTells([...ended, ...errored], s)).toBe(1);
    await sweepOpsWakes(later(MIN), world);
    expect(wakes.map((w) => w.label)).toEqual(["Staging freed", "Staging freed"]);
  });
});

describe("through the one door (AFK-4905)", () => {
  it("tells an idle live session the due wake at the first tick, not again, and stamps its subjects", async () => {
    const { world, wakes, heard, door, store, product } = await scratch();
    await propose(product.id, "hub-infra", "a".repeat(40));
    door.push({ told: "ops-live" }, { told: "ops-live" }, { told: "ops-live" });
    await sweepOpsWakes(later(0), world);
    expect(wakes).toEqual([{ label: "Delivery proposed", task: PROPOSE_DELIVERY_WAKE_TASK }]);
    expect(heard).toMatchObject([{ live: "ops-live", event: { type: "ops_wake", payload: { kind: "propose", subjects: [`hub-infra@${"a".repeat(40)}`] } } }]);
    // With the stamp it made beside them (AFK-5305), for a restart's boot sweep to put back.
    expect((heard[0].event.payload as { told: unknown }).told).toMatchObject({
      kind: "ops-wake",
      wake: "propose",
      proposals: [{ target: "hub-infra", commit: "a".repeat(40) }],
      review: false,
    });
    expect((await store.recentOpsWakes(product.id)).map((w) => [w.kind, w.subject])).toEqual([["propose", `hub-infra@${"a".repeat(40)}`]]);
    expect((await store.listDeliveryProposals(product.id))[0].wokenAt).not.toBeNull();
    await sweepOpsWakes(later(5 * 60_000), world);
    await sweepOpsWakes(later(10 * 60_000), world);
    expect(wakes).toHaveLength(1);
  });

  it("stamps nothing while a finishing session holds the words, and at its turn end says what is due then", async () => {
    const { world, wakes, door, turnEnds, store, product, preparable } = await scratch();
    await propose(product.id, "hub-infra", "a".repeat(40));
    door.push({ held: true }, { held: true });
    await sweepOpsWakes(later(0), world);
    await sweepOpsWakes(later(5 * 60_000), world);
    expect(wakes).toEqual([]);
    expect(await store.recentOpsWakes(product.id)).toEqual([]);
    // By the turn end the proposal has been woken some other way, and a release waits to be prepared.
    await store.markProposalWoken(product.id, "hub-infra", "a".repeat(40));
    preparable.build = "build-1";
    await turnEnds({ woke: "after-the-turn" });
    expect(wakes).toEqual([{ label: "Release to prepare", task: PREPARE_RELEASE_WAKE_TASK }]);
    expect((await store.recentOpsWakes(product.id)).map((w) => [w.kind, w.subject])).toEqual([["prepare", "build-1"]]);
  });

  it("puts the stamps back when the session it woke never comes up, so the wake goes again", async () => {
    const { world, wakes, store, product } = await scratch();
    await propose(product.id, "hub-infra", "a".repeat(40));
    const tell = world.tell;
    let failed: (() => Promise<void>) | null = null;
    world.tell = async (productId, how, say, settled) => {
      const r = await tell(productId, how, say, settled);
      failed = async () => await settled({ refused: "start-failed" });
      return r;
    };
    await sweepOpsWakes(later(0), world);
    expect(await store.recentOpsWakes(product.id)).toHaveLength(1);
    await failed!();
    expect(await store.recentOpsWakes(product.id)).toEqual([]);
    expect((await store.listDeliveryProposals(product.id))[0].wokenAt).toBeNull();
    world.tell = tell;
    await sweepOpsWakes(later(5 * 60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Delivery proposed", "Delivery proposed"]);
  });
});

/**
 * A wake whose session a restart takes before its first turn (AFK-5305):
 * the closures that put stamps back on a failed start die with the server,
 * so the boot sweep reads the stamp off the event the words wrote, and the
 * next tick wakes the role again.
 */
describe("a wake a restart takes before its session's first turn (AFK-5305)", () => {
  /** The session the door woke, as the store keeps it, carrying the words' event, then a restart's boot sweep over it. */
  async function restartTakes(s: typeof store, productId: string, event: { type: string; payload: unknown }, firstTurn = false) {
    const row = await s.createSession("product", productId, "Ops manager", "ops_manager");
    await s.appendSessionEvent(row.id, event.type, event.payload);
    await s.recordSessionStatus(row.id, "starting");
    if (firstTurn) await s.setSessionCliId(row.id, "cli-1");
    const { ended, errored } = await s.reconcileDeadSessions([]);
    return await putBackLostTells([...ended, ...errored], s);
  }

  it("puts the train's stamp back, so read_release_train reads unwoken and the next tick wakes for the candidate again", async () => {
    const { world, wakes, heard, onStg, store, product } = await scratch();
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Release train"]);
    expect((await readReleaseTrain(product, later(DAY + 90_000), world)).woken).toBe(true);

    expect(await restartTakes(store, product.id, heard[0].event)).toBe(1);
    expect(await store.recentOpsWakes(product.id)).toEqual([]);
    expect((await readReleaseTrain(product, later(DAY + 90_000), world)).woken).toBe(false);
    await sweepOpsWakes(later(DAY + 120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Release train", "Release train"]);
  });

  it("puts an incident's commit told past the hold back, so the next build carrying it goes past again (AFK-8150, Verification standard 2.17)", async () => {
    const { world, wakes, heard, store, product, preparable } = await scratch();
    const hold: ReleaseHold = { until: { kind: "lands", ref: "AFK-1234" }, why: "Every recording fails in its cell.", setAt: "2026-11-15T18:00:00.000Z", setBy: "s-ops" };
    const sha = "d3a1f70".padEnd(40, "0");
    preparable.build = "build-1";
    preparable.staging = "stg-hub";
    preparable.pastHold = { hold, standing: true, incidents: [{ ref: "AFK-8178", repoName: "afk", sha, by: "landed" }] };
    await sweepOpsWakes(later(0), world);
    preparable.build = "build-2";
    await sweepOpsWakes(later(60_000), world);
    expect(wakes).toHaveLength(1);
    expect(await restartTakes(store, product.id, heard[0].event)).toBe(1);
    expect(await store.recentOpsWakes(product.id)).toEqual([]);
    expect(await store.opsWokenFor(product.id, "prepare", `incident@afk:${sha}`, hold.setAt)).toBe(false);
    await sweepOpsWakes(later(120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Candidate for staging", "Candidate for staging"]);
    expect(wakes[1].task).toContain("AFK-8178's landed fix, afk d3a1f70");
  });

  it("puts a proposal's mark back too", async () => {
    const { world, wakes, heard, store, product } = await scratch();
    await propose(product.id, "hub-infra", "a".repeat(40));
    await sweepOpsWakes(later(0), world);
    await restartTakes(store, product.id, heard[0].event);
    expect((await store.listDeliveryProposals(product.id))[0].wokenAt).toBeNull();
    await sweepOpsWakes(later(5 * 60_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Delivery proposed", "Delivery proposed"]);
  });

  it("owes the register's review again, as a failed start in the running server does", async () => {
    const { world, wakes, heard, store, product } = await scratch();
    await store.upsertExpiry({ service: "hcp", whatLapses: "resources — cap 500", productId: product.id });
    const owe = async () => await connection.db.prepare("UPDATE products SET expiry_review_owed_at = ? WHERE id = ?").run(new Date().toISOString(), product.id);
    await owe();
    await sweepOpsWakes(later(0), world);
    expect(wakes.map((w) => w.label)).toEqual(["Expiry review"]);
    expect(await store.expiryReviewsOwed()).not.toContain(product.id);
    await restartTakes(store, product.id, heard[0].event);
    expect(await store.expiryReviewsOwed()).toContain(product.id);

    // The same wake failing its start in the running server (AFK-4905) owes it again too.
    const tell = world.tell;
    let failed: (() => Promise<void>) | null = null;
    world.tell = async (productId, how, say, settled) => {
      const r = await tell(productId, how, say, settled);
      failed = async () => await settled({ refused: "start-failed" });
      return r;
    };
    await sweepOpsWakes(later(5 * 60_000), world);
    expect(await store.expiryReviewsOwed()).not.toContain(product.id);
    await failed!();
    expect(await store.expiryReviewsOwed()).toContain(product.id);
  });

  it("leaves the stamp of a session that reached its first turn, which AFK-5650 is about", async () => {
    const { world, heard, onStg, store, product } = await scratch();
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    expect(await restartTakes(store, product.id, heard[0].event, true)).toBe(0);
    expect((await readReleaseTrain(product, later(DAY + 90_000), world)).woken).toBe(true);
  });

  it("leaves a later tick's stamp alone", async () => {
    const { world, heard, onStg, store, product } = await scratch();
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    const event = heard[0].event;
    // The first wake's row went some other way, and a later wake stamped the candidate again.
    await store.forgetOpsWake((await store.recentOpsWakes(product.id))[0].id);
    await sweepOpsWakes(later(DAY + 120_000), world);
    await restartTakes(store, product.id, event);
    expect(await store.recentOpsWakes(product.id)).toHaveLength(1);
  });
});

/**
 * A wake whose session came up and then ended without acting on its words
 * (AFK-5650): the lost-tells sweep reads the words' event and puts the stamp
 * back where nobody heard them, at most once a day for what it is about.
 */
describe("a wake whose session came up and then died mid-turn (AFK-5650)", () => {
  const REQUESTING = { type: "system", subtype: "status", status: "requesting" };
  const result = (isError: boolean) => ({ type: "result", subtype: "success", is_error: isError });
  type Step = "requesting" | "ok" | "outage" | "retry" | "error" | "ended" | "starting";

  /** The session the door woke, as the store keeps it: its words' event, its start, its CLI up, then `steps`. */
  async function lives(s: typeof store, productId: string, event: { type: string; payload: unknown }, steps: Step[]) {
    const row = await s.createSession("product", productId, "Ops manager", "ops_manager");
    await s.appendSessionEvent(row.id, event.type, event.payload);
    await s.recordSessionStatus(row.id, "starting");
    await s.setSessionCliId(row.id, "cli-1");
    for (const step of steps) {
      if (step === "requesting") await s.appendSessionEvent(row.id, "sdk", REQUESTING);
      else if (step === "ok" || step === "outage") await s.appendSessionEvent(row.id, "sdk", result(step === "outage"));
      else if (step === "retry") await s.appendSessionEvent(row.id, "retry_scheduled", { kind: "server_error", attempt: 1 });
      else await s.recordSessionStatus(row.id, step);
    }
    return row.id;
  }

  /** The sweep over the store, nothing live or reviving here, a tick past the grace. */
  function sweepWorld(s: typeof store, over: Partial<LostTellsSweepWorld> = {}): LostTellsSweepWorld {
    return { ...s, liveStatus: () => null, reviving: () => false, adoptionSettled: () => true, openBao: () => null, ...over };
  }
  const tick = (s: typeof store, over: Partial<LostTellsSweepWorld> = {}, ms = LOST_TELLS.graceMs + 60_000) => sweepLostTells(later(ms), sweepWorld(s, over));

  it("puts the train's stamp back when its told session dies mid-turn and its revive gives up, and the next tick wakes the role again", async () => {
    const { world, wakes, heard, onStg, store, product } = await scratch();
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    // It reached the conversation, then its runner died; the revive gave up, leaving `error`.
    await lives(store, product.id, heard[0].event, ["requesting", "error"]);
    expect(await tick(store)).toBe(1);
    expect((await readReleaseTrain(product, later(DAY + 90_000), world)).woken).toBe(false);
    await sweepOpsWakes(later(DAY + 120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Release train", "Release train"]);
    // Its `told_lost` names the event, so a later tick passes over it.
    expect(await tick(store)).toBe(0);
  });

  it("keeps the stamp the second time the same candidate's words are lost within the day, and logs it", async () => {
    const { world, heard, onStg, store, product } = await scratch();
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    await lives(store, product.id, heard[0].event, ["requesting", "error"]);
    expect(await tick(store)).toBe(1);
    // The re-tell writes a fresh `at`, and its session dies the same way.
    await sweepOpsWakes(later(DAY + 120_000), world);
    await lives(store, product.id, heard[1].event, ["requesting", "error"]);
    const warned = vi.spyOn(log, "warn").mockImplementation(() => {});
    expect(await tick(store)).toBe(0);
    expect((await readReleaseTrain(product, later(DAY + 150_000), world)).woken).toBe(true);
    expect(warned.mock.calls.filter(([from]) => from === "lost-tells")).toHaveLength(1);
    await tick(store);
    expect(warned.mock.calls.filter(([from]) => from === "lost-tells")).toHaveLength(1);
    warned.mockRestore();
  });

  it("puts back a cold wake whose CLI came up and died before its first request", async () => {
    const { world, heard, store, product } = await scratch();
    await propose(product.id, "hub-infra", "a".repeat(40));
    await sweepOpsWakes(later(0), world);
    await lives(store, product.id, heard[0].event, ["ended"]);
    expect(await tick(store)).toBe(1);
    expect((await store.listDeliveryProposals(product.id))[0].wokenAt).toBeNull();
  });

  it("leaves words a session heard: a turn ended after its request, in that life or after a revive", async () => {
    const { world, heard, onStg, store, product } = await scratch();
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    await lives(store, product.id, heard[0].event, ["requesting", "ok", "ended"]);
    await lives(store, product.id, heard[0].event, ["requesting", "error", "starting", "requesting", "ok", "ended"]);
    expect(await tick(store)).toBe(0);
    expect((await readReleaseTrain(product, later(DAY + 90_000), world)).woken).toBe(true);
  });

  it("puts back words a revive never carried: no request before the death, though the revived life ended a turn", async () => {
    const { world, heard, onStg, store, product } = await scratch();
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    await lives(store, product.id, heard[0].event, ["error", "starting", "requesting", "ok", "ended"]);
    expect(await tick(store)).toBe(1);
  });

  it("reads past 2,000 events after a request: a turn that ended there heard the words, and one that never ended didn't (AFK-8984)", async () => {
    const { world, heard, onStg, store, product } = await scratch();
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    const fill = (id: string) =>
      connection.db.prepare(`INSERT INTO session_events (session_id, type, payload) SELECT ?, 'sdk', '{"type":"assistant"}'::json FROM generate_series(1, 2100)`).run(id);
    // Its turn ended past the 2,000 events the sweep once read as heard.
    const ended = await lives(store, product.id, heard[0].event, ["requesting"]);
    await fill(ended);
    await store.appendSessionEvent(ended, "sdk", result(false));
    await store.recordSessionStatus(ended, "error");
    expect(await tick(store)).toBe(0);
    // A session that ran as far and died before a turn ended never acted on them.
    const died = await lives(store, product.id, heard[0].event, ["requesting"]);
    await fill(died);
    await store.recordSessionStatus(died, "error");
    expect(await tick(store)).toBe(1);
  });

  it("doesn't count an outage's result, or one a retry took over, as a turn ended", async () => {
    const { world, heard, onStg, store, product } = await scratch();
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    await lives(store, product.id, heard[0].event, ["requesting", "outage", "requesting", "ok", "retry", "error"]);
    expect(await tick(store)).toBe(1);
  });

  it("puts nothing back while the session is mid-turn, reviving or in its usage window, before adoption settles, inside the grace, or after a person's End", async () => {
    const { world, heard, onStg, store, product } = await scratch();
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    const id = await lives(store, product.id, heard[0].event, ["requesting", "error"]);
    expect(await tick(store, { liveStatus: () => "running" })).toBe(0);
    expect(await tick(store, { reviving: () => true })).toBe(0);
    expect(await tick(store, { adoptionSettled: () => false })).toBe(0);
    const until = later(3_600_000).toISOString();
    expect(await tick(store, { listLimitedSessions: async () => [{ ...(await store.getSession(id))!, limitedUntil: until, limitedAccountId: "a" }] })).toBe(0);
    expect(await tick(store, {}, 60_000)).toBe(0);
    await store.appendSessionEvent(id, "session_ended", { by: "you" });
    expect(await tick(store)).toBe(0);
    expect((await readReleaseTrain(product, later(DAY + 90_000), world)).woken).toBe(true);
  });

  it("puts back a finding's claim, a raised setting, a contract's release wake and a held round the same way", async () => {
    const { store, product } = await scratch();
    const at = new Date().toISOString();
    const finding = { type: "route_conditions", payload: { conditions: [], told: { kind: "finding", reading: "route", role: "tech_lead", at } } };
    const setting = { type: "record_drift", payload: { repo: "r", told: { kind: "setting", key: "lander.drift.r", value: "v1" } } };
    await store.setSetting("lander.drift.r", "v1");
    await lives(store, product.id, finding, ["requesting", "error"]);
    await lives(store, product.id, setting, ["requesting", "error"]);
    const release = { type: "contract_release", payload: { relationship: "rel-1", told: { kind: "release", relationship: "rel-1", release: "v2", at } } };
    await lives(store, product.id, release, ["requesting", "error"]);
    // A staging round held as couldn't run (AFK-5510): its stamp counts the row it put back.
    const round = { type: "replay_round_held", payload: { target: "stg", told: { kind: "replay-round", replay: "replay-1", at } } };
    await lives(store, product.id, round, ["requesting", "error"]);
    const unclaimed: unknown[] = [];
    const forgotten: unknown[] = [];
    const rounds: unknown[] = [];
    const over = {
      unclaimFindingStamp: async (...a: unknown[]) => (unclaimed.push(a), 1),
      forgetReleaseWake: async (...a: unknown[]) => (forgotten.push(a), 1),
      unclaimRoundTold: async (...a: unknown[]) => (rounds.push(a), 1),
    };
    expect(await tick(store, over)).toBe(4);
    expect(unclaimed).toEqual([["route", "tech_lead", at, product.id]]);
    expect(forgotten).toEqual([["rel-1", "v2", at]]);
    expect(rounds).toEqual([["replay-1", at]]);
    expect(await store.getSetting("lander.drift.r")).toBeNull();
  });
});

/**
 * A wake whose start failed on an OpenBao outage (AFK-6122): nothing in the
 * process keeps stamped words, so the lost-tells sweep puts the stamp back
 * once the watch's last reading says OpenBao is back and was taken after the
 * start failed, and the next tick wakes the role again.
 */
describe("a wake whose start failed on an OpenBao outage (AFK-6122)", () => {
  const OUTAGE = "OpenBao at http://127.0.0.1:8200 is sealed. Its unsealer unseals it within ten seconds.";
  /** The session the door woke, its words' event, then its start failing on `why`, never up. */
  async function failsOn(s: typeof store, productId: string, event: { type: string; payload: unknown }, why = OUTAGE) {
    const row = await s.createSession("product", productId, "Ops manager", "ops_manager");
    await s.appendSessionEvent(row.id, event.type, event.payload);
    await s.recordSessionStatus(row.id, "starting");
    await s.appendSessionEvent(row.id, "error", { message: why });
    await s.recordSessionStatus(row.id, "error");
    return row.id;
  }
  /** The session the door woke, up, then dead before anyone heard its words: an ordinary loss. */
  async function lostAfterUp(s: typeof store, productId: string, event: { type: string; payload: unknown }) {
    const row = await s.createSession("product", productId, "Ops manager", "ops_manager");
    await s.appendSessionEvent(row.id, event.type, event.payload);
    await s.recordSessionStatus(row.id, "starting");
    await s.setSessionCliId(row.id, "cli-1");
    await s.appendSessionEvent(row.id, "sdk", { type: "system", subtype: "status", status: "requesting" });
    await s.recordSessionStatus(row.id, "error");
  }
  const reading = (state: "ok" | "sealed", atMs: number) => ({ state, at: later(atMs).toISOString(), since: later(atMs).toISOString(), alerting: false });
  const tick = (s: typeof store, openBao: () => ReturnType<LostTellsSweepWorld["openBao"]>, ms = LOST_TELLS.graceMs + 60_000) =>
    sweepLostTells(later(ms), { ...s, liveStatus: () => null, reviving: () => false, adoptionSettled: () => true, openBao });

  it("puts the stamp back once OpenBao reads back after the failed start, never while it reads out or unread, and once", async () => {
    const { world, wakes, heard, onStg, store, product } = await scratch();
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    await failsOn(store, product.id, heard[0].event);
    // A fresh boot's null reading, OpenBao out, and an ok read before the start failed put nothing back.
    expect(await tick(store, () => null)).toBe(0);
    expect(await tick(store, () => reading("sealed", 30_000))).toBe(0);
    expect(await tick(store, () => reading("ok", -60_000))).toBe(0);
    expect((await readReleaseTrain(product, later(DAY + 90_000), world)).woken).toBe(true);

    expect(await tick(store, () => reading("ok", 30_000))).toBe(1);
    expect((await readReleaseTrain(product, later(DAY + 90_000), world)).woken).toBe(false);
    await sweepOpsWakes(later(DAY + 120_000), world);
    expect(wakes.map((w) => w.label)).toEqual(["Release train", "Release train"]);
    // Its `told_lost` names the event, so a later tick passes over it.
    expect(await tick(store, () => reading("ok", 30_000))).toBe(0);
  });

  it("leaves a start that failed on something else to its failed start and the boot sweep", async () => {
    const { world, heard, onStg, store, product } = await scratch();
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    await failsOn(store, product.id, heard[0].event, "its runner never said hello");
    expect(await tick(store, () => reading("ok", 30_000))).toBe(0);
    expect((await readReleaseTrain(product, later(DAY + 90_000), world)).woken).toBe(true);
  });

  it("is neither counted nor stopped by the day's bound on a key's put-backs", async () => {
    const { world, heard, onStg, store, product } = await scratch();
    const ok = () => reading("ok", 30_000);
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    // An ordinary loss of the candidate's words, put back once.
    await lostAfterUp(store, product.id, heard[0].event);
    expect(await tick(store, ok)).toBe(1);
    // Its re-tell's start fails on an outage: still put back.
    await sweepOpsWakes(later(DAY + 120_000), world);
    await failsOn(store, product.id, heard[1].event);
    expect(await tick(store, ok)).toBe(1);
    expect((await readReleaseTrain(product, later(DAY + 150_000), world)).woken).toBe(false);
    // The next ordinary loss meets the bound the first one set, as without the outage.
    await sweepOpsWakes(later(DAY + 180_000), world);
    await lostAfterUp(store, product.id, heard[2].event);
    const warned = vi.spyOn(log, "warn").mockImplementation(() => {});
    expect(await tick(store, ok)).toBe(0);
    warned.mockRestore();
  });

  it("lets the next ordinary loss go back once after an outage put-back", async () => {
    const { world, heard, onStg, store, product } = await scratch();
    const ok = () => reading("ok", 30_000);
    await onStg("abc1234");
    await sweepOpsWakes(later(DAY + 60_000), world);
    await failsOn(store, product.id, heard[0].event);
    expect(await tick(store, ok)).toBe(1);
    await sweepOpsWakes(later(DAY + 120_000), world);
    await lostAfterUp(store, product.id, heard[1].event);
    expect(await tick(store, ok)).toBe(1);
    expect((await readReleaseTrain(product, later(DAY + 150_000), world)).woken).toBe(false);
  });
});

describe("the questions the confirm and Promote wakes read in the role's live sessions (AFK-7555)", () => {
  /** A live session as the leader's map holds it: its identity, and the grill on screen, if any. */
  const session = (id: string, attachId: string, job: string, grill: { current: string; header?: string; upcoming?: string[] } | null) =>
    ({
      id,
      known: { altitude: "product", attachId, job, mode: "default" },
      grillState: grill && {
        current: { question: grill.current, header: grill.header, options: [] },
        upcoming: (grill.upcoming ?? []).map((question) => ({ question, options: [] })),
        settled: [],
        estimate: 0,
      },
    }) as unknown as LiveSessionFace;

  it("reads the question on screen or out with a role and those queued behind it, in the role's live sessions on the product alone", async () => {
    const ids = ["q-ops", "q-ops-other", "q-tech", "q-quiet"];
    try {
      liveSessions.live.set("q-ops", session("q-ops", "p-1", "ops_manager", { current: "Deliver fence 0872e31e?", header: "stg-hub-bundle", upcoming: ["And then?"] }));
      liveSessions.live.set("q-ops-other", session("q-ops-other", "p-2", "ops_manager", { current: "On another product" }));
      liveSessions.live.set("q-tech", session("q-tech", "p-1", "tech_lead", { current: "The tech lead's own" }));
      liveSessions.live.set("q-quiet", session("q-quiet", "p-1", "ops_manager", null));
      const asking = await liveAsking();
      expect(asking("p-1", ["ops_manager"])).toEqual([
        { question: "Deliver fence 0872e31e?", header: "stg-hub-bundle" },
        { question: "And then?", header: null },
      ]);
      expect(asking("p-3", ["ops_manager"])).toEqual([]);
    } finally {
      for (const id of ids) liveSessions.live.delete(id);
    }
  });
});
