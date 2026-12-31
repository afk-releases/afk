import { standingAsksFor, standingDeliveryItems } from "./store/bound/deferred-questions";
import { evaluatedDeliveries, getDeliveryTarget, listDeliveryTargets, runningDeliveries } from "./store/bound/deliveries";
import { openDeliveryVerdicts } from "./store/bound/delivery-verdicts";
import { landingsLandedAt, listLandings } from "./store/bound/landings";
import { listDeliveryProposals } from "./store/bound/ops";
import { listOpenTodosForProduct } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { listToolCalls } from "./store/bound/tools";
import { targetRepo } from "./delivery/target-repo";
import type { DeferredQuestion } from "./domain/cards";
import type { Delivery } from "./domain/declared-tools";
import type { Product } from "./domain/products";
import type { DeliveryTarget } from "./domain/releases";
import type { DeliveryWaitSpec, Todo } from "./domain/todos";
import { roleJobsOf } from "./asker";
import { conditionOf } from "./live-condition";
import { liveItemOn } from "./live-delivery-items";
import { cardsDelivery } from "./stored-card";
import type { Hold } from "./target-holds-types";
import { AFK_PROMOTION_JOB, AFK_ROLLBACK_JOB } from "./afk-jobs";
export type { Hold, HoldWhy } from "./target-holds-types";

/**
 * Who holds a delivery target (AFK-2554): the one read of whether a target
 * is spoken for. Before it, six readers each answered a part of it (the
 * proposals' due rule, the ops manager's confirm wake, `read_proposals`,
 * terraform-apply, the evaluate phase and deliver.ts's queue), and each
 * missed case was patched in one of them (AFK-2308, AFK-2449, AFK-2476).
 *
 * `holds` returns every hold standing on the target, in this order, and
 * each reader filters the set it refuses on, so no hold masks another. A
 * target that acts in a cluster (`clusterOf`) is held by its mates there
 * too (AFK-2419): a running delivery to any of them, and a card standing
 * on any of them, since either moves or is about to move the cluster that
 * an evaluation of this one reads. One wait holds no mate: a terraform-job
 * evaluation's on a person's answer holds no helm or kubernetes target
 * (`personsWaitHolds`, AFK-15276). The rest stay the target's own:
 *
 * - **delivery**: a delivery to the target, or to a mate in its cluster, is running;
 * - **tool**: a declared tool's call is running on it as its step (a
 *   `terraform plan` under a held lease fails, AFK-1810);
 * - **card**: the target's evaluated delivery, or a mate's in its cluster, waits on the user's card,
 *   live in its asker's conversation (`live-delivery-items.ts`, AFK-7403) or stored, or
 *   on the identical call that spends its Accept, its asker still on it, or
 *   the ops manager, whose card's answer revives it (AFK-2476) and any of
 *   whose sessions may have stored it (AFK-2784), or on a question card one
 *   of them stored that names the delivery's id, still unanswered, where a
 *   role put its change set to the user in words of its own (AFK-4844), or
 *   on an item whoever stored it can still spend, found by the delivery it
 *   puts, as the ops manager's item on a Do's evaluation or, before AFK-5520,
 *   on a person's Prepare (AFK-9218). An evaluation now would supersede it and void that card;
 *   or on a role's verdict (AFK-9443), which holds as a card does, with a line of its own (row W6 of AFK-9415's plan);
 * - **evaluation**: the target's evaluated delivery, no card standing,
 *   asked by the ops manager (whose confirm wake finishes it) or by a
 *   session still on it (AFK-2308);
 * - **landing**: a landing on the target's own repo is queued or running,
 *   and will re-arm its proposal at its own commit (AFK-2449);
 * - **lander**: within LANDER_GRACE_MS of the landing that proposed the
 *   target, the session that landed it is still on its todo, and may yet
 *   evaluate it or replace it. A todo already waiting on a delivery of the
 *   target expects someone else to make it, so its landing holds nothing.
 *
 * recordEvaluation supersedes every evaluated delivery of a target, so there
 * is at most one evaluated delivery to read. Store-only: the cluster's own
 * facts, such as an apply Job a restart orphaned, are read by the adapter
 * that acts on them (terraform-job.ts).
 */

/** How long a proposal waits for the Do that landed it to evaluate it, while that Do is still on its todo (AFK-2449). */
export const LANDER_GRACE_MS = 30 * 60_000;

/** Whether a session is still on what it asked for: live, or on a todo still open (`scratchStanding`). */
export type StillOn = (sessionId: string) => Promise<boolean>;

