import { decisionsOn, listDecisions, policyStampsOf } from "./store/bound/audit";
import { listDeliveryChains } from "./store/bound/chains";
import { deliveredOfProduct, listDeliveries, listDeliveryTargets } from "./store/bound/deliveries";
import { signedDocFor } from "./store/bound/docs";
import { listInstalls } from "./store/bound/installs";
import { checkRunsOfLandingIds, landingsLandedAt, landingsLandedIn } from "./store/bound/landings";
import { todosByKeys } from "./store/bound/products";
import { reviewEnding } from "./store/bound/range-reviews";
import { verificationsOfTodos } from "./store/bound/verifications";
import { auditRow, type AuditRow } from "./audit";
import { deliveryCarried, rollbackRead } from "./delivery/chain";
import { targetRepo } from "./delivery/target-repo";
import { run, tool } from "./delivery/exec";
import { targetSource } from "./delivery/source";
import { isAncestor, releaseReviewRange } from "./delivery/verdicts";
import { bareRepoPath } from "./git-remote";
import { INSTALL_NOW_TARGET } from "./release-evidence";
import { ownRuns } from "./landing-attempts";
import { acceptersShown } from "./deployments-read";
import { keptRoleWorld, type RoleWorld } from "./roles";
import type { CheckRun, Landing, RangeReview, Verification, VerifyCriterion, VerifyFinding } from "./domain/chrome-status";
import type { Delivery } from "./domain/declared-tools";
import type { AuditDecision } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import type { DeliveryTarget } from "./domain/releases";
import type { Todo } from "./domain/todos";

/**
 * The whole record of a change, for an auditor (AFK-3776): each change a
 * product landed or delivered in a month, joined to its todo, the decisions
 * people made on it, the policy in force when it landed, its landing's
 * checks, its Verify rounds, and each delivery that has carried it so far
 * with the release Verify that read that delivery's range. Audit's Export
 * gives it to an Admin as JSON or as a page that reads without afk
 * (`change-record-html.ts`).
 *
 * A change is one landing that landed. Deliveries carry changes as the
 * `verified` and `range` gates read a delivery's range, by the one rule both
 * call (`deliveryCarried` in `delivery/chain.ts`, AFK-4182), and what that
 * rule can't read goes in the record's `unread`. A change is carried by the first delivered
 * delivery to each target whose range holds the commit its landing landed.
 * For afk's own repo, each install of afk on this board (Install now) is a
 * delivery too. Its release Verify is the newest passed range review of that
 * target whose range ends at the delivered version, else the newest of any
 * outcome.
 */

export const CHANGE_RECORD_FORMAT = "afk change record 1";

/** The policy a decision or a change was judged against, as signed then. */
export interface RecordPolicy {
  docId: string;
  title: string | null;
  acceptedAt: string;
}

export interface RecordCheck {
  name: string;
  state: string;
  startedAt: string;
  endedAt: string | null;
  /** The commit it ran on (AFK-8241). */
  sha: string;
  /** Whether it ran in an attempt the lander set aside, on a base that moved, rather than the one the change landed from. */
  setAside: boolean;
}

export interface RecordVerifyRound {
  id: string;
  round: number;
  state: string;
  headSha: string;
  sessionId: string | null;
  proof: string;
  /** The Do's criteria map beside its proof (AFK-10641): empty on a round asked without one. */
  criteria: VerifyCriterion[];
  findings: VerifyFinding[];
  disputes: unknown[];
  rulings: unknown[];
  note: string | null;
  endedAt: string | null;
}

export interface RecordReleaseVerify {
  id: string;
  state: string;
  sessionId: string | null;
  ranges: RangeReview["ranges"];
  findings: VerifyFinding[];
  fixTodos: string[];
  note: string | null;
  endedAt: string | null;
}

export interface RecordDelivery {
  target: string;
  /** How the delivery carried the change: its target's own repo, at a pin of the change's repo, or an install of afk on this board. */
  by: "repo" | "pin" | "install";
  id: string | null;
  version: string;
  deliveredAt: string;
  job: string | null;
  sessionId: string | null;
  what: string | null;
  /** The Ops policy's line that allowed it, and the person's yes where the target reserved it. */
  judgement: string | null;
  confirmedAt: string | null;
  /** When a person accepted its card, where one was put. */
  acceptedAt: string | null;
  /**
   * The name of the person who accepted it or pressed Install now, where
   * History shows them (read from `acceptersShown`, AFK-9737); null for
   * anyone else, or none recorded.
   */
  acceptedBy: string | null;
  /** Whether a person accepted it or pressed Install now, shown by name or not (AFK-11011). */
  accepted: boolean;
  /** The stored Delivery item whose Accept afk's own confirming call rested on (AFK-11872); null where a session or a person made the call. */
  madeOnItem: string | null;
  evidence: { label: string; met: boolean; override: { by: string; reason: string; at: string } | null }[];
  releaseVerify: RecordReleaseVerify | null;
}

