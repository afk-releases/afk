import { statfsSync } from "node:fs";
import { Worker } from "node:worker_threads";

/**
 * A cell session's own disk (AFK-9717), as its runner reads it: the
 * Sandbox's claim at `/afk-disk`, which holds its home and the CLI's
 * transcript under it, its workspace, `$AFK_SCRATCH` and its /tmp (a subPath
 * of the claim, `SESSION_TMP` in `cell-agent/templates.mts`). Past it every
 * write in the session fails with ENOSPC and no kubelet evicts the pod, so
 * the runner reads it at each report and the hub acts on it
 * (`cells/disk-full.ts`). The one module both read the shares from (rule 2.8).
 *
 * Only erasable TypeScript here: the runner runs this file under node's type
 * stripping, with no build step.
 */

/** Where a cell session's own disk is mounted in its pod (`POD` in `cells/pod-boot.ts` lives under it). */
export const POD_DISK = "/afk-disk";

/**
 * The variable the cell agent's template sets where a session's disk is a
 * claim of the pod's own (`sessionPod`, AFK-9717). Only then does the runner
 * report it: a `sessions.local` pod's disk is an emptyDir, whose statfs reads
 * its node's filesystem and whose sizeLimit the kubelet evicts the pod at,
 * and a pod an agent made before /tmp moved onto the disk keeps /tmp apart.
 */
export const DISK_CLAIM_ENV = "AFK_DISK_CLAIM";

/**
 * The share of its disk left free below which a session is told its disk is
 * filling (AFK-9717): a quarter, 4 GiB of the chart's 16Gi, which is what its
 * /tmp alone held while it was a 4Gi emptyDir (AFK-8992), so a session told
 * still has the room each of the 15 sessions evicted past it from 4 to 23 Nov
 * 2026 had to work in.
 */
export const DISK_TELL_FREE_SHARE = 0.25;

/**
 * The share left free below which the disk is full and the hub acts
 * (AFK-9717): 2%, about 330 MiB of 16Gi, what the session writes between the
 * reading and its old pod's end: the report's minute (`REPORT_MS`), the
 * revive's first try (`RUNNER_REVIVE.firstMs`, 5 s) and the pod's grace as
 * its Sandbox is suspended (`SESSION_GRACE_S`, 60 s), about 125 s at 2.6 MiB/s.
 * A write faster than that reaches none between two reports, which the hub
 * reads from the last report once the session ends (`diskFullAtEnd`).
 */
export const DISK_FULL_FREE_SHARE = 0.02;

/**
 * How long the walk of a crossing's directories may take before its report
 * goes without them (AFK-9717): a third of the report's minute, so a slow
 * walk never holds back the next report, and within the 10 s a leaving
 * runner's last report is given only where the walk is quick.
 */
export const DISK_WALK_MS = 20_000;

/** What one directory of the disk holds. */
export interface DiskPart {
  bytes: number;
  files: number;
}

/** A session's disk as its runner's report carries it. */
export interface PodDisk {
  sizeBytes: number;
  /** What the session's user may still write (`bavail`), never what root may (`bfree`). */
  freeBytes: number;
  files: number;
  /** The inodes it may still make (`favail`). */
  freeFiles: number;
  /** What each top-level directory of the disk holds, in bytes and inodes: read at a crossing, absent where the walk ran out of time. */
  parts?: Record<string, DiskPart>;
}

/** The share of a disk left free: of its bytes or of its inodes, whichever is lower, since either runs out as ENOSPC. */
export function freeShare(disk: Pick<PodDisk, "sizeBytes" | "freeBytes" | "files" | "freeFiles">): number {
  const bytes = disk.freeBytes / disk.sizeBytes;
  return disk.files > 0 ? Math.min(bytes, disk.freeFiles / disk.files) : bytes;
}

/** How far a disk has filled: `full` below {@link DISK_FULL_FREE_SHARE}, `filling` below {@link DISK_TELL_FREE_SHARE}, else `ok`. */
export type DiskBand = "ok" | "filling" | "full";

export function diskBand(disk: Pick<PodDisk, "sizeBytes" | "freeBytes" | "files" | "freeFiles">): DiskBand {
  const share = freeShare(disk);
  return share < DISK_FULL_FREE_SHARE ? "full" : share < DISK_TELL_FREE_SHARE ? "filling" : "ok";
}

/** A band's rank, so a reading crosses a share where its rank rises. */
export const BAND_RANK: Record<DiskBand, number> = { ok: 0, filling: 1, full: 2 };

