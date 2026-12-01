import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { AgentImage, ImageKind, ImageState } from "../domain/delivery-chains";

interface ImageRow {
  id: string;
  kind: ImageKind;
  product_id: string | null;
  repo_name: string | null;
  name: string;
  inputs: string;
  sha: string;
  repository: string;
  digest: string | null;
  state: ImageState;
  detail: string | null;
  output: string | null;
  created_at: string;
  ended_at: string | null;
}

function parse(json: string | null): Record<string, unknown> | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const toImage = (r: ImageRow): AgentImage => ({
  id: r.id,
  kind: r.kind,
  productId: r.product_id,
  repoName: r.repo_name,
  name: r.name,
  inputs: r.inputs,
  sha: r.sha,
  repository: r.repository,
  digest: r.digest,
  state: r.state,
  detail: parse(r.detail),
  output: r.output,
  createdAt: r.created_at,
  endedAt: r.ended_at,
});

const now = () => new Date().toISOString();

/** Which image a lookup means: afk's own by kind, a product's by repo and name too. */
export interface ImageKey {
  kind: ImageKind;
  productId?: string | null;
  repoName?: string | null;
  name?: string;
}

/**
 * Agent images (AFK-641, part P23 of AFK-634's plan): every build of afk's
 * runner, the default toolchain, and each product's toolchain and service
 * images, with the digest each made in Zot. The builds themselves are
 * `src/lib/agent-images/`'s; a build afk restarted under is marked
 * `interrupted` at boot, and the sweep builds those inputs again.
 */
export function makeImages(db: PgDb) {
  const where = "kind = ? AND product_id IS NOT DISTINCT FROM ? AND repo_name IS NOT DISTINCT FROM ? AND name = ?";
  const keyArgs = (k: ImageKey) => [k.kind, k.productId ?? null, k.repoName ?? null, k.name ?? ""];

  return {
    async startImageBuild(input: ImageKey & { inputs: string; sha: string; repository: string }): Promise<AgentImage> {
      const id = randomUUID();
      await db.prepare(
        `INSERT INTO images (id, kind, product_id, repo_name, name, inputs, sha, repository, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'building', ?)`,
      ).run(id, ...keyArgs(input), input.inputs, input.sha, input.repository, now());
      return toImage((await db.prepare("SELECT * FROM images WHERE id = ?").get(id)) as ImageRow);
    },

    /** End a build: built with its digest, or failed with its output. */
    async finishImageBuild(
      id: string,
      patch: { state: Exclude<ImageState, "building">; digest?: string | null; detail?: Record<string, unknown> | null; output?: string | null },
    ): Promise<void> {
      await db.prepare(`UPDATE images SET state = ?, digest = ?, detail = ?, output = ?, ended_at = ? WHERE id = ?`).run(
        patch.state,
        patch.digest ?? null,
        patch.detail ? JSON.stringify(patch.detail) : null,
        patch.output ?? null,
        now(),
        id,
      );
    },

    async getImage(id: string): Promise<AgentImage | null> {
      const r = (await db.prepare("SELECT * FROM images WHERE id = ?").get(id)) as ImageRow | undefined;
      return r ? toImage(r) : null;
    },

    /** The newest build of these inputs, whatever became of it. */
    async imageOfInputs(key: ImageKey, inputs: string): Promise<AgentImage | null> {
      const r = (await db
        .prepare(`SELECT * FROM images WHERE ${where} AND inputs = ? ORDER BY created_at DESC LIMIT 1`)
        .get(...keyArgs(key), inputs)) as ImageRow | undefined;
      return r ? toImage(r) : null;
    },

    /** The newest build of this key, whatever its inputs or what became of it. */
    async newestImage(key: ImageKey): Promise<AgentImage | null> {
      const r = (await db.prepare(`SELECT * FROM images WHERE ${where} ORDER BY created_at DESC LIMIT 1`).get(...keyArgs(key))) as ImageRow | undefined;
      return r ? toImage(r) : null;
    },

    /**
     * The builds of these inputs, newest first, as far back as the back-off
     * counts (AFK-2140); of the key whatever its inputs, where none are given,
     * as its alert group counts them (AFK-6906).
     */
    async imageAttempts(key: ImageKey, inputs?: string, limit = 20): Promise<AgentImage[]> {
      const rows = (await db
        .prepare(`SELECT * FROM images WHERE ${where}${inputs === undefined ? "" : " AND inputs = ?"} ORDER BY created_at DESC LIMIT ?`)
        .all(...keyArgs(key), ...(inputs === undefined ? [] : [inputs]), limit)) as ImageRow[];
      return rows.map(toImage);
    },

    /** The newest image of this key that built: at one commit, where `sha` is given. */
    async latestImage(key: ImageKey, sha?: string): Promise<AgentImage | null> {
      const r = (await db
        .prepare(`SELECT * FROM images WHERE ${where} AND state = 'built'${sha ? " AND sha = ?" : ""} ORDER BY created_at DESC LIMIT 1`)
        .get(...keyArgs(key), ...(sha ? [sha] : []))) as ImageRow | undefined;
      return r ? toImage(r) : null;
    },

    /** Builds, newest first: afk's own, or one product's. */
    async listImages(opts: { productId?: string | null; limit?: number } = {}): Promise<AgentImage[]> {
      const rows = (
        opts.productId === undefined
          ? await db.prepare("SELECT * FROM images ORDER BY created_at DESC LIMIT ?").all(opts.limit ?? 50)
          : await db.prepare("SELECT * FROM images WHERE product_id IS NOT DISTINCT FROM ? ORDER BY created_at DESC LIMIT ?").all(opts.productId, opts.limit ?? 50)
      ) as ImageRow[];
      return rows.map(toImage);
    },

    /** Every build that holds a digest in Zot, newest first: what the prune weighs (AFK-792). */
    async listBuiltImages(): Promise<AgentImage[]> {
      return ((await db.prepare("SELECT * FROM images WHERE state = 'built' AND digest IS NOT NULL ORDER BY created_at DESC").all()) as ImageRow[]).map(toImage);
    },

    /**
     * Forget builds whose digest Zot no longer holds (AFK-792), so no lookup
     * ever names one: the prune deleted it, or it was deleted by hand.
     */
    async deleteImages(ids: string[]): Promise<number> {
      if (ids.length === 0) return 0;
      return (await db.prepare(`DELETE FROM images WHERE id IN (${ids.map(() => "?").join(", ")})`).run(...ids)).changes;
    },

    /** At boot: builds this afk was running when it stopped never finished. */
    async interruptImageBuilds(): Promise<number> {
      return (await db.prepare(`UPDATE images SET state = 'interrupted', ended_at = ? WHERE state = 'building'`).run(now())).changes;
    },
  };
}
