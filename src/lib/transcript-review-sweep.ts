import { createHash } from "node:crypto";
import { listClients } from "./store/bound/clients";
import { getProduct, listProducts } from "./store/bound/products";
import { clientTranscriptStretches, firstSessionOfJobAt, getTranscriptReviewState, lastClientSkipAt, markTranscriptPicksWoken, pendingTranscriptPicks, recordClientSkips, recordTranscriptPicks, startTranscriptReview, transcriptStretches } from "./store/bound/transcript-review";
import { roleWakes } from "./role-wakes";
import { type Product } from "./domain/products";
import { type RoleWakeResult } from "./domain/sessions";
import { TRANSCRIPT_PICK_EVERY_MS, type TranscriptPick, type TranscriptPickReason } from "./domain/security-reviews";
import { TRANSCRIPT_REVIEW_BY_SESSION_WAKE_TASK, TRANSCRIPT_REVIEW_WAKE_TASK } from "./wakes";
import { historySetUp } from "./history/pools";
import { isPlatformProduct } from "./history/reach";
import type { TranscriptPickInput, TranscriptStretch } from "./store/transcript-review";
import type { ClockSpec } from "./clock";
import { log } from "./log";
import { GO_AHEAD_REVIEW_MS } from "./go-ahead-check";
import type { PlatformText } from "./platform-text";

/**
 * The security lead's review of transcripts after the fact (AFK-1003, T12 of
 * the plan on AFK-988). Without the classifier refusing calls one by one,
 * nothing flags a session going wrong as it happens: this is the alarm.
 *
 * Once a day per product with the role on, afk's code picks: each session's
 * events since its last pick are one stretch, every exploration's is put to
 * the role, and the rest are sampled at the product's `samplePct`. Every
 * stretch considered is recorded, picked or skipped, so the record says what
 * was read and what wasn't, and the hit rate can tune the sample. The role
 * is then woken to review what was picked (`afk:transcript-review`); a pick
 * it has not given a verdict a day after its wake is handed to the next one.
 *
 * Picking by activity rather than by a session's end covers long-lived
 * sessions, such as a standing role, a stretch at a time (AFK-870's answer).
 *
 * A client-level session belongs to no product, yet can reach every product
 * of its client (AFK-1456). Each product's pick takes its client's too, as
 * it takes an exploration, so each Security lead on in the client reviews it
 * from its own product's side. Where no lead is on in the client, its
 * stretches are recorded unread, with no product, once a day.
 */
export const TRANSCRIPT_REVIEW_SWEEP_MS = 10 * 60 * 1000;

/** How far before the last pick a pick looks, for events whose write was still in flight then; the seq cursor keeps it from reading one twice. */
const PICK_OVERLAP_MS = 3_600_000;

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface TranscriptReviewWorld {
  wakeRole: (productId: string, task: PlatformText) => Promise<RoleWakeResult>;
}

const managerWorld: TranscriptReviewWorld = {
  wakeRole: async (productId, task) =>
    // `replaceIfLive`, as the demo's assembly wakes the product manager
    // (AFK-380): a review left waiting on the user's answer to its card would
    // otherwise hold off every later one. That card stays in the Inbox, and
    // a session mid-turn still refuses, so the next tick tries again.
    await roleWakes.wakeRole({ altitude: "product", id: productId }, "security_lead", {
      label: "Transcript review",
      task,
      attended: false,
      replaceIfLive: true,
      scheduled: true,
    }),
};

/**
 * Whether a stretch falls in the sample: a hash of the session and the
 * stretch's last event, so the draw is the same whoever recomputes it, and
 * each new stretch of a session is a fresh draw.
 */
export function inSample(sessionId: string, toSeq: number, samplePct: number): boolean {
  if (samplePct <= 0) return false;
  if (samplePct >= 100) return true;
  const n = createHash("sha256").update(`${sessionId}:${toSeq}`).digest().readUInt32BE(0);
  return (n / 0x1_0000_0000) * 100 < samplePct;
}

/**
 * Why a stretch is or isn't put to the role. afk's go-ahead check's is
 * sampled whole while `checksPicked` holds, its first two weeks on the
 * product (AFK-10942, Decided 19 of AFK-10876's plan): every batch it
 * answers then is read.
 */
export function pickReason(stretch: TranscriptStretch, samplePct: number, checksPicked = false): TranscriptPickReason {
  if (stretch.job === "explore" || stretch.clientId) return "exploration";
  if (stretch.job === "go_ahead" && checksPicked) return "sampled";
  return inSample(stretch.sessionId, stretch.toSeq, samplePct) ? "sampled" : "skipped";
}

/**
 * Whether a pick at `now` reads every one of afk's go-ahead check's
 * stretches: within two weeks of its first on the product, and the one
 * daily pick after them, which reads what those last hours ran.
 */
export function checksPickedAt(firstAt: string | null, now: Date): boolean {
  return firstAt !== null && now.getTime() < Date.parse(firstAt) + GO_AHEAD_REVIEW_MS + TRANSCRIPT_PICK_EVERY_MS;
}

/** Whether a product's daily pick is due: the role on, and no pick within a day. A product's first tick begins its review. */
export async function pickDue(product: Product, now: Date): Promise<boolean> {
  if (!product.rolesOn.includes("security_lead")) return false;
  const state = await getTranscriptReviewState(product.id);
  if (!state) return true;
  return !state.lastPickAt || now.getTime() - Date.parse(state.lastPickAt) >= TRANSCRIPT_PICK_EVERY_MS;
}

