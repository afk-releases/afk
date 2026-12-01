import { prepareQuietly, type PgDb } from "./connection";
import type { NotLandedCommit, NotLandedCommits } from "../domain/products";

interface ForeignCommitRow {
  sha: string;
  author: string;
  committed_at: string | Date;
  subject: string;
}

const toCommit = (r: ForeignCommitRow): NotLandedCommit => ({
  sha: r.sha,
  author: r.author,
  committedAt: r.committed_at instanceof Date ? r.committed_at.toISOString() : new Date(r.committed_at).toISOString(),
  subject: r.subject,
});

/**
 * The record of commits on main on GitHub that afk didn't land (AFK-10413),
 * for a repo landing through pull requests: written as afk's main follows
 * main there, before it moves, one row a commit, kept for good. A checked
 * landing's own commits are never in it, and leave it where a follow took
 * them before the merge was settled (`forgetForeignCommits`).
 */
export function makeForeignCommits(db: PgDb) {
  const insert = prepareQuietly(
    db,
    `INSERT INTO foreign_commits (product_id, repo_name, sha, author, committed_at, subject)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (product_id, repo_name, sha) DO NOTHING`,
  );
  const forget = db.prepare(
    `DELETE FROM foreign_commits
     WHERE product_id = ? AND repo_name = ? AND sha IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
  );
  const among = db.prepare(
    `SELECT sha FROM foreign_commits
     WHERE product_id = ? AND repo_name = ? AND sha IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
  );
  const count = db.prepare("SELECT count(*)::int AS n FROM foreign_commits WHERE product_id = ? AND repo_name = ? AND committed_at >= ?");
  const newest = db.prepare(
    `SELECT sha, author, committed_at, subject FROM foreign_commits
     WHERE product_id = ? AND repo_name = ? AND committed_at >= ?
     ORDER BY committed_at DESC, seq DESC LIMIT ?`,
  );
  return {
    /** Record commits afk's main is about to take that afk didn't land; one already recorded is left as it is. */
    async recordForeignCommits(productId: string, repoName: string, commits: NotLandedCommit[]): Promise<void> {
      for (const c of commits) await insert.run(productId, repoName, c.sha, c.author, c.committedAt, c.subject);
    },

    /** Take out of the record commits a checked landing has since recorded as its own. */
    async forgetForeignCommits(productId: string, repoName: string, shas: string[]): Promise<void> {
      if (shas.length === 0) return;
      await forget.run(productId, repoName, JSON.stringify(shas));
    },

    /** Which of these commits the record holds. */
    async foreignCommitsAmong(productId: string, repoName: string, shas: string[]): Promise<string[]> {
      if (shas.length === 0) return [];
      return ((await among.all(productId, repoName, JSON.stringify(shas))) as { sha: string }[]).map((r) => r.sha);
    },

    /** How many commits afk didn't land were committed since `sinceIso`, and the newest `limit` of them: a tie at a second goes by insertion, newest first. */
    async foreignCommitsSince(productId: string, repoName: string, sinceIso: string, limit = 5): Promise<NotLandedCommits> {
      const [n, rows] = await Promise.all([count.get(productId, repoName, sinceIso) as Promise<{ n: number } | undefined>, newest.all(productId, repoName, sinceIso, limit) as Promise<ForeignCommitRow[]>]);
      return { count: Number(n?.n ?? 0), newest: rows.map(toCommit) };
    },
  };
}

export type ForeignCommits = ReturnType<typeof makeForeignCommits>;
