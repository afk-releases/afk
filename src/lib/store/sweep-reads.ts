import type { PgDb } from "./connection";
import { prepareQuietly } from "./connection";
import type { RoleJob } from "../domain/jobs";

/**
 * What `read_sweep` reads of the store (AFK-10938): a product's landings,
 * closed todos, documents and live checks' lifted waits between two times,
 * each kind in one statement, and each sweeping role's mark on the product,
 * the time its last read reached, kept in `settings` as the hand-ons keep
 * their floor.
 */

/** A landing that landed: what its confirming call echoed, and the main it was checked on. */
export interface SweepLandingRow {
  ref: string;
  repoName: string;
  landedSha: string;
  landedAt: string;
  paths: string[];
  /** The main its landing rebased onto (`result.checkedOn.main`), null where the result kept none. */
  base: string | null;
}

export interface SweepClosedRow {
  ref: string;
  title: string;
  outcome: string | null;
  closedAt: string;
}

/** One of the product's documents, whole, at its current version. */
export interface SweepDocRow {
  id: string;
  title: string;
  version: number;
  content: string;
}

/**
 * A live check's delivery wait the platform cleared once a delivery to the
 * wait's target finished after the wait was written: that delivery lifted it.
 */
export interface SweepLiftRow {
  ref: string;
  title: string;
  /** Which wait it was (AFK-11460): a session's own parked wait (`wait_on`, a Do's `wait_for`), which revives its Do, or one a todo nobody is on held (`awaits`), which wakes nobody. */
  wait: "parked" | "todo";
  /** When the wait was cleared. */
  at: string;
  target: string;
  commit: string;
  deliveryId: string;
  deliveryVersion: string;
  deliveredAt: string;
}

const iso = (t: string | Date) => new Date(t).toISOString();

/** The `settings` key a role's mark on a product is kept under: `sweep-read.mark.<role>.<product id>`, each role that sweeps keeping its own. */
export const sweepMarkKey = (role: RoleJob, productId: string) => `sweep-read.mark.${role}.${productId}`;

/** The `settings` key for when the tech lead's *Landings sweep* wake was last said on a product (AFK-10940). */
export const landingsSweepKey = (productId: string) => `landings-sweep.said.${productId}`;

/** A delivery that finished delivered to a target. */
export interface SweepDeliveredRow {
  id: string;
  version: string;
  deliveredAt: string;
}

