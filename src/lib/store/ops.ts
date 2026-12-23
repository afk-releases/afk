import type { PgDb } from "./connection";

/**
 * The ops manager's scheduled wakes' own state (AFK-440): what a fresh read
 * of the Ops policy, the decks and the expiry register cannot answer —
 * whether a wake already went out for this subject, when stg was first seen
 * carrying a commit, and what the last restore rehearsal came to. The facts
 * themselves live where they always did; this is only memory of the wakes.
 */

/** `review` is the expiry register's one tidy-up after AFK-1139 reshaped it; `serves` the one ask for the policy's serving places (AFK-2876); `promote` a step after staging whose gates are met, and `stalled` a candidate held a day, each once per `<target>@<version>` (AFK-5516); `install` an Install now that failed on a hub's prepared release, once per `<delivery>:<failed line>` (AFK-5422). */
// Held equal to the store's `ops_wakes_kind_check` by contractions.test.ts (AFK-2024).
export const OPS_WAKE_KINDS = ["train", "expiry", "rehearsal", "review", "targets", "propose", "confirm", "prepare", "serves", "promote", "stalled", "install"] as const;
export type OpsWakeKind = (typeof OPS_WAKE_KINDS)[number];

/**
 * A delivery proposed by a landing (AFK-1925): the target's files changed
 * at `commit`, the newest such landing, and the ops manager is to evaluate
 * it. `wokenAt` is null until the wake carrying it has gone out.
 */
export interface DeliveryProposal {
  productId: string;
  target: string;
  commit: string;
  landedAt: string;
  wokenAt: string | null;
}

export interface OpsWake {
  id: number;
  productId: string;
  kind: OpsWakeKind;
  /** The candidate build, `<expiry id>@<expires_at>`, or null for a rehearsal or a review. */
  subject: string | null;
  wokenAt: string;
}

export type RehearsalOutcome = "passed" | "failed";

export interface Rehearsal {
  id: number;
  productId: string;
  outcome: RehearsalOutcome;
  note: string;
  sessionId: string | null;
  recordedAt: string;
}

/**
 * One start of a production action (AFK-498, adr/0049): who started it, why,
 * and what came of it. Written when it starts and finished when it exits, so
 * a row with no `endedAt` is one still running — or one the platform died
 * under, which is worth seeing as exactly that.
 */
export interface ProductionActionRun {
  id: number;
  productId: string;
  runName: string;
  /** The command as it ran, copied so the record outlives a redeclaration. */
  command: string;
  sessionId: string | null;
  /** The starting session's job — `ops_manager`, by construction of the gate. */
  job: string | null;
  reason: string;
  startedAt: string;
  endedAt: string | null;
  /** Null while running, and for an exit by signal. */
  exitCode: number | null;
  /** The output's tail at exit, newest last. */
  output: string | null;
}

/** One write to the Ops policy that the user's card let through (adr/0046). */
export interface PolicyAcceptance {
  at: string;
  /** The session whose write it was. */
  sessionId: string;
  kind: "create" | "edit" | "move";
}

/** One rest of an ops manager session that stopped on the user (AFK-441). */
export interface OpsNeedsYou {
  sessionId: string;
  title: string;
  /** The rest classifier's line: what it stopped to ask. */
  line: string;
  at: string;
}

/**
 * How long an ops manager session can go on resting after it was made, in
 * days. The longest on afk's board reached 10.3 by 18 Nov 2026 (AFK-5363);
 * a session older than this at the window's start is not read for its rests.
 */
export const SESSION_LIFE_DAYS = 14;

type ActionRunRow = {
  id: number;
  product_id: string;
  run_name: string;
  command: string;
  session_id: string | null;
  job: string | null;
  reason: string;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  output: string | null;
};

const toActionRun = (r: ActionRunRow): ProductionActionRun => ({
  id: r.id,
  productId: r.product_id,
  runName: r.run_name,
  command: r.command,
  sessionId: r.session_id,
  job: r.job,
  reason: r.reason,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  exitCode: r.exit_code,
  output: r.output,
});

type WakeRow = { id: number; product_id: string; kind: OpsWakeKind; subject: string | null; woken_at: string };
type ProposalRow = { product_id: string; target: string; commit_sha: string; landed_at: string; woken_at: string | null };
const toProposal = (r: ProposalRow): DeliveryProposal => ({ productId: r.product_id, target: r.target, commit: r.commit_sha, landedAt: r.landed_at, wokenAt: r.woken_at });

