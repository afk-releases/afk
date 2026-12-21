import { evaluatedDeliveries, getDeliveryTarget, listDeliveries, setEvaluatedLine } from "../store/bound/deliveries";
import { replaysUnderWay } from "../store/bound/journey-replay-queue";
import { replaysAt, replaysChanged } from "../store/bound/journey-replays";
import { journeysOnProduct } from "../store/bound/journeys";
import { getProduct } from "../store/bound/products";
import type { Delivery, EvidenceItem } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { askReplays, endUnwanted, type ReplayAsk } from "../journey-replay";
import { buildPlaces, retryAt } from "./journeys-gates";
import { LOST_ONCE } from "./replay-lost";
import { declarationsAt, declaredIn } from "../journey-changes";
import { nudge } from "../live";
import { log } from "../log";
import type { ReplayUnderWay } from "../store/journey-replay-queue";
import { targetRepo } from "./target-repo";
import { journeyGatesEvidence } from "./journeys-gates";
import { stagingFor } from "./staging";

/**
 * Replays the deliveries waiting on them (AFK-4477), from the replays clock.
 * A delivery's evaluating call asks for journeys replayed against its build,
 * but nothing is asked while another of the product's replays is under way,
 * so a build evaluated meanwhile found the slot taken and was never asked
 * for again. Each tick, before the runner runs what is under way, for each
 * product with an evaluated delivery whose `journeys-replayed` line is unmet,
 * not overridden and not a failure:
 *
 * - **Unwanted replays end.** Where such a delivery waits for the slot (a
 *   commit its build runs has a complete journey with no replay, or with
 *   only one its cell lost, due to run again, AFK-6522), a replay
 *   under way whose commit no evaluated delivery's build runs, and a
 *   refused, superseded or declined delivery's did, is ended unfinished and
 *   its run stopped. With nobody waiting it runs on, so a build evaluated
 *   again at its version finds its result; and a replay no delivery asked
 *   for is never ended. Nor is any, while an
 *   evaluated delivery's build can't be read yet (AFK-4548): it may run the
 *   commit, so the replay runs to its own end.
 * - **Waiting deliveries ask.** Newest first, the first waiting for the slot
 *   asks for its replays, as its evaluating call would.
 * - **Their lines follow.** The line is judged again whenever the product's
 *   replays have moved since it was last judged, and written back alone
 *   while the delivery is still evaluated, so Releases reads it as replaying
 *   from the moment it is asked, and as passed or failed once it ends.
 *
 * A delivery whose chain has a staging step before it waits on that place's
 * rounds (AFK-5510, `staging-rounds.ts`), never on a copy: it asks for
 * nothing here, and its line still follows the replays. A round's replay is
 * never ended as unwanted.
 *
 * A tick forks git only for what it hasn't read: a delivery's version and
 * pin never change, so the commits its build runs and what each declares
 * are read once. A build is read only once each commit it runs is: a pin
 * that reads no commit leaves it unread, read again next tick (AFK-4548).
 */

/** A delivery's `journeys-replayed` line where it still waits on it, else -1; a failure waits on nothing, since a version is replayed once (a lost one twice, AFK-6522), and a refusal on staging ends its rounds. */
function waitingLine(d: Delivery): number {
  const at = d.evidence.findIndex((e) => e.key === "journeys-replayed" && !e.met && !e.override);
  if (at < 0) return -1;
  const label = d.evidence[at].label;
  // A lost replay's line leads with its lost words, whatever its reason says (AFK-6522).
  return LOST_ONCE.test(label) || !/ failed (twice )?(in round \d+ )?on /.test(label) ? at : -1;
}

/** States a delivery no confirming call can take on from. */
const DROPPED = new Set<Delivery["state"]>(["refused", "superseded", "declined", "withdrawn"]);

/** What a build runs, as read once: each repo's commit, and the journey refs it declares there. */
type Build = { repo: string; sha: string; refs: string[] }[];

