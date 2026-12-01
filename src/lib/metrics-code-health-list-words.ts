import type { CodeHealthHotspot, CodeHealthHotspots, CodeHealthLandedWeek } from "./domain/metrics-code-health";

/**
 * The words of Metrics' Code health lists (AFK-11279): By week's track,
 * Hotspots at main and the section's foot note, the plan's words table's.
 */

const count = (n: number) => n.toLocaleString("en-GB");
const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;

/** Where By week's track starts: 90%, or the lowest share among the weeks rounded down to a ten where one is below 90%. */
export function trackFloor(shares: (number | null)[]): number {
  const lowest = Math.min(0.9, ...shares.filter((s): s is number => s !== null));
  return Math.floor(Number((lowest * 10).toFixed(6))) / 10;
}

/** Where `share` sits on a track from `floor` to 100%, as a percentage of its width. */
export const onTrack = (share: number, floor: number) => Math.max(0, Math.min(100, ((share - floor) / (1 - floor)) * 100));

/** A hotspot's findings at main: its functions past a limit, then its own figures in the reading's words. */
export function hotspotPast(h: CodeHealthHotspot): string {
  const parts = h.functions > 0 ? [plural(h.functions, "function", "functions")] : [];
  if (typeof h.figures === "number") {
    if (h.figures > 0) parts.push(plural(h.figures, "of the file's own figures", "of the file's own figures"));
  } else parts.push(...h.figures);
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

/** Hotspots at main with no row: none past a limit at all, or none that changed in the four weeks. */
export function noHotspots(h: CodeHealthHotspots): string {
  if (h.past === 0) return "No file at main is past a limit.";
  const untouched = h.withFindings === null ? "" : ` ${plural(h.withFindings, "file past a limit sits", "files past a limit sit")} untouched at main.`;
  return `No file past a limit changed in the last four weeks.${untouched}`;
}

/** Under the hotspots: how many past a limit changed, and how they rank. */
export const hotspotsFoot = (h: CodeHealthHotspots) =>
  `${plural(h.changed, "file", "files")} past a limit changed in the last four weeks. Ranked by functions past a limit times landings.`;

/** The section's foot note: what went unread in the week, or null where nothing did. */
export function unreadNote(landed: CodeHealthLandedWeek | null, current: boolean): string | null {
  if (landed === null) return null;
  const parts = [
    landed.noReading > 0 ? `${plural(landed.noReading, "landing", "landings")} had no reading` : null,
    landed.filesUnread > 0 ? `${plural(landed.filesUnread, "changed file is", "changed files are")} in languages the reading doesn't measure` : null,
  ].filter((p): p is string => p !== null);
  if (parts.length === 0) return null;
  const close = parts.length === 2 ? "Neither counts as clean." : "None of it counts as clean.";
  return `${current ? "This" : "That"} week ${parts.join(", and ")}. ${close}`;
}
