import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import { refuseUnmanagedById } from "./unmanaged";
import type { CommitVerdict, DeliveryChain, DeliveryChainSpec, DeliveryOverride, VerdictOutcome } from "../domain/delivery-chains";
import type { ReviewerRole, Actor } from "../domain/jobs";

export interface ChainRow {
  id: string;
  product_id: string;
  name: string;
  spec: string;
  repo: string;
  baseline: string;
  created_at: string;
  updated_at: string;
}

export interface VerdictRow {
  id: string;
  product_id: string;
  repo: string;
  sha: string;
  role: ReviewerRole;
  verdict: VerdictOutcome;
  note: string;
  card_id: string | null;
  session_id: string | null;
  created_at: string;
  fix_todo_id: string | null;
  fixed_by: string | null;
  replaced_note: string | null;
}

export interface OverrideRow {
  id: string;
  product_id: string;
  target: string;
  version: string;
  gate: string;
  reason: string;
  by_person_id: string | null;
  by_person_name: string | null;
  created_at: string;
}

export const toChain = (r: ChainRow): DeliveryChain => ({
  id: r.id,
  productId: r.product_id,
  name: r.name,
  spec: JSON.parse(r.spec) as DeliveryChainSpec,
  repo: r.repo,
  baseline: r.baseline,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export const toVerdict = (r: VerdictRow): CommitVerdict => ({
  id: r.id,
  productId: r.product_id,
  repo: r.repo,
  sha: r.sha,
  role: r.role,
  verdict: r.verdict,
  note: r.note,
  cardId: r.card_id ?? null,
  sessionId: r.session_id,
  createdAt: r.created_at,
  fixTodoId: r.fix_todo_id ?? null,
  fixedBy: r.fixed_by ?? null,
  replacedNote: r.replaced_note ?? null,
});

export const toOverride = (r: OverrideRow): DeliveryOverride => ({
  id: r.id,
  productId: r.product_id,
  target: r.target,
  version: r.version,
  gate: r.gate,
  reason: r.reason,
  by: r.by_person_name ? { id: r.by_person_id ?? "", name: r.by_person_name } : null,
  createdAt: r.created_at,
});

/**
 * One verdict as a reviewing session recorded it, before per-commit review
 * retired (AFK-1751). Nothing records one any more: the tier's seed and the
 * tests write the history the `verified` gate still reads.
 */
export interface VerdictInput {
  productId: string;
  repo: string;
  sha: string;
  role: ReviewerRole;
  /** A hold waited on a card (AFK-1587), and nothing holds a commit any more. */
  verdict: Exclude<VerdictOutcome, "held">;
  note: string;
  sessionId: string | null;
  /** A fail's: the todo filed for its fix (AFK-1627). */
  fixTodoId?: string | null;
  /** A pass's that replaces a fail: the commit that fixed it, and the fail's note. */
  fixedBy?: string | null;
  replacedNote?: string | null;
}

export interface OverrideInput {
  productId: string;
  target: string;
  version: string;
  gate: string;
  reason: string;
  by: Actor | null;
}

const now = () => new Date().toISOString();

/**
 * Delivery chains, commit verdicts and gate overrides (AFK-1002). A chain is
 * one row per product and name, written only once the user has accepted it
 * on a card. A verdict is one row per commit and reviewing role, the newest
 * standing. An override is never rewritten: it is the record of who let a
 * version past a gate, and why.
 */
export function makeChains(db: PgDb) {
  const chainRow = async (productId: string, name: string) =>
    (await db.prepare("SELECT * FROM delivery_chains WHERE product_id = ? AND name = ?").get(productId, name)) as ChainRow | undefined;
  return {
    async getDeliveryChain(productId: string, name: string): Promise<DeliveryChain | null> {
      const r = await chainRow(productId, name);
      return r ? toChain(r) : null;
    },

    async listDeliveryChains(productId: string): Promise<DeliveryChain[]> {
      return ((await db.prepare("SELECT * FROM delivery_chains WHERE product_id = ? ORDER BY name").all(productId)) as ChainRow[]).map(toChain);
    },

    /** Every product's chains, by product then name, in one statement, remembered until a chain is written (AFK-2129). */
    async listAllDeliveryChains(): Promise<DeliveryChain[]> {
      return db.cached(["delivery_chains"], "chains:all", async () =>
        ((await db.prepare("SELECT * FROM delivery_chains ORDER BY product_id, name").all()) as ChainRow[]).map(toChain),
      );
    },

    async putDeliveryChain(productId: string, name: string, spec: DeliveryChainSpec, repo: string, baseline: string): Promise<DeliveryChain> {
      await refuseUnmanagedById(db, productId, "delivers it anywhere");
      const at = now();
      const prior = await chainRow(productId, name);
      if (prior) {
        await db.prepare("UPDATE delivery_chains SET spec = ?, repo = ?, baseline = ?, updated_at = ? WHERE id = ?").run(
          JSON.stringify(spec), repo, prior.repo === repo ? prior.baseline : baseline, at, prior.id,
        );
      } else {
        await db.prepare("INSERT INTO delivery_chains (id, product_id, name, spec, repo, baseline, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
          randomUUID(), productId, name, JSON.stringify(spec), repo, baseline, at, at,
        );
      }
      return toChain((await chainRow(productId, name))!);
    },

    async removeDeliveryChain(productId: string, name: string): Promise<boolean> {
      return (await db.prepare("DELETE FROM delivery_chains WHERE product_id = ? AND name = ?").run(productId, name)).changes > 0;
    },

    async recordVerdict(input: VerdictInput): Promise<CommitVerdict> {
      const at = now();
      await db.prepare(
        `INSERT INTO commit_verdicts (id, product_id, repo, sha, role, verdict, note, session_id, created_at, fix_todo_id, fixed_by, replaced_note, card_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT (product_id, repo, sha, role) DO UPDATE SET verdict = excluded.verdict, note = excluded.note, session_id = excluded.session_id, created_at = excluded.created_at,
           fix_todo_id = excluded.fix_todo_id, fixed_by = excluded.fixed_by, replaced_note = excluded.replaced_note, card_id = excluded.card_id`,
      ).run(
        randomUUID(), input.productId, input.repo, input.sha, input.role, input.verdict, input.note, input.sessionId, at,
        input.fixTodoId ?? null, input.fixedBy ?? null, input.replacedNote ?? null,
      );
      return toVerdict(
        (await db.prepare("SELECT * FROM commit_verdicts WHERE product_id = ? AND repo = ? AND sha = ? AND role = ?").get(input.productId, input.repo, input.sha, input.role)) as VerdictRow,
      );
    },

    async verdictsFor(productId: string, repo: string, shas: string[]): Promise<CommitVerdict[]> {
      if (shas.length === 0) return [];
      return (
        (await db
          .prepare("SELECT * FROM commit_verdicts WHERE product_id = ? AND repo = ? AND sha IN (SELECT value FROM json_array_elements_text(?::json) AS value)")
          .all(productId, repo, JSON.stringify(shas))) as VerdictRow[]
      ).map(toVerdict);
    },

    async recordDeliveryOverride(input: OverrideInput): Promise<DeliveryOverride> {
      const id = randomUUID();
      await db.prepare(
        "INSERT INTO delivery_overrides (id, product_id, target, version, gate, reason, by_person_id, by_person_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(id, input.productId, input.target, input.version, input.gate, input.reason, input.by?.id ?? null, input.by?.name ?? null, now());
      return toOverride((await db.prepare("SELECT * FROM delivery_overrides WHERE id = ?").get(id)) as OverrideRow);
    },

    async deliveryOverridesFor(productId: string, target: string, version: string): Promise<DeliveryOverride[]> {
      return (
        (await db.prepare("SELECT * FROM delivery_overrides WHERE product_id = ? AND target = ? AND version = ? ORDER BY created_at").all(productId, target, version)) as OverrideRow[]
      ).map(toOverride);
    },

    /** `deliveryOverridesFor` for every target at any of `versions`, oldest first, in one statement (AFK-10890). */
    async deliveryOverridesOf(productId: string, versions: string[]): Promise<DeliveryOverride[]> {
      if (versions.length === 0) return [];
      return (
        (await db
          .prepare("SELECT * FROM delivery_overrides WHERE product_id = ? AND version = ANY(ARRAY(SELECT json_array_elements_text(?::json))) ORDER BY created_at")
          .all(productId, JSON.stringify(versions))) as OverrideRow[]
      ).map(toOverride);
    },

    async reviewWokenAt(productId: string, role: ReviewerRole): Promise<string | null> {
      const r = (await db.prepare("SELECT woken_at FROM commit_review_wakes WHERE product_id = ? AND role = ?").get(productId, role)) as { woken_at: string } | undefined;
      return r?.woken_at ?? null;
    },

    async markReviewWoken(productId: string, role: ReviewerRole, at: string): Promise<void> {
      await db.prepare(
        "INSERT INTO commit_review_wakes (product_id, role, woken_at) VALUES (?, ?, ?) ON CONFLICT (product_id, role) DO UPDATE SET woken_at = excluded.woken_at",
      ).run(productId, role, at);
    },
  };
}
