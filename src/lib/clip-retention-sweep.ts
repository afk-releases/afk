import type { ClockSpec } from "./clock";
import { readdir, rm, rmdir } from "node:fs/promises";
import { clipsDueForRetention, markClipDeleted } from "./store/bound/decks";
import { CLIP_RETENTION_MS } from "./domain/demo-deck";
import { clipPath, deckClipsDir } from "./repo-path";
import { log } from "./log";

/**
 * The clip retention sweep (AFK-518, adr/0050): a deck's clips are kept 30
 * days after it is held — or, for a deck nobody sat, 30 days after the next
 * deck replaced it — and then their files are deleted. Each slide is stamped
 * (`clip_deleted_at`), so the stage can say its recording is no longer
 * kept, and its length and marks stay.
 *
 * Hourly: retention is measured in days, and nothing is waiting on it.
 */
export const CLIP_RETENTION_SWEEP_MS = 60 * 60 * 1000;

/** Delete every clip whose time is up; returns how many. */
export async function sweepClips(now: Date = new Date()): Promise<number> {
  const due = await clipsDueForRetention(new Date(now.getTime() - CLIP_RETENTION_MS).toISOString());
  const decks = new Set<string>();
  for (const clip of due) {
    await rm(clipPath(clip.deckId, clip.file), { force: true });
    await markClipDeleted(clip.slideId);
    decks.add(clip.deckId);
  }
  // A deck's directory goes with its last clip; one still holding a file stays.
  for (const deckId of decks) {
    try {
      if ((await readdir(deckClipsDir(deckId))).length === 0) await rmdir(deckClipsDir(deckId));
    } catch {
      // Already gone, or never made.
    }
  }
  return due.length;
}

/** The sweep's clock: at once, then hourly. */
export const clipRetentionClock: ClockSpec = {
  name: "clip retention sweep",
  everyMs: CLIP_RETENTION_SWEEP_MS,
  first: "now",
  tick: async () => {
    const n = await sweepClips();
    if (n > 0) log.info("clip-retention-sweep", `clip retention sweep: deleted ${n} clip${n === 1 ? "" : "s"}`);
  },
};