export interface RecordChange {
  ref: string;
  repo: string;
  /** Whether it landed in the month, and whether a delivery carried it in the month. */
  landedInMonth: boolean;
  deliveredInMonth: boolean;
  todo: {
    ref: string;
    title: string;
    state: string;
    outcome: string | null;
    creator: string | null;
    filedAt: string;
    closedAt: string | null;
    body: string;
  } | null;
  landing: { id: string; branch: string; headSha: string; landedSha: string; askedAt: string; landedAt: string; sessionId: string | null };
  /** The Ops policy as signed when it landed. */
  licensedBy: RecordPolicy | null;
  decisions: AuditRow[];
  checks: RecordCheck[];
  /** Its Verify rounds on this branch, and the one its landing's gate let through. */
  verify: { passed: string | null; rounds: RecordVerifyRound[] };
  deliveries: RecordDelivery[];
}

export interface ChangeRecord {
  format: typeof CHANGE_RECORD_FORMAT;
  product: { id: string; name: string };
  month: string;
  since: string;
  until: string;
  takenAt: string;
  takenBy: { name: string; as: string; source: string };
  /** Every acceptance of a policy recorded on the product up to the month's end. */
  acceptances: AuditRow[];
  changes: RecordChange[];
  /** What the export couldn't read, said once each: a target no longer declared, a range git couldn't read. */
  unread: string[];
}

/** One delivery as the join walks it: its target, the repos and commits it carried, and its record. */
export interface Carrying {
  target: string;
  delivery: RecordDelivery;
  /** Repo name → landed commits it carried there. */
  carried: Map<string, Set<string>>;
}

/** The commits `to` holds that `from` doesn't, as full shas. Null where git couldn't read it. */
async function shasBetween(git: string, from: string, to: string): Promise<Set<string> | null> {
  const r = await run(tool("git"), ["rev-list", `${from}..${to}`], { cwd: git });
  return r.ok ? new Set(r.stdout.split("\n").filter(Boolean)) : null;
}

const evidenceOf = (d: Delivery): RecordDelivery["evidence"] => d.evidence.map((e) => ({ label: e.label, met: e.met, override: e.override ?? null }));

async function releaseVerifyOf(productId: string, target: string, repo: string, to: string): Promise<RecordReleaseVerify | null> {
  const r = await reviewEnding(productId, target, repo, to);
  if (!r) return null;
  return { id: r.id, state: r.state, sessionId: r.sessionId, ranges: r.ranges, findings: r.findings, fixTodos: r.fixTodos, note: r.note, endedAt: r.endedAt };
}

/**
 * Every delivered delivery since `since`, each with the commits it carried
 * in each repo as the gates read it (`deliveryCarried`), oldest first. A
 * target's first delivery after `since` carries its range from the target's
 * last one before, as the gate reads it from what the target ran. A target
 * in no chain no gate reads, so it is said unread.
 */
