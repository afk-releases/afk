import type { PgDb } from "./connection";

/** A time afk soaked a staging candidate again after its readings crossed the register's targets (AFK-12235), as `resoaks` keeps it. */
export interface Resoak {
  productId: string;
  /** The staging target the candidate soaks on. */
  target: string;
  /** The candidate: the version that target's delivery carried. */
  version: string;
  /** Which re-soak of the candidate it is, from 1. */
  n: number;
  /** When the soak counts again from: the end of the hour of the spell's newest reading past a target. */
  startedAt: string;
  /** The crossing's words when it was recorded. */
  why: string;
  recordedAt: string;
}

interface Row {
  product_id: string;
  target: string;
  version: string;
  n: number;
  started_at: string | Date;
  why: string;
  recorded_at: string | Date;
}

const iso = (v: string | Date) => (v instanceof Date ? v : new Date(v)).toISOString();

const toResoak = (r: Row): Resoak => ({
  productId: r.product_id,
  target: r.target,
  version: r.version,
  n: Number(r.n),
  startedAt: iso(r.started_at),
  why: r.why,
  recordedAt: iso(r.recorded_at),
});

/**
 * A candidate's re-soaks on a staging place (AFK-12235): what the staging
 * tick records once a crossing earns one (`soakTargetsVerdict` in
 * `delivery/soak.ts`), and what the soak's lines and staging's hold read.
 * One row per re-soak, held by the key, so a claim made twice writes once.
 */
export function makeResoaks(db: PgDb) {
  return {
    /** Record the candidate's `n`th re-soak; false where it is already recorded. */
    async recordResoak(input: { productId: string; target: string; version: string; n: number; startedAt: string; why: string }): Promise<boolean> {
      const r = await db
        .prepare(`INSERT INTO resoaks (product_id, target, version, n, started_at, why) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (product_id, target, version, n) DO NOTHING`)
        .run(input.productId, input.target, input.version, input.n, input.startedAt, input.why);
      return r.changes > 0;
    },

    /** A candidate's re-soaks on a staging target, oldest first. */
    async resoaksOf(productId: string, target: string, version: string): Promise<Resoak[]> {
      const rows = (await db.prepare(`SELECT * FROM resoaks WHERE product_id = ? AND target = ? AND version = ? ORDER BY n`).all(productId, target, version)) as Row[];
      return rows.map(toResoak);
    },
  };
}

export type Resoaks = ReturnType<typeof makeResoaks>;
