import { hostname } from "node:os";
import { format } from "node:util";
import { makeRules, redactText, redactValue, type Rules } from "./redaction.ts";
import { requestNote } from "./request-note.ts";

/**
 * afk's server log (AFK-2224): every line the server writes, through
 * `log.info`, `log.warn` and `log.error`, each naming the module it comes
 * from. No server code calls `console` but this (`console-calls.guard.ts`).
 *
 * - **JSON where a cluster reads it.** With `AFK_LOG_FORMAT=json`, which the
 *   hub and cell charts set, each line is one JSON object: `time`, `level`,
 *   `module`, `message`, `replica` (the pod, else the host), `request` (the
 *   id of the request being served, where there is one), and the call's own
 *   fields beside them, the logger's winning a clash. An error goes as
 *   `error: {name, message, stack}`.
 * - **Plain elsewhere:** `[afk] <module>: <message>`, the call's fields after
 *   it and an error's stack below, as a Mac tier, a dev server and
 *   an environment's pods' logs have always read.
 * - **Redacted as written** (AFK-994), with the rules as last gathered
 *   (`redaction-rules.ts`), or the patterns alone before the first: a log
 *   line never waits on the store for them, and leaves afk as soon as a log
 *   agent collects it.
 *
 * The request id is the one `route-timings.ts` gives each request's note and
 * returns in its `x-request-id` header. The cell agent keeps a logger of its
 * own with the same fields (`cell-agent/agent.mts`), since its chart ships
 * only its own files.
 */

export type Level = "info" | "warn" | "error";

/** A call's own fields: anything JSON can carry, and errors, which go as their name, message and stack. */
export type Fields = Record<string, unknown>;

/** The fields every JSON line carries, which a call's own never displace. */
export const LINE_FIELDS = ["time", "level", "module", "message", "replica", "request"] as const;

/** The replica a line comes from: the pod a chart names, else the host. */
export const REPLICA = process.env.POD_NAME || hostname();

const g = globalThis as typeof globalThis & {
  __afkRedactionRules?: { rules: Rules };
  __afkLogPatterns?: Rules;
};

/** The rules a line is redacted with: those `redaction-rules.ts` last gathered, never gathered here. */
function rules(): Rules {
  return g.__afkRedactionRules?.rules ?? (g.__afkLogPatterns ??= makeRules([]));
}

function json(): boolean {
  return process.env.AFK_LOG_FORMAT === "json";
}

function errorOf(e: Error): { name: string; message: string; stack?: string } {
  return { name: e.name, message: e.message, ...(e.stack ? { stack: e.stack } : {}) };
}

/** A value as JSON can carry it: an error as its parts, a bigint as a string, anything else as JSON reads it. */
function plain(v: unknown): unknown {
  if (v instanceof Error) return errorOf(v);
  if (typeof v === "bigint") return String(v);
  return v;
}

/**
 * One line, as it is written: JSON or plain, redacted where `rules` are given.
 * A JSON line's values are redacted before it is written as JSON, so a
 * secret's placeholder can never break the line's quoting.
 */
export function formatLine(
  level: Level,
  module: string,
  message: string,
  fields: Fields | undefined,
  opts: { json: boolean; now?: Date; request?: string; rules?: Rules },
): string {
  const request = opts.request;
  if (opts.json) {
    const own: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields ?? {})) if (v !== undefined) own[k] = v;
    const ours = { time: (opts.now ?? new Date()).toISOString(), level, module, message, replica: REPLICA, ...(request ? { request } : {}) };
    let line: Record<string, unknown>;
    try {
      // As JSON reads it, errors as their parts, so redaction reaches every string.
      line = JSON.parse(JSON.stringify({ ...own, ...ours }, (_k, v) => plain(v)));
    } catch {
      // A cycle in a field: the line still goes, without the call's own fields.
      line = ours;
    }
    return JSON.stringify(opts.rules ? redactValue(line, opts.rules).value : line);
  }
  let out = `[afk] ${module}: ${message}`;
  let err: Error | null = null;
  for (const [k, v] of Object.entries(fields ?? {})) {
    if (v === undefined) continue;
    if (v instanceof Error && !err) {
      err = v;
      continue;
    }
    out += ` ${k}=${typeof v === "string" ? v : format("%o", plain(v))}`;
  }
  if (err) out += `\n${err.stack ?? `${err.name}: ${err.message}`}`;
  return opts.rules ? redactText(out, opts.rules).text : out;
}

/** Write one line, redacted, to stdout or stderr as its level says. */
function write(level: Level, module: string, message: string, fields?: Fields): void {
  const line = formatLine(level, module, message, fields, { json: json(), request: requestNote()?.id, rules: rules() });
  (level === "info" ? process.stdout : process.stderr).write(line + "\n");
}

/**
 * The fields of a call that has only an error or some other thrown value to
 * add: `{ error }`, so a caught value goes as one argument whatever it is.
 */
function fieldsOf(extra: Fields | unknown): Fields | undefined {
  if (extra === undefined) return undefined;
  if (extra instanceof Error) return { error: extra };
  if (extra && typeof extra === "object" && !Array.isArray(extra)) return extra as Fields;
  return { error: typeof extra === "string" ? extra : format("%o", extra) };
}

/** Words a line says that something went wrong in: what `log.said` reads a sweep's one kind of line by. */
const WENT_WRONG = /\b(failed|could not|couldn't|wasn't|didn't|refused)\b/;

export const log = {
  info(module: string, message: string, fields?: Fields | unknown): void {
    write("info", module, message, fieldsOf(fields));
  },
  warn(module: string, message: string, fields?: Fields | unknown): void {
    write("warn", module, message, fieldsOf(fields));
  },
  error(module: string, message: string, fields?: Fields | unknown): void {
    write("error", module, message, fieldsOf(fields));
  },
  /**
   * For a sweep that hands every line it has to one `(msg) => void`, what it
   * did and what failed alike: each line at error where it says something
   * went wrong, and at info otherwise.
   */
  said(module: string): (message: string) => void {
    return (message) => write(WENT_WRONG.test(message) ? "error" : "info", module, message);
  },
};

const c = globalThis as typeof globalThis & { __afkConsoleRouted?: boolean };

/**
 * With `AFK_LOG_FORMAT=json`, route what still writes through `console` — Next
 * itself and the libraries afk loads, since afk's own code never does — into
 * the log as module `console`, so every line a cluster collects is JSON and
 * redacted. Once per process, from `instrumentation.ts`; plain elsewhere,
 * where `console` already writes plain lines.
 */
export function routeConsole(): void {
  if (!json() || c.__afkConsoleRouted) return;
  c.__afkConsoleRouted = true;
  const to = (level: Level) => (...args: unknown[]) => write(level, "console", format(...args));
  console.log = to("info");
  console.info = to("info");
  console.debug = to("info");
  console.warn = to("warn");
  console.error = to("error");
  console.trace = to("error");
}
