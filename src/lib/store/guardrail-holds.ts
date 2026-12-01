import { randomUUID } from "node:crypto";
import type { EgressChange, GuardrailHold, GuardrailVerdict } from "../domain/delivery-chains";
import type { PlatformChange } from "../domain/click-op-platforms";
import type { Actor } from "../domain/jobs";
import type { PgDb } from "./connection";

export interface HoldRow {
  id: string;
  product_id: string;
  repo_name: string;
  ref: string;
  todo_id: string | null;
  session_id: string | null;
  branch: string;
  landing_id: string | null;
  what: string;
  digest: string;
  guarded: string;
  others: string;
  diff: string;
  asked_at: string | Date;
  recommendation_asked_at: string | Date | null;
  recommendation: string | null;
  recommendation_why: string | null;
  recommended_at: string | Date | null;
  outcome: string | null;
  settled_at: string | Date | null;
  settled_by_person_id: string | null;
  settled_by_person_name: string | null;
  by_role: number | boolean;
  note: string | null;
  rule: string | null;
  widening_trust_id: string | null;
  widened_at: string | Date | null;
  told_at: string | Date | null;
  egress: string | null;
  platform?: string | null;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : v);

export function holdOf(r: HoldRow): GuardrailHold {
  return {
    id: r.id,
    productId: r.product_id,
    repoName: r.repo_name,
    ref: r.ref,
    todoId: r.todo_id,
    sessionId: r.session_id,
    branch: r.branch,
    landingId: r.landing_id,
    what: r.what,
    digest: r.digest,
    guarded: JSON.parse(r.guarded) as string[],
    others: JSON.parse(r.others) as string[],
    diff: r.diff,
    askedAt: iso(r.asked_at)!,
    judgeAskedAt: iso(r.recommendation_asked_at),
    verdict: (r.recommendation as GuardrailVerdict | null) ?? null,
    why: r.recommendation_why,
    rule: r.rule,
    judgedAt: iso(r.recommended_at),
    wideningTrustId: r.widening_trust_id,
    widenedAt: iso(r.widened_at),
    outcome: (r.outcome as GuardrailHold["outcome"]) ?? null,
    settledAt: iso(r.settled_at),
    settledBy: r.settled_by_person_id ? { id: r.settled_by_person_id, name: r.settled_by_person_name ?? "" } : null,
    byRole: r.by_role === true || r.by_role === 1,
    note: r.note,
    toldAt: iso(r.told_at),
    egress: r.egress ? (JSON.parse(r.egress) as EgressChange) : null,
    platform: r.platform ? (JSON.parse(r.platform) as PlatformChange) : null,
  };
}

/** A new hold as `createGuardrailHold` takes it. */
export interface NewGuardrailHold {
  productId: string;
  repoName: string;
  ref: string;
  todoId: string | null;
  sessionId: string | null;
  branch: string;
  landingId: string | null;
  what: string;
  digest: string;
  guarded: string[];
  others: string[];
  diff: string;
  /** An allow-list change rather than a landing's (AFK-1006). */
  egress?: EgressChange | null;
  /** A click-op platform's declaration rather than a landing's (AFK-11816). */
  platform?: PlatformChange | null;
}

/** A hold as the Security lead's page draws it (AFK-3567): no diff, no verdict's reasons, no allow-list change or declaration but whether it is one. */
export type PageHold = Pick<GuardrailHold, "id" | "ref" | "todoId" | "what" | "outcome" | "byRole" | "rule" | "settledAt" | "wideningTrustId"> & { egress: boolean; platform: boolean };

const PAGE_COLUMNS = "id, ref, todo_id, what, egress IS NOT NULL AS is_egress, platform IS NOT NULL AS is_platform, outcome, by_role, rule, settled_at, widening_trust_id";

type PageRow = Pick<HoldRow, "id" | "ref" | "todo_id" | "what" | "outcome" | "by_role" | "rule" | "settled_at" | "widening_trust_id"> & { is_egress: boolean | number; is_platform: boolean | number };

