import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import { CLICK_OP_LIVE_STATES, type ClickOpDeviceSignIn, type ClickOpPlanReading, type ClickOpPress, type ClickOpRun, type ClickOpRunState, type ClickOpStop } from "../domain/click-ops";

interface RunRow {
  id: string;
  todo_id: string;
  session_id: string | null;
  state: ClickOpRunState;
  stopped: ClickOpStop | null;
  stopped_by_id: string | null;
  stopped_by_name: string | null;
  approver_id: string | null;
  approver_name: string;
  started_at: string | Date;
  sign_in_until: string | Date | null;
  account_found: string | null;
  result: string | null;
  why: string | null;
  signed_out: boolean | null;
  ended_at: string | Date | null;
  device: ClickOpDeviceSignIn | string | null;
  stop_unsent: boolean;
  output: string | null;
  plan: ClickOpPlanReading | string | null;
  check_host?: string | null;
}

interface PressRow {
  id: string;
  run_id: string;
  at: string | Date;
  kind: ClickOpPress["kind"];
  tool: string | null;
  line: string;
  asset_id: string | null;
  verdict: "allowed" | "refused" | null;
  reason: string | null;
  page_url: string | null;
  page_title: string | null;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString());

function pressOf(r: PressRow): ClickOpPress {
  return { id: r.id, at: iso(r.at)!, kind: r.kind, tool: r.tool, line: r.line, assetId: r.asset_id, verdict: r.verdict, reason: r.reason, pageUrl: r.page_url, pageTitle: r.page_title };
}

/** A device-code run's sign-in as its column holds it, read whichever way the driver hands jsonb back. */
function deviceOf(v: RunRow["device"]): ClickOpDeviceSignIn | null {
  if (v === null || v === undefined) return null;
  const d = (typeof v === "string" ? JSON.parse(v) : v) as Partial<ClickOpDeviceSignIn>;
  const code = codeOf(d.code);
  if (code === undefined || typeof d.link !== "string") return null;
  return { code, link: d.link, until: typeof d.until === "string" ? d.until : null, exit: typeof d.exit === "number" ? d.exit : null, ...sentOf(d.codeSentAt) };
}

/** A sign-in's code as stored: a string, or null for a code-back sign-in's (AFK-11666), whose page hands one back; undefined where it is neither. */
function codeOf(v: unknown): string | null | undefined {
  if (v === null) return null;
  return typeof v === "string" ? v : undefined;
}

/** When a code-back run's code went, where the row says: only that is kept of it (AFK-11666). */
const sentOf = (v: unknown): { codeSentAt?: string } => (typeof v === "string" ? { codeSentAt: v } : {});

/** A Terraform run's steps as their column holds them, read whichever way the driver hands jsonb back. */
function planOf(v: RunRow["plan"]): ClickOpPlanReading | null {
  if (v === null || v === undefined) return null;
  return (typeof v === "string" ? JSON.parse(v) : v) as ClickOpPlanReading;
}

function runOf(r: RunRow, presses: PressRow[]): ClickOpRun {
  return {
    id: r.id,
    todoId: r.todo_id,
    sessionId: r.session_id,
    state: r.state,
    stopped: r.stopped,
    stoppedBy: r.stopped_by_name === null ? null : { id: r.stopped_by_id, name: r.stopped_by_name },
    approver: { id: r.approver_id, name: r.approver_name },
    startedAt: iso(r.started_at)!,
    signInUntil: iso(r.sign_in_until),
    accountFound: r.account_found,
    result: r.result,
    why: r.why,
    signedOut: r.signed_out,
    endedAt: iso(r.ended_at),
    presses: presses.filter((p) => p.run_id === r.id).map(pressOf),
    device: deviceOf(r.device),
    stopUnsent: r.stop_unsent === true,
    output: r.output ?? null,
    plan: planOf(r.plan),
    check: r.check_host ?? null,
  };
}

/** What a run's write may change: everything but who started it and when. */
export interface ClickOpRunPatch {
  state?: ClickOpRunState;
  stopped?: ClickOpStop;
  stoppedBy?: { id: string | null; name: string };
  signInUntil?: string | null;
  accountFound?: string | null;
  result?: string;
  /** Why it ended, or, while it is still starting, why it waits for its cell (AFK-11330); null clears it. */
  why?: string | null;
  signedOut?: boolean;
  /** A device-code run's sign-in, as afk read it (AFK-10223). */
  device?: ClickOpDeviceSignIn;
  /** Mark that its pod's stop is still to be sent, or clear the mark once the cell takes it (AFK-11329). */
  stopUnsent?: boolean;
  /** A device-code run's script output, redacted (AFK-10227). */
  output?: string;
  /** A Terraform run's steps, as afk read them (AFK-10226). */
  plan?: ClickOpPlanReading;
  /** The host a check came from, while the approver holds the screen to pass it (AFK-11816); null clears it. */
  check?: string | null;
  /** Stamp its end now. */
  ended?: true;
}

