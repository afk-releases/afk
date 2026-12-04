import { existsSync, readdirSync, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { redactJsonl, type Rules } from "./redaction.ts";
import type { PeerMessage } from "./rest-verdict";

/**
 * Which other session's message woke a session, read off the CLI's own
 * transcript (AFK-457).
 *
 * The SDK stream does not carry it. A turn the CLI starts for itself opens
 * with a bare `command_lifecycle` and an `init`, whether a peer's
 * `SendMessage` woke it, a background task finished, or a `ScheduleWakeup`
 * came due — and those are opposite cases for the rest verdict: the last two
 * are the session's own work, judged like any turn, while a peer's message
 * is judged only for what it adds. The CLI's transcript
 * (`~/.claude/projects/<cwd>/<cli session>.jsonl`) records each wake as a
 * `queue-operation` `enqueue` a few milliseconds before the turn begins, and
 * its content says which: `<cross-session-message from-name="…">` for a
 * peer, `<task-notification>` for a task, and empty for what afk itself
 * pushed down stdin.
 *
 * **This couples afk to the CLI's private file format**, which AFK-454's plan
 * weighed against the alternative — inferring a peer from a background task
 * *not* having ended just before the wake — and took anyway, because only
 * the transcript says *who* sent the message, and the classifier is to be
 * told. Every failure here — no file, a format that moved, a line that does
 * not parse — answers null, and null is "not a peer": the turn is judged
 * exactly as every turn was before this module existed. So a CLI that
 * changes the format degrades to yesterday's behaviour, never to silence.
 */

/** How far before the turn began the waking enqueue may be. Measured at ~12ms. */
const BEFORE_MS = 10_000;
/** And after: two clocks on one machine, read at slightly different moments. */
const AFTER_MS = 1_000;
/** Read backwards this much at a time… */
const CHUNK = 256 * 1024;
/** …and give up past this, rather than read a whole long session's history. */
const MAX_BYTES = 8 * 1024 * 1024;

const PEER_OPEN = /^<cross-session-message\b([^>]*)>/;
const TASK_SUMMARY = /^<task-notification>[\s\S]*?<summary>([\s\S]*?)<\/summary>/;

/**
 * What woke a turn the CLI started for itself (AFK-132): another session's
 * message, or a background task the session started landing, with the
 * CLI's one-line summary of it. Anything else — a wakeup, a wake this
 * cannot read — is the session waking itself, and is null.
 */
export type CliWaker = PeerMessage | { task: string };

/** The peer in a waker, or null where it was the session's own work. */
export function peerOf(waker: CliWaker | null): PeerMessage | null {
  return waker && "from" in waker ? waker : null;
}

/**
 * A pod session's transcript as its runner puts it on the hub at its end
 * (AFK-639): redacted with the runner's rules line by line (AFK-1064), so a
 * secret the session printed never leaves the pod and the revive that
 * resumes from it still parses every line. Null where the CLI kept none.
 */
export function transcriptForHub(cwd: string, cliSessionId: string, rules: Rules): string | null {
  const file = transcriptPath(cwd, cliSessionId);
  return file ? redactJsonl(readFileSync(/*turbopackIgnore: true*/ file, "utf8"), rules).text : null;
}

/** What a picture a kept transcript lost becomes, so the API takes the line (AFK-12822). */
export const LOST_PICTURE = "[afk lost this picture when the conversation was kept]";

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * A kept transcript mended before the CLI resumes from it (AFK-12822): each
 * base64 source whose data holds a character outside the base64 alphabet,
 * which redaction used to put there by cutting into a picture, becomes a
 * text block saying so. The API refuses such data on every call, so the
 * conversation could never go on. A line with none is kept byte for byte,
 * and one that is not JSON too.
 */
export function mendPictures(text: string): { text: string; count: number } {
  let count = 0;
  const walk = (v: unknown): unknown => {
    if (!v || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(walk);
    const o = v as Record<string, unknown>;
    if (cutSource(o)) {
      count++;
      return { type: "text", text: LOST_PICTURE };
    }
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) out[k] = walk(x);
    return out;
  };
  const lines = text.split("\n").map((line) => {
    if (!line.includes('"base64"')) return line;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return line;
    }
    const before = count;
    const mended = walk(parsed);
    return count === before ? line : JSON.stringify(mended);
  });
  return { text: lines.join("\n"), count };
}

