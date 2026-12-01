import { createHash } from "node:crypto";
import type { PgDb } from "./connection";
import { prepareQuietly } from "./connection";
import {
  BROWSER_ERROR_GROUPS_PER_BUILD,
  faultKey,
  type BrowserErrorKind,
} from "../browser-errors";

/**
 * Errors thrown in people's browsers, grouped (AFK-2872). A row is a fault
 * seen on one build, route and kind, in a person's browser or an automated
 * one, with how often, when first and last, and the first throw's sample.
 * What a report may say is `browser-errors.ts`'s business; the route has
 * already validated, cut and redacted it by the time it reaches here.
 *
 * **A build holds at most 500 groups.** Past that a throw counts in the
 * build's overflow row, one for people's browsers and one for automated
 * ones, so the table grows with distinct faults and never with traffic. The
 * cap is read and written inside a transaction, so two throws arriving
 * together can't both take the 500th place. A throw of a group that already
 * exists is one quiet UPDATE and takes no transaction at all.
 *
 * Quiet (AFK-503): no page reads this table, and a nudge per throw would
 * have every open page refetch as one breaks.
 */

export interface BrowserErrorEntry {
  kind: BrowserErrorKind;
  name: string;
  /** Redacted, and cut to its cap. */
  message: string;
  /** Redacted, and cut to its cap. */
  stack: string;
  digest: string | null;
  route: string;
  build: string;
  serverBuild: string | null;
  viewport: "phone" | "desktop";
  hidden: boolean;
  automated: boolean;
  /** When. Defaults to now. */
  at?: string;
}

export interface BrowserErrorGroup {
  build: string;
  route: string;
  kind: BrowserErrorKind | "overflow";
  fingerprint: string;
  automated: boolean;
  count: number;
  hiddenCount: number;
  behindCount: number;
  firstSeen: string;
  lastSeen: string;
  name: string | null;
  sampleMessage: string | null;
  sampleStack: string | null;
  sampleDigest: string | null;
  sampleServerBuild: string | null;
  sampleViewport: "phone" | "desktop" | null;
}

/** The overflow row's route, kind and fingerprint. */
export const BROWSER_ERROR_OVERFLOW = "overflow";

/** A fault's fingerprint: its key, hashed to a fixed length. */
export function browserErrorFingerprint(e: { name: string; message: string; stack: string }): string {
  return createHash("sha256").update(faultKey(e)).digest("hex").slice(0, 32);
}

