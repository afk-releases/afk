import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { RecordRelease, RecordReleaseState } from "../domain/delivery-chains";

interface Row {
  id: string;
  product_id: string;
  repo_name: string;
  number: number;
  url: string;
  branch: string;
  sha: string;
  base_sha: string;
  state: RecordReleaseState;
  merged_sha: string | null;
  todo_id: string | null;
  created_at: string;
  closed_at: string | null;
}

const toRelease = (r: Row): RecordRelease => ({
  id: r.id,
  productId: r.product_id,
  repoName: r.repo_name,
  number: Number(r.number),
  url: r.url,
  branch: r.branch,
  sha: r.sha,
  baseSha: r.base_sha,
  state: r.state,
  mergedSha: r.merged_sha,
  todoId: r.todo_id,
  createdAt: r.created_at,
  closedAt: r.closed_at,
});

const now = () => new Date().toISOString();

/**
 * A repo's releases into its git of record's main (AFK-1060, ADR 0093): the
 * pull requests `src/lib/releases.ts` cuts from the line's branch where a
 * repo sets `release_branch`. One open per repo, which the table's index
 * holds too.
 */
export function makeRecordReleases(db: PgDb) {
  async function getRecordRelease(id: string): Promise<RecordRelease | null> {
    const r = (await db.prepare("SELECT * FROM record_releases WHERE id = ?").get(id)) as Row | undefined;
    return r ? toRelease(r) : null;
  }

  return {
    getRecordRelease,

    async openRecordRelease(input: {
      productId: string;
      repoName: string;
      number: number;
      url: string;
      branch: string;
      sha: string;
      baseSha: string;
    }): Promise<RecordRelease> {
      const id = randomUUID();
      await db
        .prepare(
          "INSERT INTO record_releases (id, product_id, repo_name, number, url, branch, sha, base_sha, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)",
        )
        .run(id, input.productId, input.repoName, input.number, input.url, input.branch, input.sha, input.baseSha, now());
      return (await getRecordRelease(id))!;
    },

    /** Close a release: merged (with what main now names), or closed on a change requested (with the todo it filed). */
    async closeRecordRelease(id: string, patch: { state: Exclude<RecordReleaseState, "open">; mergedSha?: string | null; todoId?: string | null }): Promise<void> {
      await db
        .prepare("UPDATE record_releases SET state = ?, merged_sha = ?, todo_id = ?, closed_at = ? WHERE id = ? AND state = 'open'")
        .run(patch.state, patch.mergedSha ?? null, patch.todoId ?? null, now(), id);
    },

    /** The repo's open release, or null. */
    async openReleaseOf(productId: string, repoName: string): Promise<RecordRelease | null> {
      const r = (await db.prepare("SELECT * FROM record_releases WHERE product_id = ? AND repo_name = ? AND state = 'open'").get(productId, repoName)) as Row | undefined;
      return r ? toRelease(r) : null;
    },

    /** The repo's most recent release, open or not, or null. */
    async lastReleaseOf(productId: string, repoName: string): Promise<RecordRelease | null> {
      const r = (await db
        .prepare("SELECT * FROM record_releases WHERE product_id = ? AND repo_name = ? ORDER BY created_at DESC, number DESC LIMIT 1")
        .get(productId, repoName)) as Row | undefined;
      return r ? toRelease(r) : null;
    },

    async listRecordReleases(productId: string, repoName?: string): Promise<RecordRelease[]> {
      const rows = (repoName
        ? await db.prepare("SELECT * FROM record_releases WHERE product_id = ? AND repo_name = ? ORDER BY created_at DESC").all(productId, repoName)
        : await db.prepare("SELECT * FROM record_releases WHERE product_id = ? ORDER BY created_at DESC").all(productId)) as Row[];
      return rows.map(toRelease);
    },
  };
}
