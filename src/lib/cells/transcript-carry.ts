import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { MovedMark, SessionAtStop } from "../store/moved-mark";
import { saveTranscript, TRANSCRIPT_MAX_BYTES } from "./transcripts";

/**
 * Resting M5 sessions' CLI transcripts, carried into the hub's transcript
 * store at the switch (AFK-2539).
 *
 * A revive in a cell resumes from the hub's kept copy (`transcripts.ts`),
 * which a pod's runner puts there at its end. A session that rested on the
 * M5 has its transcript only under the M5's `~/.claude/projects/`, so its
 * revive in a cell would start a blank conversation. `exportTranscripts`
 * reads them on the M5 and `importTranscripts` keeps them beside the hub's
 * server, joined by a pipe (`scripts/carry-transcripts.mts`): transcripts
 * hold secrets, so they go from one server to the other and never through a
 * session, and neither half prints anything of one but its ids and size.
 *
 * The stream is frames: a JSON header line, `{session, cli, bytes, sha256}`,
 * then exactly that many bytes, and at the end `{end: n, missing, tooLarge}`,
 * the count sent and the sessions the export was given and could not send,
 * so the hub holds those by name (AFK-3342).
 * Each transcript is kept whole or not at all: one whose bytes or hash is off
 * is refused, and a stream cut short keeps only the frames that came whole.
 */

/**
 * What holds the export back (AFK-3356): it reads a transcript only once the
 * M5's board has stopped, since one carried while it still serves is
 * outgrown by later turns. `refusals` are each a line naming what stands, and
 * the export exits 1 on any: no moved mark (AFK-3354) in the store, or a
 * session the stop would have cut off (`sessionsAtStop`), which the export
 * would otherwise skip without a word. `--session` (`named`) is a
 * rehearsal's shape, on an M5 still serving, so it skips the mark with a
 * warning, and refuses only the named sessions that are live.
 */
export function exportHold(
  mark: MovedMark | null,
  atStop: SessionAtStop[],
  named: string[] | null,
): { refusals: string[]; warnings: string[] } {
  const refusals: string[] = [];
  const warnings: string[] = [];
  if (!mark && named) {
    warnings.push("⚠ no moved mark in this store, so its board may still be serving: carrying only the sessions --session names");
  } else if (!mark) {
    refusals.push("no moved mark in this store, so its board may still be serving: run the switch's stop (scripts/switch-off-m5.mts) first");
  }
  const live = named ? atStop.filter((s) => named.includes(s.id)) : atStop;
  for (const s of live) refusals.push(`${s.ref ?? s.id} (${s.status}) would lose its later turns: ${s.title}`);
  return { refusals, warnings };
}