export function makeBrowserErrors(db: PgDb) {
  const stmts = {
    bump: prepareQuietly(
      db,
      `UPDATE browser_errors
          SET count = count + 1,
              hidden_count = hidden_count + @hidden,
              behind_count = behind_count + @behind,
              last_seen = GREATEST(last_seen, @at::timestamptz)
        WHERE build = @build AND route = @route AND kind = @kind
          AND fingerprint = @fingerprint AND automated = @automated`,
    ),
    groupsOfBuild: db.prepare(
      `SELECT COUNT(*)::int AS n FROM browser_errors WHERE build = @build AND kind <> 'overflow'`,
    ),
    insert: prepareQuietly(
      db,
      `INSERT INTO browser_errors
         (build, route, kind, fingerprint, automated, count, hidden_count, behind_count,
          first_seen, last_seen, name, sample_message, sample_stack, sample_digest,
          sample_server_build, sample_viewport)
       VALUES (@build, @route, @kind, @fingerprint, @automated, 1, @hidden, @behind,
               @at, @at, @name, @message, @stack, @digest, @serverBuild, @viewport)
       ON CONFLICT (build, route, kind, fingerprint, automated) DO UPDATE
         SET count = browser_errors.count + 1,
             hidden_count = browser_errors.hidden_count + EXCLUDED.hidden_count,
             behind_count = browser_errors.behind_count + EXCLUDED.behind_count,
             last_seen = GREATEST(browser_errors.last_seen, EXCLUDED.last_seen)`,
    ),
    groups: db.prepare(
      `SELECT build, route, kind, fingerprint, automated, count,
              hidden_count AS "hiddenCount", behind_count AS "behindCount",
              first_seen AS "firstSeen", last_seen AS "lastSeen", name,
              sample_message AS "sampleMessage", sample_stack AS "sampleStack",
              sample_digest AS "sampleDigest", sample_server_build AS "sampleServerBuild",
              sample_viewport AS "sampleViewport"
         FROM browser_errors
        WHERE (@build::text IS NULL OR build = @build::text)
        ORDER BY count DESC, last_seen DESC, id`,
    ),
    deleteBefore: prepareQuietly(db, `DELETE FROM browser_errors WHERE last_seen < @before`),
    breaks: db.prepare(
      `SELECT COALESCE(SUM(count), 0)::int AS n FROM browser_errors
        WHERE build = @build AND automated = 0 AND kind IN ('page', 'app')`,
    ),
    counts: db.prepare(
      `SELECT kind, route, automated, SUM(count)::int AS count, COUNT(*)::int AS groups
         FROM browser_errors WHERE build = @build
        GROUP BY kind, route, automated
        ORDER BY count DESC, kind, route, automated`,
    ),
  };

  const recordInTransaction = db.transaction(async (row: Record<string, unknown>) => {
    // Another throw of the same fault may have made the group since the
    // first UPDATE missed it.
    if ((await stmts.bump.run(row)).changes > 0) return;
    const { n } = (await stmts.groupsOfBuild.get({ build: row.build })) as { n: number };
    if (n < BROWSER_ERROR_GROUPS_PER_BUILD) {
      await stmts.insert.run(row);
      return;
    }
    await stmts.insert.run({
      ...row,
      route: BROWSER_ERROR_OVERFLOW,
      kind: BROWSER_ERROR_OVERFLOW,
      fingerprint: BROWSER_ERROR_OVERFLOW,
      name: null,
      message: null,
      stack: null,
      digest: null,
      serverBuild: null,
      viewport: null,
    });
  });

  /** Count one throw: in its group, a new group, or the build's overflow row. */
  async function recordBrowserError(entry: BrowserErrorEntry): Promise<void> {
    const row = {
      build: entry.build,
      route: entry.route,
      kind: entry.kind,
      fingerprint: browserErrorFingerprint(entry),
      automated: entry.automated ? 1 : 0,
      hidden: entry.hidden ? 1 : 0,
      behind: entry.serverBuild != null && entry.serverBuild !== entry.build ? 1 : 0,
      at: entry.at ?? new Date().toISOString(),
      name: entry.name,
      message: entry.message,
      stack: entry.stack,
      digest: entry.digest,
      serverBuild: entry.serverBuild,
      viewport: entry.viewport,
    };
    if ((await stmts.bump.run(row)).changes > 0) return;
    await recordInTransaction(row);
  }

  /** The groups, most thrown first: one build's, or every build's. */
  async function browserErrorGroups(query: { build?: string } = {}): Promise<BrowserErrorGroup[]> {
    const rows = (await stmts.groups.all({ build: query.build ?? null })) as (Omit<BrowserErrorGroup, "automated"> & {
      automated: number;
    })[];
    return rows.map((r) => ({ ...r, automated: r.automated === 1 }));
  }

  /** Delete every group last seen before `before`; returns how many. */
  async function deleteBrowserErrorsBefore(before: string): Promise<number> {
    return (await stmts.deleteBefore.run({ before })).changes;
  }

  /**
   * People's page breaks on a build (AFK-2873): the throws afk's error pages
   * caught, `page` and `app`, in people's browsers. An overflow row is left
   * out, since it can't say which kind each of its throws was.
   */
  async function peoplePageBreaks(build: string): Promise<number> {
    return ((await stmts.breaks.get({ build })) as { n: number }).n;
  }

  /** A build's throws by kind, route and kind of browser, most first. */
  async function browserErrorCounts(build: string): Promise<{ kind: BrowserErrorKind | "overflow"; route: string; automated: boolean; count: number; groups: number }[]> {
    const rows = (await stmts.counts.all({ build })) as { kind: BrowserErrorKind | "overflow"; route: string; automated: number; count: number; groups: number }[];
    return rows.map((r) => ({ ...r, automated: r.automated === 1 }));
  }

  return { recordBrowserError, browserErrorGroups, deleteBrowserErrorsBefore, peoplePageBreaks, browserErrorCounts };
}
