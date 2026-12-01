/**
 * What a terminal tab says about the repos an open left alone (AFK-8835).
 *
 * The hub writes them into the shell's note, after the tab's own words and a
 * newline, since the note is all a pod's agent keeps of a tab: the tab shows
 * the first line, and the drawer and the phone sheet draw the rest whole, on a
 * line of its own under the tabs (`LeftAlone`). A newline is never in a
 * product's name or a todo's ref, which is all a tab's own words are. This is
 * browser-safe, so both sides read it from here.
 */

/** A repo an open left alone: whether it had a checkout before, and why, as the clause after the colon. */
export interface LeftRepo {
  repo: string;
  had: boolean;
  why: string;
}

/** One sentence per repo, led by whether it had a checkout before this open, never by the reason. */
export function leftWords(left: LeftRepo[]): string {
  return left.map(({ repo, had, why }) => `${repo} ${had ? "wasn't brought up to main" : "isn't in this terminal"}: ${why}.`).join(" ");
}

/** A shell's note: the tab's own words, then what the open left alone. */
export function noteWith(tab: string | null | undefined, left: LeftRepo[]): string | null {
  return left.length ? `${tab ?? ""}\n${leftWords(left)}` : tab || null;
}

/**
 * A note read back: what the tab says, and what the line under the tabs says.
 * A note an earlier hub wrote has no newline, and reads as the tab's alone.
 */
export function splitNote(note: string | null | undefined): { tab: string | null; left: string | null } {
  if (!note) return { tab: null, left: null };
  const at = note.indexOf("\n");
  if (at < 0) return { tab: note, left: null };
  return { tab: note.slice(0, at) || null, left: note.slice(at + 1) || null };
}

/**
 * Why a checkout kept its own state, as a whole clause, from the fragment the
 * pod's agent answers: worded here rather than there, so an agent of any age
 * reads the same. `on HEAD` is what a detached checkout gives.
 */
export function keptClause(kept: string): string {
  if (kept === "local changes" || kept === "local commits") return `it has ${kept}`;
  if (kept === "on HEAD") return "it's on no branch";
  if (kept.startsWith("on ")) return `it's on the branch ${kept.slice(3)}`;
  return kept;
}

/** What the agent says it couldn't take a bundle for, worded as the rest; an earlier agent's words for a full `/tmp` included. */
export function refusedClause(error: string): string {
  return error === "your terminal had no room left for its main's bundle" ? FULL : error;
}

/** Why a bundle stopped partway: the pod's `/tmp` filled. */
export const FULL = "your terminal ran out of room for main's bundle";

/** Why a bundle is never sent: it wouldn't fit. */
export function tooBigClause(bundle: string, room: string): string {
  return `main's bundle comes to ${bundle}, and your terminal has room for ${room}`;
}

/** Where afk's remote has no main this pod can take. */
export const NO_MAIN = "there's no main on afk's remote yet";
