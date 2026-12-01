import { randomUUID } from "node:crypto";
import { prepareQuietly, type PgDb } from "./connection";
import type { VerifyAsk, VerifyAskMark, VerifyAskOutcome, VerifyGate } from "../domain/verify-asks";

interface Row {
  product_id: string;
  todo_id: string;
  repo_name: string;
  head_sha: string;
  outcome: string;
  refused_by: string | unknown[];
  unexplained_functions: number | null;
  unexplained_files: number | null;
  unexplained_blocks: number | null;
  asked_at: string | Date;
}

const iso = (v: string | Date) => (v instanceof Date ? v : new Date(v)).toISOString();

const toAsk = (r: Row): VerifyAsk => ({
  productId: r.product_id,
  todoId: r.todo_id,
  repoName: r.repo_name,
  headSha: r.head_sha,
  outcome: r.outcome as VerifyAskOutcome,
  refusedBy: (typeof r.refused_by === "string" ? JSON.parse(r.refused_by) : r.refused_by) as VerifyGate[],
  unexplained:
    r.unexplained_functions === null ? null : { functions: Number(r.unexplained_functions), files: Number(r.unexplained_files), duplicates: Number(r.unexplained_blocks) },
  askedAt: iso(r.asked_at),
});

/**
 * The record of how each Verify ask ended before its round (AFK-11277): one
 * row an ask that reached the gates, written once and kept for good, as
 * rounds are, going with its todo.
 */
export function makeVerifyAsks(db: PgDb) {
  const insert = prepareQuietly(
    db,
    `INSERT INTO verify_asks (id, product_id, todo_id, repo_name, head_sha, outcome, refused_by, unexplained_functions, unexplained_files, unexplained_blocks)
     VALUES (?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?)`,
  );
  const ofTodo = db.prepare(
    `SELECT product_id, todo_id, repo_name, head_sha, outcome, refused_by, unexplained_functions, unexplained_files, unexplained_blocks, asked_at
     FROM verify_asks WHERE todo_id = ? ORDER BY asked_at`,
  );
  return {
    /** Record one ask's end. */
    async recordVerifyAsk(ask: Omit<VerifyAsk, "askedAt">): Promise<void> {
      const u = ask.unexplained;
      await insert.run(randomUUID(), ask.productId, ask.todoId, ask.repoName, ask.headSha, ask.outcome, JSON.stringify(ask.refusedBy), u?.functions ?? null, u?.files ?? null, u?.duplicates ?? null);
    },

    /**
     * Every product's recorded asks in `[from, to)` (AFK-11279), each with
     * whether code health was among the gates that refused it: Metrics'
     * Code health section counts them by week. Sought a product at a time by
     * its index, so a range reads only its own rows.
     */
    async verifyAsksBetween(from: string, to: string): Promise<VerifyAskMark[]> {
      const rows = (await db
        .prepare(
          `SELECT v.product_id, v.asked_at, v.refused_by @> '["code_health"]'::jsonb AS health
             FROM products p JOIN verify_asks v ON v.product_id = p.id AND v.asked_at >= ?::timestamptz AND v.asked_at < ?::timestamptz
            ORDER BY v.asked_at`,
        )
        .all(from, to)) as { product_id: string; asked_at: string | Date; health: boolean }[];
      return rows.map((r) => ({ productId: r.product_id, askedAt: iso(r.asked_at), refusedForHealth: r.health === true }));
    },

    /** A todo's recorded asks, oldest first; two in one millisecond come in either order. */
    async verifyAsksOf(todoId: string): Promise<VerifyAsk[]> {
      return ((await ofTodo.all(todoId)) as Row[]).map(toAsk);
    },
  };
}

export type VerifyAsks = ReturnType<typeof makeVerifyAsks>;