export function makeSweepReads(db: PgDb) {
  return {
    /** A product's landings that landed after `since`, up to `until`, oldest first. */
    async sweepLandings(productId: string, since: string, until: string): Promise<SweepLandingRow[]> {
      const rows = (await db
        .prepare(
          `SELECT ref, repo_name, landed_sha, ended_at,
                  ((request::jsonb) -> 'confirm' -> 'paths')::text AS paths,
                  (result::jsonb) -> 'checkedOn' ->> 'main' AS base
             FROM landings
            WHERE product_id = ? AND state = 'landed' AND landed_sha IS NOT NULL AND ended_at > ? AND ended_at <= ?
            ORDER BY ended_at, id`,
        )
        .all(productId, since, until)) as { ref: string; repo_name: string; landed_sha: string; ended_at: string; paths: string | null; base: string | null }[];
      return rows.map((r) => {
        // JSON text, as an array crosses the store both ways (1.2.10).
        const paths = r.paths ? (JSON.parse(r.paths) as unknown) : null;
        return {
          ref: r.ref,
          repoName: r.repo_name,
          landedSha: r.landed_sha,
          landedAt: iso(r.ended_at),
          paths: Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string") : [],
          base: r.base ?? null,
        };
      });
    },

    /** A product's todos closed after `since`, up to `until`, oldest first. */
    async sweepClosed(productId: string, since: string, until: string): Promise<SweepClosedRow[]> {
      const rows = (await db
        .prepare(
          `SELECT ref, title, outcome, closed_at FROM todos
            WHERE product_id = ? AND state = 'closed' AND closed_at > ? AND closed_at <= ?
            ORDER BY closed_at, ref`,
        )
        .all(productId, since, until)) as { ref: string; title: string; outcome: string | null; closed_at: string }[];
      return rows.map((r) => ({ ref: r.ref, title: r.title, outcome: r.outcome, closedAt: iso(r.closed_at) }));
    },

    /** Every document the product owns, its tree and its roles' documents alike, oldest first: never an artefact, which says nothing true of the product (AFK-14638). */
    async sweepDocs(productId: string): Promise<SweepDocRow[]> {
      const rows = (await db
        .prepare(`SELECT id, title, version, content FROM documents WHERE product_id = ? AND artefact = 0 ORDER BY created_at, id`)
        .all(productId)) as { id: string; title: string; version: number | string; content: string }[];
      return rows.map((r) => ({ id: r.id, title: r.title, version: Number(r.version), content: r.content }));
    },

    /**
     * The live checks' delivery waits lifted after `since`, up to `until`:
     * a session's parked wait (`wait_on`) and the wait a todo nobody is on
     * holds (`awaits`, AFK-11460) alike, each a wait on a delivery, never a Do's own proving (`own`) nor one met as
     * impossible, cleared by the platform rather than a person or a
     * session, matched to the newest delivered delivery to its target that
     * finished after the wait was written and before it was cleared. The
     * history is read from the last entry at or before `since`, found by
     * walking its key back from the newest, so a recent bound reads only
     * recent entries of a table that grows with every todo's every change.
     */
    async sweepLifts(productId: string, since: string, until: string): Promise<SweepLiftRow[]> {
      const rows = (await db
        .prepare(
          `SELECT t.ref, t.title, h.field, h.at, h.before ->> 'target' AS target, h.before ->> 'commit' AS commit,
                  d.id AS delivery_id, d.version AS delivery_version, d.finished_at AS delivered_at
             FROM todo_history h
             JOIN todos t ON t.id = h.todo_id
             JOIN LATERAL (
               SELECT max(w.at) AS set_at FROM todo_history w
                WHERE w.todo_id = h.todo_id AND w.field = h.field AND w.id < h.id
             ) s ON true
             JOIN LATERAL (
               SELECT d.id, d.version, d.finished_at FROM deliveries d
                WHERE d.product_id = t.product_id AND d.target = h.before ->> 'target' AND d.state = 'delivered'
                  AND d.finished_at <= h.at AND (s.set_at IS NULL OR d.finished_at >= s.set_at)
                ORDER BY d.finished_at DESC LIMIT 1
             ) d ON true
            WHERE h.id > coalesce((SELECT b.id FROM todo_history b WHERE b.at <= ? ORDER BY b.id DESC LIMIT 1), 0)
              AND t.product_id = ? AND h.field IN ('wait_on', 'awaits') AND h.at > ? AND h.at <= ?
              AND h.by_kind = 'platform'
              AND h.before ->> 'kind' = 'delivery'
              AND coalesce(h.before ->> 'own', 'false') <> 'true'
              AND h.before ->> 'impossible' IS NULL
              AND h.after IS NULL
            ORDER BY h.at, h.id`,
        )
        .all(since, productId, since, until)) as { ref: string; title: string; field: string; at: string; target: string; commit: string; delivery_id: string; delivery_version: string; delivered_at: string }[];
      return rows.map((r) => ({
        ref: r.ref,
        title: r.title,
        wait: r.field === "awaits" ? "todo" : "parked",
        at: iso(r.at),
        target: r.target,
        commit: r.commit,
        deliveryId: r.delivery_id,
        deliveryVersion: r.delivery_version,
        deliveredAt: iso(r.delivered_at),
      }));
    },

    /** A product's deliveries to `target` that finished delivered after `since`, up to `until`, oldest first. */
    async sweepDelivered(productId: string, target: string, since: string, until: string): Promise<SweepDeliveredRow[]> {
      const rows = (await db
        .prepare(
          `SELECT id, version, finished_at FROM deliveries
            WHERE product_id = ? AND target = ? AND state = 'delivered' AND finished_at > ? AND finished_at <= ?
            ORDER BY finished_at, id`,
        )
        .all(productId, target, since, until)) as { id: string; version: string; finished_at: string }[];
      return rows.map((r) => ({ id: r.id, version: r.version, deliveredAt: iso(r.finished_at) }));
    },

    /** The body and criteria of each of a product's todos named, by ref, as one text: what the Landings sweep's words read a lifted check by. */
    async sweepTodoTexts(productId: string, refs: string[]): Promise<Map<string, string>> {
      if (refs.length === 0) return new Map();
      const rows = (await db
        .prepare(`SELECT ref, body, acceptance FROM todos WHERE product_id = ? AND ref IN (SELECT json_array_elements_text(?::json))`)
        .all(productId, JSON.stringify(refs))) as { ref: string; body: string | null; acceptance: string | null }[];
      return new Map(rows.map((r) => [r.ref, `${r.body ?? ""}\n${r.acceptance ?? ""}`]));
    },

    /** When the Landings sweep wake was last said on a product, or null before any. Read past the cache, as the clock's own process writes it. */
    async landingsSweepSaidAt(productId: string): Promise<string | null> {
      const v = (await db.prepare("SELECT value FROM settings WHERE key = ?").pluck().get(landingsSweepKey(productId))) as string | undefined;
      return v ?? null;
    },

    /** Stamp the Landings sweep wake as said on a product at `at`. A page shows no stamp, so the write nudges none. */
    async stampLandingsSweep(productId: string, at: string): Promise<void> {
      await prepareQuietly(db, `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, { evicts: false }).run(landingsSweepKey(productId), at);
    },

    /** A role's mark on the product: the time its sweep's last read reached, or null before any. Read past the cache, as another process writes it. */
    async sweepMark(role: RoleJob, productId: string): Promise<string | null> {
      const v = (await db.prepare("SELECT value FROM settings WHERE key = ?").pluck().get(sweepMarkKey(role, productId))) as string | undefined;
      return v ?? null;
    },

    /** Move a role's mark on the product to `at`, only forward, in one statement: whether it moved. A page shows no mark, so the write nudges none. */
    async moveSweepMark(role: RoleJob, productId: string, at: string): Promise<boolean> {
      const r = await prepareQuietly(
        db,
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value
          WHERE settings.value::timestamptz < excluded.value::timestamptz`,
        { evicts: false },
      ).run(sweepMarkKey(role, productId), at);
      return r.changes > 0;
    },
  };
}

export type SweepReads = ReturnType<typeof makeSweepReads>;
