/* ---------------------------------------------------------------------------
 * A recording's reasons in the words its readers give them (AFK-3732): the
 * Inbox row, the journey's pane, the journey's page and its pending line.
 * A journey marked because it has never been recorded is having its first
 * recording, which nothing changed, so it reads "for the first time" and
 * never "after it has never been recorded". Every other reason says what
 * changed it, or what marked it, and reads after "Recorded after".
 *
 * The reasons are stored as the lines `reasonLine` wrote, so a recording
 * already stored reads the new way without being rewritten. No server
 * imports here: the pages read it too.
 * ------------------------------------------------------------------------- */

/** The line `reasonLine` gives a journey that has never been recorded, kept apart so the pages import nothing of the guardrail file; the test holds the two the same. */
export const NEVER_RECORDED = "it has never been recorded";

/** What a recording's stored reasons say of it: whether it is the journey's first, and otherwise what changed it. */
export function recordedWhy(reasons: readonly string[]): { first: true } | { first: false; after: string | null } {
  if (reasons.includes(NEVER_RECORDED)) return { first: true };
  return { first: false, after: reasons.length > 0 ? reasons.join("; ") : null };
}

/** The Inbox row's line: "Recorded for the first time", "Recorded after …", or null where nothing is said of why. */
export function recordedLine(reasons: readonly string[]): string | null {
  const why = recordedWhy(reasons);
  if (why.first) return "Recorded for the first time";
  return why.after ? `Recorded after ${why.after}` : null;
}

/** What follows a caption's commit: ", for the first time", ", after …", or nothing. */
export function recordedTail(reasons: readonly string[]): string {
  const why = recordedWhy(reasons);
  if (why.first) return ", for the first time";
  return why.after ? `, after ${why.after}` : "";
}

/** What a recording whose clip the keep deleted says on the journey's pane (AFK-8998): how many afk keeps, so it reads as afk's keep and not as a loss. */
export const keptWords = (kept: number) => `afk keeps the clips of a journey's newest ${kept} recordings and of every accepted one, so this older recording's clip has been deleted.`;
