/**
 * A session's side of its memory sync (AFK-657): the folder afk names with
 * `autoMemoryDirectory`, kept in step with afk's store.
 *
 * At start the folder is filled from the store before the CLI is spawned, so
 * the `MEMORY.md` it loads is current. After every tool call that can write a
 * file, the folder is compared with what was last synced: what changed is
 * pushed, and what the store changed since is written back, so a session also
 * sees what its peers wrote. Nothing is lost to a missed call: a change not
 * yet pushed is still a change at the next one.
 *
 * Most tool calls change nothing here, so a call with nothing to push makes
 * no exchange at all unless a minute has passed since the last (AFK-726); a
 * peer's write still arrives at the latest by each turn's end, which always
 * exchanges. An exchange asks only for what changed since the version it last
 * saw, so it costs the store one read however many files the owner holds.
 *
 * A change is measured against the folder's baseline (AFK-1886): a hash of
 * each file as the folder last exchanged it, kept in the folder beside the
 * files and written after every exchange, so a runner that starts on a folder
 * it did not fill (a pod's own disk after a resume, a Mac folder its peers
 * share) pushes only what changed there since, and takes the store's copy of
 * the rest. A folder with no baseline, or one that cannot be read, is taken as
 * unchanged since its last exchange: the store wins every file it holds, and a
 * file only the folder holds is kept and pushed at the next exchange.
 *
 * An exchange that fails is told (AFK-3937): to the session, in the next
 * hook's answer, once for each spell of failures and once more when one
 * works again, and to whoever the caller names, the runner's outbox, so the
 * session's record shows it. On 30 Oct 2026 every exchange of AFK-3908's
 * runner failed for two hours with nothing told anyone but the pod's own
 * stderr, which went with the pod, and the next ops manager started from a
 * note three hours old. While a spell lasts the sync tries again on a timer
 * of its own, so it ends within one try of the store answering, idle session
 * or not; and a spell of a server that is away is told only once it outlasts
 * {@link MEMORY_TELL_AFTER_MS}, so a cell agent's upgrade gap is told to
 * nobody (AFK-8564).
 *
 * Only `*.md` at the folder's top level is synced, and `MEMORY.md` never goes
 * up: it is generated from each file's frontmatter, here from the files this
 * side holds (by the server for a runner from before), so two sessions never
 * write the one shared file at once.
 *
 * The runner runs this file under node's type stripping, so only erasable
 * TypeScript here, and imports carry their `.ts`.
 */
import type { HookCallbackMatcher, Options } from "@anthropic-ai/claude-agent-sdk";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isAfkToolCall } from "./guardrails/afk-tool-call.ts";
import type { MemoryExchange, MemoryReply } from "./runner-protocol.ts";

export const MEMORY_INDEX = "MEMORY.md";

/** The folder's baseline: a dot-name and not markdown, so the sync never carries it. */
export const MEMORY_BASELINE = ".afk-memory-baseline.json";

/** The tools whose call can leave a file changed in the folder. */
export const MEMORY_WRITE_MATCHER = "^(Write|Edit|MultiEdit|NotebookEdit|Bash)$";

/** Whether a name is one the sync carries: a top-level markdown file. */
export function isMemoryFile(name: string): boolean {
  return name.endsWith(".md") && path.basename(name) === name && !name.startsWith(".");
}

/** A file's `name` and `description`, read from its frontmatter. */
export function frontmatterOf(content: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!m) return {};
  const out: { name?: string; description?: string } = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(name|description):\s*(.*)$/.exec(line);
    if (!kv) continue;
    out[kv[1] as "name" | "description"] = unquote(kv[2].trim());
  }
  return out;
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

/**
 * What the CLI loads of `MEMORY.md`: its first 200 lines or 25 KB, whichever
 * comes first, and nothing past that point, without saying so (AFK-1968). The index is kept
 * well inside both, so a session's own note of the cut never shows.
 */
export const MEMORY_INDEX_BYTES = 18_000;
export const MEMORY_INDEX_LINES = 150;

/** A description is cut to this many characters on its index line. */
export const MEMORY_DESCRIPTION_CHARS = 120;

/** Past this a memory is long-form, and what it knows belongs in a document or a todo. */
export const MEMORY_LONG_CHARS = 4_000;

/** A file's `metadata.type` (or a top-level `type`), from its frontmatter. */
export function memoryTypeOf(content: string): string | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  const type = m && /^\s*type:\s*(.*)$/m.exec(m[1]);
  return type ? unquote(type[1].trim()) || undefined : undefined;
}

