import type { EnvLogsResult } from "./cells/types";
import { SCAN_LINES } from "./cell-read";
import { MAX_BYTES, MAX_LINES, MAX_MINUTES, personMasker, YIELD_EVERY } from "./hub-log";
import { redactText, type Rules } from "./redaction";

/**
 * A Do's or its Verify's own copy's log (AFK-13434), as `read_copy_log`
 * reads it: the copy's pods' lines, which its cell's agent reads as its own
 * account (`env-logs`), since the copy's hub writes to a pipe no exec can
 * read back. Whose copy it is, `copy-holder.ts` says before anything is
 * asked. Then, on read_hub_log's terms (AFK-4102) as read_cell keeps them:
 * afk's redaction rules as they are now take the secrets out of every line
 * and People is masked, a line either errors on is withheld and counted in
 * `dropped`, and the text filter runs on the line as it is returned, never
 * in the cell on the raw line, so a filter can't ask whether a secret is in
 * the log. Without the rules or the people, nothing is asked.
 */

/** The record's tool name, as run_in_copy's is: no declared tool's name has a colon. */
export const COPY_LOG_TOOL = "afk:read_copy_log";
/**
 * The window, the lines answered and the lines the agent reads from each
 * container are read_hub_log's and read_cell's own, taken from them rather
 * than copied: a copy's log is read as the hub's is, and the agent holds
 * every log read to read_cell's `SCAN_LINES` (`CELL_READ_LINES`, which a test
 * of `env-logs` runs on this value).
 */
export { MAX_LINES, MAX_MINUTES, SCAN_LINES };
/**
 * The most a stretch of cleaning runs before it yields to the event loop
 * (AFK-4102's masking is quadratic on a long run of an email's characters,
 * about 60 ms on an 8 KiB line), so a 2 MiB answer never holds the server's
 * thread near `AFK_STALL_MS`'s 500 ms. `YIELD_EVERY` lines bounds it too.
 */
export const YIELD_MS = 20;
/** What an agent from before AFK-13434 gives, said on its answer. */
export const OLDER_AGENT =
  "this cell's agent predates AFK-13434: it gave each container's last 4,000 characters, with no timestamps and minutes not applied, until a hub delivery's self-upgrade reaches the cell";

export interface CopyLogAsk {
  environment: string;
  pod?: string;
  minutes?: number;
  lines?: number;
  grep?: string;
}

export interface CopyLogDeps {
  /** Ask the copy's cell's agent for its pods' logs. */
  ask(args: { pod?: string; sinceSeconds: number; tailLines: number }): Promise<EnvLogsResult | Record<string, unknown>>;
  rules(): Promise<Rules>;
  /** Every person's name, email, issuer and subject, push endpoint and tailnet login afk holds. */
  people(): Promise<string[]>;
}

export interface CopyLogAnswer {
  environment: string;
  lines: string[];
  /** How many matched beyond what `lines` and `MAX_BYTES` let through, oldest dropped. */
  cut: number;
  /** What the cell read past its most and never sent, and each `pod/container` whose scan stopped at `SCAN_LINES`. */
  unread?: { lines: number; containers: string[] };
  redacted: number;
  masked: number;
  dropped: number;
  errors: { where: string; error: string }[];
  older?: string;
}

const clamp = (n: number | undefined, lo: number, hi: number, d: number) => Math.max(lo, Math.min(hi, Math.round(n ?? d)));

/** An older agent's `── <pod>/<container> ──` line. */
const HEADER = /^── (.+)\/([^/]+) ──$/;

/** Whether a pod's lines are wanted: every pod's where none is named. */
const wanted = (name: string, pod: string | null) => !pod || name.includes(pod);

/** An older agent's answer as lines like a new one's, `<pod>/<container>` first, of the pods whose name holds `pod`. */
function olderLines(lines: unknown[], pod: string | null): string[] {
  const out: string[] = [];
  let where: { pod: string; container: string } | null = null;
  for (const raw of lines) {
    const l = String(raw);
    const head = HEADER.exec(l);
    if (head) where = { pod: head[1], container: head[2] };
    else if (where && wanted(where.pod, pod)) out.push(`${where.pod}/${where.container} ${l}`);
  }
  return out;
}

