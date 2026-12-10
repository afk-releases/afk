import type { PgDb } from "./connection";

/**
 * The ops manager's alert poll (AFK-350, part 15 of AFK-335's plan): what to
 * poll (`alert_sources`) and what the last poll of it found
 * (`alert_group_states`). See migration 40 for the shape and why sources are
 * structured config rather than the Ops policy's prose.
 *
 * This module is dumb CRUD, same as `limits.ts`: the persistence rule ("two
 * consecutive polls, or longer than a restart takes") and the wake decision
 * ("a group already woken and unchanged does not wake again; a change of
 * state does") are read off what this module stores, but computed in
 * `alert-poll-logic.ts` — a pure function over a row, not a stored verdict,
 * so changing the threshold never needs a migration. Only the streak is
 * counted here, and a poll that reads the same sample as the last, by its
 * details' `readAt`, does not add to it (AFK-10153).
 */

/**
 * `vm_disk` is Colima's VM disk, read by afk's own sweep rather than an API
 * (AFK-900); `cell_disk` is each cell's Zot disk, as its agent last said it
 * (AFK-1813); `build_failures` is a hub's toolchain and release builds that
 * keep failing, read from their own records (AFK-2140); `gateway_behind` is
 * each cell's gateway against the orders its hub sent it (AFK-2259);
 * `docs_export` is a product's docs/store export the lander refused
 * (AFK-1728); `hub_pg_disk` is the hub's afk-pg data and WAL volumes, as
 * the kubelet counts them (AFK-2740); `hub_server` is the hub's own server
 * processes, their memory and lease reads (AFK-3957); `place_down` is each
 * serving place afk's own probe reads failing (AFK-2877); `throwaway_sweep`
 * is terraform-throwaway's sandbox sweep failing or not ending (AFK-4830);
 * `hub_backups` is afk-pg's nightly base backup and OpenBao's nightly
 * snapshot on the hub, failed or too old (AFK-5072); `gateway_memory` is each
 * cell's gateway replicas near their memory limit or OOM killed (AFK-6687);
 * `agent_restarts` is each cell's agent restarting in a loop, as its own pod
 * reads (AFK-5351); `webhook_path` is each cell's webhooks unreached by the
 * API server, as its agent's dry run reads them (AFK-10973).
 */
// Held equal to the store's `alert_sources_kind_check` by contractions.test.ts (AFK-2024).
export const ALERT_SOURCE_KINDS = ["grafana", "healthchecks", "uptimerobot", "vm_disk", "cell_disk", "build_failures", "gateway_behind", "docs_export", "hub_pg_disk", "hub_server", "place_down", "throwaway_sweep", "hub_backups", "gateway_memory", "agent_restarts", "webhook_path"] as const;
export type AlertSourceKind = (typeof ALERT_SOURCE_KINDS)[number];
export type AlertGroupState = "ok" | "bad";

