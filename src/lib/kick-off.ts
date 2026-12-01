import { withdrawMovedSubjects } from "./staged-subjects";
import { createDeck, currentDeckForProduct, failAssembly, hasSatDeck, settleAssemblyBySlides, listSlidesForDeck } from "./store/bound/decks";
import { listProducts, getProduct } from "./store/bound/products";
import { compactAssembler } from "./session-turn-ends";
import { roleWakes } from "./role-wakes";
import { liveSessions } from "./live-sessions";
import { announceDemo } from "./demo-announce";
import { isOpenKickOff, kickOffCardState, KICK_OFF_LABEL, preparingKickOffTitle, type DemoDeck } from "./domain/demo-deck";
import { type Product } from "./domain/products";
import { isLiveStatus, type RoleWakeResult } from "./domain/sessions";
import type { ClockSpec } from "./clock";
import { KICK_OFF_TASK, HOLD_KICK_OFF_TASK, proofSessionKickOff, type PlatformText } from "./wakes";
import { log } from "./log";

/**
 * The kick-off (AFK-1955, P5 of AFK-1909's plan): the one sitting left once
 * the recurring one retired into the Inbox. It is prepared, unattended, when
 * a person switches the product manager on for a product that has never sat
 * one (`kickOffOnSwitch`), and again whenever a person holds one for a
 * rethink (*Hold a kick-off*, the kick-offs route). Either way it is a deck,
 * as a first sitting always was: the stage, Start, Finish and End work on
 * it as they did, and a finished one opens `place_epic`'s gate
 * (`roadmapReachedUser`).
 *
 * Nothing prepares one on a clock, so this keeps only the demo cadence's
 * settling half (AFK-382, AFK-391): a preparation whose session died before
 * it rested, or sat quiet with no verdict past a grace, is settled by the
 * sweep's tick, and its "couldn't be prepared" push sent.
 */
export const KICK_OFF_SWEEP_MS = 5 * 60 * 1000;

/**
 * How long a preparing session may sit quiet — idle, nothing of its own
 * still working — with its deck unsettled before the sweep settles it by
 * its slides (AFK-391). Ten minutes, `FINISH_HOLD_MS`'s own figure: over
 * ten times the longest a rest's verdict takes, so a slow verdict always
 * settles first.
 */
export const ASSEMBLY_QUIET_GRACE_MS = 10 * 60 * 1000;

/** What preparing and settling a kick-off needs of the world beyond the store — the suite scripts it. */
export interface KickOffWorld {
  /** Insert the kick-off's deck, knowing its session. */
  startDeck: (product: Product, sessionId: string) => Promise<DemoDeck | void>;
  /** Wake the product manager to prepare it: a person's press, so it never waits for money (AFK-1948). */
  wakeProductManager: (product: Product, task: PlatformText, title: string) => Promise<RoleWakeResult>;
  /** Whether the session preparing a deck is still live in this process. */
  assemblyLive: (sessionId: string) => boolean;
  /** Since when that live session has been quiet (`LiveSession.quietSince`), epoch ms; null where it is not. */
  assemblyQuietSince: (sessionId: string) => number | null;
  /** Compact the live product manager whose deck just settled as prepared (AFK-478); a no-op otherwise. */
  compactAssembler: (deck: DemoDeck) => Promise<void>;
  announce: (product: Product, now: Date) => Promise<void>;
}

/**
 * Insert the kick-off's fresh, empty deck: the real store-backed half of
 * `KickOffWorld.startDeck`, exported on its own so the suite can exercise
 * the insert without scripting a whole world. Nothing is carried into it
 * (`createDeck`).
 */
export async function startKickOffDeck(product: Product, sessionId: string): Promise<DemoDeck> {
  // What moved on since is not carried into it (AFK-1231).
  await withdrawMovedSubjects(product.id).catch((e) => log.error("kick-off", `could not withdraw ${product.slug}'s staged questions whose subject moved on`, e));
  return await createDeck(product.id, { sessionId });
}

/**
 * Which task a kick-off's preparation carries: `KICK_OFF_TASK` on a product
 * that has never sat a deck, deriving the Roadmap from the goals, and
 * `HOLD_KICK_OFF_TASK` on one that has, redrawing the Roadmap it already
 * holds with the changes the product manager proposes (Decided 8). Held by
 * Proof session on a fixture board (AFK-9887), it says so ahead of either.
 */
export async function kickOffTaskFor(product: Product, proof = false): Promise<PlatformText> {
  const task = (await hasSatDeck(product.id)) ? HOLD_KICK_OFF_TASK : KICK_OFF_TASK;
  return proof ? proofSessionKickOff(task) : task;
}

const managerWorld: KickOffWorld = {
  startDeck: async (product, sessionId) => await startKickOffDeck(product, sessionId),
  wakeProductManager: async (product, task, title) =>
    await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "product_manager",
      // Unattended, and `replaceIfLive` (AFK-380), as the cadence's assembly
      // was: preparing is nobody's conversation, so it must not get stuck
      // behind an idle product manager session nobody is watching. A session
      // mid-turn still refuses, and the person is told to try again.
      { label: KICK_OFF_LABEL, title, task, attended: false, replaceIfLive: true },
    ),
  assemblyLive: (sessionId) => {
    const live = liveSessions.get(sessionId);
    return !!live && isLiveStatus(live.status);
  },
  assemblyQuietSince: (sessionId) => liveSessions.get(sessionId)?.quietSince ?? null,
  compactAssembler: async (deck) => {
    await compactAssembler(deck);
  },
  announce: (product, now) => announceDemo(product.id, now),
};

