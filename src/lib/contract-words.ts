import { differenceInCalendarDays } from "date-fns/differenceInCalendarDays";
import { format } from "date-fns/format";
import type { RelationshipPin, RelationshipRelease, RelationshipReleaseRead, RelationshipWatch } from "./domain/relationships";

/**
 * How the Relationships card says a watched contract (AFK-2660, board 3 of
 * AFK-2418's design): the consumer's pin, and the newest release past it
 * with what the consumer's architect found. "checkout is on v4.2.0. v4.3.0
 * came out on Tuesday, and the checkout architect found nothing to change."
 * Pure and in the browser's bundle.
 */

/** A release as the card names it: a tag whole, a commit by its first seven. */
export const releaseName = (release: Pick<RelationshipRelease, "ref">, name: string) => (release.ref === "main" ? name.slice(0, 7) : name);

/** Whether two names are one release: a commit's hash matches by its prefix, as a pin may name it short. */
export const sameRelease = (release: Pick<RelationshipRelease, "ref">, a: string, b: string) =>
  release.ref === "main" ? a.startsWith(b) || b.startsWith(a) : a === b;

/** When a release came out: "today", "yesterday", "on Tuesday" within the week, else "on 3 Nov". */
export function cameOutWords(at: string, now: Date): string {
  const when = new Date(at);
  const days = differenceInCalendarDays(now, when);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return `on ${format(when, "EEEE")}`;
  return `on ${format(when, days < 300 ? "d MMM" : "d MMM yyyy")}`;
}

/** How a release ref reads, for the Inbox and read_relationships: "tags matching v* in payments-api". */
export function releaseRefWords(release: RelationshipRelease, contract: string): string {
  return release.ref === "main" ? `commits to ${contract} on ${release.repo}'s default branch` : `tags matching ${release.pattern} in ${release.repo}`;
}

export function pinWords(r: {
  consumer: string;
  release: RelationshipRelease;
  pin: RelationshipPin;
  watch: RelationshipWatch | null;
  releaseRead: RelationshipReleaseRead | null;
  now: Date;
}): string {
  const name = (n: string) => releaseName(r.release, n);
  const on = `${r.consumer} is on ${name(r.pin.release)}`;
  const w = r.watch;
  if (!w) return `${on}.`;
  if (sameRelease(r.release, w.newest, r.pin.release)) return `${on}, the newest release.`;
  if (!w.past) return `${on}.`;
  const out = `${on}. ${name(w.newest)} came out ${cameOutWords(w.newestAt, r.now)}, and the ${r.consumer} architect`;
  if (w.wokeFor !== w.newest) return `${out} hasn't been told yet.`;
  const found = r.releaseRead?.release === w.newest ? r.releaseRead.finding.replace(/[.\s]+$/, "") : "is reading it";
  return `${out} ${found}.`;
}
