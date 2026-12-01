import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { EnvironmentInstall, EnvironmentState, ProductEnvironment } from "../domain/releases";

interface EnvironmentRow {
  id: string;
  product_id: string;
  name: ProductEnvironment["name"];
  namespace: string | null;
  sha: string | null;
  state: EnvironmentState;
  step: string | null;
  images: string | null;
  output: string | null;
  requested_by: string | null;
  started_at: string | null;
  deployed_at: string | null;
  updated_at: string;
  holder: string | null;
  touched_at: string | null;
  follows?: string | null;
  created_at?: string | null;
  installs?: string | null;
}

function images(json: string | null): Record<string, string> {
  if (!json) return {};
  try {
    return JSON.parse(json) as Record<string, string>;
  } catch {
    return {};
  }
}

function installs(json: string | null | undefined): EnvironmentInstall[] {
  if (!json) return [];
  try {
    const list = JSON.parse(json) as EnvironmentInstall[];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** The installs a re-aim of `prior` keeps (AFK-11168): none where `afresh` says it starts them afresh. */
function keptInstalls(prior: EnvironmentRow, afresh?: (prior: ProductEnvironment) => boolean): string | null {
  if (afresh?.(toEnvironment(prior))) return null;
  return prior.installs ?? null;
}

const toEnvironment = (r: EnvironmentRow): ProductEnvironment => ({
  id: r.id,
  productId: r.product_id,
  name: r.name,
  namespace: r.namespace,
  sha: r.sha,
  state: r.state,
  step: r.step,
  images: images(r.images),
  output: r.output,
  requestedBy: r.requested_by,
  startedAt: r.started_at,
  deployedAt: r.deployed_at,
  updatedAt: r.updated_at,
  holder: r.holder ?? null,
  touchedAt: r.touched_at ?? null,
  follows: r.follows ?? null,
  createdAt: r.created_at ?? null,
  installs: installs(r.installs),
});

const now = () => new Date().toISOString();

/**
 * A product's integration environment, as afk last deployed it
 * (AFK-637, ADR 0063): one row per product and environment, rewritten by
 * each deploy. What runs in one is read live from the cluster.
 */
export function makeEnvironments(db: PgDb) {
  async function row(productId: string, name: string): Promise<EnvironmentRow | undefined> {
    return (await db.prepare("SELECT * FROM environments WHERE product_id = ? AND name = ?").get(productId, name)) as EnvironmentRow | undefined;
  }
  return {
    async getEnvironment(productId: string, name: ProductEnvironment["name"]): Promise<ProductEnvironment | null> {
      const r = await row(productId, name);
      return r ? toEnvironment(r) : null;
    },

    async listEnvironments(productId: string): Promise<ProductEnvironment[]> {
      const rows = (await db.prepare("SELECT * FROM environments WHERE product_id = ? ORDER BY name DESC").all(productId)) as EnvironmentRow[];
      return rows.map(toEnvironment);
    },

    /** A deploy begins: the row is the environment's, for `sha`, deploying. */
    async startEnvironmentDeploy(
      productId: string,
      name: ProductEnvironment["name"],
      input: {
        namespace: string | null;
        sha: string | null;
        requestedBy: string;
        holder?: string | null;
        follows?: string | null;
        /** Whether re-aiming the row as it was starts its installs afresh (AFK-11168): one the stuck environments' clock took down, whose namespace went. */
        afresh?: (prior: ProductEnvironment) => boolean;
      },
    ): Promise<ProductEnvironment> {
      // In a transaction, so a deploy's install record can't be added between the read and a write that starts it afresh.
      return db.transaction(async () => {
        const at = now();
        const prior = await row(productId, name);
        // A pinned copy's holder is written with the row (AFK-1851), so its clock never reads one without a holder.
        const holder = input.holder ?? prior?.holder ?? null;
        const touched = input.holder ? at : (prior?.touched_at ?? null);
        // A following copy's branch (AFK-5508) is written with the row too, and kept by a redeploy that names none.
        const follows = input.follows ?? prior?.follows ?? null;
        if (prior) {
          const kept = keptInstalls(prior, input.afresh);
          await db.prepare(
            `UPDATE environments SET namespace = ?, sha = ?, state = 'deploying', step = NULL, output = NULL,
               requested_by = ?, started_at = ?, updated_at = ?, holder = ?, touched_at = ?, follows = ?, installs = ? WHERE id = ?`,
          ).run(input.namespace, input.sha, input.requestedBy, at, at, holder, touched, follows, kept, prior.id);
        } else {
          await db.prepare(
            `INSERT INTO environments (id, product_id, name, namespace, sha, state, requested_by, started_at, updated_at, holder, touched_at, follows, created_at)
             VALUES (?, ?, ?, ?, ?, 'deploying', ?, ?, ?, ?, ?, ?, ?)`,
          ).run(randomUUID(), productId, name, input.namespace, input.sha, input.requestedBy, at, at, holder, touched, follows, at);
        }
        return toEnvironment((await row(productId, name))!);
      })();
    },

    /**
     * A deploy is about to ask its cell to install `set` (AFK-11168): the set
     * joins the row's installs, last, in place of any the same deploy added,
     * whatever the row names now, since the cell may install it all the same.
     */
    async addEnvironmentInstall(id: string, set: EnvironmentInstall): Promise<void> {
      await db.transaction(async () => {
        const r = (await db.prepare("SELECT installs FROM environments WHERE id = ?").get(id)) as { installs: string | null } | undefined;
        if (!r) return;
        const list = installs(r.installs).filter((s) => s.deploy !== set.deploy);
        await db.prepare("UPDATE environments SET installs = ? WHERE id = ?").run(JSON.stringify([...list, set]), id);
      })();
    },

    /**
     * A deploy's install returned (AFK-11168): its pods run `set`, so the
     * sets added before its own go, and any added after it stay, since a
     * deploy that asked since may have installed over it.
     */
    async settleEnvironmentInstall(id: string, set: EnvironmentInstall): Promise<void> {
      await db.transaction(async () => {
        const r = (await db.prepare("SELECT installs FROM environments WHERE id = ?").get(id)) as { installs: string | null } | undefined;
        if (!r) return;
        const list = installs(r.installs);
        const at = list.findIndex((s) => s.deploy === set.deploy);
        await db.prepare("UPDATE environments SET installs = ? WHERE id = ?").run(JSON.stringify([set, ...(at >= 0 ? list.slice(at + 1) : list)]), id);
      })();
    },

    /**
     * Where a deploy has got to, or how it ended. `deployed` stamps deployed_at.
     * With `onlyAt`, it writes only while the row still names that commit
     * (AFK-7942): a deploy whose row a later request has re-aimed leaves it to
     * the deploy queued behind it. Whether it wrote.
     */
    async updateEnvironment(
      id: string,
      patch: { state?: EnvironmentState; step?: string | null; images?: Record<string, string>; output?: string | null },
      opts: { onlyAt?: string } = {},
    ): Promise<boolean> {
      const r = (await db.prepare("SELECT * FROM environments WHERE id = ?").get(id)) as EnvironmentRow | undefined;
      if (!r) return false;
      const state = patch.state ?? r.state;
      const at = now();
      // The guard is on the row itself, so a re-aim that holds it is rechecked once it commits.
      const res = await db.prepare(
        `UPDATE environments SET state = ?, step = ?, images = ?, output = ?, deployed_at = ?, updated_at = ? WHERE id = ?${opts.onlyAt !== undefined ? " AND sha = ?" : ""}`,
      ).run(
        state,
        patch.step !== undefined ? patch.step : state === "deploying" ? r.step : null,
        patch.images !== undefined ? JSON.stringify(patch.images) : r.images,
        patch.output !== undefined ? patch.output : r.output,
        patch.state === "deployed" ? at : r.deployed_at,
        at,
        id,
        ...(opts.onlyAt !== undefined ? [opts.onlyAt] : []),
      );
      return res.changes > 0;
    },

    /**
     * A deploy that must run again at the commit the deploy ahead of it ended
     * at (AFK-9213): the row reads deploying for it, step and output cleared,
     * only while it still names `sha` and is neither deploying nor stopped.
     * Whether it wrote, so a stop or another commit's request between the
     * caller's read and this write keeps the row.
     */
    async redeployEnvironment(id: string, sha: string): Promise<boolean> {
      const res = await db
        .prepare(
          `UPDATE environments SET state = 'deploying', step = NULL, output = NULL, updated_at = ?
           WHERE id = ? AND sha = ? AND state NOT IN ('deploying', 'stopped')`,
        )
        .run(now(), id, sha);
      return res.changes > 0;
    },

    /** At boot: a deploy afk restarted under never finished, and is interrupted (AFK-2013). How many there were. */
    async interruptEnvironmentDeploys(): Promise<number> {
      const res = await db
        .prepare(
          `UPDATE environments SET state = 'interrupted', step = NULL, output = 'afk restarted during this deploy', updated_at = ?
           WHERE state = 'deploying'`,
        )
        .run(now());
      return res.changes;
    },

    /** A pinned copy was used (AFK-1851): its idle clock starts again. */
    async touchEnvironment(id: string): Promise<void> {
      await db.prepare("UPDATE environments SET touched_at = ? WHERE id = ?").run(now(), id);
    },

    /** A Do's own environment is gone once torn down (AFK-814): its row goes with it. */
    async removeEnvironment(id: string): Promise<boolean> {
      return (await db.prepare("DELETE FROM environments WHERE id = ?").run(id)).changes > 0;
    },
  };
}

export type Environments = ReturnType<typeof makeEnvironments>;
