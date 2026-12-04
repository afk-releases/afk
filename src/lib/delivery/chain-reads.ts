import { deliveryOverridesFor, deliveryOverridesOf, listDeliveryChains, verdictsFor } from "../store/bound/chains";
import { listDeliveries, newestDeliveredOf, newestDeliveredOn } from "../store/bound/deliveries";
import { foreignCommitsAmong } from "../store/bound/foreign-commits";
import { landingsLandedAt } from "../store/bound/landings";
import { releaseRunsAt } from "../store/bound/release-runs";
import { rangeReviewsTo, rangeReviewsToAny } from "../store/bound/range-cover";
import type { CheckRun, Landing, RangeReview } from "../domain/chrome-status";
import type { Delivery } from "../domain/declared-tools";
import type { CommitVerdict, DeliveryChain, DeliveryOverride } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import { bareRepoPath } from "../git-remote";
import { currentRecorder, noteTables, outsideReads, recordReads, type Recorder } from "../store/reads";
import { commitsBetween } from "./verdicts";

/**
 * What judging a version against its chain step reads of the store
 * (AFK-10890): `judgeChain`, and `judgementReads` after it (AFK-11946), read
 * through one of these, the store's own where its caller hands none in,
 * each answer what the store's call of the same name answers.
 */
export interface ChainReads {
  chains(productId: string): Promise<DeliveryChain[]>;
  /** The target's newest delivery that delivered `version`, as a list of none or one. */
  ranOn(productId: string, target: string, version: string): Promise<Delivery[]>;
  /** The target's newest delivered delivery, as a list of none or one. */
  newestDelivered(productId: string, target: string): Promise<Delivery[]>;
  overrides(productId: string, target: string, version: string): Promise<DeliveryOverride[]>;
  rangeReviewsTo(productId: string, repo: string, to: string, chain: string | null): Promise<RangeReview[]>;
  landingsLandedAt(productId: string, repo: string, shas: string[]): Promise<Landing[]>;
  foreignCommitsAmong(productId: string, repo: string, shas: string[]): Promise<string[]>;
  verdictsFor(productId: string, repo: string, shas: string[]): Promise<CommitVerdict[]>;
  /** A check's release runs at these commits, newest first (AFK-11878). */
  releaseRunsAt(productId: string, repo: string, check: string, shas: string[]): Promise<CheckRun[]>;
}

/** The store's reads, one statement each, as an evaluation and a confirming call judge. */
export const storeChainReads: ChainReads = {
  chains: listDeliveryChains,
  ranOn: (productId, target, version) => listDeliveries(productId, { target, state: "delivered", version, limit: 1 }),
  newestDelivered: (productId, target) => listDeliveries(productId, { target, state: "delivered", limit: 1 }),
  overrides: deliveryOverridesFor,
  rangeReviewsTo,
  landingsLandedAt,
  foreignCommitsAmong,
  verdictsFor,
  releaseRunsAt,
};

/** What one read of a product's Releases already holds, which its judgements' reads are answered from. */
export interface ReadHeld {
  product: Pick<Product, "id" | "slug">;
  chains: DeliveryChain[];
  /** Each target's last delivered delivery and every delivery since, as the read has them. */
  deliveries: () => Promise<Map<string, { last: Delivery | null; since: Delivery[] }>>;
  /** Each repo's main, as the read has it. */
  heads: () => Promise<Record<string, string | null>>;
  /**
   * Whether the read is still under way. A kept reading runs its read again
   * later, with what that read held, so once the read has answered every ask
   * reads the store, never what the read held then.
   */
  open: () => boolean;
}

type Facts = { shas: Set<string>; landings: Landing[]; foreign: string[]; verdicts: CommitVerdict[] };

/**
 * A product's chain reads for every move one Releases read judges, in a few
 * statements however many targets and steps it has (AFK-10890). Each is read
 * at its first ask and kept for the rest of the read: the product's chains,
 * in one statement; the newest delivered
 * delivery and the overrides at every version the read can judge (each
 * target's deliveries' versions and each repo's main), in one statement each;
 * each chain step's newest delivered delivery, in one; each repo's range
 * reviews to those versions, in one; and each chain repo's
 * landings, foreign commits and verdicts over the widest range a gated step
 * can judge, its main since the oldest version such a step last delivered, in
 * three. An ask outside what was read (a version, tip or commit beyond it, or
 * another product), or made once the read has answered, reads the store as
 * `storeChainReads` does.
 *
 * Each caller is told the tables a shared read read (`readOnce`), so a kept
 * judgement whose `still` (`judgementReads`) is answered here watches them
 * as though it had read them itself (AFK-11946).
 */