export interface CarryHeader {
  session: string;
  cli: string;
  bytes: number;
  sha256: string;
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export function frame(session: string, cli: string, body: Buffer): Buffer {
  const header: CarryHeader = { session, cli, bytes: body.length, sha256: sha256(body) };
  return Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`), body]);
}

export const endFrame = (count: number, unsent: { missing?: string[]; tooLarge?: string[] } = {}) =>
  Buffer.from(`${JSON.stringify({ end: count, missing: unsent.missing ?? [], tooLarge: unsent.tooLarge ?? [] })}\n`);

/** Where the CLI keeps each conversation, by its id: one pass over its projects, as `transcriptPath` scans. */
export function indexTranscripts(root = path.join(/*turbopackIgnore: true*/ process.env.CLAUDE_CONFIG_DIR ?? path.join(/*turbopackIgnore: true*/ homedir(), ".claude"), "projects")): Map<string, string> {
  const found = new Map<string, string>();
  let dirs: string[];
  try {
    dirs = readdirSync(/*turbopackIgnore: true*/ root);
  } catch {
    return found;
  }
  for (const dir of dirs) {
    let files: string[];
    try {
      files = readdirSync(path.join(/*turbopackIgnore: true*/ root, dir));
    } catch {
      continue;
    }
    for (const f of files) {
      const m = /^([0-9a-f-]{36})\.jsonl$/.exec(f);
      if (!m) continue;
      const file = path.join(/*turbopackIgnore: true*/ root, dir, f);
      // The same conversation resumed under another cwd: the newest is the one the CLI writes.
      const kept = found.get(m[1]);
      if (!kept || statSync(/*turbopackIgnore: true*/ file).mtimeMs > statSync(/*turbopackIgnore: true*/ kept).mtimeMs) found.set(m[1], file);
    }
  }
  return found;
}

export interface Exported {
  sent: number;
  bytes: number;
  /** Sessions with no transcript on this disk. */
  missing: string[];
  /** Sessions whose transcript is past what the hub keeps. */
  tooLarge: string[];
}

/**
 * Each session's transcript, redacted, written as a frame. The sessions are
 * what the caller picked (`sessionsToCarry`); the redaction is the board's,
 * line by line so each line stays JSON, as a pod's runner does (AFK-1064).
 */
export async function exportTranscripts(
  sessions: { sessionId: string; cliSessionId: string }[],
  write: (chunk: Buffer) => Promise<void>,
  redact: (text: string) => string,
  index: Map<string, string> = indexTranscripts(),
): Promise<Exported> {
  const out: Exported = { sent: 0, bytes: 0, missing: [], tooLarge: [] };
  for (const s of sessions) {
    const file = index.get(s.cliSessionId);
    if (!file) {
      out.missing.push(s.sessionId);
      continue;
    }
    const body = Buffer.from(redact(readFileSync(/*turbopackIgnore: true*/ file, "utf8")));
    if (body.length > TRANSCRIPT_MAX_BYTES) {
      out.tooLarge.push(s.sessionId);
      continue;
    }
    await write(frame(s.sessionId, s.cliSessionId, body));
    out.sent++;
    out.bytes += body.length;
  }
  await write(endFrame(out.sent, out));
  return out;
}

/**
 * Reads a stream a line or an exact count of bytes at a time. Chunks are held
 * apart and joined once per read, so a transcript of hundreds of megabytes
 * is copied once rather than at every chunk.
 */
class Reader {
  private chunks: Buffer[] = [];
  private held = 0;
  private done = false;
  constructor(private readonly it: AsyncIterator<Buffer | string>) {}

  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const next = await this.it.next();
    if (next.done) {
      this.done = true;
      return false;
    }
    const b = typeof next.value === "string" ? Buffer.from(next.value) : next.value;
    this.chunks.push(b);
    this.held += b.length;
    return true;
  }

  private take(n: number): Buffer {
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.held);
    const rest = all.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.held = rest.length;
    return all.subarray(0, n);
  }

  async line(max: number): Promise<string | null> {
    let searched = 0;
    for (;;) {
      // Only the newest chunk can hold a newline not yet looked for.
      let at = 0;
      for (const c of this.chunks) {
        if (at + c.length > searched) {
          const nl = c.indexOf(10, Math.max(0, searched - at));
          if (nl >= 0) {
            const l = this.take(at + nl + 1);
            return l.subarray(0, l.length - 1).toString("utf8");
          }
        }
        at += c.length;
      }
      searched = this.held;
      // A header past its length is no header: the stream is not frames.
      if (this.held > max) return null;
      if (!(await this.fill())) return null;
    }
  }

  async bytes(n: number): Promise<Buffer | null> {
    while (this.held < n) if (!(await this.fill())) return null;
    return this.take(n);
  }
}

export interface Imported {
  kept: number;
  /** The sessions whose transcript was kept. */
  keptSessions: string[];
  bytes: number;
  /** Each transcript refused, by session, with why: never anything of its content. */
  refused: { session: string; why: string }[];
  /** Each session the export was given and could not send, with why, as its end frame says. */
  unsent: { session: string; why: string }[];
  /** False where the stream ended before its end frame, or broke a frame. */
  complete: boolean;
}

/**
 * Keep each framed transcript where a revive in a cell reads it, as
 * `saveTranscript` writes it. `known` says whether the store has that
 * session with that CLI conversation, so only a session the restored board
 * holds is given one. `redact` is the hub's own rules, applied again as
 * the transcript route does at a runner's PUT.
 */
export async function importTranscripts(
  input: AsyncIterable<Buffer | string>,
  known: (sessionId: string, cliSessionId: string) => Promise<boolean>,
  redact: (text: string) => string,
): Promise<Imported> {
  const out: Imported = { kept: 0, keptSessions: [], bytes: 0, refused: [], unsent: [], complete: false };
  const r = new Reader(input[Symbol.asyncIterator]());
  for (;;) {
    const line = await r.line(4096);
    if (line === null) return out;
    let h: Partial<CarryHeader> & { end?: unknown; missing?: unknown; tooLarge?: unknown };
    try {
      h = JSON.parse(line);
    } catch {
      return out;
    }
    if (typeof h.end === "number") {
      out.complete = h.end === out.kept + out.refused.length;
      const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && /^[A-Za-z0-9-]+$/.test(x)) : []);
      for (const session of ids(h.missing)) out.unsent.push({ session, why: "the old board had no transcript for it" });
      for (const session of ids(h.tooLarge)) out.unsent.push({ session, why: "its transcript is past what the hub keeps" });
      return out;
    }
    const { session, cli, bytes, sha256: hash } = h;
    if (typeof session !== "string" || typeof cli !== "string" || typeof hash !== "string" || !Number.isInteger(bytes) || bytes! < 0 || bytes! > TRANSCRIPT_MAX_BYTES) return out;
    const body = await r.bytes(bytes!);
    if (!body) return out;
    if (sha256(body) !== hash) {
      out.refused.push({ session, why: "its bytes do not match its hash" });
      continue;
    }
    if (!/^[A-Za-z0-9-]+$/.test(session) || !/^[0-9a-f-]{36}$/.test(cli)) {
      out.refused.push({ session: session.replace(/[^A-Za-z0-9-]/g, "?").slice(0, 64), why: "not a session's transcript" });
      continue;
    }
    if (!(await known(session, cli))) {
      out.refused.push({ session, why: "the store has no such session with that CLI conversation" });
      continue;
    }
    await saveTranscript(session, cli, Buffer.from(redact(body.toString("utf8"))));
    out.kept++;
    out.keptSessions.push(session);
    out.bytes += body.length;
  }
}
