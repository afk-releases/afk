/**
 * The relays in a file's text, and whether each passes an upstream break on
 * (rule 2.31 of the Verification standard, AFK-10629).
 *
 * A relay is a handler that writes an upstream answer's status into its own
 * answer and pipes the upstream body into it: `writeHead(<r>.statusCode`,
 * followed within {@link PIPE_LINES} lines by `<r>.pipe(` or
 * `pipeline(<r>, <res>`. A relay that writes a fixed status rather than the
 * upstream's, such as the cell agent's tree relay (`up.pipe(res)` after
 * `writeHead(200`), is outside it, since rule 2.31's relay is read by the
 * status it copies.
 *
 * Each relay passes a break on by two routes:
 * - **closes**: where the upstream answer closes incomplete, its client's
 *   answer is destroyed: a `close` listener on `<r>` that reads
 *   `<r>.complete` and calls `.destroy(`, an `error` listener on `<r>` that
 *   calls `.destroy(` (Node raises the break there once one listens), or a
 *   `pipeline(<r>, <res>, cb)` whose callback calls `.destroy(`.
 * - **resets**: where the upstream request errs once the headers are out, the
 *   client's answer is destroyed rather than ended or written to: within
 *   {@link ERROR_LINES} lines after the pipe, an `error` listener that reads
 *   `headersSent` and calls `.destroy(`, or calls a function the same file
 *   defines that does (each forwarder's `refuse`).
 *
 * It reads text, never syntax, so the forwarders a file holds as strings to
 * run elsewhere (`cell-agent/templates.mts`, a chart's `node -e`) count too.
 */

/** How far after `writeHead(<r>.statusCode` the pipe may come for the handler to be a relay. */
export const PIPE_LINES = 30;
/** How far after the pipe the upstream request's `error` listener may sit. */
export const ERROR_LINES = 40;
/** How many lines of a listener or a function's definition are read as its body. */
const BODY_LINES = 12;

export interface Relay {
  /** The 1-based line of its `writeHead(<r>.statusCode`. */
  line: number;
  /** The upstream answer's name, `<r>`. */
  answer: string;
  closes: boolean;
  resets: boolean;
}

const escape = (s: string) => s.replace(/[$]/g, "\\$&");

/** The text from line `from` (0-based), `count` lines of it. */
const span = (lines: string[], from: number, count: number) => lines.slice(Math.max(0, from), from + count).join("\n");

/**
 * The text from `at` up to where the brackets opened after it close again, at
 * most {@link BODY_LINES} lines: a call's or a definition's whole body, never
 * the code after it.
 */
function bodyFrom(text: string, at: number): string {
  let end = at;
  for (let n = 0; n <= BODY_LINES && end >= 0; n++) end = text.indexOf("\n", end + 1);
  if (end < 0) end = text.length;
  let depth = 0;
  for (let k = at; k < end; k++) {
    const step = DEPTH[text[k]!];
    if (step && (depth += step) <= 0) return text.slice(at, k + 1);
  }
  return text.slice(at, end);
}

/** Each function the text defines by name, with its body: several where it defines one name more than once. */
function definitions(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const m of text.matchAll(/(?:\bfunction\s+([A-Za-z_$][\w$]*)\s*\(|\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\()/g)) {
    const name = (m[1] ?? m[2])!;
    // Its parameters close before its body opens, so the body is read from where they end: an arrow's from the arrow.
    const params = bodyFrom(text, m.index);
    const arrow = m[2] ? /^\s*(?::[^=]*)?=>/.exec(text.slice(m.index + params.length)) : null;
    // A `const` whose parentheses are no arrow's parameters defines no function.
    if (m[2] && !arrow) continue;
    const from = m.index + params.length + (arrow?.[0].length ?? 0);
    out.set(name, [...(out.get(name) ?? []), params + bodyFrom(text, from)]);
  }
  return out;
}

/** How each bracket moves the depth `bodyFrom` counts. */
const DEPTH: Record<string, number> = { "(": 1, "{": 1, ")": -1, "}": -1 };

const breaksAfterHeaders = (body: string) => body.includes("headersSent") && body.includes(".destroy(");

/** Every relay in `text`, with whether it passes a break on by each route. */
export function relaysIn(text: string): Relay[] {
  const lines = text.split("\n");
  let defs: Map<string, string[]> | null = null;
  const out: Relay[] = [];
  lines.forEach((line, i) => {
    const head = /writeHead\(\s*([A-Za-z_$][\w$]*)\.statusCode\b/.exec(line);
    if (!head) return;
    const r = head[1]!;
    const piped = new RegExp(`\\b${escape(r)}\\.pipe\\(|\\bpipeline\\(\\s*${escape(r)}\\s*,`);
    let pipe = -1;
    for (let j = i; j <= Math.min(lines.length - 1, i + PIPE_LINES); j++) {
      if (piped.test(lines[j]!)) {
        pipe = j;
        break;
      }
    }
    if (pipe < 0) return;
    // Route 1, read around the response callback: from just before the head to just after the pipe.
    const around = span(lines, i - 5, pipe - i + 16);
    const listeners = (event: string) => [...around.matchAll(new RegExp(`\\b${escape(r)}\\.(?:once|on)\\(\\s*["']${event}["']`, "g"))].map((m) => bodyFrom(around, m.index));
    const closeGuard = listeners("close").some((body) => body.includes(`${r}.complete`) && body.includes(".destroy("));
    const errorGuard = listeners("error").some((body) => body.includes(".destroy("));
    const pipelineGuard = [...around.matchAll(new RegExp(`\\bpipeline\\(\\s*${escape(r)}\\s*,`, "g"))].some((m) => bodyFrom(around, m.index).includes(".destroy("));
    // Route 2, read after the pipe, where the upstream request's listeners sit.
    const after = span(lines, pipe, ERROR_LINES + 1);
    const resets = [...after.matchAll(/\.(?:once|on)\(\s*["']error["']/g)].some((m) => {
      const body = bodyFrom(after, m.index);
      if (breaksAfterHeaders(body)) return true;
      defs ??= definitions(text);
      return [...body.matchAll(/\b([A-Za-z_$][\w$]*)\(/g)].some((c) => (defs!.get(c[1]!) ?? []).some(breaksAfterHeaders));
    });
    out.push({ line: i + 1, answer: r, closes: closeGuard || errorGuard || pipelineGuard, resets });
  });
  return out;
}