/** The session's disk now, or null where it isn't a claim of the pod's own ({@link DISK_CLAIM_ENV}) or can't be read. */
export function readPodDisk(
  env: Record<string, string | undefined> = process.env,
  dir = POD_DISK,
  stat: (dir: string) => { blocks: number; bavail: number; bsize: number; files: number; ffree: number } = statfsSync,
): PodDisk | null {
  if (env[DISK_CLAIM_ENV] !== "1") return null;
  try {
    const fs = stat(dir);
    // Linux keeps no `f_favail` apart: its statvfs gives `f_ffree` as it, which is node's `ffree`.
    return cleanDisk({ sizeBytes: fs.blocks * fs.bsize, freeBytes: fs.bavail * fs.bsize, files: fs.files, freeFiles: fs.ffree });
  } catch {
    return null;
  }
}

/**
 * The walk, run in a worker thread so it holds up nothing the runner relays
 * (AFK-9717): every top-level entry of the disk, in allocated bytes, never
 * following a link or leaving the disk, and a file linked more than once
 * (pnpm's store and the `node_modules` it links into) counted once, as `du`
 * counts it. Plain JavaScript, since a worker given code to eval strips no types.
 */
const WALK = `
const { workerData, parentPort } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const root = workerData.dir;
const dev = fs.lstatSync(root).dev;
const seen = new Set();
const size = (at, part) => {
  let st;
  try { st = fs.lstatSync(at); } catch { return; }
  if (st.dev !== dev) return;
  if (st.nlink > 1 && !st.isDirectory()) {
    if (seen.has(st.ino)) return;
    seen.add(st.ino);
  }
  part.bytes += st.blocks * 512;
  part.files += 1;
  if (st.isDirectory()) {
    let names = [];
    try { names = fs.readdirSync(at); } catch {}
    for (const name of names) size(path.join(at, name), part);
  }
};
const parts = {};
for (const name of fs.readdirSync(root)) {
  parts[name] = { bytes: 0, files: 0 };
  size(path.join(root, name), parts[name]);
}
parentPort.postMessage(parts);
`;

/**
 * What each top-level directory of the disk holds, or null where the walk
 * didn't finish within `deadlineMs`, whose worker is then stopped.
 */
export function walkDisk(dir = POD_DISK, deadlineMs = DISK_WALK_MS): Promise<Record<string, DiskPart> | null> {
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(WALK, { eval: true, workerData: { dir } });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      void worker.terminate();
      resolve(null);
    }, deadlineMs);
    worker.once("message", (parts: Record<string, DiskPart>) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(parts);
    });
    worker.once("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

/**
 * The runner's side of a crossing: the band its last report carried, so it
 * walks the disk only where a reading's band rises past it, never at every
 * report. A band that falls is kept, so a disk back under a share walks
 * again when it next crosses it.
 */
export class DiskWatch {
  band: DiskBand = "ok";
  private readonly walk: (dir: string) => Promise<Record<string, DiskPart> | null>;
  private readonly dir: string;

  constructor(walk: (dir: string) => Promise<Record<string, DiskPart> | null> = (d) => walkDisk(d), dir = POD_DISK) {
    this.walk = walk;
    this.dir = dir;
  }

  private before: DiskBand = "ok";

  /** The reading a report carries, with its parts where its band rose. */
  async reading(disk: PodDisk | null): Promise<PodDisk | null> {
    if (!disk) return null;
    const band = diskBand(disk);
    const rose = BAND_RANK[band] > BAND_RANK[this.band];
    this.before = this.band;
    this.band = band;
    if (!rose) return disk;
    const parts = await this.walk(this.dir).catch(() => null);
    return parts ? { ...disk, parts } : disk;
  }

  /** The last reading's report never reached the hub, so the next one crosses again. */
  unsent(): void {
    this.band = this.before;
  }
}

/** A report's disk, minus anything that is not one, or null. */
export function cleanDisk(v: unknown): PodDisk | null {
  const d = v as Partial<PodDisk> | null | undefined;
  if (!d || typeof d !== "object") return null;
  const count = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (!count(d.sizeBytes) || !count(d.freeBytes) || !count(d.files) || !count(d.freeFiles) || (d.sizeBytes as number) <= 0) return null;
  const out: PodDisk = {
    sizeBytes: d.sizeBytes as number,
    freeBytes: Math.min(d.freeBytes as number, d.sizeBytes as number),
    files: d.files as number,
    freeFiles: Math.min(d.freeFiles as number, d.files as number),
  };
  if (d.parts && typeof d.parts === "object") {
    const parts: Record<string, DiskPart> = {};
    for (const [name, part] of Object.entries(d.parts as Record<string, Partial<DiskPart> | null>).slice(0, 64)) {
      if (name.length <= 255 && part && count(part.bytes) && count(part.files)) parts[name] = { bytes: Math.floor(part.bytes as number), files: Math.floor(part.files as number) };
    }
    out.parts = parts;
  }
  return out;
}
