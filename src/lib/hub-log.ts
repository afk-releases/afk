import { redactText, type Rules } from "./redaction";

/**
 * The hub server's own log, as product afk's sessions read it (AFK-4064):
 * the lines its pods wrote, leader's and standby's, each marked with its
 * pod and which it is, in time order across them. Read by afk's server as
 * its own service account, whose Role in its namespace allows `get` on
 * `pods/log` and nothing more, so it finds its pods by the presence rows
 * each server keeps (`notePod`), never by listing them. No session holds
 * any of it.
 *
 * A pod whose server restarted in it (AFK-6145) is read twice: its live
 * container and its previous one, which holds the lines up to the end the
 * restart followed, until the pod is next replaced. Those lines are marked
 * `previous` after the pod, and go through everything the live lines do.
 *
 * Before a line leaves the server, the Security lead's terms (AFK-4102 on
 * AFK-4064): afk's redaction rules as they are now take its secrets out,
 * and then People is masked, every email address, tailnet login and push
 * endpoint by pattern and every name, email, sign-in issuer and subject,
 * push endpoint and tailnet login afk holds by exact match, each as
 * `[person]`. A line either errors on is dropped, never passed on. The text
 * filter runs on the line as it would be returned, so a filter can't ask
 * whether a secret is in the log.
 *
 * afk-pg's own log (AFK-8118), where a call asks for `afk-pg`: the
 * `postgres` container of each instance the afk-pg-disk reader names, so a
 * statement Postgres cancelled or failed can be named, read through the same
 * Role. On the Security lead's terms (AFK-8817), each line is a
 * CloudNativePG JSON record, parsed, and only its severity, SQLSTATE,
 * message and statement text are kept, after the line's timestamp: DETAIL,
 * HINT, context, user, database, application and client address are gone
 * before the redaction and masking above run on what is left. Beside them,
 * on the Security lead's terms for AFK-13902, the instance manager's two
 * liveness lines, so a primary's kill for isolation can be read: only its
 * level, message, `apiServerErr` and error are kept. Any other line, or one
 * that doesn't parse, is dropped and counted.
 */

export const MAX_MINUTES = 24 * 60;
export const MAX_LINES = 500;
/** Most bytes returned, the newest kept. */
export const MAX_BYTES = 256 * 1024;
/** Lines redacted between yields to the event loop, so a big read never holds the server's thread for long. */
export const YIELD_EVERY = 1_000;
/**
 * The most a stretch of cleaning runs before it yields to the event loop
 * (AFK-13449), so a read of long lines never holds the server's thread near
 * `AFK_STALL_MS`'s 500 ms. `YIELD_EVERY` lines bounds it too.
 */
export const YIELD_MS = 20;
/** Most lines read from each pod, newest first: the window's older lines past it are not read, and `scanned` says so. */
export const SCAN_LINES = 20_000;

export const PERSON = "[person]";
/** The mark after its pod on a line from a pod's previous container (AFK-6145). */
export const PREVIOUS = "previous";
/** The mark on afk-pg's lines, in place of a server's role (AFK-8118). */
export const AFK_PG = "afk-pg";

export interface HubPod {
  pod: string;
  role: "leader" | "standby" | typeof AFK_PG;
}

/** Each pod's container whose log is read: the server's, or Postgres's in an afk-pg instance. */
export type HubLogContainer = "afk" | "postgres";

export interface HubLogDeps {
  /** This hub's server pods, live, and which leads; empty where this afk is not a hub. */
  pods(): Promise<HubPod[]>;
  /** afk-pg's instances, as the afk-pg-disk reader names them; empty where none is named. */
  pgPods(): Promise<string[]>;
  /** One pod's container's log since `sinceSeconds` ago, at most `tailLines` of its newest, each line led by its timestamp. */
  read(pod: string, sinceSeconds: number, tailLines: number, container: HubLogContainer): Promise<string>;
  /** The same of its previous container, where it restarted; empty where it never did. */
  previous(pod: string, sinceSeconds: number, tailLines: number, container: HubLogContainer): Promise<string>;
  rules(): Promise<Rules>;
  /** Every person's name, email, issuer and subject, push endpoint and tailnet login afk holds. */
  people(): Promise<string[]>;
}

export interface HubLogAsk {
  minutes?: number;
  lines?: number;
  grep?: string;
  pod?: "leader" | "standby" | "both" | typeof AFK_PG;
}

export interface HubLogPod extends HubPod {
  /** Lines read from it in the window, before the filter. */
  read: number;
  /** Its window held more than `SCAN_LINES`, so its oldest weren't read. */
  scanned?: true;
  error?: string;
  /** Lines read from its previous container in the window (AFK-6145), where it has one. */
  previous?: number;
  previousScanned?: true;
  previousError?: string;
}

export interface HubLogResult {
  pods: HubLogPod[];
  lines: string[];
  /** How many matched beyond what `lines` and `MAX_BYTES` let through, oldest dropped. */
  cut: number;
  redacted: number;
  masked: number;
  /** Lines the redactor or the masking errored on, and afk-pg lines that are neither a Postgres record nor a liveness line, so withheld. */
  dropped: number;
}