/** What a cell's agent answered, as a new agent gives it: an older one's lines read as above, with nothing unread or failed said. */
function answerOf(got: EnvLogsResult | Record<string, unknown>, pod: string | null): EnvLogsResult & { older: boolean } {
  if (got.logs === true) return { ...(got as EnvLogsResult), older: false };
  return { logs: true, lines: olderLines(Array.isArray(got.lines) ? got.lines : [], pod), cut: 0, scanFull: [], errors: [], older: true };
}

/** Redaction then People masking of a text, counting both, and null where either errors on it, so the text is withheld. */
function cleaner(rules: Rules, people: string[]) {
  const mask = personMasker(people);
  const counts = { redacted: 0, masked: 0, dropped: 0 };
  const clean = (text: string): string | null => {
    try {
      const r = redactText(text, rules);
      const m = mask(r.text);
      counts.redacted += r.count;
      counts.masked += m.count;
      return m.text;
    } catch {
      counts.dropped++;
      return null;
    }
  };
  /** Each text cleaned, those withheld left out, yielding every `YIELD_EVERY` texts or `YIELD_MS`, whichever comes first. */
  const each = async <T>(items: T[], one: (item: T) => T | null): Promise<T[]> => {
    const out: T[] = [];
    let since = performance.now();
    for (let i = 0; i < items.length; i++) {
      if (i % YIELD_EVERY === YIELD_EVERY - 1 || performance.now() - since >= YIELD_MS) {
        await new Promise((r) => setImmediate(r));
        since = performance.now();
      }
      const c = one(items[i]);
      if (c !== null) out.push(c);
    }
    return out;
  };
  return { clean, each, counts };
}

/** The newest `lines` of `out`, within `MAX_BYTES`. */
function newest(out: string[], lines: number): string[] {
  const kept: string[] = [];
  let bytes = 0;
  for (let i = out.length - 1; i >= 0 && kept.length < lines; i--) {
    const size = Buffer.byteLength(out[i]) + 1;
    if (bytes + size > MAX_BYTES) break;
    bytes += size;
    kept.push(out[i]);
  }
  return kept.reverse();
}

/** A text the call names, trimmed, or null for none. */
const named = (text: string | undefined) => text?.trim() || null;

/** What the cell answered, cleaned: its lines through `clean` then the filter, and what it left unread or couldn't read. */
async function cleaned(answer: EnvLogsResult, grep: string | null, c: ReturnType<typeof cleaner>) {
  // The filter reads each line as it is returned, after redaction and masking.
  const out = (await c.each(answer.lines.map(String), c.clean)).filter((l) => !grep || l.toLowerCase().includes(grep));
  const errors = await c.each(answer.errors, (e) => {
    const [where, error] = [c.clean(String(e.where)), c.clean(String(e.error))];
    return where === null || error === null ? null : { where, error };
  });
  const containers = await c.each(answer.scanFull.map(String), c.clean);
  const lines = Math.max(0, Math.round(Number(answer.cut) || 0));
  return { out, errors, unread: lines || containers.length ? { unread: { lines, containers } } : {} };
}

export async function readCopyLog(ask: CopyLogAsk, deps: CopyLogDeps): Promise<CopyLogAnswer> {
  const minutes = clamp(ask.minutes, 1, MAX_MINUTES, 60);
  const grep = named(ask.grep)?.toLowerCase() ?? null;
  const pod = named(ask.pod);
  // Fail closed (AFK-4102): without the rules and the people to mask, nothing is asked.
  const [rules, people] = await Promise.all([deps.rules(), deps.people()]);
  const got = await deps.ask({ ...(pod ? { pod } : {}), sinceSeconds: minutes * 60, tailLines: SCAN_LINES });
  if ("missing" in got && typeof got.missing === "string") throw new Error(`${ask.environment} has no namespace in its cell: it may have ended`);
  const answer = answerOf(got, pod);
  const c = cleaner(rules, people);
  const { out, errors, unread } = await cleaned(answer, grep, c);
  const kept = newest(out, clamp(ask.lines, 1, MAX_LINES, 100));
  return { environment: ask.environment, lines: kept, cut: out.length - kept.length, ...unread, ...c.counts, errors, ...(answer.older ? { older: OLDER_AGENT } : {}) };
}