/**
 * The order the index keeps memories in: the rules a session works by
 * (feedback and user) first, then references, then the rest, each newest
 * first as the caller hands them.
 */
function rankOf(content: string): number {
  const type = memoryTypeOf(content);
  return type === "feedback" || type === "user" ? 0 : type === "reference" ? 1 : 2;
}

function indexLine(file: { name: string; content: string }): string {
  const { name, description } = frontmatterOf(file.content);
  const label = (name || file.name.replace(/\.md$/, "")).replaceAll("]", "\\]");
  let text = description?.replace(/\s+/g, " ").trim() ?? "";
  if (text.length > MEMORY_DESCRIPTION_CHARS) text = `${text.slice(0, MEMORY_DESCRIPTION_CHARS - 1).trimEnd()}…`;
  return `- [${label}](${file.name})${text ? ` — ${text}` : ""}`;
}

function leftOutLine(n: number, dir?: string): string {
  const where = dir ? `this folder, ${dir}` : "the folder this index is in";
  return `- …and ${n} older ${n === 1 ? "memory" : "memories"} not listed here. Each is a file in ${where}: find one by name with \`ls\` or by what it says with \`grep\`.`;
}

/**
 * The `MEMORY.md` the CLI loads at start: a line per file, from each file's
 * own frontmatter, and how many it left out. Generated, so no two sessions
 * ever write it; a session's own edit to it is overwritten at its next sync.
 *
 * `files` come newest first. The index keeps inside what the CLI loads
 * (AFK-1968): feedback and user memories first, then references, then the
 * newest of the rest, each description cut short, and a last line saying how
 * many it left out and where they are. Both callers hand the same order,
 * so a runner and the server keep the same lines.
 */
