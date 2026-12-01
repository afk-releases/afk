import { readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { PROXY_BODY_MAX } from "../capped-body";
import { CELLS_ROOT } from "../repo-path";

/**
 * A pod session's CLI transcript, kept on the hub (AFK-639).
 *
 * The CLI resumes a conversation from its own JSONL, under
 * `~/.claude/projects/` on the pod's disk. That disk lives as long as the
 * session's Sandbox, which its cell deletes once the hub stops listing it,
 * as it does for a client moved to another cell. So each runner puts the
 * transcript here at its end, and a runner that resumes where its disk has
 * none gets it back: a revive lands in whichever cell serves the client now.
 * Keyed by afk's session and the CLI's, so a fresh conversation on the same
 * session never reads another's.
 */

/**
 * How many times over a transcript's PUT holds its body in the hub's memory as it reads and redacts it
 * (AFK-8988): the bytes, their copy, the text, its lines, each line's parse and the redacted text. A
 * conversation's JSONL of 32 and 128 MiB, with a non-Latin letter on each line as a person's words have,
 * took the route's own steps to 8 and 9 times its size in resident memory (Node 24.22.1, 22 Nov 2026).
 */
export const TRANSCRIPT_PUT_HOLDS = 9;

/**
 * The most of a transcript the hub keeps, for a hub whose memory limit is `memoryMax` bytes (null for
 * none): what a quarter of its memory holds at {@link TRANSCRIPT_PUT_HOLDS}, so two runners ending at
 * once leave the board half its memory, and never past {@link PROXY_BODY_MAX}, the most Next hands a
 * route whole. 56 MiB at the chart's 2 GiB, 227 MiB at Dev Squad's 8 GiB; with no limit, the proxy's.
 */
export function transcriptCapFor(memoryMax: number | null): number {
  if (memoryMax === null) return PROXY_BODY_MAX;
  return Math.min(PROXY_BODY_MAX, Math.floor(memoryMax / 4 / TRANSCRIPT_PUT_HOLDS));
}

/** This server's own memory limit, off its cgroup: null where it has none, or none can be read. */
function ownMemoryMax(): number | null {
  try {
    const n = Number(readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * A transcript past this is not kept (AFK-8988, `transcriptCapFor` of this server's limit). Its runner
 * then puts it again from its last compaction, which is all the CLI resumes from (`cli-transcript.ts`),
 * and where that is past it too, the session's record says the conversation is not kept, and why.
 */
export const TRANSCRIPT_MAX_BYTES = transcriptCapFor(ownMemoryMax());

const ROOT = path.join(/*turbopackIgnore: true*/ CELLS_ROOT, "transcripts");

/**
 * A CLI conversation's id, as the hub keeps its transcript under it: Claude
 * Code's uuid, or Kiro's `sess_<uuid>` (AFK-6741), whose session store is
 * kept here in the transcript's place (`kiro-store.ts`).
 */
export const KEPT_CLI_SESSION = /^(?:sess_)?[0-9a-f-]{36}$/;

/** Where the hub keeps a session's transcript; throws for an id it never keeps one under. */
export function transcriptPath(sessionId: string, cliSessionId: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(sessionId) || !KEPT_CLI_SESSION.test(cliSessionId)) throw new Error("not a session's transcript");
  return path.join(/*turbopackIgnore: true*/ ROOT, sessionId, `${cliSessionId}.jsonl`);
}

export async function saveTranscript(sessionId: string, cliSessionId: string, body: Buffer): Promise<void> {
  const file = transcriptPath(sessionId, cliSessionId);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // Whole or not at all: a revive never reads half a transcript.
  const part = `${file}.part`;
  await writeFile(part, body, { mode: 0o600 });
  await rename(part, file);
}

export async function readTranscript(sessionId: string, cliSessionId: string): Promise<Buffer | null> {
  try {
    return await readFile(transcriptPath(sessionId, cliSessionId));
  } catch {
    return null;
  }
}

/** When a session's kept transcript was last written (ms), or null where the hub holds none: whether a disk still holds the only copy (AFK-5153). */
export async function transcriptWrittenAt(sessionId: string, cliSessionId: string): Promise<number | null> {
  try {
    return (await stat(transcriptPath(sessionId, cliSessionId))).mtimeMs;
  } catch {
    return null;
  }
}

/** Every kept transcript, with when it was last written: what the record's retention (AFK-1063) ages. */
export async function listTranscripts(): Promise<{ sessionId: string; cliSessionId: string; writtenAt: Date }[]> {
  const found: { sessionId: string; cliSessionId: string; writtenAt: Date }[] = [];
  let sessions: string[];
  try {
    sessions = await readdir(/*turbopackIgnore: true*/ ROOT);
  } catch {
    return found;
  }
  for (const sessionId of sessions) {
    let files: string[];
    try {
      files = await readdir(path.join(/*turbopackIgnore: true*/ ROOT, sessionId));
    } catch {
      continue;
    }
    for (const f of files) {
      const cliSessionId = f.replace(/\.jsonl$/, "");
      if (cliSessionId === f) continue;
      try {
        transcriptPath(sessionId, cliSessionId);
        found.push({ sessionId, cliSessionId, writtenAt: (await stat(path.join(/*turbopackIgnore: true*/ ROOT, sessionId, f))).mtime });
      } catch {
        // Not a transcript this module wrote.
      }
    }
  }
  return found;
}

/** Delete one transcript, and its session's directory once it holds no other. */
export async function deleteTranscript(sessionId: string, cliSessionId: string): Promise<void> {
  const file = transcriptPath(sessionId, cliSessionId);
  await rm(file, { force: true });
  try {
    await rmdir(path.dirname(file));
  } catch {
    // Another transcript, or a write in flight, still in it.
  }
}