/** Whether a product has a kick-off open: preparing, ready, or under way. Only one is open at a time. */
export async function kickOffOpen(productId: string): Promise<boolean> {
  const deck = await currentDeckForProduct(productId);
  if (!deck) return false;
  const slides = (await listSlidesForDeck(deck.id)).filter((s) => s.outcome !== "waiting").length;
  return isOpenKickOff(kickOffCardState(deck, slides).state);
}

/** What `prepareKickOff` answers: the wake's own result, or that a kick-off is already open. */
export type KickOffResult = RoleWakeResult | { ok: false; reason: "open" };

/**
 * Prepare a kick-off, unattended: refuse while one is open, wake the product
 * manager with the task `kickOffTaskFor` picks, and — only once that wake
 * actually starts a session — insert its deck, knowing its session. The
 * deck is inserted after the wake, as the cadence's was since AFK-382: a
 * wake that refuses leaves no orphan deck, and one that replaces an idle
 * session holds (or not) that session's deck on its way out, not a fresh
 * one. Two presses racing meet `wakeRole`'s own one-wake-at-a-time guard
 * (AFK-654), so the second is told the role is already live.
 */
export async function prepareKickOff(
  product: Product,
  now: Date = new Date(),
  world: KickOffWorld = managerWorld,
  /** Whether Proof session pressed Hold a kick-off (AFK-9887). */
  proof = false,
): Promise<KickOffResult> {
  if (await kickOffOpen(product.id)) return { ok: false, reason: "open" };
  const task = await kickOffTaskFor(product, proof);
  const result = await world.wakeProductManager(product, task, preparingKickOffTitle({ createdAt: now.toISOString() }));
  if (!result.ok || result.sessionId === null) return result;
  await world.startDeck(product, result.sessionId);
  return result;
}

/**
 * The product manager was just switched on, by a person (the roles route):
 * prepare its kick-off where this product has never sat one and none is
 * open. A product that already held a sitting gets none on a re-switch:
 * Hold a kick-off is its way to a rethink.
 */
export async function kickOffOnSwitch(productId: string, now: Date = new Date(), world: KickOffWorld = managerWorld): Promise<KickOffResult | null> {
  const product = await getProduct(productId);
  if (!product?.rolesOn.includes("product_manager")) return null;
  if (await hasSatDeck(productId)) return null;
  return await prepareKickOff(product, now, world);
}

/**
 * Settle what the store cannot see on its own: a current deck whose
 * preparing session is gone before it rested has failed (a restart, a
 * crash, a session ended by hand), since no rest is ever coming to settle
 * it. Then send its push if one is due.
 *
 * And one whose session is live but has sat quiet past
 * `ASSEMBLY_QUIET_GRACE_MS` with the deck still unsettled (AFK-391) is
 * settled by its slides — prepared if it has any, failed if not — since
 * the verdict that would have settled it is never coming. A joined deck
 * (AFK-448) whose session is gone is settled by its slides rather than
 * failed: the user was there.
 */
export async function settleAndAnnounce(
  product: Product,
  now: Date = new Date(),
  world: KickOffWorld = managerWorld,
): Promise<void> {
  const deck = await currentDeckForProduct(product.id);
  if (deck?.assemblySessionId && !deck.assembledAt && !deck.assemblyFailedAt && !deck.heldAt) {
    if (!world.assemblyLive(deck.assemblySessionId)) {
      if (deck.joinedAt) await settleAssemblyBySlides(deck.id);
      else await failAssembly(deck.id, "the product manager's session ended before the kick-off was ready");
    } else {
      const quiet = world.assemblyQuietSince(deck.assemblySessionId);
      if (quiet !== null && now.getTime() - quiet >= ASSEMBLY_QUIET_GRACE_MS) {
        // Settled with its session still live, so that session presents
        // next, and does so from a compacted context (AFK-478).
        const settled = await settleAssemblyBySlides(deck.id);
        if (settled?.assembledAt) await world.compactAssembler(settled);
      }
    }
  }
  await world.announce(product, now);
}

/** One tick: settle and announce every active product's current deck. */
export async function sweepKickOffs(
  now: Date = new Date(),
  world: KickOffWorld = managerWorld,
  log: (msg: string) => void = () => {},
): Promise<void> {
  for (const product of await listProducts("active")) {
    try {
      await settleAndAnnounce(product, now, world);
    } catch (e) {
      log(`kick-off sweep: could not settle ${product.name}'s kick-off (${e instanceof Error ? e.message : e})`);
    }
  }
}

/**
 * The sweep's clock, started from `instrumentation.ts` beside the others.
 * Its first tick runs within seconds, so a push whose timer a restart lost
 * goes as soon as the platform is back.
 */
export const kickOffClock: ClockSpec = {
  name: "kick-off sweep",
  everyMs: KICK_OFF_SWEEP_MS,
  tick: (now) => sweepKickOffs(now, managerWorld, log.said("kick-off")),
};