async function carryings(product: Product, since: string, unread: Set<string>, step: RecordStep): Promise<Carrying[]> {
  const [delivered, targets, chains] = await Promise.all([deliveredOfProduct(product.id, since), listDeliveryTargets(product.id), listDeliveryChains(product.id)]);
  const byName = new Map(targets.map((t) => [t.name, t]));
  // What `judgeChain` read when it judged `d`, before `d` was written (AFK-8200): its delivery of the version then, finished by then (`ranOn`, AFK-8983).
  const historyOf = (d: Delivery) => listDeliveries(product.id, { target: d.target, state: "delivered", version: d.version, before: d.createdAt, finishedBefore: d.createdAt, limit: 1 });
  const prior = new Map<string, Delivery>();
  // Read once, and only where a delivery records its accepter.
  let world: Promise<RoleWorld> | null = null;
  const accepter = async (d: Delivery): Promise<string | null> =>
    d.acceptedBy ? acceptersShown([d], await (world ??= keptRoleWorld()))[0].acceptedBy?.name || null : null;
  const out: Carrying[] = [];
  const counted = delivered.filter((d) => d.finishedAt && d.finishedAt >= since).length;
  let read = 0;
  for (const d of delivered) {
    if (d.finishedAt && d.finishedAt >= since) step(`reading what each delivery carried, ${++read} of ${counted}`);
    const before = prior.get(d.target) ?? null;
    prior.set(d.target, d);
    if (!d.finishedAt || d.finishedAt < since) continue;
    const target: DeliveryTarget | undefined = byName.get(d.target);
    if (!target) {
      unread.add(`${d.target} is no longer a declared target, so what its deliveries carried isn't read`);
      continue;
    }
    const repo = targetRepo(target);
    const chain = chains.find((c) => c.spec.steps.some((s) => s.target === d.target));
    if (!chain) {
      unread.add(`${d.target} is in no delivery chain, so no gate read what its deliveries carried`);
      continue;
    }
    const carried = new Map<string, Set<string>>();
    const git = bareRepoPath(product.slug, repo);
    try {
      // A rollback to a version the target ran before carries nothing new: the gates read no range for it.
      // Asked first with no history, so only a rollback reads the target's.
      const ancestor = (a: string, b: string) => isAncestor(git, a, b);
      const back = before && (await rollbackRead(before, [], d.version, ancestor)) ? await rollbackRead(before, await historyOf(d), d.version, ancestor) : null;
      const read = back?.ranBefore ? null : await deliveryCarried({ slug: product.slug, target, chain, git, version: d.version, prior: before?.version ?? null });
      for (const r of read?.ranges ?? []) carried.set(r.repo, new Set(r.range.map((c) => c.sha)));
      if (read?.unread) unread.add(`${d.target} at ${d.version.slice(0, 7)}: ${read.unread}`);
    } catch {
      unread.add(`${chain.repo}'s commits up to ${d.version.slice(0, 7)} couldn't be read for ${d.target}`);
    }
    const by: RecordDelivery["by"] = targetSource(target) ? "pin" : "repo";
    out.push({
      target: d.target,
      carried,
      delivery: {
        target: d.target,
        by,
        id: d.id,
        version: d.version,
        deliveredAt: d.finishedAt,
        job: d.job,
        sessionId: d.sessionId,
        what: d.what,
        judgement: d.judgement,
        confirmedAt: d.confirmedAt,
        acceptedAt: d.acceptedAt,
        acceptedBy: await accepter(d),
        accepted: [d.acceptedAt, d.acceptedBy].some(Boolean),
        madeOnItem: d.madeOnItem,
        evidence: evidenceOf(d),
        releaseVerify: await releaseVerifyOf(product.id, d.target, repo, d.version),
      },
    });
  }
  return out;
}

/** Each install of afk on this board since `since`, as a delivery of afk's own repo (Install now), where this product is afk's. */
async function installs(product: Product, since: string, unread: Set<string>, step: RecordStep): Promise<Carrying[]> {
  const own = releaseReviewRange();
  if (!own || own.slug !== product.slug || !product.repos.some((r) => r.name === own.repo)) return [];
  const git = bareRepoPath(product.slug, own.repo);
  const all = await listInstalls();
  const out: Carrying[] = [];
  step("reading the installs of afk on this board");
  let before: string | null = null;
  for (const i of all) {
    const r = await run(tool("git"), ["rev-parse", "--verify", "--quiet", `${i.version}^{commit}`], { cwd: git });
    const full = r.ok ? r.stdout.trim() : null;
    const from = before;
    if (full) before = full;
    if (i.bootedAt < since) continue;
    if (!full) {
      unread.add(`the install of ${i.version} isn't a commit of ${own.repo}`);
      continue;
    }
    // As Install now's evidence reads it (`release-evidence.ts`): the commits since the version the board ran before.
    if (!from) {
      unread.add(`the install of ${full.slice(0, 7)} is the first this board recorded, so what it carried isn't read`);
      continue;
    }
    const carried = await shasBetween(git, from, full);
    if (!carried) {
      unread.add(`${own.repo}'s commits up to ${full.slice(0, 7)} couldn't be read for Install now`);
      continue;
    }
    out.push({
      target: INSTALL_NOW_TARGET,
      carried: new Map([[own.repo, carried]]),
      delivery: {
        target: INSTALL_NOW_TARGET,
        by: "install",
        id: null,
        version: full,
        deliveredAt: i.bootedAt,
        job: null,
        sessionId: null,
        what: "Install now: this board booted it",
        judgement: null,
        confirmedAt: null,
        acceptedAt: null,
        acceptedBy: null,
        accepted: false,
        madeOnItem: null,
        evidence: [],
        releaseVerify: full ? await releaseVerifyOf(product.id, INSTALL_NOW_TARGET, own.repo, full) : null,
      },
    });
  }
  return out;
}