/**
 * By pattern, after `@` (each sticky, read from just past it): an email's
 * domain, and a tailnet login's provider (`name@github`). What stands before
 * the `@` is a run of `LOCAL` characters and exact names, found by `maskAts`.
 */
const AT_PATTERNS = [/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/y, /(?:github|passkey)\b/y];
/** By pattern: a push service's endpoint. */
const ENDPOINT = /https:\/\/(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9.-]*\.notify\.windows\.com)\/[^\s"'\\]*/g;
/** Below this an exact name would mask ordinary words. */
const MIN_PERSON = 3;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A character an email's local part or a tailnet login's name is a run of. */
const LOCAL = /[A-Za-z0-9._%+-]/;

/**
 * `text` with each `<local>@<after>` replaced by `mark(local)`, exactly as
 * `/<local>+@<after>/g` would replace them, `<local>` the characters `local`
 * passes, in time linear in the text (AFK-13449): that regex retries every
 * start in a run of local characters with no `@`, each scanning to the run's
 * end. Here each `@` is found once, the run before it walked back to no
 * further than the last mark's end, and `after` read from just past it;
 * neither crosses the neighbouring `@`, since neither holds one.
 */
function maskAts(text: string, after: RegExp, local: (c: string) => boolean, mark: (run: string) => string): string {
  let out = "";
  let last = 0;
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    let start = at;
    while (start > last && local(text[start - 1])) start--;
    if (start === at) continue;
    after.lastIndex = at + 1;
    if (!after.test(text)) continue;
    out += text.slice(last, start) + mark(text.slice(start, at));
    last = after.lastIndex;
  }
  return out + text.slice(last);
}

/** A private-use character `line` doesn't hold, to stand for an exact name until the addresses are read. */
function freeMark(line: string): string {
  let c = 0xe000;
  while (line.includes(String.fromCharCode(c))) c++;
  return String.fromCharCode(c);
}

/**
 * A masker for People: the exact strings afk holds, longest first, case-blind,
 * then emails and tailnet logins, then push endpoints, by pattern. An exact
 * name stands as a stand-in character until the addresses are read, and
 * counts as a local character, so an address whose local part holds a name is
 * one mark, domain and all (AFK-13535); each address counts once, however many
 * names it swallowed.
 */
export function personMasker(known: string[]): (line: string) => { text: string; count: number } {
  const keys = [...new Set(known.map((k) => k.trim()).filter((k) => k.length >= MIN_PERSON))].sort((a, b) => b.length - a.length);
  const exact = keys.length > 0 ? new RegExp(keys.map(escape).join("|"), "gi") : null;
  return (line) => {
    const name = freeMark(line);
    let names = 0;
    let count = 0;
    let text = exact ? line.replace(exact, () => (names++, name)) : line;
    const local = (c: string) => c === name || LOCAL.test(c);
    const address = (run: string) => {
      names -= run.split(name).length - 1;
      count++;
      return PERSON;
    };
    for (const after of AT_PATTERNS) text = maskAts(text, after, local, address);
    text = text.split(name).join(PERSON);
    count += names;
    text = text.replace(ENDPOINT, () => (count++, PERSON));
    return { text, count };
  };
}

/** A pause to await before each text cleaned: it yields to the event loop every `YIELD_EVERY` calls or `YIELD_MS`, whichever comes first. */
export function cleaningPause(): () => Promise<void> {
  let n = 0;
  let since = performance.now();
  return async () => {
    if (++n % YIELD_EVERY !== 0 && performance.now() - since < YIELD_MS) return;
    await new Promise((r) => setImmediate(r));
    since = performance.now();
  };
}

/** afk-pg's instances the afk-pg-disk reader named, which are its pods' names: how afk-pg's log is found without listing pods. */
export function pgInstanceNames(body: unknown): string[] {
  const instances = (body as { instances?: unknown } | null)?.instances;
  if (!Array.isArray(instances)) return [];
  const names = instances.map((i) => (i && typeof i === "object" ? (i as Record<string, unknown>).name : null));
  return [...new Set(names.filter((n): n is string => typeof n === "string" && /^[a-z0-9][a-z0-9.-]{0,252}$/.test(n)))].sort();
}

const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);

/**
 * CloudNativePG's instance manager's lines on a primary's liveness probe
 * (AFK-13902): the error as the probe fails for isolation, and the warning
 * where the API server answers but an instance's ping fails.
 */
export const PG_LIVENESS_MESSAGES = [
  "Instance connectivity error - liveness probe failing",
  "Instance connectivity error - liveness probe succeeding because the API server is reachable",
];

/**
 * A line of afk-pg's log as it may leave the server (AFK-8817): its
 * timestamp, then the record's severity, SQLSTATE, message and statement
 * text, and nothing else of it; or, for one of the instance manager's
 * liveness lines, its level, message, `apiServerErr` and error (AFK-13902).
 * Null for any other line, so dropped.
 */
