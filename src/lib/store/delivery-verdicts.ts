import { randomUUID } from "node:crypto";
import { VERDICT_RETELL_MS, type DeliveryVerdictHold, type DeliveryVerdictSeen } from "../domain/delivery-chains";
import type { PgDb } from "./connection";

interface VerdictRow {
  id: string;
  product_id: string;
  target: string;
  version: string;
  delivery_id: string;
  judge: string;
  digest: string;
  lines: string;
  asker_job: string | null;
  asker_session_id: string | null;
  asked_at: string | Date;
  judge_asked_at: string | Date | null;
  verdict: string | null;
  why: string | null;
  rule: string | null;
  judged_by: string | null;
  judged_at: string | Date | null;
  widening_trust_id: string | null;
  widening_trust_ref: string | null;
  widened_at: string | Date | null;
  outcome: string | null;
  settled_at: string | Date | null;
  note: string | null;
  told_at: string | Date | null;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : v);

function verdictOf(r: VerdictRow): DeliveryVerdictHold {
  return {
    id: r.id,
    productId: r.product_id,
    target: r.target,
    version: r.version,
    deliveryId: r.delivery_id,
    judge: r.judge as DeliveryVerdictHold["judge"],
    digest: r.digest,
    lines: JSON.parse(r.lines) as string[],
    askerJob: r.asker_job,
    askerSessionId: r.asker_session_id,
    askedAt: iso(r.asked_at)!,
    judgeAskedAt: iso(r.judge_asked_at),
    verdict: (r.verdict as DeliveryVerdictHold["verdict"]) ?? null,
    why: r.why,
    rule: r.rule,
    judgedBy: r.judged_by,
    judgedAt: iso(r.judged_at),
    wideningTrustId: r.widening_trust_id,
    wideningTrustRef: r.widening_trust_ref,
    widenedAt: iso(r.widened_at),
    outcome: (r.outcome as DeliveryVerdictHold["outcome"]) ?? null,
    settledAt: iso(r.settled_at),
    note: r.note,
    toldAt: iso(r.told_at),
  };
}

/** The columns Releases reads of a verdict. */
type SeenRow = Pick<VerdictRow, "id" | "delivery_id" | "target" | "judge" | "asked_at" | "widened_at" | "verdict" | "outcome" | "rule" | "widening_trust_ref"> & { changes: number | string };

/** A verdict asked for, as `askDeliveryVerdict` takes it. */
export type NewDeliveryVerdict = Pick<DeliveryVerdictHold, "productId" | "target" | "version" | "deliveryId" | "judge" | "digest" | "lines" | "askerJob" | "askerSessionId">;