const stillOn: StillOn = async (sessionId) => {
  const { scratchStanding } = await import("./session-scratch");
  const standing = await scratchStanding(sessionId);
  return standing === "live" || standing === "can_return";
};

/** What of an open todo its delivery wait is read from. */
export type WaitingTodo = Pick<Todo, "id" | "ref" | "title" | "waitOn" | "waitMetAt" | "awaits">;

/**
 * The cluster a target changes, by the kubectl context its spec names, or
 * null where it changes none afk can name (AFK-2419): a helm target's
 * `context`, a kubernetes target's where afk syncs it, and a terraform-job's
 * `cluster`, which a root declares only where it changes that cluster
 * itself, since its `context` is only where its Job runs. `alsoReach` is
 * left out: a run that reads another cluster doesn't change it.
 */
export function clusterOf(target: Pick<DeliveryTarget, "spec">): string | null {
  const spec = target.spec;
  if (spec.kind === "helm") return spec.context;
  if (spec.kind === "kubernetes") return spec.sync.by === "afk" ? spec.sync.context : null;
  if (spec.kind === "terraform-job") return spec.cluster ?? null;
  return null;
}

/**
 * The scope one delivery at a time runs in: deliver.ts's queue is keyed by
 * it, so a second delivery waits for the first. The cluster the target
 * changes where it names one (AFK-2419), so two targets in one cluster
 * apply one after the other; else the target alone.
 */
export function holdScope(productId: string, target: Pick<DeliveryTarget, "name" | "spec">): string {
  const cluster = clusterOf(target);
  return cluster ? `${productId}/cluster:${cluster}` : `${productId}/${target.name}`;
}

/**
 * Whether an evaluation of `waiting` that waits on a person's answer, an
 * unanswered Delivery item or a Question naming it, holds `target` in its
 * cluster (AFK-15276). A terraform-job's holds no helm or kubernetes
 * target: it can stand for days, and its own confirming call plans again at
 * its turn and applies nothing where a mate moved what the plan reads
 * (`drifted`). An accepted item and a role's verdict stand for minutes, and
 * a drift would void a yes already given, so `holds` never asks this of
 * them. Every other pair holds, a terraform-job target behind a helm item
 * included, since an apply can move the cluster under a helm change set.
 */
export function personsWaitHolds(waiting: Pick<DeliveryTarget, "spec">, target: Pick<DeliveryTarget, "spec">): boolean {
  return waiting.spec.kind !== "terraform-job" || target.spec.kind === "terraform-job";
}

/** The other targets of the product in `target`'s cluster; none where it names no cluster. */
async function matesOf(productId: string, target: DeliveryTarget | null): Promise<DeliveryTarget[]> {
  if (!target || !clusterOf(target)) return [];
  const scope = holdScope(productId, target);
  return (await listDeliveryTargets(productId)).filter((t) => t.name !== target.name && holdScope(productId, t) === scope);
}

export interface HoldsOptions {
  /** A tool call that is asking, so its own call isn't read as holding the target against it. */
  exceptToolCall?: string;
  on?: StillOn;
  now?: number;
  /** Read once by a caller looping over targets. */
  running?: Delivery[];
  todos?: WaitingTodo[];
}

const short = (sha: string) => sha.slice(0, 7);
const session = (job: string | null) => (job === AFK_PROMOTION_JOB || job === AFK_ROLLBACK_JOB ? "afk" : job ? `${/^[aeiou]/.test(job) ? "an" : "a"} ${job} session` : "a person");
const asker = (d: Pick<Delivery, "job">) => session(d.job);

/**
 * The card an evaluation waits on, if any: a card putting exactly it still
 * standing, or an unanswered question naming its id, whole or its first 8
 * characters (AFK-4844).
 *
 * A Delivery item is found by the delivery it puts, whoever stored it
 * (AFK-9218): the ops manager confirms a Do's evaluation onto an item of its
 * own, and a person's Prepare, before AFK-5520 took it off the hub, recorded
 * no session at all. It holds while its
 * storer can still spend its Accept (`canSpend`). Then the evaluation's own
 * asker's: its asker still on it, or the ops manager, whose cards are read
 * across its sessions (AFK-2784, `sameAsker`), and its questions with them.
 * A question asked live and never stored holds nothing.
 */