export function readChainReads(held: ReadHeld): ChainReads {
  const id = held.product.id;
  let versions: Promise<Set<string>> | undefined;
  const versionsOf = () =>
    (versions ??= Promise.all([held.deliveries(), held.heads()]).then(([deliveries, heads]) => {
      const out = new Set<string>(Object.values(heads).filter((v): v is string => !!v));
      for (const { last, since } of deliveries.values()) for (const d of [...(last ? [last] : []), ...since]) out.add(d.version);
      return out;
    }));
  const chains = readOnce(() => listDeliveryChains(id));
  const ran = readOnce(() => versionsOf().then((v) => newestDeliveredOf(id, [...v])));
  const overridden = readOnce(() => versionsOf().then((v) => deliveryOverridesOf(id, [...v])));
  const stepped = new Set(held.chains.flatMap((c) => c.spec.steps.map((s) => s.target)));
  const newest = readOnce(() => newestDeliveredOn(id, [...stepped]));
  const reviews = new Map<string, () => Promise<RangeReview[]>>();
  const facts = new Map<string, () => Promise<Facts | null>>();
  const known = async (productId: string, version: string) => productId === id && held.open() && (await versionsOf()).has(version);
  const factsOf = (repo: string) => {
    let f = facts.get(repo);
    if (!f) facts.set(repo, (f = readOnce(() => widestFacts(held, repo))));
    return f();
  };
  /** The facts for `shas` where the widest range holds every one of them, else null. */
  const among = async (productId: string, repo: string, shas: string[]) => {
    if (productId !== id || !held.open()) return null;
    const f = await factsOf(repo);
    return f && shas.every((s) => f.shas.has(s)) ? { f, asked: new Set(shas) } : null;
  };
  /** Whether `target` is a step of this product's chains, read while the read is open. */
  const steppedHere = (productId: string, target: string) => productId === id && held.open() && stepped.has(target);
  return {
    chains: async (productId) => (productId === id && held.open() ? chains() : listDeliveryChains(productId)),
    async ranOn(productId, target, version) {
      if (!(await known(productId, version))) return storeChainReads.ranOn(productId, target, version);
      return (await ran()).filter((d) => d.target === target && d.version === version);
    },
    async newestDelivered(productId, target) {
      if (!steppedHere(productId, target)) return storeChainReads.newestDelivered(productId, target);
      return (await newest()).filter((d) => d.target === target);
    },
    async overrides(productId, target, version) {
      if (!(await known(productId, version))) return deliveryOverridesFor(productId, target, version);
      return (await overridden()).filter((o) => o.target === target && o.version === version);
    },
    async rangeReviewsTo(productId, repo, to, chain) {
      if (chain === null || !(await known(productId, to))) return rangeReviewsTo(productId, repo, to, chain);
      let r = reviews.get(repo);
      if (!r) reviews.set(repo, (r = readOnce(() => versionsOf().then((v) => rangeReviewsToAny(id, repo, [...v])))));
      return (await r()).filter((x) => x.chain === chain && x.ranges[0]?.to === to);
    },
    async landingsLandedAt(productId, repo, shas) {
      const a = await among(productId, repo, shas);
      return a ? a.f.landings.filter((l) => a.asked.has(l.landedSha!)) : landingsLandedAt(productId, repo, shas);
    },
    async foreignCommitsAmong(productId, repo, shas) {
      const a = await among(productId, repo, shas);
      return a ? a.f.foreign.filter((s) => a.asked.has(s)) : foreignCommitsAmong(productId, repo, shas);
    },
    async verdictsFor(productId, repo, shas) {
      const a = await among(productId, repo, shas);
      return a ? a.f.verdicts.filter((v) => a.asked.has(v.sha)) : verdictsFor(productId, repo, shas);
    },
    // A step's few commits, one statement through its own index: nothing to share across the read.
    releaseRunsAt,
  };
}

/**
 * A chain repo's landings, foreign commits and verdicts over the widest range
 * the read's gated steps judge: its main since each such step's last
 * delivered version, or the chain's baseline where it has none. Null where
 * the repo's main isn't known or git can't read a range, so every ask reads
 * the store.
 */
async function widestFacts(held: ReadHeld, repo: string): Promise<Facts | null> {
  const head = (await held.heads())[repo];
  if (!head) return null;
  const froms = gatedFroms(held.chains, repo, await held.deliveries());
  if (froms.size === 0) return null;
  const shas = await rangesTo(bareRepoPath(held.product.slug, repo), froms, head);
  if (!shas) return null;
  const all = [...shas];
  const [landings, foreign, verdicts] = await Promise.all([landingsLandedAt(held.product.id, repo, all), foreignCommitsAmong(held.product.id, repo, all), verdictsFor(held.product.id, repo, all)]);
  return { shas, landings, foreign, verdicts };
}

const GATED = (g: { gate: string }) => g.gate === "verified" || g.gate === "range";

/** Where each step of a chain on `repo` that a `verified` or `range` gate holds judges from: its last delivered version, or the chain's baseline. */
function gatedFroms(chains: DeliveryChain[], repo: string, deliveries: Awaited<ReturnType<ReadHeld["deliveries"]>>): Set<string> {
  const froms = new Set<string>();
  for (const chain of chains.filter((c) => c.repo === repo)) {
    for (const step of chain.spec.steps.filter((x) => x.gates.some(GATED))) froms.add(deliveries.get(step.target)?.last?.version ?? chain.baseline);
  }
  return froms;
}

/** Every commit on `head` since any of `froms`, or null where git can't read a range. */
async function rangesTo(git: string, froms: Set<string>, head: string): Promise<Set<string> | null> {
  const shas = new Set<string>();
  try {
    // One after another, as a judgement runs its git: each range is kept, so the judgement reading it again forks nothing.
    for (const from of [...froms].filter((f) => f !== head)) for (const c of await commitsBetween(git, from, head, null)) shas.add(c.sha);
  } catch {
    return null;
  }
  return shas;
}

/**
 * `read` once for every caller, each told the tables it read, so a row's own
 * keep watches them as though it had read them itself. Every caller gets the
 * one answer, which none of them writes to.
 */
export function readOnce<T>(read: () => Promise<T>): () => Promise<T> {
  let first: Promise<{ value: T; reads: Recorder }> | undefined;
  return async () => {
    const outer = currentRecorder();
    const { value, reads } = await (first ??= outsideReads(async () => {
      const reads: Recorder = { reads: new Map(), live: false, until: Number.POSITIVE_INFINITY };
      return { value: await recordReads(reads, read), reads };
    }));
    for (const [generations, names] of reads.reads) noteTables(outer, generations, [...names.keys()], [...names.values()]);
    return value;
  };
}