const g = globalThis as unknown as { __afkReplayWaitsV1?: { builds: Map<string, Build>; judged: Map<string, string> } };
/** Per delivery: its build, and the replays' stamp its line was last judged at. */
const kept = (g.__afkReplayWaitsV1 ??= { builds: new Map(), judged: new Map() });
const KEEP_MAX = 500;
const keep = <T>(m: Map<string, T>, k: string, v: T) => {
  m.set(k, v);
  if (m.size > KEEP_MAX) m.delete(m.keys().next().value!);
};

const r7 = (sha: string) => sha.slice(0, 7);

function askOf(product: Product, target: DeliveryTarget, version: string): ReplayAsk {
  const repo = targetRepo(target);
  return { product, repo, git: bareRepoPath(product.slug, repo), version, target };
}

/** The delivery's build, read from git the first time only; null where it can't be read yet. */
async function buildOf(product: Product, d: Delivery, targets: Map<string, DeliveryTarget | null>): Promise<Build | null> {
  const had = kept.builds.get(d.id);
  if (had) return had;
  if (!/^[0-9a-f]{40}$/.test(d.version)) return null;
  if (!targets.has(d.target)) targets.set(d.target, await getDeliveryTarget(product.id, d.target));
  const target = targets.get(d.target);
  if (!target) return null;
  // A pin or an image that reads no commit leaves the build unread, read again next tick (AFK-4548, AFK-3847).
  const places = await buildPlaces(askOf(product, target, d.version));
  if (typeof places === "string") return null;
  const build: Build = [];
  for (const place of places) {
    const at = await declarationsAt(place.bare, place.sha);
    // A commit afk's copy lacks may arrive: read it again next tick.
    if (at.state === "unread") return null;
    build.push({ repo: place.repo, sha: place.sha, refs: declaredIn(at).map((x) => x.ref) });
  }
  keep(kept.builds, d.id, build);
  return build;
}

interface Waiting {
  delivery: Delivery;
  target: DeliveryTarget;
  build: Build;
  /** Whether a complete journey its build declares has no replay at the commit it runs, or one lost once that is due to run again (AFK-6522). */
  wantsSlot: boolean;
}

/** What first line, and the line after, a replay ended unfinished says (AFK-4477): afk ended it, and what passes its build now. */
export function endedLine(sha: string, by: { target: string; id: string; version: string }): string {
  return [
    `ended unfinished by afk, not failed by the journey: no evaluated delivery runs ${r7(sha)}, and ${by.target} delivery ${by.id.slice(0, 8)} at ${r7(by.version)} waited for the slot`,
    `A version is replayed once, so only a Production approver's override passes the journeys-replayed gate of a build that runs ${r7(sha)} now.`,
  ].join("\n");
}

/** End what is under way that only dropped deliveries wanted, where `next` waits for the slot; whether the slot is still taken. */
async function endUnwantedOf(product: Product, under: ReplayUnderWay[], next: Waiting | null, targets: Map<string, DeliveryTarget | null>): Promise<boolean> {
  if (under.length === 0) return false;
  if (!next) return true;
  const shas = async (ds: Delivery[]) => {
    const out = new Set<string>();
    for (const d of ds) {
      const build = await buildOf(product, d, targets);
      if (!build) return null;
      for (const p of build) out.add(p.sha);
    }
    return out;
  };
  const wanted = await shas((await evaluatedDeliveries(product.id)).filter((d) => d.evidence.some((e) => e.key === "journeys-replayed")));
  // A build not read yet may run what is under way: end nothing until it is (AFK-4548).
  if (!wanted || under.some((r) => wanted.has(r.sha))) return true;
  const dropped = (await shas((await listDeliveries(product.id, { limit: 20 })).filter((d) => DROPPED.has(d.state)))) ?? new Set<string>();
  // One no delivery asked for runs on: Install now's, say.
  if (!under.every((r) => dropped.has(r.sha))) return true;
  for (const r of under) await endUnwanted(r, endedLine(r.sha, { target: next.target.name, id: next.delivery.id, version: next.delivery.version }));
  return false;
}