async function carded(d: Delivery, on: StillOn): Promise<DeferredQuestion | null> {
  for (const q of await standingDeliveryItems(d.productId, d.target)) {
    if (cardsDelivery(q.card, d) && (await canSpend(q, on))) return q;
  }
  if (!d.sessionId || !(d.job === "ops_manager" || (await on(d.sessionId)))) return null;
  const session = await getSession(d.sessionId);
  const todoId = session?.altitude === "todo" ? session.attachId : null;
  const jobs = roleJobsOf(d.job);
  const role = jobs.length ? { productId: d.productId, jobs } : null;
  return (await standingAsksFor({ productId: d.productId, todoId, sessionId: d.sessionId, role })).find((q) => (q.card ? cardsDelivery(q.card, d) : namesDelivery(q, d))) ?? null;
}

/**
 * Whether whoever stored a card can still spend its Accept (AFK-9218): any
 * session of the ops manager, whose card's answer revives the role, or a
 * session still on its work, a Do while its todo is open. Another role's
 * card on an evaluation it can't deliver holds nothing (AFK-2784).
 */
async function canSpend(q: DeferredQuestion, on: StillOn): Promise<boolean> {
  const storer = await getSession(q.sessionId);
  if (storer?.altitude === "product" && roleJobsOf("ops_manager").includes(storer.job)) return true;
  return on(q.sessionId);
}

/**
 * What an evaluation waits on that holds the target asked about: its card, or
 * its item live in its asker's conversation, which holds as a stored one does
 * (AFK-7403), since its call waits on the person off the target's queue. With
 * `passing`, a wait on a person's answer holds nothing (`personsWaitHolds`,
 * AFK-15276), and only an accepted card is left.
 */
async function waitOn(d: Delivery, on: StillOn, passing: boolean) {
  const card = await carded(d, on);
  if (passing && !card?.answeredAt) return { card: null, live: null };
  return { card, live: card ? null : liveItemOn(d.id) };
}

/** The Delivery item a `card` hold waits on, unanswered (AFK-14846): stored, or live where no stored one is; none for an accepted item or a Question. */
function itemOf(card: DeferredQuestion | null): Pick<Hold, "item"> {
  if (!card) return { item: { live: true } };
  return card.card && !card.answeredAt ? { item: { stored: card.id } } : {};
}

/** Whether a question's words name the delivery, whole or by its first 8 characters, never inside a longer hex word (AFK-4844). */
export function namesDelivery(q: Pick<DeferredQuestion, "question" | "header">, d: Pick<Delivery, "id">): boolean {
  const named = new RegExp(`(^|[^0-9a-f])${d.id.slice(0, 8)}(?![0-9a-f])`, "i");
  return [q.question, q.header ?? ""].some((text) => named.test(text));
}

/** An open todo's delivery wait, unmet: its one live condition (`conditionOf`, AFK-2599) where that is a delivery; `how` says whose. */
export function deliveryWaitOf(t: WaitingTodo): { how: "parked" | "waits"; wait: DeliveryWaitSpec } | null {
  const condition = conditionOf(t);
  return condition?.wait.kind === "delivery" ? { how: condition.how, wait: condition.wait } : null;
}

