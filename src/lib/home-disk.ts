import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { CHILD_OUTPUT_BYTES, namedOverrun } from "./child-output";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { ClockSpec } from "./clock";
import type { AlertReading } from "./store/alert-poll";
import { AFK_HOME, GIT_ROOT } from "./repo-path";
import { at, bytesPercent, type DiskFigures, gb, inodesPercent, readDiskFigures, type Statfs } from "./node-disk";
import { growthWords } from "./disk-growth";
import { log } from "./log";

/**
 * The hub's home volume, watched (AFK-4669). It is the server's `/data`: the
 * afk-home claim, or the shared home's in nfs mode. It holds afk's git remote
 * (every product's bare repos), the CLI transcripts, uploads and the rest of
 * afk's home, `/data/secrets` and `/data/home`. On 3 Nov 2026 it filled twice
 * with nothing to warn of it, and every push, landing, transcript and session
 * start on the hub failed (AFK-4764).
 *
 * The leader mounts it, so a `statfs` of the path the chart names as
 * `AFK_HOME_DISK_PATH` reads it with no pod or role of its own, as
 * `node-disk.ts` reads the node's disk, and counts used the same way: the
 * root reserve reads as full. It reads every {@link HOME_DISK_SWEEP_MS} on a
 * clock of its own, so a hung share holds this clock alone and reads as
 * silence after {@link HOME_DISK_SILENT_MS}, while the node's reading goes on.
 * One group on the `hub_server` source reads bad from
 * {@link HOME_DISK_ALERT_PCT} of bytes or inodes used.
 *
 * No one may exec into the hub to see what grew, so the group's details carry
 * it: each bare repo's bytes and each folder at the top of the volume, with
 * afk's home opened one level, counted by a child `du` on this filesystem
 * alone (with two servers the lander's emptyDir sits at `/data/afk/lander`,
 * and is skipped). A walk of the transcripts is no 5-minute job, so it runs
 * off the clock's tick, hourly and at the reading that crosses the line.
 */

/** How full, in percent of bytes or inodes, the home volume may get before the ops manager is woken. */
export const HOME_DISK_ALERT_PCT = 80;
export const HOME_DISK_SWEEP_MS = 5 * 60_000;
/** How long the volume may go unread before its silence reads bad. */
export const HOME_DISK_SILENT_MS = 30 * 60_000;
/** How often what grew is counted again, short of a crossing. */
export const HOME_GROWTH_MS = 60 * 60_000;
export const HOME_DISK_GROUP_KEY = "hub-server:home-disk";
/** How many of the largest repos the details name. */
export const GROWTH_REPOS = 10;

/** One thing `du` counted: a repo or a folder, and its bytes on this filesystem. */
export interface Counted {
  path: string;
  bytes: number;
}

/** What grew, as the last count found it. */
export interface Growth {
  at: string;
  repos: Counted[];
  folders: Counted[];
}

export interface HomeDiskState {
  path: string;
  startedAt: string;
  last: { figures: DiskFigures; at: string } | null;
  error: string | null;
  growth: Growth | null;
  /** When the last count started, and whether the line was crossed then: a crossing counts again once. */
  growthTried: { at: string; bad: boolean } | null;
  growthError: string | null;
}

const hub = globalThis as unknown as { __afkHomeDisk?: HomeDiskState; __afkHomeGrowth?: Promise<void> | null };

/** The sweep's state; null before it has run. */
export const homeDisk = (): HomeDiskState | null => hub.__afkHomeDisk ?? null;

const isBad = (f: DiskFigures) => bytesPercent(f) >= HOME_DISK_ALERT_PCT || inodesPercent(f) >= HOME_DISK_ALERT_PCT;

/** Read the volume once and keep what it says; a failed read keeps the last figures, to read as silence once they are old. */
export async function readHomeDisk(path = process.env.AFK_HOME_DISK_PATH, now = new Date(), statfs?: Statfs): Promise<HomeDiskState> {
  const state: HomeDiskState = hub.__afkHomeDisk ?? { path: path ?? "", startedAt: now.toISOString(), last: null, error: null, growth: null, growthTried: null, growthError: null };
  state.path = path ?? "";
  // Kept before the read, so a first statfs that never returns still reads as silence once its time is up.
  hub.__afkHomeDisk = state;
  try {
    if (!path) throw new Error("no volume is named");
    state.last = { figures: await readDiskFigures(path, statfs), at: now.toISOString() };
    state.error = null;
  } catch (e) {
    state.error = e instanceof Error ? e.message : String(e);
  }
  return state;
}

