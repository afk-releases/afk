/**
 * A pool backtest's dataset (AFK-12489): what `scripts/pick-replay.mts` reads
 * and replays. One JSON file of plain arrays, extracted from a hub's store
 * with `query_history` into the Do's own scratch, so nothing of it, and no
 * session, product or client named in it, ever reaches the repo.
 *
 * Times are milliseconds since the epoch, and a utilisation is raw (0–1).
 */
import type { AccountProvider } from "../domain/clients";
import { ROLE_JOBS } from "../domain/jobs";
import type { TodoSize } from "../domain/todos";
import type { MeterStretch } from "../store/meter-stretches";

/** The windows an account reports, as `limit_readings` names them. */
export type WindowKind = "seven_day" | "five_hour" | "monthly_credits";

/** One five-minute bucket of a session's calls under one job: when it opened, its dollars, the largest context a call in it carried, the account and model of its last call. */
export type Bucket = [at: number, usd: number, context: number, accountId: string, model: string];

/** A session's calls under one job, bucketed. */
export interface SessionCalls {
  sessionId: string;
  job: string;
  buckets: Bucket[];
}

/** What the replay knows of a session beyond its calls. */
export interface SessionMeta {
  title: string | null;
  /** The size of the todo a Do's session is on. */
  size: TodoSize | null;
}

/** A reading as `limit_readings` holds it. */
export type Reading = [accountId: string, kind: WindowKind, at: number, resetsAt: number, utilization: number];

/** A window's ledger dollars between its first and last reading, for its own rate (`ownWindowRate`). */
export type WindowSpend = [accountId: string, kind: WindowKind, resetsAt: number, usdBetween: number];

/** The pool as one `pool.update` left it, from `at`: each member in order, with its ceiling (null for none). */
export interface PoolChange {
  at: number;
  members: { accountId: string; stopAt: number | null }[];
}

export interface ReplayAccount {
  id: string;
  name: string;
  provider: AccountProvider;
}

export interface Dataset {
  accounts: ReplayAccount[];
  pool: PoolChange[];
  sessions: Record<string, SessionMeta>;
  calls: SessionCalls[];
  readings: Reading[];
  windowSpend: WindowSpend[];
}

/** One stretch to replay: a session's calls under one job with no gap of an hour or more, as `meterStretches` cuts them. */
export interface ReplayStretch {
  id: string;
  sessionId: string;
  job: string;
  size: TodoSize | null;
  title: string | null;
  /** Whether it waits for an account where the pick gives none, rather than starting at once. */
  waits: boolean;
  startAt: number;
  buckets: Bucket[];
}

const HOUR = 3_600_000;

/**
 * Role titles of scheduled work (AFK-12427's list): a work review, a pass,
 * Promote and a Candidate. The Delivery lead's events are read by job.
 */
const SCHEDULED = /^(Work review|Promote|Candidate)\b|\bpass\b/;

const ROLES = new Set<string>(ROLE_JOBS);

/** Whether a stretch waits for an account: a Do's, or a role's on scheduled work. */
export function waitsForAccount(job: string, title: string | null): boolean {
  if (job === "do") return true;
  if (!ROLES.has(job) || !title) return false;
  if (job === "delivery_lead" && /^Events\b/.test(title)) return true;
  return SCHEDULED.test(title);
}

/** Each session's calls cut into stretches wherever a bucket opens an hour or more after the one before. */
export function stretchesOf(data: Pick<Dataset, "calls" | "sessions">): ReplayStretch[] {
  const out: ReplayStretch[] = [];
  for (const c of data.calls) {
    const meta = data.sessions[c.sessionId] ?? { title: null, size: null };
    const sorted = [...c.buckets].sort((a, b) => a[0] - b[0]);
    let run: Bucket[] = [];
    const close = () => {
      if (run.length === 0) return;
      const size = c.job === "do" ? meta.size : null;
      out.push({ id: `${c.sessionId}|${c.job}|${run[0][0]}`, sessionId: c.sessionId, job: c.job, size, title: meta.title, waits: waitsForAccount(c.job, meta.title), startAt: run[0][0], buckets: run });
      run = [];
    };
    for (const b of sorted) {
      if (run.length > 0 && b[0] - run[run.length - 1][0] >= HOUR) close();
      run.push(b);
    }
    close();
  }
  return out.sort((a, b) => a.startAt - b.startAt || a.id.localeCompare(b.id));
}

/** The stretches as `stretch-costs.ts` reads them, for a pick that estimates: real times and dollars. */
export function meterStretchesOf(stretches: readonly ReplayStretch[]): MeterStretch[] {
  return stretches.map((s) => ({
    sessionId: s.sessionId,
    job: s.job,
    size: s.size,
    startAt: s.startAt,
    endAt: s.buckets[s.buckets.length - 1][0],
    usd: s.buckets.reduce((sum, b) => sum + b[1], 0),
  }));
}
