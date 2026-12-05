// The hub image's build logs its memory (images/hub/build-memory.mjs,
// AFK-4216), and ends with an `afk build memory peak:` line. A build's log
// is cut to its tail before it is stored, and the hub image builds first,
// so a passing release would lose it: every cut keeps the peak lines ahead
// of the tail, and the cell agent's `▶` and `⏱` lines with them (AFK-5146),
// and each release image's `✓ <name>'s attestations name` line (AFK-13209).
// cell-agent/agent.mts's tailOf keeps them the same way, on stock Node with
// nothing of this tree.

export const BUILD_PEAK_MARK = "afk build memory peak:";
/** What a release image's attestation line holds after its name, as cell-agent/agent.mts's attestationsLine writes it. */
export const ATTESTATIONS_MARK = "'s attestations name ";

/**
 * Whether a line is kept ahead of a cut log's tail: a peak line, or one of
 * the cell agent's own `▶` (what it builds, what it waited for, its
 * BuildKit's disk and pod) and `⏱` lines (how long each image took),
 * AFK-5146, which say where a slow build's time went, or a release image's
 * `✓ <name>'s attestations name` line, the subjects its attestations give
 * (AFK-13209).
 */
export function keptAhead(line: string): boolean {
  return line.includes(BUILD_PEAK_MARK) || line.startsWith("▶ ") || line.startsWith("⏱ ") || (line.startsWith("✓ ") && line.includes(ATTESTATIONS_MARK));
}

/**
 * The tail of a log, at most `max` characters of it (and its ellipsis), with
 * every line {@link keptAhead} keeps that starts before the tail kept whole
 * ahead of it. A kept line the cut falls inside is kept whole, and the tail
 * starts after it.
 */
export function tailKeepingPeaks(text: string, max: number): string {
  if (text.length <= max) return text;
  const lines: { start: number; end: number; line: string }[] = [];
  let at = 0;
  for (const line of text.split("\n")) {
    if (keptAhead(line)) lines.push({ start: at, end: at + line.length + 1, line });
    at += line.length + 1;
  }
  // Keeping lines leaves the tail less room, which moves its start on past more lines: until it settles.
  let from = text.length - max;
  for (;;) {
    const kept = lines.filter((l) => l.start < from);
    const head = kept.map((l) => l.line).join("\n");
    const next = Math.min(text.length, Math.max(text.length - (head ? Math.max(0, max - head.length - 1) : max), kept.at(-1)?.end ?? 0, from));
    if (next === from) return head ? `${head}\n…${text.slice(from)}` : `…${text.slice(from)}`;
    from = next;
  }
}

/** The last peak line in a build's log, from its mark on (BuildKit puts a step's number and clock ahead of it). */
export function buildPeakOf(text: string | null | undefined): string | undefined {
  const line = (text ?? "")
    .split("\n")
    .filter((l) => l.includes(BUILD_PEAK_MARK))
    .pop();
  return line ? line.slice(line.indexOf(BUILD_PEAK_MARK)) : undefined;
}