/** The statements: every time is written from here, as ISO text. */
export const VERDICT_SQL = {
  insert: `INSERT INTO delivery_verdicts (id, product_id, target, version, delivery_id, judge, digest, lines, asker_job, asker_session_id, asked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (product_id, target, judge, digest) WHERE outcome IS NULL DO NOTHING`,
  // An open verdict on another change set of the same target and judge has nothing left to judge: the target moved on.
  supersede: `UPDATE delivery_verdicts SET outcome = 'superseded', settled_at = ?, note = ?
    WHERE product_id = ? AND target = ? AND judge = ? AND digest != ? AND outcome IS NULL RETURNING *`,
  // Its delivery withdrawn by its asker (AFK-12493): nothing is left to judge, and nobody to tell, so it is settled told.
  withdrawn: `UPDATE delivery_verdicts SET outcome = 'superseded', settled_at = ?, note = ?, told_at = ?
    WHERE delivery_id = ? AND outcome IS NULL RETURNING *`,
  get: "SELECT * FROM delivery_verdicts WHERE id = ?",
  forDigest: `SELECT * FROM delivery_verdicts WHERE product_id = ? AND target = ? AND judge = ? AND digest = ?
    AND (outcome IS NULL OR outcome != 'superseded') ORDER BY asked_at DESC, id LIMIT 1`,
  ofDigest: `SELECT * FROM delivery_verdicts WHERE product_id = ? AND target = ? AND digest = ?
    AND (outcome IS NULL OR outcome != 'superseded') ORDER BY asked_at DESC, id`,
  // The same change set asked again by a fresh evaluation: the newest delivery is the one its asker confirms. Its version
  // is never rewritten: the digest holds the version (AFK-10963), so a delivery at another version never meets this row.
  again: "UPDATE delivery_verdicts SET delivery_id = ?, asker_job = ?, asker_session_id = ? WHERE id = ? AND outcome IS NULL AND version = ?",
  open: "SELECT * FROM delivery_verdicts WHERE outcome IS NULL ORDER BY asked_at, id",
  openOf: "SELECT * FROM delivery_verdicts WHERE product_id = ? AND outcome IS NULL ORDER BY asked_at, id",
  ofProduct: "SELECT * FROM delivery_verdicts WHERE product_id = ? AND (outcome IS NULL OR outcome != 'superseded') ORDER BY asked_at DESC, id LIMIT ?",
  // What a move's gates draw (Releases, AFK-9443): its columns named, the lines only counted, the widen's trust by its kept ref.
  seen: `SELECT id, delivery_id, target, judge, asked_at, widened_at, json_array_length(lines::json) AS changes, verdict, outcome, rule, widening_trust_ref
    FROM delivery_verdicts WHERE product_id = ? AND (outcome IS NULL OR outcome != 'superseded') ORDER BY asked_at DESC, id LIMIT ?`,
  settledSince: "SELECT * FROM delivery_verdicts WHERE outcome IS NOT NULL AND settled_at >= ? ORDER BY settled_at, id",
  asked: "UPDATE delivery_verdicts SET judge_asked_at = ? WHERE id = ? AND judge_asked_at IS NULL",
  unasked: "UPDATE delivery_verdicts SET judge_asked_at = NULL WHERE id = ? AND verdict IS NULL",
  unaskedAt: "UPDATE delivery_verdicts SET judge_asked_at = NULL WHERE id = ? AND judge_asked_at = ?::timestamptz AND verdict IS NULL AND outcome IS NULL",
  // A verdict is written only where none stands: a widening's is cleared by its Accept alone.
  widen: `UPDATE delivery_verdicts SET verdict = 'widen', why = ?, rule = ?, judged_by = ?, widening_trust_id = ?, widening_trust_ref = ?, judged_at = ?
    WHERE id = ? AND outcome IS NULL AND verdict IS NULL`,
  judged: `UPDATE delivery_verdicts SET verdict = ?, why = ?, rule = ?, judged_by = ?, judged_at = ?, outcome = ?, settled_at = ?, note = NULL
    WHERE id = ? AND outcome IS NULL AND verdict IS NULL`,
  widened: `UPDATE delivery_verdicts SET verdict = NULL, why = NULL, judged_at = NULL, judge_asked_at = NULL, widened_at = ?
    WHERE id = ? AND outcome IS NULL AND verdict = 'widen'`,
  wideningDeclined: `UPDATE delivery_verdicts SET outcome = 'declined', settled_at = ?, note = ?
    WHERE id = ? AND outcome IS NULL AND verdict = 'widen'`,
  widenings: "SELECT * FROM delivery_verdicts WHERE outcome IS NULL AND verdict = 'widen' ORDER BY asked_at, id",
  told: "UPDATE delivery_verdicts SET told_at = ? WHERE id = ? AND told_at IS NULL",
  untoldAt: "UPDATE delivery_verdicts SET told_at = NULL WHERE id = ? AND told_at = ?::timestamptz AND outcome IS NOT NULL AND settled_at >= ?",
} as const;

/**
 * Verdicts a delivery's change set waits on (AFK-9443). What needs one,
 * who gives it and what it lets go is `delivery/verdict-holds.ts` and the
 * gate; nothing here decides it.
 */