/** Whether what grew is due a count: never counted, an hour since, or the line crossed since the last count. */
export function growthDue(state: HomeDiskState, now: Date): boolean {
  if (!state.last) return false;
  const tried = state.growthTried;
  if (!tried) return true;
  if (now.getTime() - Date.parse(tried.at) >= HOME_GROWTH_MS) return true;
  return isBad(state.last.figures) && !tried.bad;
}

/** `du -x -s` over these paths, one line each, in bytes; a path it couldn't wholly read still comes back with what it read. */
export type Du = (paths: string[]) => Promise<Counted[]>;

export const du: Du = (paths) =>
  paths.length === 0
    ? Promise.resolve([])
    : new Promise((resolve, reject) => {
        execFile("du", ["-x", "-s", "-B1", "--", ...paths], { cwd: tmpdir(), timeout: 15 * 60_000, maxBuffer: CHILD_OUTPUT_BYTES }, (err, stdout) => {
          const counted = String(stdout ?? "")
            .split("\n")
            .map((line) => /^(\d+)\t(.+)$/.exec(line))
            .filter((m): m is RegExpExecArray => !!m)
            .map((m) => ({ path: m[2], bytes: Number(m[1]) }));
          if (err && counted.length === 0) reject(namedOverrun(err));
          else resolve(counted);
        });
      });

/** The entries of a directory on the volume's own device, skipping symlinks and other mounts. */
async function onVolume(dir: string, dev: number): Promise<string[]> {
  const out: string[] = [];
  for (const d of await readdir(/*turbopackIgnore: true*/ dir, { withFileTypes: true }).catch(() => [])) {
    if (d.isSymbolicLink()) continue;
    const p = path.join(/*turbopackIgnore: true*/ dir, d.name);
    const s = await stat(/*turbopackIgnore: true*/ p).catch(() => null);
    if (s && s.dev === dev) out.push(p);
  }
  return out;
}

/**
 * Count what grew: each bare repo under the git remote, and each entry at the
 * top of the volume, afk's home opened one level. Two `du` runs, since one
 * counts what an earlier argument already counted as nothing.
 */
export async function readHomeGrowth(volume: string, now = new Date(), run: Du = du, home = AFK_HOME, gitRoot = GIT_ROOT): Promise<Growth> {
  const dev = (await stat(/*turbopackIgnore: true*/ volume)).dev;
  const homeDir = path.resolve(home);
  const folders: string[] = [];
  for (const p of await onVolume(volume, dev)) {
    if (p === homeDir) folders.push(...(await onVolume(p, dev)));
    else folders.push(p);
  }
  const repos: string[] = [];
  for (const slug of await onVolume(gitRoot, dev)) repos.push(...(await onVolume(slug, dev)).filter((p) => p.endsWith(".git")));
  const largest = (c: Counted[]) => [...c].sort((a, b) => b.bytes - a.bytes);
  return {
    at: now.toISOString(),
    repos: largest(await run(repos))
      .slice(0, GROWTH_REPOS)
      .map((c) => ({ ...c, path: path.relative(gitRoot, c.path) })),
    folders: largest(await run(folders)),
  };
}

/**
 * One tick: read the volume, and start a count of what grew where one is due,
 * without waiting for it, so a long walk never holds the next reading. Returns
 * the count it started, wrapped so that awaiting the tick doesn't wait for it.
 */
export async function sweepHomeDisk(
  now = new Date(),
  { path: volume = process.env.AFK_HOME_DISK_PATH, statfs, growth = (v: string) => readHomeGrowth(v) }: { path?: string; statfs?: Statfs; growth?: (volume: string) => Promise<Growth> } = {},
): Promise<{ counting: Promise<void> } | null> {
  const state = await readHomeDisk(volume, now, statfs);
  if (state.error) log.warn("home-disk", `hub home volume: ${state.error}`);
  if (!volume || hub.__afkHomeGrowth || !growthDue(state, now)) return null;
  state.growthTried = { at: now.toISOString(), bad: !!state.last && isBad(state.last.figures) };
  const counting = growth(volume)
    .then((g) => {
      state.growth = g;
      state.growthError = null;
    })
    .catch((e) => {
      state.growthError = e instanceof Error ? e.message : String(e);
      log.warn("home-disk", `hub home volume, what grew: ${state.growthError}`);
    })
    .finally(() => {
      hub.__afkHomeGrowth = null;
    });
  hub.__afkHomeGrowth = counting;
  return { counting };
}

