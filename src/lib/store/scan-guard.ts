import type { Driver } from "./driver-types";
import type { Guard } from "./connection";

/**
 * ADR 0048 on Postgres: the server never scans `session_events`, and outside
 * production the store refuses a statement whose plan would.
 *
 * The question is put to the planner with `EXPLAIN (GENERIC_PLAN)`, so the
 * plan holds for any parameters, and with `enable_seqscan` off, so a table
 * small enough to read whole (every table in the suite) is still planned
 * through an index wherever one serves. A plan that walks `session_events`
 * anyway has no index to stand on:
 * - a `Seq Scan` of the table or any of its monthly partitions;
 * - an index scan with no `Index Cond`, which visits every entry;
 * - a seek on `type = 'sdk'` through the `(type, created_at)` index. `sdk`
 *   rows are nearly the whole table, so that seek walks it. A plan shows the
 *   condition with the value, but the statement may bind it as a parameter,
 *   so this one is read off the source too. `(type || '') = 'sdk'` keeps a
 *   statement off the index.
 *
 * A node on a relation Postgres has analyzed and found empty
 * (`pg_class.reltuples = 0`) is let through, whatever the plan (AFK-718).
 * Scanning an empty partition costs nothing, and on such a board the planner
 * picks freely among plans that are all free: on a dev board at the real
 * board's scale, with next month's partitions still empty, it refused
 * `/api/products/[id]`'s measures read on every request. A relation never
 * analyzed reads -1, so a fresh store (every one in the suite) is still held
 * to the plan.
 *
 * `prepareScanning` is the one named way past it, for the backfills that
 * never run in the server.
 */
export const scanGuard: Guard = {
  async check(driver, text, source) {
    if (!NAMES_TABLE.test(source)) return;
    const scans = await scansOf(driver, text, source);
    if (scans.length > 0) {
      throw new Error(
        `This statement scans session_events (${scans.join("; ")}), which blocks the ` +
          `server for seconds on the live board. Narrow it by an indexed column ` +
          `(session_id with seq, seq, or type with created_at), or, for a backfill ` +
          `that never runs in the server, prepare it with prepareScanning (ADR 0048):\n${source}`,
      );
    }
  },
};

const NAMES_TABLE = /\bsession_events\b/i;
const SEEKS_SDK = /(?:^|[^|\w.(])(?:\w+\.)?type\s*=\s*'sdk'/i;

interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Index Cond"?: string;
  Plans?: PlanNode[];
}

async function scansOf(driver: Driver, text: string, source: string): Promise<string[]> {
  const plan = await driver.begin(async (tx) => {
    // Inside a caller's transaction this is a savepoint, which SET LOCAL
    // outlives, so the setting is put back by hand.
    await tx.exec("SET LOCAL enable_seqscan = off");
    try {
      return await tx.explain(text);
    } finally {
      await tx.exec("SET LOCAL enable_seqscan = on");
    }
  });
  const root = (Array.isArray(plan) ? plan[0] : JSON.parse(String(plan))[0]).Plan as PlanNode;
  const seeksSdk = SEEKS_SDK.test(source);
  const found: { relation: string; what: string }[] = [];
  const walk = (node: PlanNode) => {
    const relation = node["Relation Name"] ?? "";
    const index = node["Index Name"] ?? "";
    const onEvents = relation.startsWith("session_events") || index.startsWith("session_events") ||
      index.startsWith("idx_events");
    if (onEvents) {
      if (node["Node Type"] === "Seq Scan") found.push({ relation, what: `Seq Scan on ${relation}` });
      else if (/Index/.test(node["Node Type"]) && !node["Index Cond"]) {
        found.push({ relation, what: `${node["Node Type"]} on ${relation || index} with no condition` });
      } else if (seeksSdk && /type_created_at|type_at/.test(index) && /\btype\b/.test(node["Index Cond"] ?? "")) {
        found.push({ relation, what: `${node["Node Type"]} on ${index} seeking type = 'sdk'` });
      }
    }
    for (const child of node.Plans ?? []) walk(child);
  };
  walk(root);
  if (found.length === 0) return [];
  const empty = await analyzedEmpty(driver, [...new Set(found.map((f) => f.relation).filter(Boolean))]);
  return [...new Set(found.filter((f) => !empty.has(f.relation)).map((f) => f.what))];
}

/** Of these relations in the current schema, the ones Postgres has analyzed and found empty. */
async function analyzedEmpty(driver: Driver, relations: string[]): Promise<Set<string>> {
  if (relations.length === 0) return new Set();
  const { rows } = await driver.query(
    `SELECT relname FROM pg_class
      WHERE relnamespace = current_schema()::regnamespace AND reltuples = 0
        AND relname IN (SELECT value FROM json_array_elements_text($1::json) AS value)`,
    [JSON.stringify(relations)],
  );
  return new Set(rows.map((r) => String(r.relname)));
}