/** The patch's fields written as they are, each to its column. */
const PATCH_COLUMNS: readonly [keyof ClickOpRunPatch, string][] = [
  ["state", "state"],
  ["stopped", "stopped"],
  ["signInUntil", "sign_in_until"],
  ["accountFound", "account_found"],
  ["result", "result"],
  ["why", "why"],
  ["signedOut", "signed_out"],
  ["stopUnsent", "stop_unsent"],
  ["output", "output"],
  ["check", "check_host"],
];

const LIVE = CLICK_OP_LIVE_STATES.map((s) => `'${s}'`).join(", ");
const TABLES = ["click_op_runs", "click_op_presses"];

/**
 * A click op's driver runs and their lines (AFK-10220, decision 27 of the
 * click ops plan), kept apart from the click op's own column so its hash,
 * and the gate an approval was given on, never move with a run. One run of
 * a click op goes at a time: a start while another is live writes nothing.
 */
export function makeClickOpRuns(db: PgDb) {
  const insert = db.prepare(
    `INSERT INTO click_op_runs (id, todo_id, state, approver_id, approver_name)
     SELECT ?, ?, 'starting', ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM click_op_runs WHERE todo_id = ? AND state IN (${LIVE}))`,
  );
  const get = db.prepare("SELECT * FROM click_op_runs WHERE id = ?");
  const bySession = db.prepare("SELECT * FROM click_op_runs WHERE session_id = ?");
  const ofTodo = db.prepare("SELECT * FROM click_op_runs WHERE todo_id = ? ORDER BY started_at DESC, id DESC LIMIT ?");
  const pressesOf = db.prepare("SELECT * FROM click_op_presses WHERE run_id IN (SELECT json_array_elements_text(?::json)) ORDER BY seq");
  const setSession = db.prepare("UPDATE click_op_runs SET session_id = ? WHERE id = ? AND session_id IS NULL");
  const addPress = db.prepare(
    "INSERT INTO click_op_presses (id, run_id, kind, tool, line, asset_id, verdict, reason, page_url, page_title) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const setStill = db.prepare("UPDATE click_op_presses SET asset_id = ? WHERE id = ?");
  const live = db.prepare(`SELECT * FROM click_op_runs WHERE state IN (${LIVE}) ORDER BY started_at`);
  const unstopped = db.prepare("SELECT * FROM click_op_runs WHERE stop_unsent ORDER BY started_at");
  // An ask's click op is JSON in a text column: only a product's asks carrying one are read.
  const ofDelivery = db.prepare(
    `SELECT id FROM todos WHERE product_id = ? AND hold = 'ask' AND click_op IS NOT NULL AND (click_op::jsonb #>> '{terraform,delivery}') = ? ORDER BY created_at DESC LIMIT 1`,
  );

  async function withPresses(rows: RunRow[]): Promise<ClickOpRun[]> {
    if (rows.length === 0) return [];
    const presses = (await pressesOf.all(JSON.stringify(rows.map((r) => r.id)))) as PressRow[];
    return rows.map((r) => runOf(r, presses));
  }

  async function read(id: string): Promise<ClickOpRun | null> {
    const r = (await get.get(id)) as RunRow | undefined;
    return r ? (await withPresses([r]))[0] : null;
  }

  return {
    /**
     * A new run of a click op, starting, for whoever pressed for it. Null
     * where another run of it is still live: one driver at a time.
     */
    async startClickOpRun(todoId: string, approver: { id: string | null; name: string }): Promise<ClickOpRun | null> {
      const id = randomUUID();
      const done = await insert.run(id, todoId, approver.id, approver.name, todoId);
      return done.changes === 0 ? null : read(id);
    },

    /** The session a run's driver runs as, written once. */
    async setClickOpRunSession(runId: string, sessionId: string): Promise<void> {
      await setSession.run(sessionId, runId);
    },

    async getClickOpRun(runId: string): Promise<ClickOpRun | null> {
      return read(runId);
    },

    /** The run a driver session is, or null for any other session. */
    async clickOpRunOfSession(sessionId: string): Promise<ClickOpRun | null> {
      return db.cached(TABLES, `click-op-run:session:${sessionId}`, async () => {
        const r = (await bySession.get(sessionId)) as RunRow | undefined;
        return r ? (await withPresses([r]))[0] : null;
      });
    },

    /** Every run still going, a driver's or a device-code run's: what the gateway's orders give a variant of its own. */
    async listLiveClickOpRuns(): Promise<ClickOpRun[]> {
      return db.cached(TABLES, "click-op-runs:live", async () => withPresses((await live.all()) as RunRow[]));
    },

    /** Every ended run whose pod's stop afk couldn't send (AFK-11329): what a boot's takeover sends again. */
    async listUnstoppedClickOpRuns(): Promise<ClickOpRun[]> {
      return withPresses((await unstopped.all()) as RunRow[]);
    },

    /** A click op's runs, newest first, each with its lines. */
    async listClickOpRuns(todoId: string, limit = 20): Promise<ClickOpRun[]> {
      return db.cached(TABLES, `click-op-runs:${todoId}:${limit}`, async () => withPresses((await ofTodo.all(todoId, limit)) as RunRow[]));
    },

    /**
     * Write a run's patch, only while it stands in one of `from` (a live
     * state, by default): so a Stop and the driver's own finish never both
     * end it, and an ended run is never reopened. A run ends once: a later
     * `ended` keeps the time it first ended (AFK-12264). Null where it wrote
     * nothing.
     */
    async updateClickOpRun(runId: string, patch: ClickOpRunPatch, from: readonly ClickOpRunState[] = CLICK_OP_LIVE_STATES): Promise<ClickOpRun | null> {
      const sets: string[] = [];
      const args: unknown[] = [];
      const put = (column: string, value: unknown) => {
        sets.push(`${column} = ?`);
        args.push(value);
      };
      for (const [field, column] of PATCH_COLUMNS) if (patch[field] !== undefined) put(column, patch[field]);
      if (patch.stoppedBy !== undefined) {
        put("stopped_by_id", patch.stoppedBy.id);
        put("stopped_by_name", patch.stoppedBy.name);
      }
      if (patch.device !== undefined) {
        sets.push("device = ?::jsonb");
        args.push(JSON.stringify(patch.device));
      }
      if (patch.plan !== undefined) {
        sets.push("plan = ?::jsonb");
        args.push(JSON.stringify(patch.plan));
      }
      if (patch.ended) sets.push("ended_at = COALESCE(ended_at, statement_timestamp())");
      if (sets.length === 0) return read(runId);
      const states = from.map(() => "?").join(", ");
      const done = await db.prepare(`UPDATE click_op_runs SET ${sets.join(", ")} WHERE id = ? AND state IN (${states})`).run(...args, runId, ...from);
      return done.changes === 0 ? null : read(runId);
    },

    /** Add a line to a run, with the judge's verdict on a press where it gave one, returning it. */
    async addClickOpPress(
      runId: string,
      press: Pick<ClickOpPress, "kind" | "line"> & Partial<Pick<ClickOpPress, "tool" | "assetId" | "verdict" | "reason" | "pageUrl" | "pageTitle">>,
    ): Promise<ClickOpPress> {
      const id = randomUUID();
      const row: ClickOpPress = {
        id,
        at: new Date().toISOString(),
        kind: press.kind,
        tool: press.tool ?? null,
        line: press.line,
        assetId: press.assetId ?? null,
        verdict: press.verdict ?? null,
        reason: press.reason ?? null,
        pageUrl: press.pageUrl ?? null,
        pageTitle: press.pageTitle ?? null,
      };
      await addPress.run(id, runId, row.kind, row.tool, row.line, row.assetId, row.verdict, row.reason, row.pageUrl, row.pageTitle);
      return row;
    },

    /** The still taken after a line, once it is kept. */
    async setClickOpPressStill(pressId: string, assetId: string): Promise<void> {
      await setStill.run(assetId, pressId);
    },

    /**
     * The click op a delivery filed for its Terraform run (AFK-10226), open
     * or closed, by its id; null where it filed none. What a delivery's
     * execute, resumed after a restart, finds again rather than filing another.
     */
    async clickOpOfDelivery(productId: string, deliveryId: string): Promise<string | null> {
      const r = (await ofDelivery.get(productId, deliveryId)) as { id: string } | undefined;
      return r?.id ?? null;
    },
  };
}