/** Bytes in the unit a reader takes in at a glance. */
const bytesWords = (b: number) => (b >= 2 ** 30 ? gb(b) : `${Math.round(b / 2 ** 20)} MiB`);

/** What the ops manager does about the home volume, carried on its group (AFK-4798's growth words, held by disk-growth.test.ts). */
export const RUNBOOK =
  "The hub's home volume is the server's /data: afk's git remote (each product's bare repos under /data/afk/git), the CLI transcripts (/data/afk/cells/transcripts), uploads and the rest of afk's home, /data/secrets and /data/home. Full, it fails pushes, landings, transcripts, uploads and session starts on every product. `grew` says what holds the room, counted on this volume alone, hourly and when the line is crossed: the largest bare repos, and each folder at the top of /data/afk with /data/secrets and /data/home. Nobody execs into the hub to read it. A repo holding a cruft pack frees that room only once its unreachable objects pass two weeks, and transcripts leave only as the record's retention ages them out, a setting that is the user's. Room comes from a larger volume, in the installation's hub values by a `hub` delivery, on the user's card: `server.storage`, the afk-home claim's size, or `server.sharedHome.storage` in nfs mode (on EFS the volume reads about 8 EiB and never reaches this line). " +
  growthWords("azureFiles") +
  " Once the delivery has delivered, read this group's `size` at its next reading. Where it moved, the grow is done, and nobody stops anything. Where it still reads the old size and the claim's events name a failed resize, the disk grows only while detached. " +
  growthWords("systemPool") +
  " Then the user, from a terminal that doesn't run through the hub, scales Deployment afk-hub to 0, waits until the claim's VolumeAttachment is gone, and scales it back to the release's `server.replicas`. That stop takes the whole board down, and *Always the user's own hand* in the Ops policy keeps it for the user.";

const SILENT_RUNBOOK =
  "The leader reads the home volume by a statfs of /data, named by AFK_HOME_DISK_PATH in the chart (deploy/hub/chart/templates/server.yaml). The error says why the read failed; with no error, the read itself has hung, as a share that stops answering does in nfs mode. Until it reads, nobody knows how full the volume is.";

/** The alert poll's reading: one group, bad from the threshold of bytes or inodes, or bad once the volume has gone unread too long. */
export function homeDiskReadings(state: HomeDiskState | null = homeDisk(), now: Date = new Date()): AlertReading[] {
  if (!state) return [];
  const last = state.last;
  if (last && now.getTime() - Date.parse(last.at) <= HOME_DISK_SILENT_MS) {
    const f = last.figures;
    const bytes = bytesPercent(f);
    const inodes = inodesPercent(f);
    const g = state.growth;
    return [
      {
        groupKey: HOME_DISK_GROUP_KEY,
        label: `The hub's home volume ${bytes}% full${inodes >= HOME_DISK_ALERT_PCT ? `, inodes ${inodes}%` : ""}`,
        bad: isBad(f),
        details: {
          path: state.path,
          percent: bytes,
          inodesPercent: inodes,
          threshold: HOME_DISK_ALERT_PCT,
          used: gb(f.sizeBytes - f.availableBytes),
          free: gb(f.availableBytes),
          size: gb(f.sizeBytes),
          readAt: last.at,
          grew: g
            ? {
                countedAt: g.at,
                repos: g.repos.map((c) => `${c.path} ${bytesWords(c.bytes)}`),
                folders: g.folders.map((c) => `${c.path} ${bytesWords(c.bytes)}`),
              }
            : null,
          grewError: state.growthError,
          runbook: RUNBOOK,
        },
      },
    ];
  }
  const since = last?.at ?? state.startedAt;
  if (now.getTime() - Date.parse(since) < HOME_DISK_SILENT_MS) return [];
  return [
    {
      groupKey: HOME_DISK_GROUP_KEY,
      label: `The hub's home volume unread since ${at(since)}`,
      bad: true,
      details: { path: state.path, lastReadAt: last?.at ?? null, error: state.error, runbook: SILENT_RUNBOOK },
    },
  ];
}

/** The sweep's clock, a hub leader's (or a hub's one server's), where the chart names the volume. */
export const homeDiskClock: ClockSpec = {
  name: "hub home volume sweep",
  everyMs: HOME_DISK_SWEEP_MS,
  first: "now",
  on: "hub",
  enabled: () => !!process.env.AFK_HOME_DISK_PATH && !process.env.VITEST,
  tick: async (now) => {
    await sweepHomeDisk(now);
  },
};
