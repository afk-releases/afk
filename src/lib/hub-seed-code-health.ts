import { addDays, addWeeks, weekStart } from "./board-calendar";
import type { MainHotspot } from "./domain/code-health";
import type { PgDb } from "./store/connection";

/**
 * Metrics' Code health section's records, seeded (AFK-11279, the code-health
 * plan's C4): for each product given, six weeks of landed landings whose
 * `code-health` run kept its counts (AFK-11276), recorded Verify asks
 * (AFK-11277) and a reading of each repo's main a day (AFK-11278), from the
 * day its records began. Rows only, a statement a table for each product,
 * so the real board's size seeds in seconds. The newest reading of each repo
 * is an hour old, so the daily sweep reads none of them again within the
 * day a copy lives.
 */

/** One product's records. */
export interface HealthPlan {
  productId: string;
  repos: string[];
  /** A todo of the product's the landings and asks name. */
  todo: { id: string; ref: string };
  /** Landed landings a week, and recorded asks; nought for none. */
  landings: number;
  asks: number;
  /** Of every thousand new or changed functions, how many missed, a week to an entry, oldest first. */
  missedPerMille: number[];
  /** The week, oldest first from 0, in which nothing landed, where one did. */
  quietWeek?: number;
  /** How many whole weeks before the running one the records began: 4 has the oldest of six weeks before them. */
  weeksAgo: number;
  /** Where the readings stop: so many days before now. */
  readUntilDaysAgo?: number;
  /**
   * A failed reading of each repo so many days before now, after its last
   * read one: a product whose main moved and wasn't read, which Metrics names
   * unread, since an unmoved main's reading stands (AFK-13691).
   */
  failedDaysAgo?: number;
  /** What each reading of main keeps. */
  main: { functionsPast: number; files: number; functions: number; withFindings: number; changed: number; hotspots: MainHotspot[] };
}

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

/** New or changed functions a landing counts: a few, as afk's run (7,412 over about 1,500 landings a week). */
const perLanding = (i: number) => 2 + (i % 7);

/** When a plan's records began: two days into the week `weeksAgo` before the running one. */
export const beganAt = (plan: Pick<HealthPlan, "weeksAgo">, now: Date) => addDays(addWeeks(weekStart(now), -plan.weeksAgo), 2);

/** The landings of one plan, a week at a time from the day its records began to an hour ago, spread evenly over each. */
function landingRows(plan: HealthPlan, now: Date): { repo: string; ended: string; counts: Record<string, number> | null }[] {
  const rows: { repo: string; ended: string; counts: Record<string, number> | null }[] = [];
  const from = beganAt(plan, now).getTime();
  for (let w = 0; w < 6; w++) {
    const start = Math.max(from, addWeeks(weekStart(now), w - 5).getTime());
    const end = Math.min(addWeeks(weekStart(now), w - 4).getTime(), now.getTime() - HOUR);
    if (end <= start || w === plan.quietWeek) continue;
    // A part of a week, the running one's or the one the records began in, holds its share of the week's.
    const count = Math.round((plan.landings * (end - start)) / (7 * DAY));
    for (let i = 0; i < count; i++) rows.push(landingRow(plan, w, i, start + ((i + 0.5) * (end - start)) / count));
  }
  return rows;
}

function landingRow(plan: HealthPlan, week: number, i: number, at: number) {
  const repo = plan.repos[i % plan.repos.length];
  // One landing in five hundred whose reading didn't finish, which counts as clean nowhere.
  if (i % 500 === 499) return { repo, ended: new Date(at).toISOString(), counts: null };
  const n = perLanding(i);
  // A landing in `every` misses one function: about five land in each, so a week misses its share in a thousand.
  const every = Math.max(1, Math.round(1000 / (plan.missedPerMille[week] * 5)));
  const missed = i % every === every - 1 ? 1 : 0;
  return {
    repo,
    ended: new Date(at).toISOString(),
    counts: {
      "functions read": n * 4,
      "functions with a smell": missed,
      "functions a commit body explains": missed && i % 3 === 0 ? 1 : 0,
      "files past a limit": 0,
      "duplicated blocks": 0,
      "files not read": i % 97 === 0 ? 1 : 0,
      "functions new or changed": n,
      "functions new or changed, already past a limit and no worse": i % 11 === 0 ? 1 : 0,
    },
  };
}

async function seedLandings(db: PgDb, plan: HealthPlan, now: Date): Promise<number> {
  const rows = landingRows(plan, now);
  // Landed nine minutes after they were asked, as afk's landings take (`ORDER.lander`).
  await db
    .prepare(
      `WITH r AS (SELECT gen_random_uuid()::text AS id, * FROM json_to_recordset(@rows::json) AS r(repo text, ended text, counts jsonb)),
       l AS (
         INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, landed_sha, created_at, started_at, ended_at)
         SELECT r.id, @product, r.repo, NULL, @ref, 's/' || @ref || '/landed', 'seeded', 'landed', 'seeded',
                r.ended::timestamptz - interval '9 minutes', r.ended::timestamptz - interval '9 minutes', r.ended::timestamptz
         FROM r RETURNING id
       )
       INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at, ended_at, readings, readings_unread, readings_seq)
       SELECT gen_random_uuid()::text, @product, r.repo, r.id, 'code-health', 'land', 'seeded', CASE WHEN r.counts IS NULL THEN 'timed_out' ELSE 'passed' END,
              'seeded', r.ended::timestamptz - interval '3 minutes', r.ended::timestamptz - interval '1 minute',
              (SELECT jsonb_agg(jsonb_build_object('name', k, 'value', v, 'unit', 'functions', 'target', NULL, 'better', NULL)) FROM jsonb_each(r.counts) AS e(k, v)),
              CASE WHEN r.counts IS NULL THEN 'the code-health reading timed out' END, nextval('check_readings_seq')
       FROM r JOIN l ON l.id = r.id`,
    )
    .run({ rows: JSON.stringify(rows), product: plan.productId, ref: plan.todo.ref });
  return rows.length;
}