export interface AlertSourceRow {
  id: number;
  productId: string;
  kind: AlertSourceKind;
  label: string;
  baseUrl: string | null;
  filter: string | null;
  enabled: boolean;
  /** The place the source watches, one the accepted Ops policy names with `serves:`, or null (AFK-2877). */
  place: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What `upsertAlertSource` writes, keyed by (productId, kind, label). Omitted fields keep their stored value. */
export interface AlertSourceEntry {
  productId: string;
  kind: AlertSourceKind;
  label: string;
  baseUrl?: string | null;
  filter?: string | null;
  enabled?: boolean;
  place?: string | null;
}

export interface AlertGroupStateRow {
  id: number;
  sourceId: number;
  groupKey: string;
  label: string | null;
  state: AlertGroupState;
  consecutiveBadReads: number;
  firstBadAt: string | null;
  lastReadAt: string;
  /** The last reading's own context — a Grafana rule's summary and runbook annotation, a check's name. Opaque to this module. */
  details: Record<string, unknown> | null;
  lastWokenState: AlertGroupState | null;
  lastWokenAt: string | null;
  /**
   * The ops manager session the last wake started, until it calls
   * `read_alerts` (AFK-4468). Once that session has ended with this still
   * set, the wake was lost, and the poll sends it again.
   */
  wokenSessionId: string | null;
  /**
   * The session the last word went to, kept after it reads the alerts
   * (AFK-8902): where that word was the bad and the session is still live,
   * the recovery is told to it however full it is.
   */
  toldSessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One collector reading, before it becomes a stored row. */
export interface AlertReading {
  groupKey: string;
  label: string;
  bad: boolean;
  details?: Record<string, unknown> | null;
}

function toSourceRow(r: {
  id: number;
  product_id: string;
  kind: AlertSourceKind;
  label: string;
  base_url: string | null;
  filter: string | null;
  enabled: number;
  place?: string | null;
  created_at: string;
  updated_at: string;
}): AlertSourceRow {
  return {
    id: r.id,
    productId: r.product_id,
    kind: r.kind,
    label: r.label,
    baseUrl: r.base_url,
    filter: r.filter,
    enabled: r.enabled === 1,
    place: r.place ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toGroupStateRow(r: {
  id: number;
  source_id: number;
  group_key: string;
  label: string | null;
  state: AlertGroupState;
  consecutive_bad_reads: number;
  first_bad_at: string | null;
  last_read_at: string;
  details: string | null;
  last_woken_state: AlertGroupState | null;
  last_woken_at: string | null;
  woken_session_id?: string | null;
  told_session_id?: string | null;
  created_at: string;
  updated_at: string;
}): AlertGroupStateRow {
  return {
    id: r.id,
    sourceId: r.source_id,
    groupKey: r.group_key,
    label: r.label,
    state: r.state,
    consecutiveBadReads: r.consecutive_bad_reads,
    firstBadAt: r.first_bad_at,
    lastReadAt: r.last_read_at,
    details: r.details ? (JSON.parse(r.details) as Record<string, unknown>) : null,
    lastWokenState: r.last_woken_state,
    lastWokenAt: r.last_woken_at,
    wokenSessionId: r.woken_session_id ?? null,
    toldSessionId: r.told_session_id ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * Whether a reading is a sample the last poll had not read: false only
 * where both details carry a `readAt` that parses and the new one is no
 * later, as when a sweep's sample outlives two polls (AFK-10153). A group
 * read with no sample time of its own counts every poll, as before.
 */
function newerReading(stored: string | null, details: Record<string, unknown> | null | undefined): boolean {
  const was = readAtOf(stored ? (JSON.parse(stored) as Record<string, unknown>) : null);
  const is = readAtOf(details);
  return was === null || is === null || is > was;
}

function readAtOf(details: Record<string, unknown> | null | undefined): number | null {
  const at = details?.readAt;
  if (typeof at !== "string") return null;
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? null : ms;
}

/** The consecutive-reads streak once this reading is recorded over `existing`. */
function nextStreak(existing: { state: AlertGroupState; consecutive_bad_reads: number; details: string | null }, reading: AlertReading): number {
  if (!reading.bad) return 0;
  if (existing.state === "bad" && !newerReading(existing.details, reading.details)) return existing.consecutive_bad_reads;
  return existing.consecutive_bad_reads + 1;
}

export function makeAlertPoll(db: PgDb) {
  const findSourceByKey = db.prepare(
    `SELECT * FROM alert_sources WHERE product_id = @productId AND kind = @kind AND label = @label`,
  );

  /** Every source, or one product's. Enabled and disabled alike — a caller filters if it only wants live ones. */
  async function listAlertSources(productId?: string): Promise<AlertSourceRow[]> {
    const rows = productId
      ? await db.prepare(`SELECT * FROM alert_sources WHERE product_id = ? ORDER BY kind, label`).all(productId)
      : await db.prepare(`SELECT * FROM alert_sources ORDER BY product_id, kind, label`).all();
    return (rows as Parameters<typeof toSourceRow>[0][]).map(toSourceRow);
  }

  async function getAlertSource(id: number): Promise<AlertSourceRow | null> {
    const row = (await db.prepare(`SELECT * FROM alert_sources WHERE id = ?`).get(id)) as
      | Parameters<typeof toSourceRow>[0]
      | undefined;
    return row ? toSourceRow(row) : null;
  }

  /** Create or update a source by its natural key. A field left out of `entry` keeps whatever the row already held. */
  async function upsertAlertSource(entry: AlertSourceEntry): Promise<AlertSourceRow> {
    // One transaction: the read decides insert-or-update.
    return db.transaction(async () => {
      const existing = (await findSourceByKey.get({
        productId: entry.productId,
        kind: entry.kind,
        label: entry.label,
      })) as Parameters<typeof toSourceRow>[0] | undefined;

      if (!existing) {
        const row = (await db
          .prepare(
            `INSERT INTO alert_sources (product_id, kind, label, base_url, filter, enabled, place)
             VALUES (@productId, @kind, @label, @baseUrl, @filter, @enabled, @place)
             RETURNING *`,
          )
          .get({
            productId: entry.productId,
            kind: entry.kind,
            label: entry.label,
            baseUrl: entry.baseUrl ?? null,
            filter: entry.filter ?? null,
            enabled: entry.enabled === false ? 0 : 1,
            place: entry.place ?? null,
          })) as Parameters<typeof toSourceRow>[0];
        return toSourceRow(row);
      }

      const row = (await db
        .prepare(
          `UPDATE alert_sources SET
             base_url = @baseUrl, filter = @filter, enabled = @enabled, place = @place,
             updated_at = statement_timestamp()
           WHERE id = @id
           RETURNING *`,
        )
        .get({
          id: existing.id,
          baseUrl: entry.baseUrl !== undefined ? entry.baseUrl : existing.base_url,
          filter: entry.filter !== undefined ? entry.filter : existing.filter,
          enabled: entry.enabled !== undefined ? (entry.enabled ? 1 : 0) : existing.enabled,
          place: entry.place !== undefined ? entry.place : (existing.place ?? null),
        })) as Parameters<typeof toSourceRow>[0];
      return toSourceRow(row);
    })();
  }

  /**
   * Rename one source in place, keeping its id, its settings and every group state it read (AFK-9854): for a
   * source whose label, the key it is stored by, comes to name more than it did. Nothing where there is no source
   * by `from`, or one by `to` already. True where it renamed.
   */
  async function renameAlertSource(productId: string, kind: AlertSourceKind, from: string, to: string): Promise<boolean> {
    const row = await db
      .prepare(
        `UPDATE alert_sources SET label = @to, updated_at = statement_timestamp()
          WHERE product_id = @productId AND kind = @kind AND label = @from
            AND NOT EXISTS (SELECT 1 FROM alert_sources WHERE product_id = @productId AND kind = @kind AND label = @to)
          RETURNING id`,
      )
      .get({ productId, kind, from, to });
    return !!row;
  }

  /** Delete one source by its natural key, and with it every group state it read. False where there was none. */
  async function deleteAlertSource(productId: string, kind: AlertSourceKind, label: string): Promise<boolean> {
    const row = await db
      .prepare(`DELETE FROM alert_sources WHERE product_id = ? AND kind = ? AND label = ? RETURNING id`)
      .get(productId, kind, label);
    return !!row;
  }

  /** Every group state on one product's sources — the sweep's per-product read, and `read_alerts`' whole answer. */
  async function listAlertGroupStates(productId: string): Promise<AlertGroupStateRow[]> {
    const rows = await db
      .prepare(
        `SELECT gs.* FROM alert_group_states gs
           JOIN alert_sources s ON s.id = gs.source_id
          WHERE s.product_id = ?
          ORDER BY gs.state DESC, gs.updated_at DESC`,
      )
      .all(productId);
    return (rows as Parameters<typeof toGroupStateRow>[0][]).map(toGroupStateRow);
  }

  /**
   * Record one poll's reading of one group — the whole of the persistence
   * bookkeeping. A bad reading only resets `first_bad_at` when the group was
   * not already bad, and advances the consecutive-reads streak unless it is
   * the same sample the last poll read, or an older one (AFK-10153); an ok
   * reading clears both. Neither branch touches `last_woken_state` — that is
   * `markAlertGroupWoken`'s alone, so a reading can never silently count as
   * having told anyone.
   */
  async function recordAlertReading(sourceId: number, reading: AlertReading): Promise<AlertGroupStateRow> {
    // One transaction: the streak is read, advanced and written back.
    return db.transaction(async () => {
      const existing = (await db
        .prepare(`SELECT * FROM alert_group_states WHERE source_id = ? AND group_key = ?`)
        .get(sourceId, reading.groupKey)) as Parameters<typeof toGroupStateRow>[0] | undefined;

      const state: AlertGroupState = reading.bad ? "bad" : "ok";
      const details = reading.details ? JSON.stringify(reading.details) : null;
      const now = new Date().toISOString();

      if (!existing) {
        const row = (await db
          .prepare(
            `INSERT INTO alert_group_states
               (source_id, group_key, label, state, consecutive_bad_reads, first_bad_at, last_read_at, details)
             VALUES
               (@sourceId, @groupKey, @label, @state, @consecutiveBadReads, @firstBadAt, @lastReadAt, @details)
             RETURNING *`,
          )
          .get({
            sourceId,
            groupKey: reading.groupKey,
            label: reading.label,
            state,
            consecutiveBadReads: reading.bad ? 1 : 0,
            firstBadAt: reading.bad ? now : null,
            lastReadAt: now,
            details,
          })) as Parameters<typeof toGroupStateRow>[0];
        return toGroupStateRow(row);
      }

      const wasBad = existing.state === "bad";
      const consecutiveBadReads = nextStreak(existing, reading);
      const firstBadAt = reading.bad ? (wasBad ? existing.first_bad_at : now) : null;

      const row = (await db
        .prepare(
          `UPDATE alert_group_states SET
             label = @label, state = @state, consecutive_bad_reads = @consecutiveBadReads,
             first_bad_at = @firstBadAt, last_read_at = @lastReadAt, details = @details,
             updated_at = statement_timestamp()
           WHERE id = @id
           RETURNING *`,
        )
        .get({
          id: existing.id,
          label: reading.label,
          state,
          consecutiveBadReads,
          firstBadAt,
          lastReadAt: now,
          details,
        })) as Parameters<typeof toGroupStateRow>[0];
      return toGroupStateRow(row);
    })();
  }

  /**
   * What the ops manager was sent, when, and the session the wake started —
   * separate from what the last poll read. The session stays beside the mark
   * until it reads the alerts (`markAlertsRead`); null where the wake started
   * none, which counts as delivered. `told_session_id` keeps it past that
   * read (AFK-8902).
   */
  async function markAlertGroupWoken(
    id: number,
    state: AlertGroupState,
    at: string = new Date().toISOString(),
    sessionId: string | null = null,
  ): Promise<void> {
    await db.prepare(
      `UPDATE alert_group_states SET last_woken_state = @state, last_woken_at = @at,
         woken_session_id = @sessionId, told_session_id = @sessionId, updated_at = statement_timestamp()
       WHERE id = @id`,
    ).run({ id, state, at, sessionId });
  }

  /**
   * The wake `sessionId` was started for has reached it (AFK-4468):
   * `read_alerts` clears the session from the product's groups that name it,
   * and leaves `last_woken_state` and `last_woken_at` as the wake set them,
   * so the latest `lastWokenAt` still names the wake (AFK-633).
   */
  async function markAlertsRead(productId: string, sessionId: string): Promise<void> {
    await db.prepare(
      `UPDATE alert_group_states SET woken_session_id = NULL, updated_at = statement_timestamp()
        WHERE woken_session_id = @sessionId
          AND source_id IN (SELECT id FROM alert_sources WHERE product_id = @productId)`,
    ).run({ productId, sessionId });
  }

  return {
    listAlertSources,
    getAlertSource,
    upsertAlertSource,
    renameAlertSource,
    deleteAlertSource,
    listAlertGroupStates,
    recordAlertReading,
    markAlertGroupWoken,
    markAlertsRead,
  };
}