export function memoryIndexOf(files: { name: string; content: string }[], dir?: string): { text: string; listed: number; leftOut: number } {
  const ranked = files
    .filter((f) => f.name !== MEMORY_INDEX)
    .map((f, i) => ({ f, i, rank: rankOf(f.content) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i);
  const lines: string[] = [];
  let bytes = 0;
  for (let k = 0; k < ranked.length; k++) {
    const line = indexLine(ranked[k].f);
    const size = Buffer.byteLength(line, "utf8") + 1;
    // Room is kept for the last line wherever one more would not fit.
    const rest = ranked.length - k - 1;
    const tail = rest > 0 ? Buffer.byteLength(leftOutLine(rest + 1, dir), "utf8") + 1 : 0;
    if (lines.length + 1 + (rest > 0 ? 1 : 0) > MEMORY_INDEX_LINES || bytes + size + tail > MEMORY_INDEX_BYTES) break;
    lines.push(line);
    bytes += size;
  }
  const leftOut = ranked.length - lines.length;
  if (leftOut > 0) lines.push(leftOutLine(leftOut, dir));
  return { text: lines.length > 0 ? `${lines.join("\n")}\n` : "", listed: ranked.length - leftOut, leftOut };
}

/** The index's text alone: see {@link memoryIndexOf}. */
export function memoryIndex(files: { name: string; content: string }[], dir?: string): string {
  return memoryIndexOf(files, dir).text;
}

/**
 * What a session that just pushed memory is told (AFK-1968): a memory it
 * wrote is long-form, or the index has no room for every memory. Null when
 * neither. It warns and never refuses.
 */
export function memoryWarning(pushed: { name: string; content: string }[], index: { listed: number; leftOut: number } | null): string | null {
  const long = pushed.filter((f) => f.content.length > MEMORY_LONG_CHARS);
  const parts: string[] = [];
  if (long.length > 0) {
    const named = long.map((f) => `${f.name} (${f.content.length.toLocaleString("en-GB")} characters)`).join(", ");
    parts.push(
      `Memory is for short typed facts, and ${named} ${long.length === 1 ? "is" : "are"} over ${MEMORY_LONG_CHARS.toLocaleString("en-GB")} characters. ` +
        "Move what it knows where its kind belongs: rules a role works by into that role's documents, what is true of the code into a tree document, unfinished intent into a todo. Then keep a one-line pointer here, or nothing.",
    );
  }
  if (index && index.leftOut > 0) {
    parts.push(
      `MEMORY.md has room for ${index.listed} of ${index.listed + index.leftOut} memories, so the ${index.leftOut} oldest notes don't load at a session's start. ` +
        "Delete notes whose work has closed, and fold notes on one subject together.",
    );
  }
  return parts.length > 0 ? `afk's memory sync: ${parts.join(" ")}` : null;
}

export type Exchange = (req: MemoryExchange) => Promise<MemoryReply>;

/**
 * An exchange that failed because the server is away rather than because it
 * said no (AFK-8564): it did not answer in time, or could not be reached. The
 * caller wraps its channel's own errors in it; anything else an exchange
 * throws is a refusal.
 */
export class StoreAway extends Error {}

/**
 * How long a spell of exchanges failing on a server that is away goes
 * untold, from its first failure (AFK-8564). It protects a session from
 * being sent round a todo or a document, and its page from showing memory as
 * broken, for a gap in which no session sharing the folder could exchange
 * either: a cell agent upgrading itself forwards every exchange in its cell,
 * and was away 98 s on 19 Nov 2026 and 21 s and 22 s at the two installs
 * before (AFK-7770). Five minutes covers that three times over and stays
 * inside the 10 min a hub holds a cell's runners through a gap
 * (`AGENT_GAP_MAX_MS`). What it costs: for those five minutes a session
 * writing memory nobody else can read is not told so, and a longer spell, as
 * the three hours of 30 Oct 2026, is told that much later. A refusal, a reply
 * that isn't JSON or a folder the runner can't read is never an agent gap,
 * and is told at once.
 */
export const MEMORY_TELL_AFTER_MS = 5 * 60_000;

/**
 * How long after an exchange fails the sync tries again by itself (AFK-8564),
 * while no call or turn prompts one: an idle session's spell then ends within
 * one try of the store answering, and an exchange that waits a server out
 * answers as soon as it is back.
 */
export const MEMORY_RETRY_MS = 15_000;

/** What a spell of failed exchanges, or its end, is told as (AFK-3937): `error` is the first failure's, `failures` how many. */
export interface MemoryTrouble {
  state: "failing" | "recovered";
  dir: string;
  /** When the first exchange of the spell failed. */
  since: string;
  error: string;
  failures: number;
}

/** The subtype of the message the runner sends through its outbox for a spell of failures, or its end. */
export const MEMORY_TROUBLE_SUBTYPE = "afk_memory_sync";

/**
 * What the runner puts in the session's record for a spell of failures, or
 * its end (AFK-3937): a system message of afk's own subtype, which the SDK
 * never sends, stored as the session's events are.
 */
export function memoryTroubleMessage(t: MemoryTrouble): { type: "system"; subtype: typeof MEMORY_TROUBLE_SUBTYPE } & MemoryTrouble {
  return { type: "system", subtype: MEMORY_TROUBLE_SUBTYPE, ...t };
}

/** What the session is told of a spell of failures, or of its end (AFK-3937). */
export function memoryTroubleWords(t: MemoryTrouble): string {
  if (t.state === "recovered") {
    return `afk's memory sync: it reaches the store again, after ${t.failures === 1 ? "an exchange" : `${t.failures} exchanges`} failed from ${t.since}. What you wrote meanwhile has gone up.`;
  }
  return (
    `afk's memory sync could not reach the store (${t.error}). What you change in ${t.dir} from ${t.since} is in this session's folder only, ` +
    "so a session started now would not see it. It goes up at the first exchange that works, which you will be told of. Until then, put anything another session must know where it is kept for everyone: a todo's body or a document."
  );
}

function hashOf(content: string): string {
  return createHash("sha256").update(content).digest("base64");
}

/** Each file's hash, by name. */
function hashes(files: Map<string, string>): Map<string, string> {
  return new Map([...files].map(([name, content]) => [name, hashOf(content)]));
}

/** A folder's baseline, or null where it has none or it cannot be read. */
export function readBaseline(dir: string): Map<string, string> | null {
  try {
    const parsed = JSON.parse(readFileSync(path.join(/*turbopackIgnore: true*/ dir, MEMORY_BASELINE), "utf8")) as { files?: unknown };
    if (!parsed.files || typeof parsed.files !== "object") return null;
    return new Map(Object.entries(parsed.files as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return null;
  }
}

/** A runner's baseline is written whole and renamed into place, as Mac peers share the folder. */
function writeBaseline(dir: string, files: Map<string, string>): void {
  const tmp = path.join(/*turbopackIgnore: true*/ dir, `${MEMORY_BASELINE}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify({ files: Object.fromEntries(files) }));
  renameSync(tmp, path.join(/*turbopackIgnore: true*/ dir, MEMORY_BASELINE));
}

/** How long a sync with nothing to push may go without an exchange: a peer's write is seen within it. */
export const MEMORY_PULL_MS = 60_000;

/**
 * How far before the version last seen an exchange asks from. A version is
 * the newest `updated_at` the store showed, but a write's time is drawn when
 * it starts and seen only once it commits, and a product's memory is written
 * by many sessions: one can commit behind a change already seen. A file sent
 * again unchanged writes nothing.
 */
export const MEMORY_OVERLAP_MS = 10_000;

export class MemorySync {
  readonly dir: string;
  private readonly exchange: Exchange;
  private readonly now: () => number;
  /** Each file's content as of the last exchange: what a change is measured against. */
  private known = new Map<string, string>();
  /**
   * Before this runner's first exchange, what a change is measured against
   * instead: each file's hash as the folder last exchanged it, and whether
   * that was read from the folder's baseline or taken from the folder as
   * found, for want of one. Null once an exchange has come back.
   */
  private start: { hashes: Map<string, string>; found: boolean } | null | undefined;
  /** The baseline this runner last wrote, so an unchanged one is not written again. */
  private written = "";
  /** The store's version at the last exchange, or null to be sent everything. */
  private version: string | null = null;
  /** When the last exchange came back, or 0 before one has. */
  private pulledAt = 0;
  private running: Promise<void> = Promise.resolve();
  /** The exchange asked for and not yet started, which a later ask joins. */
  private queued: { force: boolean; promise: Promise<void> } | null = null;
  /** What the last exchange that pushed a change has to tell the session, until taken. */
  private warning: string | null = null;
  /** The spell of failed exchanges under way, or null while they work (AFK-3937). */
  private failing: Omit<MemoryTrouble, "state"> | null = null;
  /** When the spell began, and whether it has been told yet: an away spell waits out {@link MEMORY_TELL_AFTER_MS} (AFK-8564). */
  private spell: { at: number; told: boolean } | null = null;
  /** The try the sync makes by itself while a spell lasts (AFK-8564). */
  private retry: ReturnType<typeof setTimeout> | null = null;
  /** A spell's start or end not yet told to the session. */
  private untold: MemoryTrouble | null = null;
  /** Told each spell's start and end as it happens, beside the session (AFK-3937). */
  onTrouble: ((trouble: MemoryTrouble) => void) | null = null;

  constructor(dir: string, exchange: Exchange, now: () => number = Date.now) {
    this.dir = dir;
    this.exchange = exchange;
    this.now = now;
  }

  /**
   * One exchange, after any already under way. With nothing to push and the
   * last exchange under a minute old it makes none, unless `force` says the
   * moment matters (start, a turn's end, the end of the run). Throws only
   * what the exchange throws.
   */
  sync(opts: { force?: boolean } = {}): Promise<void> {
    // One not yet started covers this one too, since it reads the folder as
    // it starts: so a run of calls while exchanges fail queues one more, not
    // one each (AFK-3937).
    if (this.queued) {
      this.queued.force ||= opts.force === true;
      return this.queued.promise;
    }
    const queued: { force: boolean; promise: Promise<void> } = { force: opts.force === true, promise: Promise.resolve() };
    const next = this.running
      .catch(() => {})
      .then(() => {
        if (this.queued === queued) this.queued = null;
        return this.once(queued.force);
      })
      .then(
        () => this.worked(),
        (e: unknown) => {
          this.failed(e);
          throw e;
        },
      );
    queued.promise = next;
    this.queued = queued;
    this.running = next;
    return next;
  }

  /** The spell of failures under way, if any: what a caller reads to say so. */
  get trouble(): MemoryTrouble | null {
    return this.failing ? { state: "failing", ...this.failing } : null;
  }

  private failed(e: unknown): void {
    this.tryAgain();
    if (this.failing && this.spell) {
      this.failing.failures++;
    } else {
      const error = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);
      this.failing = { dir: this.dir, since: new Date(this.now()).toISOString(), error, failures: 1 };
      this.spell = { at: this.now(), told: false };
    }
    // A server that is away is told only once it has been away past the
    // bound; a refusal at once, wherever in a spell it comes.
    if (!this.spell.told && (!(e instanceof StoreAway) || this.now() - this.spell.at >= MEMORY_TELL_AFTER_MS)) {
      this.spell.told = true;
      this.tell({ state: "failing", ...this.failing });
    }
  }

  private worked(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    if (!this.failing || !this.spell) return;
    const failing = this.failing;
    const told = this.spell.told;
    this.failing = null;
    this.spell = null;
    // A spell nobody heard of ends untold (AFK-8564).
    if (!told) return;
    // A spell the session never heard of ends untold to it; the record hears it end.
    const toldSession = this.untold === null;
    this.untold = null;
    if (toldSession) this.untold = { state: "recovered", ...failing };
    this.onTrouble?.({ state: "recovered", ...failing });
  }

  /** Stops the tries a spell makes by itself, as a run that is over wants. */
  stop(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
  }

  /** The next try while a spell lasts: one at a time, unref'd so it never holds the runner up. */
  private tryAgain(): void {
    if (this.retry) clearTimeout(this.retry);
    const retry = setTimeout(() => {
      if (this.retry === retry) this.retry = null;
      void this.sync({ force: true }).catch(() => {});
    }, MEMORY_RETRY_MS);
    (retry as { unref?: () => void }).unref?.();
    this.retry = retry;
  }

  private tell(trouble: MemoryTrouble): void {
    this.untold = trouble;
    this.onTrouble?.(trouble);
  }

  /**
   * What the session has yet to be told, once: the warning the last push
   * left (AFK-1968), and a spell of failed exchanges begun or ended
   * (AFK-3937). Null where there is nothing.
   */
  takeWarning(): string | null {
    const parts = [this.untold ? memoryTroubleWords(this.untold) : null, this.warning].filter((p): p is string => p !== null);
    this.warning = null;
    this.untold = null;
    return parts.length > 0 ? parts.join("\n\n") : null;
  }

  private local(): Map<string, string> {
    mkdirSync(this.dir, { recursive: true });
    const files = new Map<string, string>();
    for (const entry of readdirSync(/*turbopackIgnore: true*/ this.dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name === MEMORY_INDEX || !isMemoryFile(entry.name)) continue;
      files.set(entry.name, readFileSync(path.join(/*turbopackIgnore: true*/ this.dir, entry.name), "utf8"));
    }
    return files;
  }

  private write(name: string, content: string, current: string | undefined | null): void {
    if (current !== content) writeFileSync(path.join(/*turbopackIgnore: true*/ this.dir, name), content);
  }

  private readIndex(): string | null {
    try {
      return readFileSync(path.join(/*turbopackIgnore: true*/ this.dir, MEMORY_INDEX), "utf8");
    } catch {
      return null; // Not there yet.
    }
  }

  private async once(force: boolean): Promise<void> {
    // The baseline is read before the folder: a peer sharing it writes the
    // store's newer files first and its baseline after, so a folder read
    // first could be set against a newer baseline and its old copies pushed.
    const read = this.start === undefined ? readBaseline(this.dir) : null;
    const local = this.local();
    if (this.start === undefined) this.start = read ? { hashes: read, found: false } : { hashes: hashes(local), found: true };
    const start = this.start;
    const changed = start ? (name: string, content: string) => start.hashes.get(name) !== hashOf(content) : (name: string, content: string) => this.known.get(name) !== content;
    const put = [...local].filter(([name, content]) => changed(name, content)).map(([name, content]) => ({ name, content }));
    const deleted = [...(start ? start.hashes : this.known).keys()].filter((name) => !local.has(name));
    // While a spell lasts every sync exchanges: one skipped would end it without reaching the store.
    if (!force && !this.failing && put.length === 0 && deleted.length === 0 && this.now() - this.pulledAt < MEMORY_PULL_MS) return;
    const since = this.version === null ? null : new Date(Date.parse(this.version) - MEMORY_OVERLAP_MS).toISOString();
    const reply = await this.exchange({ put, delete: deleted, since });
    const next = reply.names ? this.delta(reply, local) : this.whole(reply, local);
    // Here at the last look and gone from the store since: a peer deleted it.
    // Unless the folder had no baseline: then it may never have reached the
    // store, and stays to be pushed at the next exchange.
    for (const name of local.keys()) {
      if (next.has(name) || start?.found) continue;
      try {
        unlinkSync(path.join(/*turbopackIgnore: true*/ this.dir, name));
      } catch {
        // Already gone.
      }
    }
    // The store hands names newest first, so the index keeps what the server's would.
    const index = reply.names ? memoryIndexOf([...next].map(([name, content]) => ({ name, content })), this.dir) : null;
    if (index) this.write(MEMORY_INDEX, index.text, this.readIndex());
    if (put.length > 0) this.warning = memoryWarning(put, index);
    this.known = next;
    this.start = null;
    this.pulledAt = this.now();
    const baseline = hashes(next);
    const written = JSON.stringify([...baseline]);
    if (written !== this.written) {
      writeBaseline(this.dir, baseline);
      this.written = written;
    }
  }

  /** A server from before's reply: every file, `MEMORY.md` among them. */
  private whole(reply: MemoryReply, local: Map<string, string>): Map<string, string> {
    const next = new Map<string, string>();
    for (const file of reply.files) {
      if (!isMemoryFile(file.name)) continue;
      if (file.name === MEMORY_INDEX) {
        this.write(MEMORY_INDEX, file.content, this.readIndex());
        continue;
      }
      next.set(file.name, file.content);
      this.write(file.name, file.content, local.get(file.name));
    }
    return next;
  }

  /**
   * A delta: every name the store holds, and the content of those changed
   * since. A name sent without content is one this side already holds; one
   * it does not (a write that committed further behind than the overlap)
   * leaves the version unset, so the next exchange is sent everything.
   */
  private delta(reply: MemoryReply, local: Map<string, string>): Map<string, string> {
    const sent = new Map(reply.files.filter((f) => isMemoryFile(f.name) && f.name !== MEMORY_INDEX).map((f) => [f.name, f.content]));
    const next = new Map<string, string>();
    let complete = true;
    for (const name of reply.names ?? []) {
      if (!isMemoryFile(name) || name === MEMORY_INDEX) continue;
      const content = sent.get(name) ?? this.known.get(name);
      if (content === undefined) {
        complete = false;
        continue;
      }
      next.set(name, content);
      if (sent.has(name)) this.write(name, content, local.get(name));
    }
    this.version = complete ? (reply.version ?? null) : null;
    return next;
  }
}

/** The folder a session's settings name, if afk named one. */
export function memoryDirOf(options: Pick<Options, "settings">): string | null {
  const settings = options.settings;
  if (!settings || typeof settings !== "object") return null;
  const dir = (settings as { autoMemoryDirectory?: unknown }).autoMemoryDirectory;
  return typeof dir === "string" && dir ? dir : null;
}

/**
 * A session's options with its memory synced: the folder filled now, before
 * the CLI reads it, and a PostToolUse hook that syncs after every call that
 * can write, and that tells the session when a memory it pushed is long or
 * the index has no room for every memory (AFK-1968), or when exchanges
 * start failing and when they work again (AFK-3937). A UserPromptSubmit hook
 * tells the same at the session's next prompt, where no call came first.
 * The sync comes back too, for the caller to force one at each turn's end
 * and at the end of the run, and to hand `onTrouble`. Options that name no
 * folder come back as they were. A failed sync is logged and never fails
 * the session or its tool call, and while exchanges fail a call waits on
 * none, so only the call that met the failure was held by it.
 */
export async function withMemorySync<O extends Pick<Options, "settings" | "hooks">>(
  options: O,
  exchange: Exchange,
  log: (...args: unknown[]) => void,
  onTrouble?: (trouble: MemoryTrouble) => void,
): Promise<{ options: O; sync: MemorySync | null }> {
  const dir = memoryDirOf(options);
  if (!dir) return { options, sync: null };
  const sync = new MemorySync(dir, exchange);
  sync.onTrouble = onTrouble ?? null;
  await sync.sync({ force: true }).catch((e) => log(`could not fill the memory folder ${dir}:`, e));
  const told = <E extends "PostToolUse" | "UserPromptSubmit">(hookEventName: E) => {
    // A long memory, a full index, or exchanges failing, told to the session in the hook's answer.
    const warning = sync.takeWarning();
    return warning ? { continue: true, hookSpecificOutput: { hookEventName, additionalContext: warning } } : { continue: true };
  };
  const hook: HookCallbackMatcher = {
    matcher: MEMORY_WRITE_MATCHER,
    hooks: [
      async (input) => {
        // An afk-tool call writes nothing in the folder: no sync for it (AFK-7505).
        if (isAfkToolCall((input as { tool_input?: { command?: unknown } | null }).tool_input?.command)) return told("PostToolUse" as const);
        const synced = sync.sync().catch((e) => log("could not sync memory:", e));
        if (!sync.trouble) await synced;
        return told("PostToolUse" as const);
      },
    ],
  };
  const prompt: HookCallbackMatcher = { hooks: [async () => told("UserPromptSubmit" as const)] };
  const hooks = {
    ...options.hooks,
    PostToolUse: [...(options.hooks?.PostToolUse ?? []), hook],
    UserPromptSubmit: [...(options.hooks?.UserPromptSubmit ?? []), prompt],
  };
  return { options: { ...options, hooks }, sync };
}