export function pgRecordLine(line: string): string | null {
  const stamp = stampOf(line);
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(stamp.length).trim());
  } catch {
    return null;
  }
  const record = (parsed as { record?: unknown } | null)?.record;
  if (!record || typeof record !== "object") return pgLivenessLine(stamp, parsed);
  const r = record as Record<string, unknown>;
  const message = str(r.message);
  if (!message) return null;
  const head = [str(r.error_severity), str(r.sql_state_code)].filter(Boolean).join(" ");
  const query = str(r.query);
  return `${stamp} ${head ? `${head} ` : ""}${message}${query ? ` | statement: ${query}` : ""}`;
}

function pgLivenessLine(stamp: string, parsed: unknown): string | null {
  if (!parsed || typeof parsed !== "object") return null;
  const o = parsed as Record<string, unknown>;
  const message = str(o.msg);
  if (!message || !PG_LIVENESS_MESSAGES.includes(message)) return null;
  const fields = [message, labelled("apiServerErr", str(o.apiServerErr)), labelled("error", str(o.error) ?? str(o.err))];
  return `${stamp} ${[str(o.level)?.toUpperCase(), fields.filter(Boolean).join(" | ")].filter(Boolean).join(" ")}`;
}

const labelled = (name: string, value: string | null) => (value ? `${name}: ${value}` : undefined);

const clamp = (n: number | undefined, lo: number, hi: number, d: number) => Math.max(lo, Math.min(hi, Math.round(n ?? d)));

/** What a log line's leading timestamp says, for the merge; a line without one sorts as it came. */
function stampOf(line: string): string {
  const sp = line.indexOf(" ");
  return sp > 0 ? line.slice(0, sp) : "";
}

export async function readHubLog(ask: HubLogAsk, deps: HubLogDeps): Promise<HubLogResult> {
  const minutes = clamp(ask.minutes, 1, MAX_MINUTES, 60);
  const lines = clamp(ask.lines, 1, MAX_LINES, 100);
  const want = ask.pod ?? "both";
  const grep = ask.grep?.trim().toLowerCase() || null;
  const pg = want === AFK_PG;
  let pods: HubPod[];
  if (pg) {
    pods = (await deps.pgPods()).map((pod) => ({ pod, role: AFK_PG }));
    if (pods.length === 0) throw new Error("no afk-pg instance is named here: off a hub, or where the afk-pg-disk reader isn't named or answered none, there is no afk-pg log to read");
  } else {
    const all = await deps.pods();
    if (all.length === 0) throw new Error("this afk is a dev server, not a hub, so it has no server pods' log to read: read its own terminal");
    pods = all.filter((p) => want === "both" || p.role === want);
    if (pods.length === 0) throw new Error(`this hub has no ${want} server running now`);
  }
  const container: HubLogContainer = pg ? "postgres" : "afk";
  // Fail closed (AFK-4102): without the people to mask, nothing goes out.
  const [rules, people] = await Promise.all([deps.rules(), deps.people()]);
  const mask = personMasker(people);

  let redacted = 0;
  let masked = 0;
  let dropped = 0;
  const out: HubLogPod[] = [];
  const kept: { stamp: string; line: string }[] = [];
  const pause = cleaningPause();
  const take = async (p: HubPod, raw: string, previous: boolean) => {
    const read = raw.split("\n").filter((l) => l.length > 0);
    for (let i = 0; i < read.length; i++) {
      await pause();
      const l = pg ? pgRecordLine(read[i]) : read[i];
      if (l === null) {
        dropped++;
        continue;
      }
      let line: string;
      try {
        const r = redactText(l, rules);
        const m = mask(r.text);
        redacted += r.count;
        masked += m.count;
        line = m.text;
      } catch {
        dropped++;
        continue;
      }
      if (grep && !line.toLowerCase().includes(grep)) continue;
      const stamp = stampOf(line);
      kept.push({ stamp, line: `${stamp} ${p.role} ${p.pod}${previous ? ` ${PREVIOUS}` : ""} ${line.slice(stamp.length).trimStart()}` });
    }
    return read.length;
  };
  for (const p of pods) {
    let entry: HubLogPod;
    try {
      const n = await take(p, await deps.read(p.pod, minutes * 60, SCAN_LINES, container), false);
      entry = { ...p, read: n, ...(n >= SCAN_LINES ? { scanned: true as const } : {}) };
    } catch (e) {
      entry = { ...p, read: 0, error: (e as Error).message };
    }
    try {
      const n = await take(p, await deps.previous(p.pod, minutes * 60, SCAN_LINES, container), true);
      if (n > 0) Object.assign(entry, { previous: n, ...(n >= SCAN_LINES ? { previousScanned: true as const } : {}) });
    } catch (e) {
      entry.previousError = (e as Error).message;
    }
    out.push(entry);
  }
  kept.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));
  const newest: string[] = [];
  let bytes = 0;
  for (let i = kept.length - 1; i >= 0 && newest.length < lines; i--) {
    const size = Buffer.byteLength(kept[i].line) + 1;
    if (bytes + size > MAX_BYTES) break;
    bytes += size;
    newest.push(kept[i].line);
  }
  newest.reverse();
  return { pods: out, lines: newest, cut: kept.length - newest.length, redacted, masked, dropped };
}