/**
 * Pick one product's stretches now, whether or not a day has passed: the
 * daily tick's step, and Pick now on the role's page. On a product the
 * review has never run on, it begins here and picks nothing earlier.
 */
export async function pickTranscripts(productId: string, now: Date = new Date()): Promise<TranscriptPick[]> {
  const at = now.toISOString();
  const product = await getProduct(productId);
  if (!product) throw new Error(`no product ${productId}`);
  const state = await startTranscriptReview(productId, at);
  const from = Math.max(Date.parse(state.sinceAt), Date.parse(state.lastPickAt ?? state.sinceAt) - PICK_OVERLAP_MS);
  const stretches = await transcriptStretches(productId, product.clientId, new Date(from).toISOString());
  const checksPicked = checksPickedAt(await firstSessionOfJobAt(productId, "go_ahead"), now);
  const picks: TranscriptPickInput[] = stretches.map((s) => ({ ...s, reason: pickReason(s, state.samplePct, checksPicked) }));
  return recordTranscriptPicks(productId, picks, at);
}

/**
 * Wake the security lead about picks no wake has handed it, or that a wake
 * handed it more than a day ago and it has not reviewed. A wake refused
 * while the role is live leaves them as they are, so the next tick tries
 * again.
 */
export async function wakeForPicks(product: Product, now: Date, world: TranscriptReviewWorld = managerWorld): Promise<boolean> {
  if (!product.rolesOn.includes("security_lead")) return false;
  const stale = now.getTime() - TRANSCRIPT_PICK_EVERY_MS;
  const due = (await pendingTranscriptPicks(product.id)).filter((p) => !p.wokenAt || Date.parse(p.wokenAt) <= stale);
  if (due.length === 0) return false;
  const result = await world.wakeRole(product.id, transcriptReviewTask(product));
  if (!result.ok) return false;
  await markTranscriptPicksWoken(
    due.map((p) => p.id),
    result.sessionId,
    now.toISOString(),
  );
  return true;
}

/**
 * The review's words: query_history reads each stretch where the hub names
 * its connection for the lead's role, and read_session where it doesn't
 * (AFK-10253), read when the wake is sent.
 */
export function transcriptReviewTask(product: Product): PlatformText {
  return historySetUp(isPlatformProduct(product) ? "platform" : "client") ? TRANSCRIPT_REVIEW_WAKE_TASK : TRANSCRIPT_REVIEW_BY_SESSION_WAKE_TASK;
}

/**
 * Record each client's client-level stretches unread where no Security lead
 * is on among its active products (AFK-1456), once a day: nobody's review
 * reaches them, and the record says so. A client with a lead on is picked by
 * that lead's product instead. The first record looks back a day.
 */
export async function skipUnreviewedClients(now: Date, products: Product[]): Promise<TranscriptPick[]> {
  const reviewed = new Set(products.filter((p) => p.rolesOn.includes("security_lead")).map((p) => p.clientId));
  const at = now.toISOString();
  const kept: TranscriptPick[] = [];
  for (const client of await listClients()) {
    if (reviewed.has(client.id)) continue;
    const last = await lastClientSkipAt(client.id);
    if (last && now.getTime() - Date.parse(last) < TRANSCRIPT_PICK_EVERY_MS) continue;
    const from = last ? Date.parse(last) - PICK_OVERLAP_MS : now.getTime() - TRANSCRIPT_PICK_EVERY_MS;
    const stretches = await clientTranscriptStretches(client.id, new Date(from).toISOString());
    if (stretches.length > 0) kept.push(...(await recordClientSkips(stretches, at)));
  }
  return kept;
}

/** One tick: pick on each due product, then wake each role with picks waiting. */
export async function sweepTranscriptReview(
  now: Date = new Date(),
  world: TranscriptReviewWorld = managerWorld,
  log: (msg: string) => void = () => {},
): Promise<void> {
  const products = await listProducts("active");
  try {
    const skipped = await skipUnreviewedClients(now, products);
    if (skipped.length > 0) log(`transcript review: ${skipped.length} client-level stretches unread, with no security lead on in their client`);
  } catch (e) {
    log(`transcript review of client-level sessions failed: ${(e as Error).message}`);
  }
  for (const product of products) {
    try {
      if (await pickDue(product, now)) {
        const picks = await pickTranscripts(product.id, now);
        const put = picks.filter((p) => p.reason !== "skipped").length;
        if (picks.length > 0) log(`transcript review: ${product.name}, ${put} of ${picks.length} stretches picked`);
      }
      if (await wakeForPicks(product, now, world)) log(`transcript review: woke security_lead on ${product.name}`);
    } catch (e) {
      log(`transcript review on ${product.name} failed: ${(e as Error).message}`);
    }
  }
}

/** The sweep's clock, started from `instrumentation.ts` beside the others. */
export const transcriptReviewClock: ClockSpec = {
  name: "transcript review",
  everyMs: TRANSCRIPT_REVIEW_SWEEP_MS,
  tick: (now) => sweepTranscriptReview(now, managerWorld, log.said("transcript-review-sweep")),
};