type RehearsalRow = {
  id: number;
  product_id: string;
  outcome: RehearsalOutcome;
  note: string;
  session_id: string | null;
  recorded_at: string;
};

const toWake = (r: WakeRow): OpsWake => ({
  id: r.id,
  productId: r.product_id,
  kind: r.kind,
  subject: r.subject,
  wokenAt: r.woken_at,
});

const toRehearsal = (r: RehearsalRow): Rehearsal => ({
  id: r.id,
  productId: r.product_id,
  outcome: r.outcome,
  note: r.note,
  sessionId: r.session_id,
  recordedAt: r.recorded_at,
});

export function makeOps(db: PgDb) {
  const insertWake = db.prepare(
    `INSERT INTO ops_wakes (product_id, kind, subject, woken_at) VALUES (?, ?, ?, ?) RETURNING *`,
  );
  const lastWakeStmt = db.prepare(
    `SELECT * FROM ops_wakes WHERE product_id = ? AND kind = ? ORDER BY woken_at DESC, id DESC LIMIT 1`,
  );
  const wokenForStmt = db.prepare(
    `SELECT 1 FROM ops_wakes WHERE product_id = ? AND kind = ? AND subject = ? AND (?::timestamptz IS NULL OR woken_at >= ?::timestamptz) LIMIT 1`,
  );
  const firstWokenStmt = db.prepare(
    `SELECT subject, min(woken_at) AS woken_at FROM ops_wakes
      WHERE product_id = ? AND kind = ? AND subject IN (SELECT value FROM json_array_elements_text(?::json) AS value)
      GROUP BY subject`,
  );
  const wokenAmongStmt = db.prepare(
    `SELECT DISTINCT subject FROM ops_wakes
      WHERE product_id = ? AND kind = ? AND subject IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
  );
  const recentWakesStmt = db.prepare(
    `SELECT * FROM ops_wakes WHERE product_id = ? ORDER BY woken_at DESC, id DESC LIMIT ?`,
  );
  // Only while the target stands (AFK-6683): its row is read, and kept from a removal, in the same statement, so a
  // target removed after the landing read the list gets no proposal back, and a removal waits for the write and then takes it.
  const proposeStmt = db.prepare(
    `INSERT INTO delivery_proposals (product_id, target, commit_sha, landed_at)
     SELECT product_id, name, ?::text, ?::timestamptz FROM delivery_targets WHERE product_id = ? AND name = ? FOR KEY SHARE
     ON CONFLICT (product_id, target) DO UPDATE SET commit_sha = EXCLUDED.commit_sha, landed_at = EXCLUDED.landed_at, woken_at = NULL`,
  );
  const proposalsStmt = db.prepare(`SELECT * FROM delivery_proposals WHERE product_id = ? ORDER BY landed_at, target`);
  const proposalWokenStmt = db.prepare(`UPDATE delivery_proposals SET woken_at = ? WHERE product_id = ? AND target = ? AND commit_sha = ?`);
  const forgetWakeStmt = db.prepare(`DELETE FROM ops_wakes WHERE id = ?`);
  const forgetWakeAtStmt = db.prepare(
    `DELETE FROM ops_wakes WHERE product_id = ? AND kind = ? AND subject IS NOT DISTINCT FROM ? AND woken_at = ?::timestamptz`,
  );
  const proposalUnwokenStmt = db.prepare(
    `UPDATE delivery_proposals SET woken_at = NULL WHERE product_id = ? AND target = ? AND commit_sha = ? AND woken_at = ?`,
  );
  const seeStmt = db.prepare(
    `INSERT INTO ops_stg_seen (product_id, commit_sha, first_seen_at) VALUES (?, ?, ?)
     ON CONFLICT (product_id, commit_sha) DO NOTHING`,
  );
  const seenStmt = db.prepare(`SELECT first_seen_at FROM ops_stg_seen WHERE product_id = ? AND commit_sha = ?`);
  const insertRehearsal = db.prepare(
    `INSERT INTO rehearsals (product_id, outcome, note, session_id, recorded_at) VALUES (?, ?, ?, ?, ?) RETURNING *`,
  );
  const lastRehearsalStmt = db.prepare(
    `SELECT * FROM rehearsals WHERE product_id = ? ORDER BY recorded_at DESC, id DESC LIMIT 1`,
  );
  const lastPassedStmt = db.prepare(
    `SELECT * FROM rehearsals WHERE product_id = ? AND outcome = 'passed' ORDER BY recorded_at DESC, id DESC LIMIT 1`,
  );

  const insertActionRun = db.prepare(
    `INSERT INTO production_action_runs (product_id, run_name, command, session_id, job, reason, started_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
  );
  const finishActionRunStmt = db.prepare(
    `UPDATE production_action_runs SET ended_at = ?, exit_code = ?, output = ? WHERE id = ? RETURNING *`,
  );
  const recentActionRunsStmt = db.prepare(
    `SELECT * FROM production_action_runs WHERE product_id = ? ORDER BY started_at DESC, id DESC LIMIT ?`,
  );

  // Migration 65 is when a policy write began to park on the user's card, so
  // only writes since it are acceptances; earlier ones were merely written.
  // Postgres's `schema_migrations` starts at its baseline, which is past 65,
  // so it has no row 65. A board copied from SQLite carries 65's time as the
  // setting `sqlite_migration_65_at` (AFK-653); a board born on Postgres has
  // neither, and there every write is since it.
  const acceptancesStmt = db.prepare(
    `WITH since AS (SELECT COALESCE(
                      (SELECT value::timestamptz FROM settings WHERE key = 'sqlite_migration_65_at'),
                      '-infinity'::timestamptz) AS applied_at)
     SELECT created_at AS at, creator_session_id AS session_id, 'create' AS kind FROM documents
      WHERE id = @doc AND creator_session_id IS NOT NULL AND created_at >= (SELECT applied_at FROM since)
     UNION ALL
     SELECT at, session_id, kind FROM document_edits
      WHERE document_id = @doc AND at >= (SELECT applied_at FROM since)
     ORDER BY at DESC`,
  );
  // Driven from the ops manager's own sessions, each one's needs_you rests
  // read by a seek on `needs_you_rests`' key (AFK-13014), a table of only
  // those rests that a trigger on `session_events` writes. Seeking each
  // session's rests in `session_events` read a heap page for every rest of
  // every one of its sessions, about 1 s cold on a product whose ops manager
  // made 1,700 sessions in the window; walking every needs_you rest on `at`
  // would read a session for each of the board's, Dos' included. Only
  // sessions made within `SESSION_LIFE_DAYS` of the window can rest in it,
  // and `idx_sessions_product_mode_at` seeks exactly those. The newest
  // `limit` are picked from the narrow rows, and only their events are read,
  // each by its whole key `(seq, created_at)`, so in one partition.
  const needsYouStmt = db.prepare(
    `WITH r AS MATERIALIZED (
       SELECT s.id AS session_id, s.title, n.seq, n.at
         FROM sessions s
         CROSS JOIN LATERAL (
           SELECT y.seq, y.at FROM needs_you_rests y
            WHERE y.session_id = s.id AND y.at >= @since) n
        WHERE s.altitude = 'product' AND s.attach_id = @product AND s.mode = 'ops_manager'
          AND s.created_at >= @since::timestamptz - make_interval(days => @life::int)
        ORDER BY n.at DESC, n.seq DESC LIMIT @limit)
     SELECT r.session_id, r.title, e.payload, r.at AS created_at
       FROM r JOIN session_events e ON e.seq = r.seq AND e.created_at = r.at
      ORDER BY r.at DESC, r.seq DESC`,
  );

  /** Record a wake that went out. `at` defaults to now; the sweep hands in its own tick's time. */
  async function recordOpsWake(productId: string, kind: OpsWakeKind, subject: string | null, at?: string): Promise<OpsWake> {
    return toWake((await insertWake.get(productId, kind, subject, at ?? new Date().toISOString())) as WakeRow);
  }

  /** The newest wake of this kind on this product, or null where none has gone out. */
  async function lastOpsWake(productId: string, kind: OpsWakeKind): Promise<OpsWake | null> {
    const row = (await lastWakeStmt.get(productId, kind)) as WakeRow | undefined;
    return row ? toWake(row) : null;
  }

  /**
   * Whether a wake of this kind already went out for this subject — each fires once per subject —
   * or, given `since`, went out at or after it: a held confirming call re-arms its wake once (AFK-8400).
   */
  async function opsWokenFor(productId: string, kind: OpsWakeKind, subject: string, since?: string | null): Promise<boolean> {
    return !!(await wokenForStmt.get(productId, kind, subject, since ?? null, since ?? null));
  }

  /**
   * Which of `subjects` a wake of this kind already went out for: what
   * `opsWokenFor` answers for each without a `since`, in one statement
   * however many there are (AFK-13014: the expiry register asks for each of
   * its entries).
   */
  async function opsWokenAmong(productId: string, kind: OpsWakeKind, subjects: string[]): Promise<Set<string>> {
    if (subjects.length === 0) return new Set();
    const rows = (await wokenAmongStmt.all(productId, kind, JSON.stringify(subjects))) as { subject: string }[];
    return new Set(rows.map((r) => r.subject));
  }

  /**
   * When a wake of this kind first went out for each of `subjects` that has
   * one (AFK-14846): the earliest, so a second stamp of the same subject
   * never moves it. One statement however many there are.
   */
  async function opsFirstWoken(productId: string, kind: OpsWakeKind, subjects: string[]): Promise<Map<string, string>> {
    if (subjects.length === 0) return new Map();
    const rows = (await firstWokenStmt.all(productId, kind, JSON.stringify(subjects))) as { subject: string; woken_at: string | Date }[];
    return new Map(rows.map((r) => [r.subject, new Date(r.woken_at).toISOString()]));
  }

  /**
   * A landing changed what `target` delivers at `commit` (AFK-1925): its proposal is that commit now, and unwoken.
   * False, and nothing written, where the product has no such target (AFK-6683).
   */
  async function proposeDelivery(productId: string, target: string, commit: string, at?: string): Promise<boolean> {
    return (await proposeStmt.run(commit, at ?? new Date().toISOString(), productId, target)).changes > 0;
  }

  /** The product's proposals, oldest landing first. */
  async function listDeliveryProposals(productId: string): Promise<DeliveryProposal[]> {
    return ((await proposalsStmt.all(productId)) as ProposalRow[]).map(toProposal);
  }

  /** The wake carrying this proposal went out; a newer landing since re-armed it, and is left alone. */
  async function markProposalWoken(productId: string, target: string, commit: string, at?: string): Promise<void> {
    await proposalWokenStmt.run(at ?? new Date().toISOString(), productId, target, commit);
  }

  /** A wake whose session never came up (AFK-4905): its row goes, so the sweep wakes for its subject again. */
  async function forgetOpsWake(id: number): Promise<void> {
    await forgetWakeStmt.run(id);
  }

  /**
   * A wake a restart took before its session's first turn (AFK-5305): its
   * row goes where it still reads `at`, as `forgetOpsWake` takes one by id.
   */
  async function forgetOpsWakeAt(productId: string, kind: OpsWakeKind, subject: string | null, at: string): Promise<number> {
    return (await forgetWakeAtStmt.run(productId, kind, subject, at)).changes;
  }

  /** Put a proposal's woken mark back, where it still reads `at`: a newer landing's re-arming is left alone. */
  async function unmarkProposalWoken(productId: string, target: string, commit: string, at: string): Promise<number> {
    return (await proposalUnwokenStmt.run(productId, target, commit, at)).changes;
  }

  /** The product's recent ops wakes, newest first — the Managers tab's (AFK-441). */
  async function recentOpsWakes(productId: string, limit = 20): Promise<OpsWake[]> {
    return ((await recentWakesStmt.all(productId, limit)) as WakeRow[]).map(toWake);
  }

  /**
   * Note that stg reports this commit, and answer when it was first seen
   * there — the release train's soak starts then. A
   * commit seen again keeps its first sighting.
   */
  async function noteStgCommit(productId: string, commit: string, at?: string): Promise<string> {
    await seeStmt.run(productId, commit, at ?? new Date().toISOString());
    return ((await seenStmt.get(productId, commit)) as { first_seen_at: string }).first_seen_at;
  }

  /**
   * When stg was first seen carrying this commit, or null where it never has
   * — `noteStgCommit` without the note, for a reader that must not write
   * (the Managers tab, whose every write would nudge it to read again).
   */
  async function stgCommitFirstSeen(productId: string, commit: string): Promise<string | null> {
    return ((await seenStmt.get(productId, commit)) as { first_seen_at: string } | undefined)?.first_seen_at ?? null;
  }

  async function recordRehearsal(
    productId: string,
    outcome: RehearsalOutcome,
    note: string,
    sessionId: string | null,
    at?: string,
  ): Promise<Rehearsal> {
    return toRehearsal(
      (await insertRehearsal.get(productId, outcome, note, sessionId, at ?? new Date().toISOString())) as RehearsalRow,
    );
  }

  /** The newest rehearsal recorded on this product, passed or failed. */
  async function lastRehearsal(productId: string): Promise<Rehearsal | null> {
    const row = (await lastRehearsalStmt.get(productId)) as RehearsalRow | undefined;
    return row ? toRehearsal(row) : null;
  }

  /** The newest rehearsal that passed — what the cadence counts from. */
  async function lastPassedRehearsal(productId: string): Promise<Rehearsal | null> {
    const row = (await lastPassedStmt.get(productId)) as RehearsalRow | undefined;
    return row ? toRehearsal(row) : null;
  }

  /** Record that a production action started, before its process is spawned. */
  async function recordProductionActionStart(start: {
    productId: string;
    runName: string;
    command: string;
    sessionId: string | null;
    job: string | null;
    reason: string;
    at?: string;
  }): Promise<ProductionActionRun> {
    return toActionRun(
      (await insertActionRun.get(
        start.productId,
        start.runName,
        start.command,
        start.sessionId,
        start.job,
        start.reason,
        start.at ?? new Date().toISOString(),
      )) as ActionRunRow,
    );
  }

  /** Close a start's record with how it exited and the tail of what it said. */
  async function finishProductionActionRun(
    id: number,
    exitCode: number | null,
    output: string,
    at?: string,
  ): Promise<ProductionActionRun | null> {
    const row = (await finishActionRunStmt.get(at ?? new Date().toISOString(), exitCode, output, id)) as
      | ActionRunRow
      | undefined;
    return row ? toActionRun(row) : null;
  }

  /** The product's production action starts, newest first — the Managers tab's (AFK-441). */
  async function recentProductionActionRuns(productId: string, limit = 20): Promise<ProductionActionRun[]> {
    return ((await recentActionRunsStmt.all(productId, limit)) as ActionRunRow[]).map(toActionRun);
  }

  /**
   * The writes to this Ops policy the user accepted, newest first (AFK-441):
   * its creation and every edit or move since migration 65, each of which
   * parked on a card. A stamp the migration itself set has no row here; the
   * document's `acceptedAt` stands for it.
   */
  async function opsPolicyAcceptances(docId: string): Promise<PolicyAcceptance[]> {
    return (
      (await acceptancesStmt.all({ doc: docId })) as { at: string; session_id: string; kind: PolicyAcceptance["kind"] }[]
    ).map((r) => ({ at: r.at, sessionId: r.session_id, kind: r.kind }));
  }

  /**
   * Where the ops manager stopped on the user (AFK-441): its sessions' rests
   * classified `needs_you` since `since`, newest first. The role is judged
   * by how rarely this has rows. A role session has no `rest_until` or
   * `wait_for`, so none of these is a park the platform will wake.
   */
  async function opsManagerNeedsYou(productId: string, since: string, limit = 10): Promise<OpsNeedsYou[]> {
    return (
      (await needsYouStmt.all({ product: productId, since, limit, life: SESSION_LIFE_DAYS })) as {
        session_id: string;
        title: string;
        payload: string;
        created_at: string;
      }[]
    ).map((r) => ({
      sessionId: r.session_id,
      title: r.title,
      line: (JSON.parse(r.payload) as { line?: string }).line ?? "",
      at: r.created_at,
    }));
  }

  return {
    opsPolicyAcceptances,
    opsManagerNeedsYou,
    recordProductionActionStart,
    finishProductionActionRun,
    recentProductionActionRuns,
    recordOpsWake,
    lastOpsWake,
    opsWokenFor,
    opsWokenAmong,
    opsFirstWoken,
    recentOpsWakes,
    proposeDelivery,
    listDeliveryProposals,
    markProposalWoken,
    forgetOpsWake,
    forgetOpsWakeAt,
    unmarkProposalWoken,
    noteStgCommit,
    stgCommitFirstSeen,
    recordRehearsal,
    lastRehearsal,
    lastPassedRehearsal,
  };
}