export function makeDeliveryVerdicts(db: PgDb) {
  const st = Object.fromEntries(Object.entries(VERDICT_SQL).map(([k, sql]) => [k, db.prepare(sql)])) as Record<keyof typeof VERDICT_SQL, ReturnType<PgDb["prepare"]>>;
  const now = () => new Date().toISOString();

  async function getDeliveryVerdict(id: string): Promise<DeliveryVerdictHold | null> {
    const r = (await st.get.get(id)) as VerdictRow | undefined;
    return r ? verdictOf(r) : null;
  }

  /**
   * The verdict on exactly this change set from this judge, asked for where
   * none stands: an open one is pointed at the newest delivery that asked,
   * and an open one on another change set of the target is superseded,
   * returned in `superseded` for its asker to be told. `fresh` where this
   * call made it. Two askers at once meet one row: the second insert finds
   * the first's under the open digest's unique index, and reads it.
   */
  async function askDeliveryVerdict(v: NewDeliveryVerdict): Promise<{ verdict: DeliveryVerdictHold; fresh: boolean; superseded: DeliveryVerdictHold[] }> {
    return await db.transaction(async () => {
      const known = async () => {
        const row = (await st.forDigest.get(v.productId, v.target, v.judge, v.digest)) as VerdictRow | undefined;
        if (row && !row.outcome && row.delivery_id !== v.deliveryId) await st.again.run(v.deliveryId, v.askerJob, v.askerSessionId, row.id, v.version);
        return row ? (await getDeliveryVerdict(row.id))! : null;
      };
      const standing = await known();
      if (standing) return { verdict: standing, fresh: false, superseded: [] };
      const id = randomUUID();
      const superseded = ((await st.supersede.all(now(), "the target was evaluated again with another change set", v.productId, v.target, v.judge, v.digest)) as VerdictRow[]).map(verdictOf);
      if ((await st.insert.run(id, v.productId, v.target, v.version, v.deliveryId, v.judge, v.digest, JSON.stringify(v.lines), v.askerJob, v.askerSessionId, now())).changes) {
        return { verdict: (await getDeliveryVerdict(id))!, fresh: true, superseded };
      }
      return { verdict: (await known())!, fresh: false, superseded };
    })();
  }

  /** Every verdict on exactly this change set of a target, each judge's newest, never a superseded one. */
  async function deliveryVerdictsFor(productId: string, target: string, digest: string): Promise<DeliveryVerdictHold[]> {
    const rows = ((await st.ofDigest.all(productId, target, digest)) as VerdictRow[]).map(verdictOf);
    return rows.filter((r, i) => rows.findIndex((o) => o.judge === r.judge) === i);
  }

  /** Every open verdict, oldest first; one product's where `productId` is given. */
  async function openDeliveryVerdicts(productId?: string): Promise<DeliveryVerdictHold[]> {
    return ((productId ? await st.openOf.all(productId) : await st.open.all()) as VerdictRow[]).map(verdictOf);
  }

  /** A product's verdicts, newest first, superseded ones left out. */
  async function listDeliveryVerdicts(productId: string, limit = 40): Promise<DeliveryVerdictHold[]> {
    return ((await st.ofProduct.all(productId, limit)) as VerdictRow[]).map(verdictOf);
  }

  /** A product's verdicts as Releases' gates draw them, newest first, superseded ones left out: one statement, no row read twice. */
  async function seenDeliveryVerdicts(productId: string, limit = 40): Promise<DeliveryVerdictSeen[]> {
    const rows = (await st.seen.all(productId, limit)) as SeenRow[];
    return rows.map((r) => ({
      id: r.id,
      deliveryId: r.delivery_id,
      target: r.target,
      judge: r.judge as DeliveryVerdictSeen["judge"],
      askedAt: iso(r.widened_at) ?? iso(r.asked_at)!,
      changes: Number(r.changes),
      verdict: (r.verdict as DeliveryVerdictSeen["verdict"]) ?? null,
      outcome: (r.outcome as DeliveryVerdictSeen["outcome"]) ?? null,
      rule: r.rule,
      widenRef: !r.outcome && r.verdict === "widen" ? r.widening_trust_ref : null,
    }));
  }

  /** Verdicts settled since `since` (approved, declined or superseded), oldest first: what the sweep re-tells. */
  async function recentlySettledDeliveryVerdicts(since: string): Promise<DeliveryVerdictHold[]> {
    return ((await st.settledSince.all(since)) as VerdictRow[]).map(verdictOf);
  }

  /** Stamp the judge's wake at `at`, the time its ask's event carries; false where it was already stamped. */
  async function markVerdictAsked(id: string, at: string = now()): Promise<boolean> {
    return (await st.asked.run(at, id)).changes > 0;
  }

  /** The wake that asked never came up: asked again by the sweep, unless a verdict came since. */
  async function unmarkVerdictAsked(id: string): Promise<void> {
    await st.unasked.run(id);
  }

  /** The ask stamped at `at` went into a session that never heard it: asked again, where nothing has judged it since. */
  async function unmarkVerdictAskedAt(id: string, at: string): Promise<number> {
    return (await st.unaskedAt.run(id, at)).changes;
  }

  /** An approve or decline, which settles it at once; null where it was already settled. */
  async function judgeDeliveryVerdict(id: string, verdict: "approve" | "decline", why: string, rule: string, by: string): Promise<DeliveryVerdictHold | null> {
    const at = now();
    return (await st.judged.run(verdict, why, rule, by, at, verdict === "approve" ? "approved" : "declined", at, id)).changes ? await getDeliveryVerdict(id) : null;
  }

  /** A widen: the change set waits on the amendment `trustTodoId` carries. Null where it was settled. */
  async function widenDeliveryVerdict(id: string, why: string, rule: string, by: string, trust: { id: string; ref: string }): Promise<DeliveryVerdictHold | null> {
    return (await st.widen.run(why, rule, by, trust.id, trust.ref, now(), id)).changes ? await getDeliveryVerdict(id) : null;
  }

  /** Its widening was accepted: the verdict is cleared, to be given again under the amended document. */
  async function markVerdictWidened(id: string): Promise<DeliveryVerdictHold | null> {
    return (await st.widened.run(now(), id)).changes ? await getDeliveryVerdict(id) : null;
  }

  /** Its widening was declined, or its trust todo closed with nothing accepted: so is the change set. */
  async function declineVerdictWidening(id: string, note: string): Promise<DeliveryVerdictHold | null> {
    return (await st.wideningDeclined.run(now(), note, id)).changes ? await getDeliveryVerdict(id) : null;
  }

  /** Every open verdict waiting on a widening, oldest first. */
  async function wideningDeliveryVerdicts(): Promise<DeliveryVerdictHold[]> {
    return ((await st.widenings.all()) as VerdictRow[]).map(verdictOf);
  }

  /**
   * Settle every open verdict a withdrawn delivery asked for (AFK-12493) as
   * superseded, with `note`, and told: no judge is asked to rule on a change
   * set its asker took back, and no asker is told of it.
   */
  async function withdrawDeliveryVerdicts(deliveryId: string, note: string): Promise<DeliveryVerdictHold[]> {
    const at = now();
    return ((await st.withdrawn.all(at, note, at, deliveryId)) as VerdictRow[]).map(verdictOf);
  }

  /** Claim the asker told at `at`, the time its tell's event carries; false where another call claimed it first. */
  async function markVerdictTold(id: string, at: string = now()): Promise<boolean> {
    return (await st.told.run(at, id)).changes > 0;
  }

  /**
   * The tell claimed at `at` never reached its asker (AFK-9711): untold
   * again, where the claim still reads that `at` and the sweep still
   * re-tells it, settled inside {@link VERDICT_RETELL_MS}.
   */
  async function unmarkVerdictToldAt(id: string, at: string): Promise<number> {
    return (await st.untoldAt.run(id, at, new Date(Date.now() - VERDICT_RETELL_MS).toISOString())).changes;
  }

  return {
    getDeliveryVerdict,
    askDeliveryVerdict,
    deliveryVerdictsFor,
    openDeliveryVerdicts,
    listDeliveryVerdicts,
    seenDeliveryVerdicts,
    recentlySettledDeliveryVerdicts,
    markVerdictAsked,
    unmarkVerdictAsked,
    unmarkVerdictAskedAt,
    judgeDeliveryVerdict,
    widenDeliveryVerdict,
    markVerdictWidened,
    declineVerdictWidening,
    wideningDeliveryVerdicts,
    markVerdictTold,
    unmarkVerdictToldAt,
    withdrawDeliveryVerdicts,
  };
}