/** Whether `o` is a block whose base64 source holds a character outside the alphabet. */
function cutSource(o: Record<string, unknown>): boolean {
  const src = o.source as { type?: unknown; data?: unknown } | undefined;
  if (src?.type !== "base64" || typeof src.data !== "string") return false;
  return !BASE64.test(src.data);
}

/** Where the CLI keeps a session's transcript, if it is anywhere to be found. */
export function transcriptPath(cwd: string, cliSessionId: string): string | null {
  const root = path.join(/*turbopackIgnore: true*/ process.env.CLAUDE_CONFIG_DIR ?? path.join(/*turbopackIgnore: true*/ homedir(), ".claude"), "projects");
  // The CLI's own naming: every character that is not alphanumeric becomes a
  // dash. Long paths are truncated and hashed, which is what the scan below
  // is for; so is a session that resumed under a different cwd.
  const direct = path.join(/*turbopackIgnore: true*/ root, cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${cliSessionId}.jsonl`);
  if (existsSync(/*turbopackIgnore: true*/ direct)) return direct;
  try {
    for (const dir of readdirSync(/*turbopackIgnore: true*/ root)) {
      const candidate = path.join(/*turbopackIgnore: true*/ root, dir, `${cliSessionId}.jsonl`);
      if (existsSync(/*turbopackIgnore: true*/ candidate)) return candidate;
    }
  } catch {
    // No projects directory: no transcript.
  }
  return null;
}

/**
 * The wake a transcript line records, or null when the line is not one —
 * another kind of line, or not JSON at all. `waker` is null for a wake that
 * is neither a peer's nor a task's: afk's own input, or a wakeup.
 * Exported for the tests.
 */
export function wakeFromEnqueue(line: string): { at: number; waker: CliWaker | null } | null {
  let o: { type?: unknown; operation?: unknown; timestamp?: unknown; content?: unknown };
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  if (o.type !== "queue-operation" || o.operation !== "enqueue") return null;
  const at = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
  if (Number.isNaN(at)) return null;
  const content = typeof o.content === "string" ? o.content : "";
  const task = TASK_SUMMARY.exec(content);
  if (task) return { at, waker: { task: task[1].trim() } };
  const opened = PEER_OPEN.exec(content);
  if (!opened) return { at, waker: null };
  const attrs = opened[1];
  const from =
    /\bfrom-name="([^"]*)"/.exec(attrs)?.[1] || /\bfrom="([^"]*)"/.exec(attrs)?.[1] || "another session";
  const text = content
    .slice(opened[0].length)
    .replace(/<\/cross-session-message>\s*$/, "")
    .trim();
  return { at, waker: { from, text } };
}

/**
 * The peer message a transcript line records, or null when the line is not
 * one — another kind of wake, another kind of line, or not JSON at all.
 * Exported for the replay script and the tests.
 */
export function peerFromEnqueue(line: string): { at: number; peer: PeerMessage | null } | null {
  const wake = wakeFromEnqueue(line);
  return wake && { at: wake.at, peer: peerOf(wake.waker) };
}

/**
 * The peer whose message started the turn that began at `began`, or null
 * when the latest wake at that moment was not a peer's, or none can be read.
 *
 * The *latest* enqueue at the turn's start decides: a task notification that
 * landed after a peer's message is the session's own work waking it, and is
 * judged as such.
 */
export async function peerWaker(file: string, began: number): Promise<PeerMessage | null> {
  return peerOf(await cliWaker(file, began));
}

/** What woke the turn that began at `began`, as `peerWaker` reads it, tasks named too (AFK-132). */
export async function cliWaker(file: string, began: number): Promise<CliWaker | null> {
  return fromTheEnd(file, (line) => {
    if (line.includes('"queue-operation"')) {
      const wake = wakeFromEnqueue(line);
      if (!wake || wake.at > began + AFTER_MS) return undefined;
      if (wake.at < began - BEFORE_MS) return null;
      return wake.waker;
    }
    // Any other line with a clock on it says how far back this is.
    const stamp = /"timestamp":"([^"]+)"/.exec(line)?.[1];
    if (stamp && Date.parse(stamp) < began - BEFORE_MS) return null;
    return undefined;
  });
}

/** How the CLI opens a peer's message when it hands it to the model as a turn of its own. */
const PEER_TURN = "Another Claude session sent a message:\n";

/**
 * The tag the CLI itself wrapped a peer's message in, where `line` is an entry
 * the CLI writes one into, or undefined (AFK-1655). Only the tag that opens
 * the entry's content is the CLI's: the enqueue and its removal, the
 * `queued_command` attachment a message arriving mid-turn becomes, and the
 * user turn that hands it to the model. A tag anywhere else — further into a
 * peer's body, in a tool result, a page or a file the session read, its own
 * words — is text someone wrote, and says nothing about who sent what.
 */
function cliPeerTag(line: string): { from: string; name: string } | undefined {
  let o: { type?: unknown; content?: unknown; attachment?: { type?: unknown; prompt?: unknown }; message?: { content?: unknown } };
  try {
    o = JSON.parse(line);
  } catch {
    return undefined;
  }
  let content: unknown;
  if (o.type === "queue-operation") content = o.content;
  else if (o.type === "attachment" && o.attachment?.type === "queued_command") content = o.attachment.prompt;
  else if (o.type === "user" && typeof o.message?.content === "string" && o.message.content.startsWith(PEER_TURN))
    content = o.message.content.slice(PEER_TURN.length);
  if (typeof content !== "string") return undefined;
  const attrs = PEER_OPEN.exec(content)?.[1];
  const from = attrs && /\bfrom="([^"]*)"/.exec(attrs)?.[1];
  const name = attrs && /\bfrom-name="([^"]*)"/.exec(attrs)?.[1];
  return from && name ? { from, name } : undefined;
}

/**
 * Who wrote from `address` (AFK-1644): the `from-name` beside it on the
 * newest peer message in this transcript whose `from` is that address, or
 * null where none is. The CLI tells a session to reply to a message's
 * `from`, a `uds:` socket of the sender's process, which is gone once that
 * session parks. The name is who actually wrote, so a socket path reused by
 * another process never redirects the reply. Only the tag the CLI wrote
 * counts (AFK-1655): one spelled out in text the session read would send
 * its reply wherever that text says.
 */
export async function senderAt(file: string, address: string): Promise<string | null> {
  return fromTheEnd(file, (line) => {
    if (!line.includes("cross-session-message")) return undefined;
    const tag = cliPeerTag(line);
    return tag && tag.from === address ? tag.name : undefined;
  });
}

/**
 * The name to send to in place of `to` (AFK-1644): where `to` is a `uds:`
 * socket that no longer exists, the session that wrote to this one from it,
 * as its own transcript records. Null leaves the send as it was: a socket
 * still there (the CLI reaches it), anything not a `uds:` address, or one no
 * peer of this session ever wrote from.
 */
export async function staleAddressSender(to: string, transcript: string | undefined): Promise<string | null> {
  const address = to.trim();
  if (!address.startsWith("uds:") || !transcript) return null;
  if (existsSync(address.slice("uds:".length))) return null;
  return senderAt(transcript, address);
}

/**
 * Read a transcript's lines newest first, up to `MAX_BYTES` back, until
 * `visit` answers anything but undefined, and answer that; null where
 * nothing did or the file cannot be read.
 */
async function fromTheEnd<T>(file: string, visit: (line: string) => T | null | undefined): Promise<T | null> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch {
    return null;
  }
  try {
    const { size } = await handle.stat();
    let end = size;
    // Bytes, not a string: a chunk boundary can fall inside a multi-byte
    // character, and decoding each half apart would garble that line.
    let carry = Buffer.alloc(0);
    while (end > 0 && size - end < MAX_BYTES) {
      const start = Math.max(0, end - CHUNK);
      const buf = Buffer.alloc(end - start);
      await handle.read(buf, 0, buf.length, start);
      end = start;
      const joined = Buffer.concat([buf, carry]);
      // The first piece may be the tail of a line that starts in the chunk
      // before; hold it back until that chunk is read (or the file begins).
      const cut = start > 0 ? joined.indexOf(0x0a) : -1;
      if (start > 0 && cut < 0) {
        // One line longer than a chunk: all of it is still a tail.
        carry = joined;
        continue;
      }
      carry = cut >= 0 ? joined.subarray(0, cut) : Buffer.alloc(0);
      const lines = joined.subarray(cut + 1).toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const said = visit(lines[i]);
        if (said !== undefined) return said;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}