/** The policy as signed at `at`: the newest of its stamps at or before it. */
function policyAt(stamps: { docId: string; acceptedAt: string }[], titles: Map<string, string | null>, at: string): RecordPolicy | null {
  const stamp = stamps.filter((s) => s.acceptedAt <= at).at(-1);
  return stamp ? { docId: stamp.docId, title: titles.get(stamp.docId) ?? null, acceptedAt: stamp.acceptedAt } : null;
}

function todoOf(t: Todo | undefined): RecordChange["todo"] {
  if (!t) return null;
  return { ref: t.ref, title: t.title, state: t.state, outcome: t.outcome, creator: t.creator, filedAt: t.createdAt, closedAt: t.closedAt, body: t.body };
}

function roundOf(v: Verification): RecordVerifyRound {
  return {
    id: v.id,
    round: v.round,
    state: v.state,
    headSha: v.headSha,
    sessionId: v.sessionId,
    proof: v.proof,
    criteria: v.criteria,
    findings: v.findings,
    disputes: v.disputes,
    rulings: v.rulings,
    note: v.note,
    endedAt: v.endedAt,
  };
}

/** What the record's build has reached, in words a page shows as they are (AFK-5444). */
export type RecordStep = (step: string) => void;

/**
 * Everything a record is joined from, read once: the deliveries and what
 * each carried, the changes, and what each change is joined to, indexed by
 * the key each change is joined on, so the join is a lookup per change.
 */
export interface RecordReading {
  head: Omit<ChangeRecord, "changes" | "unread">;
  landings: Landing[];
  /** The changes a delivery carried, of all of `landings`, counted as the page says it. */
  delivered: number;
  unread: string[];
  join: (l: Landing) => RecordChange;
}

const grouped = <T, K>(rows: T[], key: (row: T) => K): Map<K, T[]> => {
  const out = new Map<K, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = out.get(k);
    if (list) list.push(row);
    else out.set(k, [row]);
  }
  return out;
};

/** What each change is joined to, read once for the month. */
export interface RecordInputs {
  window: { since: string; until: string };
  /** The landings that landed in the month, by id. */
  known: Set<string>;
  carrying: Carrying[];
  todos: Map<string, Todo>;
  decisions: AuditDecision[];
  checks: CheckRun[];
  rounds: Verification[];
  stamps: { docId: string; acceptedAt: string }[];
  titles: Map<string, string | null>;
}

/** Every run of a change's landing, since the record keeps what ran, each with its commit and whether its attempt was set aside (AFK-8241). */
function checksOf(l: Landing, runs: CheckRun[]): RecordCheck[] {
  const own = new Set(ownRuns(l, runs));
  return runs.map((c) => ({ name: c.name, state: c.state, startedAt: c.startedAt, endedAt: c.endedAt, sha: c.sha, setAside: !own.has(c) }));
}

/**
 * The join of a change to its record, over sets indexed once by what a
 * change is joined on (AFK-5444): a month of afk's changes joined by filter
 * against every check run and Verify round held the server's thread for
 * seconds. Each change's join is then a lookup, made one at a time.
 */
export function recordJoin(i: RecordInputs): { join: (l: Landing) => RecordChange; delivered: (ls: Landing[]) => number } {
  const decisionsByRef = grouped(i.decisions, (d) => d.on);
  const checksByLanding = grouped(i.checks, (c) => c.landingId);
  const roundsByBranch = grouped(i.rounds, (v) => `${v.todoId}\n${v.repoName}\n${v.branch}`);
  const carryingIn = (l: Landing) => i.carrying.filter((c) => c.carried.get(l.repoName)?.has(l.landedSha!));
  const join = (l: Landing): RecordChange => {
    const todo = i.todos.get(l.ref);
    // The first delivery to each target that carried it.
    const first = new Map<string, Carrying>();
    for (const c of carryingIn(l)) if (!first.has(c.target)) first.set(c.target, c);
    const deliveries = [...first.values()].map((c) => c.delivery);
    return {
      ref: l.ref,
      repo: l.repoName,
      landedInMonth: i.known.has(l.id),
      deliveredInMonth: deliveries.some((d) => d.deliveredAt >= i.window.since && d.deliveredAt < i.window.until),
      todo: todoOf(todo),
      landing: { id: l.id, branch: l.branch, headSha: l.headSha, landedSha: l.landedSha!, askedAt: l.createdAt, landedAt: l.endedAt!, sessionId: l.sessionId },
      licensedBy: policyAt(i.stamps, i.titles, l.endedAt!),
      decisions: (decisionsByRef.get(l.ref) ?? []).map(auditRow),
      checks: checksOf(l, checksByLanding.get(l.id) ?? []),
      verify: {
        passed: l.verificationId,
        rounds: todo ? (roundsByBranch.get(`${todo.id}\n${l.repoName}\n${l.branch}`) ?? []).map(roundOf) : [],
      },
      deliveries,
    };
  };
  return { join, delivered: (ls) => ls.filter((l) => carryingIn(l).length > 0).length };
}