function pageHoldOf(r: PageRow): PageHold {
  return {
    id: r.id,
    ref: r.ref,
    todoId: r.todo_id,
    what: r.what,
    egress: r.is_egress === true || r.is_egress === 1,
    platform: r.is_platform === true || r.is_platform === 1,
    outcome: (r.outcome as GuardrailHold["outcome"]) ?? null,
    byRole: r.by_role === true || r.by_role === 1,
    rule: r.rule,
    settledAt: iso(r.settled_at),
    wideningTrustId: r.widening_trust_id,
  };
}

/** The statements: every time is written from here, as ISO text. */
export const HOLD_SQL = {
  insert: `INSERT INTO guardrail_holds
    (id, product_id, repo_name, ref, todo_id, session_id, branch, landing_id, what, digest, guarded, others, diff, asked_at, egress, platform)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  // An allow-list hold's branch is its host:port, and a declaration's its place and name, so each supersedes only its own (AFK-4732, AFK-11816).
  supersede: `UPDATE guardrail_holds SET outcome = 'superseded', settled_at = ?, note = ?
    WHERE product_id = ? AND repo_name = ? AND ref = ? AND outcome IS NULL AND digest != ? AND ((egress IS NULL AND platform IS NULL) OR branch = ?)`,
  get: "SELECT * FROM guardrail_holds WHERE id = ?",
  forDigest: `SELECT * FROM guardrail_holds WHERE product_id = ? AND repo_name = ? AND ref = ? AND digest = ?
    AND (outcome IS NULL OR outcome != 'superseded') ORDER BY asked_at DESC, id LIMIT 1`,
  open: "SELECT * FROM guardrail_holds WHERE outcome IS NULL ORDER BY asked_at, id",
  settledSince: "SELECT * FROM guardrail_holds WHERE outcome IN ('approved', 'declined') AND settled_at >= ? ORDER BY settled_at, id",
  ofProduct: "SELECT * FROM guardrail_holds WHERE product_id = ? AND (outcome IS NULL OR outcome != 'superseded') ORDER BY asked_at DESC, id LIMIT ?",
  // The Security lead's read of settled verdicts, a page at a time (AFK-8997).
  settledOfProduct: "SELECT * FROM guardrail_holds WHERE product_id = ? AND outcome IN ('approved', 'declined') ORDER BY settled_at DESC, id LIMIT ? OFFSET ?",
  // The Security lead's page (AFK-3567): only what its card draws, never a diff or a verdict's reasons.
  pageSettled: `SELECT ${PAGE_COLUMNS} FROM guardrail_holds WHERE product_id = ? AND outcome IN ('approved', 'declined')
    ORDER BY settled_at DESC, id LIMIT ?`,
  pageWidenings: `SELECT ${PAGE_COLUMNS} FROM guardrail_holds WHERE product_id = ? AND outcome IS NULL AND recommendation = 'widen'
    ORDER BY asked_at DESC, id`,
  landing: "UPDATE guardrail_holds SET landing_id = ?, what = ?, session_id = COALESCE(?, session_id) WHERE id = ?",
  asked: "UPDATE guardrail_holds SET recommendation_asked_at = ? WHERE id = ? AND recommendation_asked_at IS NULL",
  // The verdict columns keep the names AFK-1004 gave them, when it was a recommendation.
  // A verdict is written only where none stands: a widening's is cleared by its Accept alone.
  widen: `UPDATE guardrail_holds SET recommendation = 'widen', recommendation_why = ?, rule = ?, widening_trust_id = ?, recommended_at = ?
    WHERE id = ? AND outcome IS NULL AND recommendation IS NULL`,
  judged: `UPDATE guardrail_holds SET recommendation = ?, recommendation_why = ?, rule = ?, recommended_at = ?,
    outcome = ?, settled_at = ?, by_role = true, note = NULL
    WHERE id = ? AND outcome IS NULL AND recommendation IS NULL`,
  widened: `UPDATE guardrail_holds SET recommendation = NULL, recommendation_why = NULL, recommended_at = NULL, recommendation_asked_at = NULL, widened_at = ?
    WHERE id = ? AND outcome IS NULL AND recommendation = 'widen'`,
  wideningDeclined: `UPDATE guardrail_holds SET outcome = 'declined', settled_at = ?, settled_by_person_id = ?, settled_by_person_name = ?, by_role = false, note = ?
    WHERE id = ? AND outcome IS NULL AND recommendation = 'widen'`,
  widenings: "SELECT * FROM guardrail_holds WHERE outcome IS NULL AND recommendation = 'widen' ORDER BY asked_at, id",
  unasked: "UPDATE guardrail_holds SET recommendation_asked_at = NULL WHERE id = ? AND recommendation IS NULL",
  unaskedAt: "UPDATE guardrail_holds SET recommendation_asked_at = NULL WHERE id = ? AND recommendation_asked_at = ?::timestamptz AND recommendation IS NULL AND outcome IS NULL",
  told: "UPDATE guardrail_holds SET told_at = ? WHERE id = ? AND told_at IS NULL",
  untold: "UPDATE guardrail_holds SET told_at = NULL WHERE id = ?",
} as const;

/**
 * Held guardrail changes (AFK-1004, ADR 0081): a landing that changes a file
 * its repo's `.afk/guardrails.yaml` names, or a session's allow-list change,
 * waiting for the Security lead's verdict (AFK-2863). What is held and who
 * may release it is `guardrails/hold.ts`; nothing here decides it.
 */
export function makeGuardrailHolds(db: PgDb) {
  const st = Object.fromEntries(Object.entries(HOLD_SQL).map(([k, sql]) => [k, db.prepare(sql)])) as Record<keyof typeof HOLD_SQL, ReturnType<PgDb["prepare"]>>;
  const now = () => new Date().toISOString();

  async function getGuardrailHold(id: string): Promise<GuardrailHold | null> {
    const r = (await st.get.get(id)) as HoldRow | undefined;
    return r ? holdOf(r) : null;
  }

  /** Hold a guardrail change, superseding this branch's open holds on other diffs; an allow-list change's, only those for its own host and port. */
  async function createGuardrailHold(h: NewGuardrailHold): Promise<GuardrailHold> {
    const id = randomUUID();
    return await db.transaction(async () => {
      const why = h.egress ? "a newer proposal for the same host replaced it" : h.platform ? "a newer proposal for the same platform replaced it" : "the branch changed its guardrail files again";
      await st.supersede.run(now(), why, h.productId, h.repoName, h.ref, h.digest, h.branch);
      await st.insert.run(id, h.productId, h.repoName, h.ref, h.todoId, h.sessionId, h.branch, h.landingId, h.what, h.digest, JSON.stringify(h.guarded), JSON.stringify(h.others), h.diff, now(), h.egress ? JSON.stringify(h.egress) : null, h.platform ? JSON.stringify(h.platform) : null);
      return (await getGuardrailHold(id))!;
    })();
  }

  /** The hold on exactly this guardrail diff of a branch, newest first; never a superseded one. */
  async function guardrailHoldFor(productId: string, repoName: string, ref: string, digest: string): Promise<GuardrailHold | null> {
    const r = (await st.forDigest.get(productId, repoName, ref, digest)) as HoldRow | undefined;
    return r ? holdOf(r) : null;
  }

  async function openGuardrailHolds(): Promise<GuardrailHold[]> {
    return ((await st.open.all()) as HoldRow[]).map(holdOf);
  }

  /** Holds approved or declined since `since`, oldest first: what the sweep re-tells. */
  async function recentlySettledGuardrailHolds(since: string): Promise<GuardrailHold[]> {
    return ((await st.settledSince.all(since)) as HoldRow[]).map(holdOf);
  }

  /** A product's holds, newest first, superseded ones left out. */
  async function listGuardrailHolds(productId: string, limit = 200): Promise<GuardrailHold[]> {
    return ((await st.ofProduct.all(productId, limit)) as HoldRow[]).map(holdOf);
  }

  /** A product's approved and declined holds, the newest settled first: `limit` of them after skipping `offset`. */
  async function settledGuardrailHolds(productId: string, limit: number, offset = 0): Promise<GuardrailHold[]> {
    return ((await st.settledOfProduct.all(productId, limit, offset)) as HoldRow[]).map(holdOf);
  }

  /** What the Security lead's page shows of a product's holds: its `settled` newest approved or declined, and those waiting on a widening. */
  async function guardrailPageHolds(productId: string, settled: number): Promise<{ settled: PageHold[]; widenings: PageHold[] }> {
    const [done, widening] = await Promise.all([st.pageSettled.all(productId, settled), st.pageWidenings.all(productId)]);
    return { settled: (done as PageRow[]).map(pageHoldOf), widenings: (widening as PageRow[]).map(pageHoldOf) };
  }

  /** The landing that met the hold again, and what it said it is. */
  async function noteGuardrailLanding(id: string, landingId: string, what: string, sessionId: string | null): Promise<void> {
    await st.landing.run(landingId, what, sessionId, id);
  }

  /** Stamp the Security lead's wake at `at`, the time its ask's event carries; false where it was already stamped. */
  async function markJudgeAsked(id: string, at: string = now()): Promise<boolean> {
    return (await st.asked.run(at, id)).changes > 0;
  }

  /**
   * The ask stamped at `at` went into a session that came up and never
   * heard it (AFK-5993): asked again, where it still reads `at` and nothing
   * has judged or settled it since. How many holds went back.
   */
  async function unmarkJudgeAskedAt(id: string, at: string): Promise<number> {
    return (await st.unaskedAt.run(id, at)).changes;
  }

  /** The wake that asked never came up (AFK-2569): asked again by the sweep, unless it has recommended since. */
  async function unmarkJudgeAsked(id: string): Promise<void> {
    await st.unasked.run(id);
  }

  /** The Security lead's approve or decline, which settles it at once; null where it was already settled. */
  async function judgeGuardrailHold(id: string, verdict: "approve" | "decline", why: string, rule: string): Promise<GuardrailHold | null> {
    const at = now();
    const outcome = verdict === "approve" ? "approved" : "declined";
    return (await st.judged.run(verdict, why, rule, at, outcome, at, id)).changes ? await getGuardrailHold(id) : null;
  }

  /** The Security lead's widen: the change waits on the amendment `trustTodoId` carries. Null where it was settled. */
  async function widenGuardrailHold(id: string, why: string, rule: string, trustTodoId: string): Promise<GuardrailHold | null> {
    return (await st.widen.run(why, rule, trustTodoId, now(), id)).changes ? await getGuardrailHold(id) : null;
  }

  /** Its widening was accepted: the verdict is cleared, to be given again under the amended standard. */
  async function markGuardrailWidened(id: string): Promise<GuardrailHold | null> {
    return (await st.widened.run(now(), id)).changes ? await getGuardrailHold(id) : null;
  }

  /** Its widening was declined: so is the change, by the person who declined the amendment, where one is known. */
  async function declineGuardrailWidening(id: string, by: Actor | null, note: string): Promise<GuardrailHold | null> {
    return (await st.wideningDeclined.run(now(), by?.id ?? null, by?.name ?? null, note, id)).changes ? await getGuardrailHold(id) : null;
  }

  /** Every open hold waiting on a widening, oldest first. */
  async function wideningGuardrailHolds(): Promise<GuardrailHold[]> {
    return ((await st.widenings.all()) as HoldRow[]).map(holdOf);
  }

  /** Claim the Do told; false where another delivery claimed it first. */
  async function markHoldTold(id: string): Promise<boolean> {
    return (await st.told.run(now(), id)).changes > 0;
  }

  async function markHoldUntold(id: string): Promise<void> {
    await st.untold.run(id);
  }

  return {
    getGuardrailHold,
    createGuardrailHold,
    guardrailHoldFor,
    openGuardrailHolds,
    recentlySettledGuardrailHolds,
    listGuardrailHolds,
    settledGuardrailHolds,
    guardrailPageHolds,
    noteGuardrailLanding,
    markJudgeAsked,
    unmarkJudgeAsked,
    unmarkJudgeAskedAt,
    judgeGuardrailHold,
    widenGuardrailHold,
    markGuardrailWidened,
    declineGuardrailWidening,
    wideningGuardrailHolds,
    markHoldTold,
    markHoldUntold,
  };
}
