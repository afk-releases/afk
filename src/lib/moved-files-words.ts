import type { InboxItem } from "./domain/activity";
import { nudge } from "./live";

/**
 * The Inbox's alert while the move into OpenBao has left secret files on
 * afk's home (AFK-10955): the counts `moved-files.ts` keeps here at each
 * boot's move, list and deletion, of the files left and of those a press
 * may delete, so no read of the Inbox touches the disk or OpenBao. One per
 * process, on globalThis, since the boot's bundle keeps them and a route's
 * reads them (Verification standard 2.15).
 */

/** One file as Settings lists it: whether its press may delete it, and why not where it may not. */
export interface LeftFile {
  file: string;
  what: string;
  movedAt: string;
  deletable: boolean;
  /** Why it can't be deleted here, where it can't. */
  why: string | null;
}

/** What the alert reads: how many files are left, how many of them a press may delete, and since when any has been left. */
interface Kept {
  n: number;
  deletable: number;
  since: string;
}

const g = globalThis as unknown as { __afkMovedFilesLeft?: Kept };

/** Keep the counts; the arrival stays while any file is left, so a later count moves nothing. */
export function keepCount(left: LeftFile[], now = new Date()): void {
  const was = g.__afkMovedFilesLeft;
  const n = left.length;
  const deletable = left.filter((f) => f.deletable).length;
  g.__afkMovedFilesLeft = n > 0 ? { n, deletable, since: was ? was.since : now.toISOString() } : undefined;
  if (!was !== !g.__afkMovedFilesLeft || was?.deletable !== deletable) nudge();
}

/** For tests: forget the kept count. */
export function resetMovedFilesLeftForTests(): void {
  g.__afkMovedFilesLeft = undefined;
}

/** "it" or "each", for one file or several. */
const itOrEach = (n: number) => (n === 1 ? "it" : "each");

/** What was left, and why. */
function leftWords(n: number): string {
  if (n === 1) {
    return "When afk moved a secret into OpenBao, it left on afk-home the file the secret was in, since deleting it is a person's act. Nothing reads the file now, but it is a second copy of the secret.";
  }
  return "When afk moved its secrets into OpenBao, it left on afk-home the files they were in, since deleting them is a person's act. Nothing reads them now, but each is a second copy of a secret.";
}

/** The files a press deletes, where there are any. */
function deletableWords(n: number, deletable: number): string | null {
  if (deletable === 0) return null;
  let which = itOrEach(n);
  if (deletable < n) which = deletable === 1 ? "the one afk can delete" : `the ${deletable} afk can delete`;
  return `Delete ${which} yourself in Settings › Secret files left on afk-home. afk reads the secret back from OpenBao first, and deletes a file only where OpenBao holds the same value.`;
}

/** The files no press deletes, where there are any, and what removes them. */
function stuckWords(n: number, stuck: number): string | null {
  if (stuck === 0) return null;
  let whose = stuck === 1 ? "one file's" : `${stuck} files'`;
  if (stuck === n) whose = n === 1 ? "the file's" : "these files'";
  return `afk can't read ${whose} secret back from OpenBao with the same value, so it won't delete ${stuck === 1 ? "that file" : "them"}: Settings › Secret files left on afk-home says why for each. Once you have checked the secret OpenBao holds, delete such a file yourself on afk's home volume.`;
}

/** The Inbox row's line: who deletes, or where it says why afk can't. */
function snippetOf(n: number, stuck: number): string {
  if (stuck === 0) return `Delete ${itOrEach(n)} in Settings at All clients.`;
  if (stuck < n) return `Settings at All clients says why afk can't delete ${stuck} of them.`;
  return `Settings at All clients says why afk can't delete ${n === 1 ? "it" : "them"}.`;
}

/** What the alert says of the files a press may delete, and of those it may not. */
function alertWords(kept: Kept): { snippet: string; body: string[] } {
  const stuck = kept.n - kept.deletable;
  const body = [leftWords(kept.n), deletableWords(kept.n, kept.deletable), stuckWords(kept.n, stuck), "Once no such file is left, this leaves the Inbox the next time someone opens Settings › Secret files left on afk-home, or afk starts again."];
  return { snippet: snippetOf(kept.n, stuck), body: body.filter((p): p is string => p !== null) };
}

/** The Inbox's one alert while the move has left any file on afk's home: a count, never a path. */
export function movedFilesAlert(kept = g.__afkMovedFilesLeft): InboxItem | null {
  if (!kept || kept.n <= 0) return null;
  const files = kept.n === 1 ? "1 secret file" : `${kept.n} secret files`;
  const { snippet, body } = alertWords(kept);
  return {
    key: "alert:moved-files",
    kind: "alert",
    ref: null,
    title: `afk's home still holds ${files} that OpenBao holds too`,
    product: null,
    client: null,
    from: { lead: "afk", trail: null },
    subject: "Secret files left",
    snippet,
    count: 1,
    at: kept.since,
    due: null,
    unblocks: [],
    behind: 0,
    unread: false,
    settled: null,
    alert: { id: "moved-files", body },
  };
}
