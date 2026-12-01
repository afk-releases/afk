/**
 * How a pod's runner puts its CLI's transcript on the hub at its end
 * (AFK-639), past the hub's cap on what it keeps (AFK-8988,
 * `TRANSCRIPT_MAX_BYTES` in `cells/transcripts.ts`, which the hub works out
 * from its own memory). A transcript the hub refuses 413 is put again from
 * its last compaction, which is all the CLI resumes from; and where the hub
 * keeps only that, or nothing, the session's record says so, and why, rather
 * than a revive in another cell starting without the conversation and nobody
 * told.
 *
 * Like `cli-transcript.ts`, this reads the CLI's private file format. The
 * CLI's loader (Claude Code 2.x) discards every message line before a
 * `compact_boundary` whose `compactMetadata` preserves no segment, and keeps
 * the lines that are not messages, which carry no `parentUuid`: titles,
 * summaries and snapshots. So the cut drops exactly those message lines. A
 * format that moves leaves no boundary found, and the transcript is put
 * whole or not at all, as before.
 */

/** The record's line for a transcript the hub kept in part or not at all. */
export const TRANSCRIPT_KEPT_SUBTYPE = "afk_transcript_kept";

export interface TranscriptKept {
  type: "system";
  subtype: typeof TRANSCRIPT_KEPT_SUBTYPE;
  /** `since_compaction`: from its last compaction on; `none`: not kept. */
  kept: "since_compaction" | "none";
  /** The whole transcript's size, and what the hub took or was offered last. */
  bytes: number;
  sent: number;
  /** The hub's cap, where its refusal named it. */
  most: number | null;
}

/** Whether a line is a compaction the CLI resumes after, discarding the messages before it. */
function cutsHere(line: string): boolean {
  if (!line.includes('"compact_boundary"')) return false;
  try {
    const v = JSON.parse(line) as { type?: unknown; subtype?: unknown; compactMetadata?: { preservedSegment?: unknown; preservedMessages?: unknown } };
    return v.type === "system" && v.subtype === "compact_boundary" && !v.compactMetadata?.preservedSegment && !v.compactMetadata?.preservedMessages;
  } catch {
    return false;
  }
}

/**
 * The transcript as the CLI resumes it after its last compaction: the
 * message lines before that compaction dropped, every other line kept. Null
 * where it has no such compaction, or nothing before it to drop.
 */
export function sinceLastCompaction(body: string): string | null {
  const lines = body.split("\n");
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (cutsHere(lines[i])) {
      at = i;
      break;
    }
  }
  if (at <= 0) return null;
  const before = lines.slice(0, at).filter((l) => !l.includes('"parentUuid":'));
  if (before.length === at) return null;
  return [...before, ...lines.slice(at)].join("\n");
}

/** The hub's cap, as a 413 from the route or from the board's body caps names it (`most`). */
function mostOf(body: string): number | null {
  try {
    const most = (JSON.parse(body) as { most?: unknown }).most;
    return typeof most === "number" && Number.isFinite(most) ? most : null;
  } catch {
    return null;
  }
}

/**
 * Puts `body` with `put`, and once more from its last compaction where the
 * hub refuses it as too large. Answers the record's line where the hub kept
 * it in part or not at all because of its size, and null where it kept it
 * whole or refused it for anything else, which the runner's log says.
 */
export async function keepTranscript(body: string, put: (body: string) => Promise<{ status: number; body: string } | null>): Promise<{ status: number | null; told: TranscriptKept | null }> {
  const bytes = Buffer.byteLength(body);
  const whole = await put(body);
  if (whole?.status !== 413) return { status: whole?.status ?? null, told: null };
  const most = mostOf(whole.body);
  const cut = sinceLastCompaction(body);
  const sent = cut === null ? bytes : Buffer.byteLength(cut);
  // The cut is put only where it can fit: the hub would refuse it unread otherwise.
  const part = cut !== null && (most === null || sent <= most) ? await put(cut) : null;
  const kept = part?.status === 200 ? "since_compaction" : "none";
  return {
    status: part?.status ?? 413,
    told: { type: "system", subtype: TRANSCRIPT_KEPT_SUBTYPE, kept, bytes, sent, most: mostOf(part?.body ?? "") ?? most },
  };
}

/** What the record's line says, in the transcript's own words. */
export function transcriptKeptWords(t: Pick<TranscriptKept, "kept" | "bytes" | "sent" | "most">): string {
  // Under a MiB in KiB, so a cut of a few hundred bytes never reads "0.0 MiB".
  const mib = (n: number) => (n < 1024 ** 2 ? `${Math.max(1, Math.round(n / 1024))} KiB` : `${(n / 1024 ** 2).toFixed(1)} MiB`);
  const cap = t.most === null ? "past what the hub keeps" : `past the ${mib(t.most)} the hub keeps`;
  return t.kept === "since_compaction"
    ? `conversation kept from its last compaction · ${mib(t.bytes)} whole was ${cap}, so ${mib(t.sent)} went up`
    : `conversation not kept on the hub · ${mib(t.sent)} is ${cap}, so a revive in another cell starts without it`;
}