/** Every hold standing on `target` now, in the order above; empty where nothing holds it. */
export async function holds(product: Pick<Product, "id">, targetName: string, opts: HoldsOptions = {}): Promise<Hold[]> {
  const on = opts.on ?? stillOn;
  const now = opts.now ?? Date.now();
  const out: Hold[] = [];
  const target = await getDeliveryTarget(product.id, targetName);
  const inScope = await matesOf(product.id, target);
  const mates = inScope.map((t) => t.name);
  // Where a mate holds it, the hold says so: the target asked about is idle, and its cluster is not.
  const inCluster = (name: string) => (name === targetName ? "" : ` in ${clusterOf(target!)}, the cluster ${targetName} acts in`);

  for (const d of (opts.running ?? (await runningDeliveries())).filter((x) => x.productId === product.id && (x.target === targetName || mates.includes(x.target)))) {
    out.push({ why: "delivery", target: d.target, by: { sessionId: d.sessionId, job: d.job, ref: null }, until: null, id: d.id, version: d.version, says: `a delivery to ${d.target} at ${short(d.version)} is running${inCluster(d.target)}, asked by ${asker(d)} (delivery ${d.id})` });
  }

  // Every call still running on the target, asked for alone, however many calls came after it (AFK-8983).
  for (const c of await listToolCalls(product.id, { step: targetName, state: "running", limit: null })) {
    if (c.id === opts.exceptToolCall) continue;
    out.push({ why: "tool", target: targetName, by: { sessionId: c.sessionId, job: c.job, ref: null }, until: null, id: c.id, version: null, says: `${c.tool} is running on ${targetName}, called by ${session(c.job)} (call ${c.id})` });
  }

  const evaluated = (await evaluatedDeliveries(product.id)).filter((x) => x.target === targetName || mates.includes(x.target));
  // The verdicts those evaluations wait on (AFK-9443), read once, and only where one is evaluated.
  const verdicts = evaluated.length ? (await openDeliveryVerdicts(product.id)).filter((v) => evaluated.some((d) => d.id === v.deliveryId)) : [];
  for (const d of evaluated) {
    const own = d.target === targetName;
    const by = { sessionId: d.sessionId, job: d.job, ref: null };
    const waiting = verdicts.filter((v) => v.deliveryId === d.id);
    if (waiting.length) {
      const whose = waiting.map((v) => (v.judge === "security_lead" ? "the Security lead's" : "the ops manager's")).join(" and ");
      const cluster = target ? clusterOf(target) : null;
      const moves = cluster ? "would move the cluster under it" : "would void it";
      out.push({ why: "card", target: d.target, by, until: null, id: d.id, version: d.version, says: `${asker(d)}'s evaluation of ${d.target} at ${short(d.version)}${cluster ? ` in ${cluster}` : ""} waits on ${whose} verdict, and anything applied to ${targetName} now ${moves} (delivery ${d.id})` });
      continue;
    }
    const { card, live } = await waitOn(d, on, inScope.some((t) => t.name === d.target && !personsWaitHolds(t, target!)));
    if (card || live) {
      // An accepted card waits on its identical call, not on the user (AFK-2784).
      const waits = !card
        ? "waits on the user's card, live in its asker's conversation"
        : card.answeredAt
          ? "was accepted on the user's card and waits for that Accept to be spent by its identical confirming call"
          : card.card
            ? "waits on the user's card"
            : `waits on the answer to a question naming it (${card.id})`;
      const voids = own ? "an evaluation now would void it" : `anything applied to ${targetName} now would move the cluster under it`;
      out.push({ why: "card", target: d.target, by, until: null, id: d.id, version: d.version, ...(card?.answeredAt ? { accepted: true } : {}), ...itemOf(card), says: `${asker(d)}'s evaluation of ${d.target} at ${short(d.version)}${inCluster(d.target)}${own ? "" : ","} ${waits}, and ${voids} (delivery ${d.id})` });
    } else if (own && (d.job === "ops_manager" || d.job === AFK_PROMOTION_JOB || (d.sessionId && (await on(d.sessionId))))) {
      out.push({ why: "evaluation", target: targetName, by, until: null, id: d.id, version: d.version, says: `${asker(d)} evaluated ${targetName} at ${short(d.version)} and has not confirmed it yet (delivery ${d.id})` });
    }
  }

  if (!target) return out;
  const repo = targetRepo(target);
  for (const l of (await listLandings(product.id, repo, 50)).filter((x) => x.state === "queued" || x.state === "running")) {
    out.push({ why: "landing", target: targetName, by: { sessionId: l.sessionId, job: null, ref: l.ref }, until: null, id: l.id, version: null, says: `${l.ref}'s landing on ${repo} is ${l.state}, and will propose ${targetName} again at its own commit (landing ${l.id})` });
  }

  const proposal = (await listDeliveryProposals(product.id)).find((p) => p.target === targetName);
  const landedAt = proposal ? Date.parse(proposal.landedAt) : NaN;
  if (proposal && now - landedAt < LANDER_GRACE_MS) {
    const [landing] = await landingsLandedAt(product.id, repo, [proposal.commit]);
    if (landing?.sessionId && (await on(landing.sessionId))) {
      const todos = opts.todos ?? (await listOpenTodosForProduct(product.id));
      if (!todos.some((t) => t.ref === landing.ref && deliveryWaitOf(t)?.wait.target === targetName)) {
        const until = new Date(landedAt + LANDER_GRACE_MS).toISOString();
        out.push({ why: "lander", target: targetName, by: { sessionId: landing.sessionId, job: null, ref: landing.ref }, until, id: landing.id, version: proposal.commit, says: `${landing.ref} landed ${short(proposal.commit)} on ${repo} and is still on its todo, so it may yet evaluate ${targetName}, until ${until}` });
      }
    }
  }
  return out;
}
