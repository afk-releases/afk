import { spawn } from "node:child_process";
import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import postgres from "postgres";
import { z } from "zod";
import { tool } from "../delivery/exec";
import { readDeliverySecret } from "../delivery/secrets";
import { oneStatement } from "../history/statement";
import { shellEnv } from "../shell-env";
import { arg, type AfkResult, type AfkRun, type AfkTool } from "./types";

/**
 * `db-query` (AFK-1001): one SELECT on an environment's Postgres, as a
 * read-only role, like `query_history` is on afk's own. afk's server opens a
 * `kubectl port-forward` to the database's service with the step's scoped
 * kubeconfig (sessions never port-forward) and connects as the role whose
 * URL is a delivery secret the declaration names: the session never sees
 * it. The role's grants are the fence; the rest keeps the result small:
 *
 * - one statement, a SELECT, WITH, TABLE or VALUES, in a READ ONLY
 *   transaction with a statement timeout;
 * - rows capped, and each value cut at a length;
 * - a column whose name reads as a credential (password, token, secret,
 *   key, hash…) is dropped from the reply;
 * - on a step only the ops manager may deliver to (prd), only aggregates
 *   leave: a result with any column that isn't a number, a boolean or a
 *   date or time is refused whole (AFK-953's guard), so a client's text
 *   never reaches a transcript, a document or a todo.
 *
 * Never the board's own database: that is query_history's, on its replica.
 */

/** Column names that read as credentials, dropped from every reply. */
export const CREDENTIAL_COLUMN = /(pass(word|wd)?|secret|token|api_?key|private_?key|access_?key|credential|hash|salt|otp|totp|session_?key|signing)/i;

/** Postgres type oids a prd result may carry: numbers, booleans, dates and times. */
const AGGREGATE_TYPES = new Map<number, string>([
  [16, "boolean"],
  [20, "bigint"],
  [21, "smallint"],
  [23, "integer"],
  [26, "oid"],
  [700, "real"],
  [701, "double precision"],
  [790, "money"],
  [1700, "numeric"],
  [1082, "date"],
  [1083, "time"],
  [1114, "timestamp"],
  [1184, "timestamptz"],
  [1186, "interval"],
  [1266, "timetz"],
]);

const VALUE_CHARS = 2000;
const BYTES = 128 * 1024;

interface QueryConfig {
  service: string;
  port: number;
  login: string;
  rows: number;
  timeoutSeconds: number;
}

/** A port-forward from afk's server to `service`, as `credential`, until `close`. */
async function portForward(place: { context: string; namespace: string; credential: string | null }, service: string, port: number): Promise<{ port: number; close: () => void }> {
  let dir: string | null = null;
  const base = ["--context", place.context];
  if (place.credential) {
    const c = await readDeliverySecret(place.credential);
    const kubeconfig = c.kubeconfig ?? c.value;
    if (!kubeconfig) throw new Error(`the credential ${place.credential} has no kubeconfig`);
    dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-kube-"));
    writeFileSync(path.join(/*turbopackIgnore: true*/ dir, "config"), kubeconfig, { mode: 0o600 });
    base.unshift("--kubeconfig", path.join(/*turbopackIgnore: true*/ dir, "config"));
  }
  const env = await shellEnv().catch(() => ({ ...(process.env as Record<string, string>) }));
  const child = spawn(tool("kubectl"), [...base, "-n", place.namespace, "port-forward", "--address", "127.0.0.1", service, `:${port}`], { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
  const close = () => {
    child.kill();
    // The kubeconfig is the one file: gone when close returns, without a recursive delete (AFK-2293).
    if (dir) {
      rmSync(path.join(/*turbopackIgnore: true*/ dir, "config"), { force: true });
      rmdirSync(dir);
      dir = null;
    }
  };
  try {
    const local = await new Promise<number>((resolve, reject) => {
      let said = "";
      const timer = setTimeout(() => reject(new Error(`the port-forward to ${service} didn't open within 20s: ${said.slice(-300)}`)), 20_000);
      const read = (d: Buffer) => {
        said += d.toString();
        const m = /Forwarding from 127\.0\.0\.1:(\d+)/.exec(said);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`the port-forward to ${service} ended (${code}): ${said.slice(-300)}`));
      });
    });
    return { port: local, close };
  } catch (e) {
    close();
    throw e;
  }
}

/** The statement, if it is one read: refused (with why) where it isn't. */
export function readStatement(sql: string): string {
  let statement: string;
  try {
    statement = oneStatement(sql);
  } catch (e) {
    throw new Error((e instanceof Error ? e.message : String(e)).replace(/^query_history/, "db-query"));
  }
  const bare = statement.replace(/^(\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/))*\s*/, "");
  if (!/^(select|with|table|values)\b/i.test(bare)) throw new Error("db-query takes one SELECT (or WITH, TABLE, VALUES): nothing else is run");
  return statement;
}

const shown = (v: unknown): unknown => {
  if (v === null || typeof v === "number" || typeof v === "boolean") return v;
  if (v instanceof Date) return v.toISOString();
  const s = typeof v === "string" ? v : typeof v === "bigint" ? v.toString() : JSON.stringify(v);
  return s.length > VALUE_CHARS ? `${s.slice(0, VALUE_CHARS)}… (${s.length} chars)` : s;
};

