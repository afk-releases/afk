import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { ImageState, ReleaseBuild, ReleaseBuildLine } from "../domain/delivery-chains";

interface Row {
  id: string;
  product_id: string;
  sha: string;
  cell_id: string;
  state: ImageState;
  images: string;
  chart: string | null;
  output: string | null;
  created_at: string;
  ended_at: string | null;
  deploy_commit: string | null;
  delivery_id: string | null;
  dropped_at?: string | null;
}

function parse<T>(json: string | null, fallback: T): T {
  if (!json) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

const toBuild = (r: Row): ReleaseBuild => ({
  id: r.id,
  productId: r.product_id,
  sha: r.sha,
  cellId: r.cell_id,
  state: r.state,
  images: parse(r.images, {}),
  chart: parse(r.chart, null),
  output: r.output,
  createdAt: r.created_at,
  endedAt: r.ended_at,
  deployCommit: r.deploy_commit,
  deliveryId: r.delivery_id,
  droppedAt: r.dropped_at ?? null,
});

const now = () => new Date().toISOString();

/**
 * Releases by version's builds, shared by its read and its stamp: a
 * product's builds since a time, and at least its newest few whatever their
 * age (AFK-8984); parameters the product, `since`, the product again, `limit`.
 */
const buildLines = `SELECT * FROM (
    SELECT id, sha, state, chart, created_at, ended_at, delivery_id FROM release_builds WHERE product_id = ? AND created_at >= ?::timestamptz
    UNION
    (SELECT id, sha, state, chart, created_at, ended_at, delivery_id FROM release_builds WHERE product_id = ? ORDER BY created_at DESC, id LIMIT ?)
  ) b ORDER BY created_at DESC, id`;

/** What a sha that is no commit on afk's main names in the store, and the afk commit it stands for (AFK-11130): `installStandIn`'s answer. */
export type InstallStandIn = { kind: "build" | "delivery" | "deploy" | "landed"; sha: string };

/**
 * What `installStandIn` reads, in one statement, in the order it prefers:
 * a release build's id, a delivery's id (by the build it delivered, or the
 * build whose afk-deploy commit it delivered), a build's afk-deploy commit,
 * and a branch head the lander landed in afk. Parameters, each pair the
 * product and the prefix pattern: four pairs.
 */
const standIns = `SELECT kind, sha FROM (
    SELECT 1 AS rank, 'build' AS kind, sha, created_at FROM release_builds WHERE product_id = ? AND replace(id, '-', '') LIKE ?
    UNION ALL
    SELECT 2, 'delivery', b.sha, d.created_at FROM deliveries d
      JOIN release_builds b ON b.product_id = d.product_id AND (b.delivery_id = d.id OR b.deploy_commit = d.version)
      WHERE d.product_id = ? AND replace(d.id, '-', '') LIKE ?
    UNION ALL
    SELECT 3, 'deploy', sha, created_at FROM release_builds WHERE product_id = ? AND deploy_commit LIKE ?
    UNION ALL
    SELECT 4, 'landed', landed_sha, created_at FROM landings WHERE product_id = ? AND repo_name = 'afk' AND head_sha LIKE ? AND landed_sha IS NOT NULL
  ) found ORDER BY rank, created_at DESC LIMIT 1`;

/**
 * afk's own releases built in a cell (AFK-638): the builds are
 * `src/lib/cells/release.ts`'s; a build the hub restarted under is asked of
 * its cell again at boot (AFK-5290), and one its cell no longer holds is
 * marked `interrupted`, so the next landing or the follow sweep builds it
 * again.
 */
export function makeReleaseBuilds(db: PgDb) {
  return {
    async startReleaseBuild(input: { productId: string; sha: string; cellId: string }): Promise<ReleaseBuild> {
      const id = randomUUID();
      await db
        .prepare(`INSERT INTO release_builds (id, product_id, sha, cell_id, state, created_at) VALUES (?, ?, ?, ?, 'building', ?)`)
        .run(id, input.productId, input.sha, input.cellId, now());
      return toBuild((await db.prepare("SELECT * FROM release_builds WHERE id = ?").get(id)) as Row);
    },

    async finishReleaseBuild(
      id: string,
      patch: { state: Exclude<ImageState, "building">; images?: ReleaseBuild["images"]; chart?: ReleaseBuild["chart"]; output?: string | null },
    ): Promise<void> {
      await db
        .prepare(`UPDATE release_builds SET state = ?, images = ?, chart = ?, output = ?, ended_at = ? WHERE id = ?`)
        .run(patch.state, JSON.stringify(patch.images ?? {}), patch.chart ? JSON.stringify(patch.chart) : null, patch.output ?? null, now(), id);
    },

    /** Install now's preparation: the afk-deploy commit written, and the hub delivery evaluated from it. */
    async prepareReleaseBuild(id: string, patch: { deployCommit: string | null; deliveryId: string | null }): Promise<void> {
      await db.prepare(`UPDATE release_builds SET deploy_commit = ?, delivery_id = ? WHERE id = ?`).run(patch.deployCommit, patch.deliveryId, id);
    },

    /** Mark builds the train took out of their cell's Zot (AFK-7309): they can no longer be prepared. */
    async dropReleaseBuilds(ids: string[]): Promise<void> {
      for (const id of ids) await db.prepare("UPDATE release_builds SET dropped_at = ? WHERE id = ? AND dropped_at IS NULL").run(now(), id);
    },

    async getReleaseBuild(id: string): Promise<ReleaseBuild | null> {
      const r = (await db.prepare("SELECT * FROM release_builds WHERE id = ?").get(id)) as Row | undefined;
      return r ? toBuild(r) : null;
    },

    /** The newest build of a product's release at a commit, whatever became of it. */
    async releaseBuildOf(productId: string, sha: string): Promise<ReleaseBuild | null> {
      const r = (await db
        .prepare("SELECT * FROM release_builds WHERE product_id = ? AND sha = ? ORDER BY created_at DESC LIMIT 1")
        .get(productId, sha)) as Row | undefined;
      return r ? toBuild(r) : null;
    },

    /** The builds of a product's release at a commit, newest first, as far back as the back-off counts (AFK-2140). */
    async releaseAttempts(productId: string, sha: string, limit = 20): Promise<ReleaseBuild[]> {
      const rows = (await db
        .prepare("SELECT * FROM release_builds WHERE product_id = ? AND sha = ? ORDER BY created_at DESC LIMIT ?")
        .all(productId, sha, limit)) as Row[];
      return rows.map(toBuild);
    },

    /**
     * A product's release builds, newest first: only those that built, where
     * `built` is set. `states`, `cellId`, `before` and `since` (created
     * before, or at or after) narrow the read to the builds a reader judges
     * (AFK-8983), so the one it wants is never past `limit` behind builds it
     * doesn't; `limit: null` reads every one the query names.
     */
    async listReleaseBuilds(
      productId: string,
      opts: { built?: boolean; states?: readonly ReleaseBuild["state"][]; cellId?: string | null; before?: string; since?: string; limit?: number | null } = {},
    ): Promise<ReleaseBuild[]> {
      const where = ["product_id = ?"];
      const args: unknown[] = [productId];
      const is = (sql: string, v: unknown) => (where.push(sql), args.push(v));
      if (opts.built) where.push("state = 'built'");
      if (opts.states) is("state = ANY(ARRAY(SELECT json_array_elements_text(?::json)))", JSON.stringify(opts.states));
      if (opts.cellId !== undefined) is("cell_id IS NOT DISTINCT FROM ?", opts.cellId);
      if (opts.before) is("created_at < ?", opts.before);
      if (opts.since) is("created_at >= ?", opts.since);
      const rows = (await db.prepare(`SELECT * FROM release_builds WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ?`).all(...args, opts.limit === undefined ? 20 : opts.limit)) as Row[];
      return rows.map(toBuild);
    },

    /**
     * A product's builds since its newest that built, that one included,
     * newest first (AFK-8983): the failure streak a build alert counts runs
     * back to the newest success, however long, and stops there. Every build
     * where none has built.
     */
    async buildsSinceBuilt(productId: string): Promise<ReleaseBuild[]> {
      const rows = (await db
        .prepare(
          `SELECT * FROM release_builds WHERE product_id = ?
              AND created_at >= coalesce((SELECT max(created_at) FROM release_builds WHERE product_id = ? AND state = 'built'), '-infinity'::timestamptz)
            ORDER BY created_at DESC`,
        )
        .all(productId, productId)) as Row[];
      return rows.map(toBuild);
    },

    /**
     * What the train plans a cell's drops from (AFK-8983): the product's
     * builds made since `since`, those still building, the newest carrying
     * a delivery, and the cell's newest `kept` built, newest first. A build
     * older than `since` is past Zot's own retention unless one of those
     * keeps it by a tag, so the plan reads no more of the history than that.
     */
    async dropPlanRows(productId: string, cellId: string, since: string, kept: number): Promise<ReleaseBuild[]> {
      const rows = (await db
        .prepare(
          `(SELECT * FROM release_builds WHERE product_id = ? AND (created_at >= ? OR state = 'building'))
           UNION (SELECT * FROM release_builds WHERE product_id = ? AND delivery_id IS NOT NULL ORDER BY created_at DESC LIMIT 1)
           UNION (SELECT * FROM release_builds WHERE product_id = ? AND state = 'built' AND cell_id = ? ORDER BY coalesce(ended_at, created_at) DESC LIMIT ?)
           ORDER BY created_at DESC`,
        )
        .all(productId, since, productId, productId, cellId, kept)) as Row[];
      return rows.map(toBuild);
    },

    /**
     * What the release train judges of a product's builds (AFK-8983): the
     * newest build in each state, and the newest carrying a delivery, newest
     * first. Each is the row a read of the train asks for (the newest built,
     * the newest still building, the newest ended, the prepared release), so
     * none is past a count behind builds that came after it.
     */
    async trainBuilds(productId: string): Promise<ReleaseBuild[]> {
      const rows = (await db
        .prepare(
          `(SELECT DISTINCT ON (state) * FROM release_builds WHERE product_id = ? ORDER BY state, created_at DESC)
           UNION (SELECT * FROM release_builds WHERE product_id = ? AND delivery_id IS NOT NULL ORDER BY created_at DESC LIMIT 1)
           ORDER BY created_at DESC`,
        )
        .all(productId, productId)) as Row[];
      return rows.map(toBuild);
    },

    /**
     * A product's newest `limit` builds that built in `cellId`, newest ended
     * first (AFK-8983): the releases that cell's Zot keeps, read for that
     * cell alone, however many other cells built since.
     */
    async builtInCell(productId: string, cellId: string | null, limit: number): Promise<ReleaseBuild[]> {
      const rows = (await db
        .prepare("SELECT * FROM release_builds WHERE product_id = ? AND state = 'built' AND cell_id IS NOT DISTINCT FROM ? ORDER BY coalesce(ended_at, created_at) DESC LIMIT ?")
        .all(productId, cellId, limit)) as Row[];
      return rows.map(toBuild);
    },

    /** Every build of a product's release that carries a delivery, newest first: what a new Prepare supersedes (AFK-4358). */
    async preparedReleaseBuilds(productId: string): Promise<ReleaseBuild[]> {
      const rows = (await db.prepare("SELECT * FROM release_builds WHERE product_id = ? AND delivery_id IS NOT NULL ORDER BY created_at DESC").all(productId)) as Row[];
      return rows.map(toBuild);
    },

    /** A product's builds since `since`, and at least its newest `limit`, as Releases by version reads them (AFK-6186, AFK-8984): no images and no output. */
    async releaseBuildLines(productId: string, since: string, limit: number): Promise<ReleaseBuildLine[]> {
      const rows = (await db.prepare(buildLines).all(productId, since, productId, limit)) as Pick<Row, "id" | "sha" | "state" | "chart" | "created_at" | "ended_at" | "delivery_id">[];
      return rows.map((r) => ({ id: r.id, sha: r.sha, state: r.state, chart: parse(r.chart, null), createdAt: r.created_at, endedAt: r.ended_at, deliveryId: r.delivery_id }));
    },

    /** What `releaseBuildLines` would answer, as one hash: it moves exactly when that answer does. */
    async releaseBuildLinesStamp(productId: string, since: string, limit: number): Promise<string> {
      const r = (await db
        .prepare(`SELECT md5(coalesce(string_agg(row_to_json(b)::text, ',' ORDER BY b.created_at DESC, b.id), '')) AS stamp FROM (${buildLines}) b`)
        .get(productId, since, productId, limit)) as { stamp: string };
      return r.stamp;
    },

    /**
     * What `hex`, a sha no commit on afk's main has, names among afk's
     * releases, deliveries and landings (AFK-11130), with the afk commit it
     * stands for, or null where it names none: read only once git has said
     * no, for the words an install wait's refusal and its why give.
     */
    async installStandIn(productId: string, hex: string): Promise<InstallStandIn | null> {
      if (!/^[0-9a-f]{7,40}$/i.test(hex)) return null;
      const like = `${hex.toLowerCase()}%`;
      const r = (await db.prepare(standIns).get(productId, like, productId, like, productId, like, productId, like)) as InstallStandIn | undefined;
      return r ?? null;
    },

    /** At boot: the builds a previous lifetime left running, which a new leader asks its cell to join (AFK-5290). */
    async releaseBuildsBuilding(): Promise<ReleaseBuild[]> {
      const rows = (await db.prepare("SELECT * FROM release_builds WHERE state = 'building' ORDER BY created_at").all()) as Row[];
      return rows.map(toBuild);
    },
  };
}