/**
 * Read a product's record of changes for a window: every change landed in
 * it or carried by a delivery in it, oldest landing first, unredacted, with
 * a join that makes each change's whole record on its own. The build
 * redacts and writes the changes one at a time (`change-record-builds.ts`),
 * so nothing here holds the month's record.
 */
export async function readChangeRecord(
  product: Product,
  window: { month: string; since: string; until: string },
  takenBy: ChangeRecord["takenBy"],
  opts: { now?: Date; step?: RecordStep } = {},
): Promise<RecordReading> {
  const step = opts.step ?? (() => {});
  const unread = new Set<string>();
  step("reading what each delivery carried");
  const carrying = [...(await carryings(product, window.since, unread, step)), ...(await installs(product, window.since, unread, step))].sort((a, b) =>
    a.delivery.deliveredAt.localeCompare(b.delivery.deliveredAt),
  );
  step("reading the changes");
  const landed = await landingsLandedIn(product.id, window.since, window.until);
  // Changes landed before the month that a delivery in it carried.
  const inMonth = carrying.filter((c) => c.delivery.deliveredAt < window.until);
  const known = new Set(landed.map((l) => l.id));
  const earlier: Landing[] = [];
  for (const repo of product.repos.map((r) => r.name)) {
    const shas = [...new Set(inMonth.flatMap((c) => [...(c.carried.get(repo) ?? [])]))];
    for (const l of await landingsLandedAt(product.id, repo, shas)) if (!known.has(l.id) && l.endedAt && l.endedAt < window.since) earlier.push(l);
  }
  const changes = [...earlier.sort((a, b) => (a.endedAt ?? "").localeCompare(b.endedAt ?? "")), ...landed];
  const refs = [...new Set(changes.map((l) => l.ref))];
  step("reading each change's todo, decisions, checks and Verify");
  const [todos, decisions, checks, stamped, ops, acceptances] = await Promise.all([
    todosByKeys(refs),
    decisionsOn(refs),
    checkRunsOfLandingIds(changes.map((l) => l.id)),
    policyStampsOf(product.id),
    signedDocFor(product.id, "ops_manager"),
    listDecisions({ productId: product.id, kind: "acceptance", until: window.until, limit: null }),
  ]);
  const rounds = await verificationsOfTodos([...todos.values()].map((t) => t.id));
  // What licenses a landing is the product's Ops policy, as signed when it landed.
  const stamps = ops ? stamped.filter((s) => s.docId === ops.id) : [];
  const titles = new Map<string, string | null>(ops ? [[ops.id, ops.title]] : []);
  const { join, delivered } = recordJoin({ window, known, carrying, todos, decisions, checks, rounds, stamps, titles });
  return {
    head: {
      format: CHANGE_RECORD_FORMAT,
      product: { id: product.id, name: product.name },
      month: window.month,
      since: window.since,
      until: window.until,
      takenAt: (opts.now ?? new Date()).toISOString(),
      takenBy,
      acceptances: acceptances.map(auditRow).reverse(),
    },
    landings: changes,
    delivered: delivered(changes),
    unread: [...unread],
    join,
  };
}

/**
 * A product's record of changes for a window, whole and unredacted: what
 * the tests read. The export never holds it so (`change-record-builds.ts`).
 */
export async function changeRecord(
  product: Product,
  window: { month: string; since: string; until: string },
  takenBy: ChangeRecord["takenBy"],
  now = new Date(),
): Promise<ChangeRecord> {
  const r = await readChangeRecord(product, window, takenBy, { now });
  return { ...r.head, changes: r.landings.map(r.join), unread: r.unread };
}
