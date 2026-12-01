/**
 * The repack's view of a bare repo, and the upload-pack slots' load and count, declared
 * below `git-remote.ts` so the server readings that judge them take the types
 * without reaching above themselves (AFK-5216).
 */

/** What REPACK_HELD records. */
export interface RepackHeld {
  /** `killed`: its server ended mid-repack; `failed`: git exited with an error, the message after it. */
  why: string;
  /** The process that ran the repack, as its lock named it. */
  holder: string;
  /** When the repack started, from its lock, or when it failed. */
  since: string;
  /** When it was held. */
  at: string;
  bound: string;
}

/** One bare repo as the repack sees it (AFK-4407): its packs, any `.tmp-*` pack a killed repack left, its lock and its hold. */
export interface RepackState {
  repo: string;
  packs: number;
  tmpPacks: number;
  lock: { holder: string; since: string } | null;
  held: RepackHeld | null;
}

/** What a reading takes of the upload-pack slots (`Slots` in `git-remote.ts`). */
export interface SlotsLoad {
  readonly size: number;
  load(): { busy: number; waiting: number };
  newestTaken(): number | null;
}

/** What one clone of afk took at worst in AFK-4244's reading of 1 Nov 2026: about 117 MiB, from a repo left in about 50 packs. */
export const CLONE_BYTES = 117 * 2 ** 20;

/**
 * How many upload-packs serve at once where the installation names no other
 * (`server.uploadPacks` in the hub's chart, as `AFK_UPLOAD_PACKS`), a running
 * repack among them (AFK-4244, AFK-8989). What it protects is the server
 * container's memory: at `BARE_CONFIG`'s reading of 1 Nov 2026
 * (`git-remote.ts`) a clone of afk takes about {@link CLONE_BYTES} from a
 * repo left in about 50 packs and about 10 MiB from one pack with a bitmap,
 * so six take about 700 MiB at worst, and each slot holds one pack-objects
 * thread (`pack.threads`).
 */
export const UPLOAD_PACKS_AT_ONCE = 6;

/** The slots this server keeps: `AFK_UPLOAD_PACKS` where it is a whole number from 1, else {@link UPLOAD_PACKS_AT_ONCE}. */
export function uploadPacksAtOnce(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.AFK_UPLOAD_PACKS);
  return Number.isInteger(n) && n >= 1 ? n : UPLOAD_PACKS_AT_ONCE;
}