async function seedAsks(db: PgDb, plan: HealthPlan, now: Date): Promise<number> {
  const from = beganAt(plan, now).getTime();
  const span = now.getTime() - HOUR - from;
  const count = Math.round((plan.asks * span) / (7 * DAY));
  if (count <= 0) return 0;
  // One ask in eighteen refused for code health, as afk's first asks were.
  await db
    .prepare(
      `INSERT INTO verify_asks (id, product_id, todo_id, repo_name, head_sha, outcome, refused_by, unexplained_functions, unexplained_files, unexplained_blocks, asked_at)
       SELECT gen_random_uuid()::text, @product, @todo, @repo, 'seeded',
              CASE WHEN i % 18 = 0 THEN 'refused' ELSE 'opened' END,
              CASE WHEN i % 18 = 0 THEN '["code_health"]'::jsonb ELSE '[]'::jsonb END,
              CASE WHEN i % 18 = 0 THEN 1 END, CASE WHEN i % 18 = 0 THEN 0 END, CASE WHEN i % 18 = 0 THEN 0 END,
              to_timestamp((@from::float8 + (i + 0.5) * @span::float8 / @count::float8) / 1000)
       FROM generate_series(0, @count::int - 1) AS i`,
    )
    .run({ product: plan.productId, todo: plan.todo.id, repo: plan.repos[0], from, span, count });
  return count;
}

async function seedReadings(db: PgDb, plan: HealthPlan, now: Date): Promise<number> {
  const first = Math.floor((now.getTime() - beganAt(plan, now).getTime()) / DAY);
  const last = plan.readUntilDaysAgo ?? 0;
  const m = plan.main;
  const rows = plan.repos.flatMap((repo, r) =>
    Array.from({ length: Math.max(0, first - last + 1) }, (_, k) => {
      const daysAgo = first - k;
      // Each repo's figure falls a little a day, as afk's has since its first reading.
      const past = Math.round((m.functionsPast * (1 + daysAgo / 200)) / (r + 1));
      return { repo, at: new Date(now.getTime() - daysAgo * DAY - HOUR).toISOString(), past, hotspots: r === 0 ? JSON.stringify(m.hotspots) : "[]" };
    }),
  );
  await db
    .prepare(
      `INSERT INTO code_health_readings (id, product_id, repo, started_at, state, ended_at, sha, failures, files_read, files_unread, functions_read,
         functions_past, files_past, changed_with_findings, files_with_findings, hotspots, peak_bytes)
       SELECT gen_random_uuid()::text, @product, r.repo, r.at::timestamptz, 'read', r.at::timestamptz + interval '1 minute', 'seeded', 0,
              @files, 0, @functions, r.past, 1, @changed, @withFindings, r.hotspots, 237000000
       FROM json_to_recordset(@rows::json) AS r(repo text, at text, past int, hotspots text)`,
    )
    .run({ rows: JSON.stringify(rows), product: plan.productId, files: m.files, functions: m.functions, changed: m.changed, withFindings: m.withFindings });
  return rows.length + (await seedFailed(db, plan, now));
}

/** The plan's failed reading of each repo, where it has one. */
async function seedFailed(db: PgDb, plan: HealthPlan, now: Date): Promise<number> {
  if (plan.failedDaysAgo === undefined) return 0;
  const at = new Date(now.getTime() - plan.failedDaysAgo * DAY - HOUR).toISOString();
  await db
    .prepare(
      `INSERT INTO code_health_readings (id, product_id, repo, started_at, state, ended_at, why, failures)
       SELECT gen_random_uuid()::text, @product, r.repo, @at::timestamptz, 'failed', @at::timestamptz + interval '1 minute', 'the reading of main timed out', 1
       FROM json_to_recordset(@rows::json) AS r(repo text)`,
    )
    .run({ rows: JSON.stringify(plan.repos.map((repo) => ({ repo }))), product: plan.productId, at });
  return plan.repos.length;
}

/** Seed each plan's records; what was made, summed. */
export async function seedCodeHealth(db: PgDb, plans: HealthPlan[], now = new Date()): Promise<{ landings: number; asks: number; readings: number }> {
  const made = { landings: 0, asks: 0, readings: 0 };
  for (const plan of plans) {
    made.landings += await seedLandings(db, plan, now);
    made.asks += await seedAsks(db, plan, now);
    made.readings += await seedReadings(db, plan, now);
  }
  return made;
}