/**
 * A result as the call hands it back: credential-named columns dropped, on
 * an ops-manager-only step (`prd`, named) refused whole unless every column
 * left is a number, a boolean or a date or time, rows capped, values cut.
 */
export function shapeResult(columns: { name: string; type: number }[], rows: Record<string, unknown>[], cap: number, prd: string | null, ms: number): AfkResult {
  const dropped = columns.filter((col) => CREDENTIAL_COLUMN.test(col.name)).map((col) => col.name);
  const kept = columns.filter((col) => !dropped.includes(col.name));
  if (prd) {
    const text = kept.filter((col) => !AGGREGATE_TYPES.has(col.type));
    if (text.length) {
      return {
        code: 3,
        out: `refused: on ${prd} only aggregates leave (numbers, booleans, dates and times), and ${text.map((col) => `${col.name} (type ${col.type})`).join(", ")} ${text.length === 1 ? "is" : "are"} not. Nothing was returned. Count, sum or group by a numeric code instead.`,
      };
    }
  }
  const lines = [JSON.stringify(kept.map((col) => col.name))];
  let bytes = lines[0].length;
  let cut = rows.length > cap ? `cut at ${cap} rows` : "";
  for (const row of rows.slice(0, cap)) {
    const line = JSON.stringify(kept.map((col) => shown(row[col.name])));
    if (bytes + line.length > BYTES) {
      cut = `cut at ${lines.length - 1} rows, ${BYTES / 1024} KB`;
      break;
    }
    bytes += line.length;
    lines.push(line);
  }
  const notes = [`${lines.length - 1} row(s) in ${ms} ms${cut ? `, ${cut}` : ""}`, ...(dropped.length ? [`dropped as credentials: ${dropped.join(", ")}`] : [])];
  return { code: 0, out: [...lines, ...notes].join("\n") };
}

export const dbQuery: AfkTool<QueryConfig> = {
  name: "db-query",
  summary:
    "Runs one SELECT on the step's Postgres as a read-only role, through a port-forward from afk's server: a READ ONLY transaction with a timeout, rows capped, credential-named columns dropped. On prd only numbers, booleans and dates come back.",
  config: z.object({
    service: z.string().regex(/^(svc|service|pod|deployment|statefulset)\/[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/, "svc/<name>").describe("The database's service in the step's namespace: svc/postgres"),
    port: z.number().int().min(1).max(65535).default(5432),
    login: z.string().min(1).max(500).describe("A delivery secret holding the read-only role's connection URL, as `url`: never a role that can write"),
    rows: z.number().int().min(1).max(1000).default(200).describe("The most rows a call returns"),
    timeoutSeconds: z.number().int().min(1).max(60).default(15),
  }),
  needs: "kubernetes",
  credential: "scoped",
  args: (c) => ({
    sql: arg("string", "One SELECT (or WITH, TABLE, VALUES)", { required: true }),
    limit: arg("integer", `At most this many rows, up to ${c.rows}`),
  }),
  describe: (c) => [`one SELECT on ${c.service}:${c.port} as the role in ${c.login}, read only, ${c.timeoutSeconds}s, at most ${c.rows} rows; on prd, numbers, booleans and dates only`],
  async run(r: AfkRun<QueryConfig>): Promise<AfkResult> {
    const c = r.config;
    let statement: string;
    try {
      statement = readStatement(String(r.args.sql ?? ""));
    } catch (e) {
      return { code: 1, out: e instanceof Error ? e.message : String(e) };
    }
    const cap = Math.min(c.rows, typeof r.args.limit === "number" && r.args.limit > 0 ? r.args.limit : c.rows);
    const login = await readDeliverySecret(c.login);
    const raw = login.url ?? login.value;
    if (!raw || !/^postgres(ql)?:\/\//.test(raw)) return { code: 1, out: `${c.login} holds no postgres:// URL (its field url)` };
    const forward = await portForward({ context: r.place.context!, namespace: r.place.namespace!, credential: r.place.credential }, c.service, c.port);
    const url = new URL(raw);
    url.hostname = "127.0.0.1";
    url.port = String(forward.port);
    const sql = postgres(url.toString(), { max: 1, connect_timeout: 15, idle_timeout: 1, prepare: false, onnotice: () => {} });
    const started = Date.now();
    try {
      const result = await sql.begin("read only", async (tx) => {
        await tx.unsafe(`SET LOCAL statement_timeout = '${c.timeoutSeconds}s'`);
        return tx.unsafe(`SELECT * FROM (\n${statement}\n) AS q LIMIT ${cap + 1}`);
      });
      const columns = (result.columns ?? []).map((col) => ({ name: col.name, type: col.type }));
      return shapeResult(columns, [...result] as Record<string, unknown>[], cap, r.opsOnly ? r.place.step : null, Date.now() - started);
    } catch (e) {
      return { code: 1, out: `the query failed: ${e instanceof Error ? e.message : String(e)}` };
    } finally {
      await sql.end({ timeout: 2 }).catch(() => {});
      forward.close();
    }
  },
};