/** Judge the delivery's `journeys-replayed` line again where the replays moved since, and write it back alone where it changed. */
async function followLine(product: Product, w: Waiting, stamp: string): Promise<boolean> {
  if (kept.judged.get(w.delivery.id) === stamp) return false;
  const old = w.delivery.evidence[waitingLine(w.delivery)];
  const ask = askOf(product, w.target, w.delivery.version);
  const [fresh] = await journeyGatesEvidence({ product, target: w.target, repo: ask.repo, git: ask.git, version: w.delivery.version }, { accepted: false, replayed: true });
  keep(kept.judged, w.delivery.id, stamp);
  if (!fresh || (fresh.label === old.label && fresh.met === old.met && JSON.stringify(fresh.detail ?? null) === JSON.stringify(old.detail ?? null))) return false;
  const { detail: _, ...rest } = old;
  const line: EvidenceItem = { ...rest, label: fresh.label, met: fresh.met, ...(fresh.detail ? { detail: fresh.detail } : {}) };
  return await setEvaluatedLine(w.delivery.id, line);
}

/** One tick: what each product's waiting deliveries need, asked; the deliveries whose line was written. */
export async function askWaitingReplays(now = Date.now()): Promise<string[]> {
  const byProduct = new Map<string, Delivery[]>();
  for (const d of await evaluatedDeliveries()) {
    if (waitingLine(d) < 0) continue;
    byProduct.set(d.productId, [...(byProduct.get(d.productId) ?? []), d]);
  }
  const written: string[] = [];
  for (const [productId, deliveries] of byProduct) {
    try {
      const product = await getProduct(productId);
      if (!product) continue;
      const complete = (await journeysOnProduct(productId)).filter((j) => j.state === "complete");
      const ids = complete.map((j) => j.id);
      const byRef = new Map(complete.map((j) => [j.ref, j.id]));
      const targets = new Map<string, DeliveryTarget | null>();
      const waiting: Waiting[] = [];
      for (const delivery of deliveries) {
        // Rounds on its staging place serve it: its line follows them, and nothing is asked here.
        if (await stagingFor(productId, delivery.target)) {
          const target = await getDeliveryTarget(productId, delivery.target);
          if (target) waiting.push({ delivery, target, build: [], wantsSlot: false });
          continue;
        }
        const build = await buildOf(product, delivery, targets);
        const target = targets.get(delivery.target) ?? (await getDeliveryTarget(productId, delivery.target));
        if (!build || !target) continue;
        const wanted = build.flatMap((p) => p.refs.flatMap((ref) => (byRef.has(ref) ? [{ journeyId: byRef.get(ref)!, sha: p.sha }] : [])));
        const had = wanted.length ? await replaysAt([...new Set(wanted.map((x) => x.journeyId))], [...new Set(wanted.map((x) => x.sha))]) : [];
        const wantsSlot = wanted.some((x) => {
          const r = had.find((h) => h.journeyId === x.journeyId && h.sha === x.sha);
          const again = r ? retryAt(r) : null;
          return !r || (again !== null && now >= again);
        });
        waiting.push({ delivery, target, build, wantsSlot });
      }
      // Newest first, as evaluatedDeliveries reads them: the build most likely to go takes the slot.
      const next = waiting.find((w) => w.wantsSlot) ?? null;
      // A round's attempt on a staging place is its own claim (AFK-8989): only replays against a copy hold a copy's set.
      const under = (await replaysUnderWay(productId)).filter((r) => r.target === null);
      const taken = await endUnwantedOf(product, under, next, targets);
      if (!taken && next) await askReplays(askOf(product, next.target, next.delivery.version), now);
      const [n, at] = await replaysChanged(ids);
      for (const w of waiting) if (await followLine(product, w, `${n}:${at}`)) written.push(w.delivery.id);
    } catch (e) {
      log.warn("journeys", `the replays product ${productId}'s waiting deliveries need weren't asked for`, e);
    }
  }
  if (written.length) nudge();
  return written;
}
