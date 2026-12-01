/**
 * The words a cell session's full disk is said in (AFK-9717, AFK-9898): the
 * transcript's line for a filling, the line a session ended on its full disk
 * reads, and the names of what held the disk. A person reads them in the
 * transcript and the session hears them too (`diskFillingMessage` in
 * `wakes.ts`), so each place is named by its path, which reads the same to
 * both. `disk-full.ts` keeps the mechanics.
 */
import type { DiskPart, PodDisk } from "../pod-disk";

const GiB = 1024 ** 3;

/** A top-level directory of the disk by its path: the disk's `tmp` is mounted at /tmp, the rest sit under /afk-disk. */
function partPath(name: string): string {
  return name === "tmp" ? "/tmp" : `/afk-disk/${name}`;
}

/** What held a disk, largest first, in words: null where the walk read nothing. Each part 0.1 GiB or more, the rest counted. */
export function holdsWords(parts: Record<string, DiskPart> | null): string | null {
  if (!parts) return null;
  const named = Object.entries(parts)
    .filter(([, p]) => p.bytes >= GiB / 10)
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .map(([name, p]) => `${partPath(name)} ${(p.bytes / GiB).toFixed(1)} GiB`);
  return named.length > 0 ? named.join(", ") : null;
}

/** How full a disk is, in words: its free bytes of its size, and its inodes where they are what runs short. */
export function stateWords(disk: PodDisk): string {
  const free = `${(disk.freeBytes / GiB).toFixed(1)} GiB of ${(disk.sizeBytes / GiB).toFixed(1)} GiB free`;
  const files = disk.files > 0 ? disk.freeFiles / disk.files : 1;
  return files < disk.freeBytes / disk.sizeBytes ? `${free}, and ${disk.freeFiles.toLocaleString("en-GB")} of ${disk.files.toLocaleString("en-GB")} inodes free` : free;
}

/**
 * The transcript's line for a filling (AFK-9717): how full, what held it, and
 * what the hub did. A tell's words are kept as `platformWords` since
 * AFK-10919, but the transcript draws this line in their place.
 */
export function fillingLine(level: "filling" | "full", disk: PodDisk, holds: string | null, did: "told" | "moved"): string {
  const held = holds ? `, holding ${holds}` : "";
  const what = level === "filling" ? "is filling" : "is full";
  const act = did === "moved" ? "moved to a new pod, whose /tmp starts empty" : level === "full" ? "told, and not moved, since a new pod would empty only /tmp" : "told";
  return `the session's disk ${what}: ${stateWords(disk)}${held} · ${act}`;
}

/** What held a full disk, as a `disk_full` move's words carry it. */
export function diskMoveWords(holds: string | null): string {
  return holds ? `it held ${holds}` : "what held it could not be read";
}

/**
 * Why a session whose disk filled is ended rather than revived, as its error
 * says it: a new pod would empty only /tmp, which holds too little, or this
 * filling has already moved it once, so a revive would fill it again. Then
 * what a person can do (AFK-9898): a message resumes it in a new pod on the
 * same disk, which nothing tells it is full, so the message asks it to make
 * room; on a Do, Start on its todo begins a fresh Do on an empty disk. The
 * Inbox's Revive quotes the line to the session, which reads the ask as its own.
 */
export function diskEndLine(holds: string | null, moved = false, isDo = false): string {
  const held = holds ? `, holding ${holds}` : "";
  const fresh = isDo ? ", or Start on the todo begins a fresh Do on an empty disk" : "";
  if (moved) return `the session's disk filled again${held}, after the platform had moved the session to a new pod for this filling, so afk didn't revive it again: a message brings it back, so ask it there to delete what it no longer needs and keep large data out of /tmp${fresh}`;
  return `the session's disk filled${held}, and a new pod would empty only /tmp, which would not free enough, so afk didn't revive the session: a message brings it back, so ask it there to delete what it no longer needs${fresh}`;
}
