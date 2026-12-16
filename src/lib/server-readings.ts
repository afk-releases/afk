import { MEMORY_ALERT_PCT, readCgroupMemory, readText, SAMPLE_MS, type CgroupMemory, type Read } from "./cgroup-memory";
import { getHeapStatistics } from "node:v8";
import type { ClockSpec } from "./clock";
import type { AlertReading } from "./store/alert-poll";
import type { PodTerminated, ServerReading, ServerReadingWrite, StoreSources, UncleanEnd } from "./store/server-readings";
import type { RepackState, SlotsLoad } from "./git-remote-types";
import { gitChildren, putBackGitPeak, takeGitPeak } from "./git-children";
import { HOLDER } from "./leader-holder";
import { exitWords, takeExitNote, thisPod } from "./exit-note";
import { log } from "./log";
import { redactText, type Rules } from "./redaction";
import { countSpawnHolds, putBackSpawnTallies, takeSpawnTallies, type SpawnTally } from "./spawn-holds";
import { ensureHubWideSource } from "./ops-home";
import { keepReading, liveHeapBytes, lowestReading, observeLiveHeap, type Kept } from "./live-heap";
import { heapSampledKeeps, readHeapSampled, SAMPLED, startHeapSampling } from "./heap-sampled";

/**
 * The hub's server processes, read by the ops manager (AFK-3957). A hub runs
 * its server as a leader and a standby (AFK-1066), and nothing in afk read
 * either's memory or the standby's failed lease reads: they were lines in a
 * pod log no session may read. So every hub process, before the lease as
 * the stall log is, samples itself every {@link SAMPLE_MS} and writes to
 * `server_readings` once a minute, by role:
 *
 * - **Its memory.** RSS and V8's heap, against `heap_size_limit`, and the
 *   container's working set, as the kubelet counts it (cgroup
 *   `memory.current` less `memory.stat`'s `inactive_file`), against
 *   `memory.max`. The working set counts every child the server spawns,
 *   which RSS never does: a burst of clones' `git http-backend` and
 *   `pack-objects` took the leader past its 4Gi limit on 1 Nov 2026 with no
 *   sign in RSS. So the live git children are counted too: each
 *   `http-backend`, and each tree archived for cells' check pods (AFK-9651). A
 *   sample that first crosses {@link MEMORY_ALERT_PCT} is written at once,
 *   not at the minute, since an OOM kill leaves no last write of its own.
 * - **Its failed lease reads and renewals** (`leader.ts`), counted, with the
 *   last one's time and message.
 * - **The store's work by who sent it** (AFK-4277): what its pool's
 *   dispatcher counted for people's requests, the line's calls and the
 *   server's own work since the last write (`bySource`, `store/dispatch.ts`),
 *   added into the hour's row, so query_history reads who held the
 *   connections in an hour and install.
 * - **What it holds and can't give back** (AFK-13490): the old generation
 *   a mark-compact leaves (`live-heap.ts`) and V8's `external`, every Buffer
 *   and ArrayBuffer, each at its lowest over the last ten minutes, which
 *   staging's soak judges where the working set would read V8's slack as
 *   growth; and its native memory, RSS less V8's committed heap, at its low
 *   too, which it shows unjudged. RSS stays put while V8 commits and gives
 *   back heap it keeps resident (807 MiB against a heap of 382 to 458 within
 *   two minutes on a pinned copy, 9 Dec 2026), so RSS less heap moves
 *   opposite to the heap, and even its ten-minute low jumped 239 to 393 MiB
 *   as one dip left the window.
 * - **What its heap holds, keep by keep** (AFK-12742): each in-process
 *   keep's count, read at each write (`heap-keeps.ts`), and the hour's peak
 *   of each kept here and written whole, so a heap that climbs across a lead
 *   names what climbs with it.
 * - **How long each process it starts holds its thread** (AFK-7713), by
 *   caller and command, from `spawn-holds.ts`, into `spawn_readings`.
 * - **How the process before it ended.** A process stopped by SIGTERM
 *   writes a stop mark before it gives the lease up (`markServerStopped`, from
 *   `leader.ts`). A leader that loses its lease exits at once with none, so
 *   it reads as an unclean end too, as does a stop that ran out its hold or
 *   couldn't give the lease up; but each of those first leaves a note in its
 *   pod saying why (`exit-note.ts`, AFK-13589). At its first write, a process
 *   reads the last holder of its pod's name: one with no stop mark was
 *   killed, crashed, lost its lease or couldn't finish its stop, and that is
 *   recorded on the new process's row, with the note's cause and line where
 *   that holder left one. An end with no note was a crash or a kill, which
 *   the container's last state tells apart; its last row's lease error, the
 *   failures written before it, is kept beside.
 *
 * The leader's alert poll reads them as the `hub_server` source on afk's
 * product: memory and lease groups per role, and one group for an unclean
 * end, bad for {@link UNCLEAN_MS}. A role that writes nothing for
 * {@link SILENT_MS} reads bad, so a missing standby can't pass as a quiet
 * one. Where no ops manager hears the source, as on a client's installation,
 * the same clock keeps the unclean ends for the Admins' Inbox instead
 * ({@link keepUncleanEnds}, AFK-10712). Numbers and error messages only:
 * never a row's content or a secret.
 */

export { MEMORY_ALERT_PCT, readCgroupMemory, SAMPLE_MS, type CgroupMemory };
export const WRITE_MS = 60_000;
/** How recent a failed lease read keeps its group bad. */
export const LEASE_FAILING_MS = 10 * 60_000;
/** How long a role may write nothing before its silence reads bad. */
export const SILENT_MS = 15 * 60_000;
/** How long an unclean end reads bad after the process that found it started. */
export const UNCLEAN_MS = 60 * 60_000;
export const KEEP_MS = 30 * 24 * 3_600_000;
export const HUB_SERVER_SOURCE_LABEL = "The hub's server processes";

export const memoryGroupKey = (role: string) => `hub-server:memory:${role}`;
export const leaseGroupKey = (role: string) => `hub-server:lease:${role}`;
export const UNCLEAN_GROUP_KEY = "hub-server:unclean-end";
export const REPACK_GROUP_KEY = "hub-server:repack";
export const GIT_SLOTS_GROUP_KEY = "hub-server:git-slots";
/**
 * How long every upload-pack slot may stay taken with none of them taken
 * afresh before the git-slots group reads bad (AFK-4557). The door ends a
 * machine's git request at 10 minutes (the machines route's /git/ rule,
 * AFK-4287), and a client cut off gives its slot back, so six slow but
 * healthy readers can hold the set that long. A minute past it, a full set
 * none of which has turned over is slots that leaked, or clones that can't
 * finish: either way every fetch gets a 503.
 */
export const GIT_SLOTS_STUCK_MS = 11 * 60_000;

/** One sample of this process. */
export interface Sample {
  rss: number;
  heap: number;
  /** V8's committed heap, `heapTotal`: RSS less this is native memory; absent where it wasn't read. */
  heapTotal?: number;
  /** V8's `external`, every Buffer and ArrayBuffer among it; absent where it wasn't read. */
  external?: number;
  heapLimit: number;
  cg: CgroupMemory | null;
}

/** How much of its limit a sample takes, the worse of the working set's and the heap's, in percent. */
export function samplePercent(s: Sample): number {
  const heap = s.heapLimit > 0 ? (s.heap / s.heapLimit) * 100 : 0;
  const cg = s.cg?.max ? (s.cg.bytes / s.cg.max) * 100 : 0;
  return Math.max(heap, cg);
}

interface State {
  started: string;
  last: Sample | null;
  peaks: { rss: number; heap: number; cg: number | null };
  over: boolean;
  lease: { failures: number; at: string | null; error: string | null };
  /** The role this process last wrote as, which its stop mark goes on. */
  role: string | null;
  /** Whether the pod's last holder has been read, and what it left. */
  before: { read: boolean; unclean: UncleanEnd | null };
  /** The store's counts as the last write took them, and what writes that failed took since. */
  sources: { base: StoreSources | null; carry: StoreSources | null };
  /** Each sample's RSS less V8's committed heap over the last ten minutes, whose low each write carries (AFK-13490). */
  natives: Kept[];
  /** Each sample's `external` over the last ten minutes, whose low each write carries (AFK-13490). */
  externals: Kept[];
  /** Each keep's peak count in `hour`, which every write of the hour carries whole (AFK-12742). */
  keeps: { hour: string | null; peaks: Record<string, number> };
}

const g = globalThis as unknown as { __afkServerReadings?: State; __afkServerSampling?: boolean; __afkRepackLogged?: boolean };
const state = (): State =>
  (g.__afkServerReadings ??= {
    started: new Date().toISOString(),
    last: null,
    peaks: { rss: 0, heap: 0, cg: null },
    over: false,
    lease: { failures: 0, at: null, error: null },
    role: null,
    before: { read: false, unclean: null },
    sources: { base: null, carry: null },
    keeps: { hour: null, peaks: {} },
    natives: [],
    externals: [],
  });

/** When this process's readings began: its start, as the hub's server readings count it up. */
export function readingsStarted(): string {
  return state().started;
}

/** Whether afk's remote at boot has been logged yet, which the collector does once a process (`hub-server-collector.ts`). */
export function firstRepackLog(): boolean {
  if (g.__afkRepackLogged) return false;
  g.__afkRepackLogged = true;
  return true;
}

/** A lease read or renewal that failed, from `leader.ts`. */
export function noteLeaseFailure(message: string, at = new Date()): void {
  const l = state().lease;
  l.failures++;
  l.at = at.toISOString();
  l.error = message.slice(0, 500);
}

/** Take a sample into the peaks; true where it is the first past the line since memory was last under it. */
export function takeSample(sample: Sample, at: number = Date.now()): boolean {
  const s = state();
  s.last = sample;
  if (sample.heapTotal !== undefined) keepReading(s.natives, at, Math.max(0, sample.rss - sample.heapTotal));
  if (sample.external !== undefined) keepReading(s.externals, at, sample.external);
  s.peaks.rss = Math.max(s.peaks.rss, sample.rss);
  s.peaks.heap = Math.max(s.peaks.heap, sample.heap);
  if (sample.cg) s.peaks.cg = Math.max(s.peaks.cg ?? 0, sample.cg.bytes);
  const over = samplePercent(sample) >= MEMORY_ALERT_PCT;
  const crossed = over && !s.over;
  s.over = over;
  return crossed;
}

async function sampleHere(read: Read = readText): Promise<Sample> {
  const mem = process.memoryUsage();
  return { rss: mem.rss, heap: mem.heapUsed, heapTotal: mem.heapTotal, external: mem.external, heapLimit: getHeapStatistics().heap_size_limit, cg: await readCgroupMemory(read) };
}

/** `a` with each of `b`'s counts added, `sign` times; the pool's size is `a`'s, or `b`'s where `a` is none. */
function addSources(a: StoreSources | null, b: StoreSources | null, sign = 1): StoreSources | null {
  if (!b) return a;
  const out = { pool: a?.pool ?? b.pool } as StoreSources;
  for (const k of ["person", "line", "server"] as const) {
    const x = a?.[k] ?? { sent: 0, waited: 0, waitMs: 0, heldMs: 0 };
    out[k] = { sent: x.sent + sign * b[k].sent, waited: x.waited + sign * b[k].waited, waitMs: x.waitMs + sign * b[k].waitMs, heldMs: x.heldMs + sign * b[k].heldMs };
  }
  return out;
}

/** What the store counted since the last write took its counts, `counted` being them now; the next write's are taken from here. */
function takeSources(counted: StoreSources | null): StoreSources | null {
  const t = state().sources;
  if (!counted) return t.carry;
  const since = addSources(addSources(counted, t.base, -1), t.carry);
  t.base = counted;
  t.carry = null;
  return since;
}

const hourOf = (at: Date) => new Date(Math.floor(at.getTime() / 3_600_000) * 3_600_000).toISOString();
const podName = thisPod;

/**
 * What the next write says, the peaks, failures and the store's counts since
 * the last handed over and forgotten: `counted` is what the store's pool has
 * counted since it opened (`storeSources`), null where nothing counts.
 */
export function takeWrite(role: string, now: Date, extra: Partial<ServerReadingWrite> = {}, counted: StoreSources | null = null): ServerReadingWrite | null {
  const s = state();
  const last = s.last;
  if (!last) return null;
  const sources = takeSources(counted);
  const w: ServerReadingWrite = {
    hour: hourOf(now),
    holder: HOLDER,
    role,
    pod: podName(),
    version: process.env.NEXT_PUBLIC_AFK_VERSION || "unknown",
    started: s.started,
    readAt: now.toISOString(),
    rssBytes: last.rss,
    rssPeak: Math.max(s.peaks.rss, last.rss),
    heapBytes: last.heap,
    heapPeak: Math.max(s.peaks.heap, last.heap),
    heapLimit: last.heapLimit,
    cgBytes: last.cg?.bytes ?? null,
    cgPeak: last.cg ? Math.max(s.peaks.cg ?? 0, last.cg.bytes) : null,
    cgMax: last.cg?.max ?? null,
    liveHeapBytes: liveHeapBytes(now.getTime()),
    nativeBytes: lowestReading(s.natives, now.getTime()),
    externalBytes: lowestReading(s.externals, now.getTime()),
    gitChildren: gitChildren(),
    gitChildrenPeak: takeGitPeak(),
    leaseFailures: s.lease.failures,
    leaseFailedAt: s.lease.at,
    leaseError: s.lease.error,
    unclean: s.before.unclean,
    sources,
    ...extra,
  };
  s.peaks = { rss: 0, heap: 0, cg: null };
  s.lease = { failures: 0, at: null, error: null };
  return w;
}

/**
 * The keeps a row holds, at most: the largest. It bounds the row's `keeps`,
 * which every minute's write rewrites whole and a read of a lead's rows takes
 * hour by hour, to a few KB (a name and a number each, about 50 bytes). A
 * pinned copy's row held 89 nonzero keeps on 2 Dec 2026 (AFK-12742), so 200
 * holds every one with room for the board to grow keeps; a keep past the
 * 200th, the smallest of the hour, is left out of the row.
 */
export const MAX_KEEPS = 200;

/**
 * The keeps the memory group's details name: the hour's largest. The details
 * travel in every alert word the poll tells the ops manager, so they name
 * what a reader takes in at a glance, which is the heap spaces and the few
 * largest keeps; the row's `keeps` holds the rest.
 */
const ALERT_KEEPS = 12;

/** The hour's largest keeps on a row, for the memory group's details, the sampled heap's left out; null on a row that read none. */
const alertKeeps = (r: Pick<ServerReading, "keeps">) => (r.keeps ? largestKeeps(Object.fromEntries(Object.entries(r.keeps).filter(([k]) => !k.startsWith(SAMPLED))), ALERT_KEEPS) : null);

/** The sampled heap's figures the memory group's details name: the total and the five largest files, as the stall line names a profile's top five frames. */
const ALERT_SAMPLED = 6;

/**
 * The files the memory group's details name as holding the most of the
 * sampled heap (AFK-14333), a group of their own beside the keeps, with the
 * total sampled; null on a row that read none.
 */
const alertSampled = (r: Pick<ServerReading, "keeps">) => {
  const sampled = Object.entries(r.keeps ?? {}).filter(([k]) => k.startsWith(SAMPLED));
  return sampled.length ? largestKeeps(Object.fromEntries(sampled), ALERT_SAMPLED) : null;
};

/** The `most` largest of `peaks`, leaving out what is nothing. */
export function largestKeeps(peaks: Record<string, number>, most: number = MAX_KEEPS): Record<string, number> {
  return Object.fromEntries(
    Object.entries(peaks)
      .filter(([, n]) => n > 0)
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
      .slice(0, most),
  );
}

/**
 * `read` into the hour's peaks, starting them again at a new hour: what each
 * write of `hour` carries, its largest {@link MAX_KEEPS}. A failed write
 * loses nothing, since the peaks stay here until the hour turns.
 */
export function takeKeeps(hour: string, read: Record<string, number>): Record<string, number> {
  const k = state().keeps;
  if (k.hour !== hour) k.peaks = {};
  k.hour = hour;
  for (const [name, n] of Object.entries(read)) k.peaks[name] = Math.max(k.peaks[name] ?? 0, n);
  return largestKeeps(k.peaks);
}

/** What a write of `hour` carries in `keeps`: the keeps as `takeKeeps` takes them, and the sampled heap's figures beside them, outside their cap (AFK-14333). */
export function rowKeeps(hour: string, read: Record<string, number>, sampled: Record<string, number>): Record<string, number> {
  return { ...takeKeeps(hour, read), ...sampled };
}

/** What a write that failed took, back into memory beside whatever came since. */
function putBack(w: ServerReadingWrite): void {
  const s = state();
  s.peaks.rss = Math.max(s.peaks.rss, w.rssPeak);
  s.peaks.heap = Math.max(s.peaks.heap, w.heapPeak);
  if (w.cgPeak !== null) s.peaks.cg = Math.max(s.peaks.cg ?? 0, w.cgPeak);
  putBackGitPeak(w.gitChildrenPeak);
  s.lease.failures += w.leaseFailures;
  s.lease.at ??= w.leaseFailedAt;
  s.lease.error ??= w.leaseError;
  s.sources.carry = addSources(s.sources.carry, w.sources ?? null);
}

/**
 * Why the pod's last holder ended, from its pod (AFK-6322): read only in a
 * pod, where the hub runs.
 */
async function previousEnd(pod: string): Promise<Pick<UncleanEnd, "terminated" | "lastLines">> {
  return process.env.KUBERNETES_SERVICE_HOST ? (await import("./pod-terminated")).readPreviousEnd(pod) : {};
}

/** A container's exit in a line's words: ` (exit 137, OOMKilled, at …)`, or nothing where unread. */
export function terminatedWords(t: PodTerminated | null | undefined): string {
  if (!t) return "";
  const said = [t.exitCode !== null ? `exit ${t.exitCode}` : null, t.signal !== null ? `signal ${t.signal}` : null, t.reason, t.finishedAt ? `at ${t.finishedAt.slice(0, 19).replace("T", " ")} UTC` : null].filter(Boolean);
  return said.length ? ` (${said.join(", ")})` : "";
}

/** Write this process's readings once: the first write reads how the pod's last holder ended. */
export async function writeServerReadings(now = new Date(), extra: Partial<ServerReadingWrite> = {}): Promise<void> {
  const db = { ...(await import("./store/bound/server-readings")) };
  const s = state();
  if (!s.before.read) {
    const end = await endBefore(await db.uncleanServerBefore(podName(), HOLDER));
    s.before.unclean = end && { ...end, ...(await previousEnd(podName())) };
    s.before.read = true;
    if (s.before.unclean?.terminated) log.warn("server-readings", `the last server in this pod (${s.before.unclean.holder}) ended its container${terminatedWords(s.before.unclean.terminated)}`);
  }
  const { processRole } = await import("./stall-log");
  const role = extra.role ?? (await processRole());
  const { readKeeps } = await import("./heap-keeps");
  const keeps = rowKeeps(hourOf(now), readKeeps(), heapSampledKeeps());
  const w = takeWrite(role, now, { keeps, ...extra }, await db.storeSources());
  if (!w) return;
  try {
    await db.writeServerReading(w);
    s.role = role;
  } catch (e) {
    putBack(w);
    throw e;
  }
  await writeSpawnHolds(w.hour, role, db.writeSpawnReading);
}

/** The end the store found before this process in its pod, with the note its holder left as it exited, where it left one; any other note in the pod is stale, and goes (AFK-13589). */
async function endBefore(unclean: UncleanEnd | null): Promise<UncleanEnd | null> {
  const note = await takeExitNote(podName(), unclean?.holder ?? null);
  if (!unclean) return null;
  const end = note ? { ...unclean, exitNote: { cause: note.cause, reason: note.reason, at: note.at } } : unclean;
  log.warn("server-readings", `the last server in this pod (${end.holder}, ${end.role}) ended with no stop mark${note ? `: ${exitWords(note)}` : ""}`);
  return end;
}

/** The holds of the processes this server started since the last write (AFK-7713); what a failed write took goes back. */
export async function writeSpawnHolds(hour: string, role: string, write: (hour: string, holder: string, role: string, t: SpawnTally) => Promise<void>): Promise<void> {
  const tallies = takeSpawnTallies();
  for (let i = 0; i < tallies.length; i++) {
    try {
      await write(hour, HOLDER, role, tallies[i]);
    } catch (e) {
      putBackSpawnTallies(tallies.slice(i));
      throw e;
    }
  }
}

/**
 * The stop mark, on SIGTERM before the lease is given up (`leader.ts`): on the
 * role it last wrote as, so a leader giving the lease up never writes a
 * standby's row. Waits at most `waitMs`, since the exit must not hang on a
 * store that doesn't answer.
 */
export async function markServerStopped(code: number, waitMs = 3_000): Promise<void> {
  if (!g.__afkServerSampling) return;
  const now = new Date();
  const s = state();
  const mark = writeServerReadings(now, { stoppedAt: now.toISOString(), stopCode: code, ...(s.role ? { role: s.role } : {}) });
  await Promise.race([mark, new Promise((r) => setTimeout(r, waitMs).unref())]).catch((e) =>
    log.warn("server-readings", "the stop mark could not be written", e),
  );
}

/** Starts sampling, once per process, on a hub: every {@link SAMPLE_MS}, writing at once where memory first crosses its line. */
export function startServerReadings(): void {
  if (g.__afkServerSampling) return;
  if (process.env.AFK_HUB !== "1" || process.env.VITEST) return;
  g.__afkServerSampling = true;
  state();
  countSpawnHolds();
  observeLiveHeap();
  startHeapSampling();
  const tick = async () => {
    if (!takeSample(await sampleHere())) return;
    log.warn("server-readings", `memory past ${MEMORY_ALERT_PCT}% of its limit`);
    await writeServerReadings();
  };
  void tick().catch(() => {});
  setInterval(() => void tick().catch((e) => log.warn("server-readings", "a sample could not be written", e)), SAMPLE_MS).unref();
}

/** The `hub_server` source on the product that holds afk's hub-wide sources (`ops-home.ts`); a source someone disabled stays disabled. */
export const ensureHubServerSource = (): Promise<boolean> => ensureHubWideSource("hub_server", HUB_SERVER_SOURCE_LABEL);

/* ---------------------------------------------------------------------------
 * The Admins' item where no ops manager hears the source (AFK-10712).
 * ------------------------------------------------------------------------- */

/** One end a process found in its pod: the ended process's last figures, and when the one after it started. */
export interface KeptEnd {
  pod: string;
  holder: string;
  role: string;
  lastAt: string;
  cgBytes: number | null;
  cgMax: number | null;
  /** When the process that found it started: the restart. */
  foundAt: string;
  /** Why it exited, where it left a note (AFK-13589); null where it left none. */
  exitNote?: { cause: string; reason: string; at: string } | null;
  /** Its container's exit, as the process that found it read it from the pod (AFK-6322); null or absent where unread. */
  terminated?: PodTerminated | null;
}

/**
 * What the clock last read of the unclean ends, for the Admins' item. The
 * `hub_server` source reaches an ops manager only where it sits on a product
 * with the ops manager on, which `ensureHubServerSource` puts on the product
 * that holds afk's hub-wide sources (`ops-home.ts`, AFK-13422); until then a
 * client's installation, the local sample among them, had none, and nobody
 * heard a server that kept ending (AFK-10712). Where none hears it, the Inbox lists
 * the ends of the last {@link UNCLEAN_MS} to the installation's Admins
 * (`unclean-end-words.ts`), as it lists the node's disk (AFK-10028).
 */
export interface UncleanEndsKept {
  /** The ends found in the last {@link UNCLEAN_MS} as the tick read them, once per finding process, oldest first. */
  ends: KeptEnd[];
  /** The heap the newest end's process last wrote, from its own last row; null where that row is gone. */
  heap: { bytes: number; limit: number; at: string } | null;
  /** Whether an ops manager hears the source, as `opsManagerHears` read it; null before it has. */
  heard: boolean | null;
  /** The node this server runs on, so the item names the local sample's own commands there. */
  node: string | null;
}

const kept = globalThis as unknown as { __afkUncleanEnds?: UncleanEndsKept };

/** What the clock last kept; null before it has run. */
export const uncleanEndsKept = (): UncleanEndsKept | null => kept.__afkUncleanEnds ?? null;

/** The kept ends whose restart is within {@link UNCLEAN_MS} of `now`. */
export const endsWithin = (k: UncleanEndsKept, now: Date): KeptEnd[] => k.ends.filter((e) => now.getTime() - Date.parse(e.foundAt) < UNCLEAN_MS);

/**
 * Whether the Inbox lists the ends to the Admins: no ops manager hears the
 * source, and an end was found within {@link UNCLEAN_MS}. An upgrade lists
 * nothing, since its new pod has no process before it under its name.
 */
export function uncleanEndsListed(k: UncleanEndsKept | null = uncleanEndsKept(), now: Date = new Date()): boolean {
  return !!k && k.heard === false && endsWithin(k, now).length > 0;
}

/**
 * Read the ends of the last {@link UNCLEAN_MS}, the newest one's heap, and
 * whether an ops manager hears the source, and keep them for the Inbox;
 * nudges where the item comes or goes. `reads` is the store's, as the suite
 * scripts it.
 */
export async function keepUncleanEnds(
  now: Date = new Date(),
  reads?: { ends: (sinceIso: string) => Promise<ServerReading[]>; last: (pod: string, holder: string) => Promise<ServerReading | null>; heard: () => Promise<boolean> },
): Promise<UncleanEndsKept> {
  const r = reads ?? (await storeReads());
  const listed = uncleanEndsListed(uncleanEndsKept(), now);
  const rows = await r.ends(new Date(now.getTime() - UNCLEAN_MS).toISOString());
  // A process carries what it found onto each hour's row: one end a process, as hubServerReadings counts them.
  const ends = [...new Map(rows.filter((x) => x.unclean).map((x) => [x.holder, x])).values()]
    .map((x): KeptEnd => ({ pod: x.pod, holder: x.unclean!.holder, role: x.unclean!.role, lastAt: x.unclean!.lastAt, cgBytes: x.unclean!.cgBytes, cgMax: x.unclean!.cgMax, foundAt: x.started, exitNote: x.unclean!.exitNote ?? null, terminated: x.unclean!.terminated ?? null }))
    .sort((a, b) => a.foundAt.localeCompare(b.foundAt));
  const newest = ends.at(-1);
  const row = newest ? await r.last(newest.pod, newest.holder) : null;
  const heard = await r.heard().catch((e) => {
    log.warn("server-readings", "whether an ops manager hears the hub_server source", e);
    return uncleanEndsKept()?.heard ?? null;
  });
  const k: UncleanEndsKept = {
    ends,
    heap: row ? { bytes: row.heapBytes, limit: row.heapLimit, at: row.readAt } : null,
    heard,
    node: process.env.NODE_NAME ?? null,
  };
  kept.__afkUncleanEnds = k;
  if (uncleanEndsListed(k, now) !== listed) {
    const { nudge } = await import("./live");
    nudge();
  }
  return k;
}

async function storeReads() {
  const [{ uncleanServerEnds, lastServerReading }, { opsManagerHears }] = await Promise.all([import("./store/bound/server-readings"), import("./node-disk")]);
  return { ends: uncleanServerEnds, last: lastServerReading, heard: opsManagerHears };
}

let prunedAt = 0;

/**
 * The write clock: every hub process, from before the lease. The process
 * that reads the alerts (the leader, or a hub's one server) also makes the
 * source and drops rows past {@link KEEP_MS}, hourly.
 */
export const serverReadingsClock: ClockSpec = {
  name: "server readings",
  everyMs: WRITE_MS,
  first: 10_000,
  enabled: () => g.__afkServerSampling === true,
  tick: async (now) => {
    await readHeapSampled(now.getTime()).catch((e) => log.warn("heap-sampled", "the samples could not be read", e));
    await writeServerReadings(now);
    const role = state().role;
    if (role !== "leader" && role !== "hub") return;
    await ensureHubServerSource().catch((e) => log.warn("server-readings", "the hub_server alert source", e));
    await keepUncleanEnds(now).catch((e) => log.warn("server-readings", "the unclean ends the Admins' Inbox reads", e));
    if (now.getTime() - prunedAt < 3_600_000) return;
    const { pruneServerReadings } = await import("./store/bound/server-readings");
    await pruneServerReadings(new Date(now.getTime() - KEEP_MS).toISOString());
    prunedAt = now.getTime();
  },
};

/* ---------------------------------------------------------------------------
 * The alert poll's readings.
 * ------------------------------------------------------------------------- */

const gb = (bytes: number | null) => (bytes === null ? null : `${(bytes / 2 ** 30).toFixed(2)} GB`);
const pct = (n: number, of: number | null) => (of ? Math.round((n / of) * 100) : null);
const at = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

const MEMORY_RUNBOOK =
  "afk-hub's container (Deployment afk-hub in the hub's namespace) is OOM-killed at its memory limit, `server.resources` in the installation's hub values (afk-deploy hub/values.yaml). The working set counts every child of the server, git http-backend, pack-objects and the tree archives check pods fetch included, which the server's RSS doesn't: many live git children means a burst of clones, which the route readings' POST /git counts show, or of trees archived for cells' check pods, one a tree on offer however many pods ask (AFK-9651), which GET /api/cells/agent/tree's counts show. A heap near its limit means V8 aborts with `heap out of memory`: the keeps in the details, and `server_readings.keeps` hour by hour across the lead (a keep's count by name; a name ending bytes or size is a size), say which keep grew, beside the stall lines (`[afk] stall:` with rss= and heap=) and the route readings. Raise the limit by a `hub` delivery on the user's card, or find what holds the memory.";
const LEASE_RUNBOOK =
  "The lease is one row in afk-pg (`server_leases`, src/lib/leader.ts). A standby that can't read it can't take over when the leader goes. A leader that can't renew it for 10 s exits and comes back as a standby. The message names why: a refused or timed-out connection points at afk-pg (its pods, its connections, its disk; read the hub_pg_disk source too), not at the server.";
const SILENT_RUNBOOK =
  "Every hub server process writes its readings each minute from boot, so silence means the process isn't running or can't write to afk-pg. With the lease on there should be two afk-hub pods in the hub's namespace, one leading: `kubectl get pods -l app=afk-hub` and the Deployment's events. A missing standby means nothing takes over when the leader goes.";
const UNCLEAN_RUNBOOK =
  "A server stopped by SIGTERM writes a stop mark before it gives the lease up. One whose container restarted in the same pod without one was killed, crashed, was a leader that lost its lease, which exits at once, or was a stop that ran out its hold or couldn't give the lease up. A leader that lost its lease, and such a stop, leaves a note in its pod as it exits (src/lib/exit-note.ts, AFK-13589), which the details carry as `exit`: its cause and the line it logged. An end with no `exit` was a crash or a kill, or came from a release before AFK-13589. A lease error in the details is the last failure its rows wrote, not why it exited. The tell is the container's last state in `kubectl describe pod <pod>`, until the pod is replaced: `OOMKilled` with exit code 137 is a kill at the memory limit; exit code 1 is a lost lease (`lose` exits 1) or a crash, so don't count it as an OOM kill. Its last working set against its limit is in the details, and the memory groups' peaks and git children say what took it there.";

const REPACK_RUNBOOK =
  "The leader repacks a bare repo on afk's remote (afk-home's git/<slug>/<repo>.git) once it holds more than 8 packs, inside a bounded heap (`ulimit -d`, src/lib/git-remote.ts, AFK-4407, AFK-7670). A repack whose server ended mid-repack (`killed`: its lock went stale) or whose git failed (`failed`, with the step, prune or repack, and git's last line) leaves afk-repack.held in the repo, and the repo is not repacked again until a change to the bound or to the repack's commands: a repack that killed its server once would kill it on every try. A held repo still serves, but its packs pile up, so each clone of it takes more memory: a clone of afk from about 50 packs took ~117 MiB against ~10 MiB from one pack (AFK-4244). Only a release whose bound or commands change (`repackBoundKey`), or a new memory limit on the hub's server, whose quarter is the bound (`repackMemoryKb`), clears a hold, so find what the repack needed (the repo's size, its biggest objects) and change the bound or the repo by a change to afk; never delete the file by hand. A repack still running when an older afk (before AFK-4407) was stopped by SIGTERM leaves its lock too, so the first install carrying this may hold a repo that was never killed: its why reads `killed` all the same.";

/** Repos the repack has something to say about, as `repackStates` reads them; the alert reads bad while any is held. */
export function repackReading(states: RepackState[]): AlertReading {
  const held = states.filter((s) => s.held);
  return {
    groupKey: REPACK_GROUP_KEY,
    label: held.length
      ? `${held.length} repo${held.length === 1 ? "" : "s"} on afk's remote left unrepacked: ${held.map((s) => `${s.repo} (${s.held!.why.split(":")[0]})`).join(", ")}`
      : "Every repo on afk's remote repacks",
    bad: held.length > 0,
    details: states.length ? { repos: states, runbook: REPACK_RUNBOOK } : null,
  };
}

/** What the git slots' group says to do, with this server's own slots and wait (`git-remote.ts`). */
const gitSlotsRunbook = (size: number, waitMs: number) =>
  `afk's git remote serves at most ${size} clones and fetches at once (server.uploadPacks in the hub's chart, else UPLOAD_PACKS_AT_ONCE in src/lib/git-remote.ts, AFK-4244, AFK-8989); a push never takes a slot, so landings still go, while a protocol v2 fetch's ref listing takes one as its clone does. A request with no slot waits ${Math.round(waitMs / 1000)} s and is answered 503, so while every slot stays taken each session pod's start-up clone, each Do's clone and fetch, and a Mac's build fetch fail. A slot comes back when its git http-backend exits. Every slot taken with none taken afresh for 11 minutes, past the door's 10 minutes on a machine's git request, is slots a server lost track of (AFK-4557: a client cut off mid-answer, before the fix) or clones that never finish. The leader's git children in the memory group's details say whether git is still running: none running with every slot taken is a leak, which only a restart of the leader frees, by a \`hub\` delivery on the user's card (an Install now). Read POST /git's route readings and \`read_hub_log\` with grep \`turned a fetch\` for the 503s.`;

/** The poll process's own upload-pack slots: bad while every slot is taken and none was taken in the last GIT_SLOTS_STUCK_MS. */
export function gitSlotsReading(slots: SlotsLoad, now: Date, waitMs: number): AlertReading {
  const { busy, waiting } = slots.load();
  const newest = slots.newestTaken();
  const stuck = busy >= slots.size && newest !== null && now.getTime() - newest > GIT_SLOTS_STUCK_MS;
  return {
    groupKey: GIT_SLOTS_GROUP_KEY,
    label: stuck
      ? `Every one of afk's ${slots.size} upload-pack slots taken since ${at(new Date(newest!).toISOString())}, ${waiting} waiting`
      : "afk's git remote turns its upload-pack slots over",
    bad: stuck,
    details: {
      busy,
      waiting,
      size: slots.size,
      newestTakenAt: newest === null ? null : new Date(newest).toISOString(),
      lineMinutes: GIT_SLOTS_STUCK_MS / 60_000,
      runbook: gitSlotsRunbook(slots.size, waitMs),
    },
  };
}

/** The memory group's details: a row's figures against their limits, its largest keeps, and the runbook. */
function memoryDetails(r: ServerReading, ws: number | null, heap: number) {
  return {
    holder: r.holder,
    version: r.version,
    readAt: r.readAt,
    threshold: MEMORY_ALERT_PCT,
    workingSet: gb(r.cgBytes),
    workingSetPeak: gb(r.cgPeak),
    limit: gb(r.cgMax),
    workingSetPercent: ws,
    rss: gb(r.rssBytes),
    rssPeak: gb(r.rssPeak),
    heap: gb(r.heapBytes),
    heapPeak: gb(r.heapPeak),
    heapLimit: gb(r.heapLimit),
    heapPercent: heap,
    gitChildren: r.gitChildren,
    gitChildrenPeak: r.gitChildrenPeak,
    // The hour's largest keeps (AFK-12742); the row's `keeps` holds the rest.
    keeps: alertKeeps(r),
    // What holds the sampled heap, by afk's file that made it (AFK-14333).
    sampled: alertSampled(r),
    runbook: MEMORY_RUNBOOK,
  };
}

/**
 * Rows' unclean ends with their kept last lines redacted again with `rules`,
 * afk's rules as they are now, as `read_hub_log` redacts on every read: the
 * lines were redacted as written, under the rules then (AFK-6322).
 */
export function linesRedacted(rows: ServerReading[], rules: Rules): ServerReading[] {
  return rows.map((r) =>
    r.unclean?.lastLines ? { ...r, unclean: { ...r.unclean, lastLines: r.unclean.lastLines.map((l) => redactText(l, rules).text) } } : r,
  );
}

/**
 * The `hub_server` source's readings, from each role's newest row and the
 * unclean ends found in the last hour. `roles` are those a process should be
 * writing as; `upSince` is when the reading process started, before which
 * nobody's silence counts.
 */
export function hubServerReadings(
  newest: ServerReading[],
  unclean: ServerReading[],
  roles: string[],
  now: Date,
  upSince: number,
): AlertReading[] {
  const out: AlertReading[] = [];
  for (const role of roles) {
    const r = newest.find((x) => x.role === role);
    const fresh = r && now.getTime() - Date.parse(r.readAt) <= SILENT_MS;
    if (!fresh) {
      const since = r?.readAt ?? new Date(upSince).toISOString();
      if (now.getTime() - Date.parse(since) < SILENT_MS) continue;
      const details = { lastReadAt: r?.readAt ?? null, holder: r?.holder ?? null, runbook: SILENT_RUNBOOK };
      out.push({ groupKey: memoryGroupKey(role), label: `The hub's ${role} unread since ${at(since)}`, bad: true, details });
      out.push({ groupKey: leaseGroupKey(role), label: `The hub's ${role} unread since ${at(since)}`, bad: true, details });
      continue;
    }
    const ws = pct(r.cgBytes ?? 0, r.cgMax);
    const heap = pct(r.heapBytes, r.heapLimit) ?? 0;
    const worst = Math.max(ws ?? 0, heap);
    out.push({
      groupKey: memoryGroupKey(role),
      label:
        ws !== null
          ? `The hub's ${role} at ${ws}% of its memory limit (${gb(r.cgBytes)} of ${gb(r.cgMax)}), heap ${heap}%`
          : `The hub's ${role} heap at ${heap}% of its limit (${gb(r.heapBytes)} of ${gb(r.heapLimit)})`,
      bad: worst >= MEMORY_ALERT_PCT,
      details: memoryDetails(r, ws, heap),
    });
    const failing = r.leaseFailedAt !== null && now.getTime() - Date.parse(r.leaseFailedAt) <= LEASE_FAILING_MS;
    out.push({
      groupKey: leaseGroupKey(role),
      label: failing
        ? `The hub's ${role} failed to read its lease at ${at(r.leaseFailedAt!)}: ${r.leaseError ?? "no message"}`
        : `The hub's ${role} reads its lease`,
      bad: failing,
      details: {
        holder: r.holder,
        readAt: r.readAt,
        failuresThisHour: r.leaseFailures,
        lastFailedAt: r.leaseFailedAt,
        lastError: r.leaseError,
        runbook: LEASE_RUNBOOK,
      },
    });
  }
  out.push(uncleanReading(unclean, now));
  return out;
}

/** An unclean end's last figures, why it exited where it left a note (AFK-13589), and its container's exit and last lines where the process after it read them (AFK-6322), for the group's details. */
const endedDetails = (r: ServerReading) => {
  const u = r.unclean!;
  return {
    pod: r.pod,
    holder: u.holder,
    role: u.role,
    lastReadAt: u.lastAt,
    lastWorkingSet: gb(u.cgBytes),
    limit: gb(u.cgMax),
    lastRss: gb(u.rssBytes),
    lastLeaseFailedAt: u.leaseFailedAt,
    lastLeaseError: u.leaseError,
    // Null where it left no note, as a crash or a kill leaves none.
    exit: u.exitNote ? { words: exitWords(u.exitNote), ...u.exitNote } : null,
    // Its container's lastState.terminated and last lines, read from its pod by the process after it (AFK-6322).
    terminated: u.terminated ?? null,
    lastLines: u.lastLines ?? null,
    restartedAs: r.holder,
    restartedAt: r.started,
  };
};

/** The unclean-end group, from the ends processes found in the last {@link UNCLEAN_MS}. */
function uncleanReading(unclean: ServerReading[], now: Date): AlertReading {
  // A process carries what it found onto each hour's row: one entry a process.
  const ended = [...new Map(unclean.filter((r) => r.unclean && now.getTime() - Date.parse(r.started) < UNCLEAN_MS).map((r) => [r.holder, r])).values()];
  const last = ended.at(-1);
  return {
    groupKey: UNCLEAN_GROUP_KEY,
    label: last
      ? `The hub's ${last.unclean!.role} in pod ${last.pod} ended with no stop mark after ${at(last.unclean!.lastAt)}${last.unclean!.exitNote ? `: ${exitWords(last.unclean!.exitNote)}` : ""}${terminatedWords(last.unclean!.terminated)}`
      : "No hub server ended uncleanly in the last hour",
    bad: !!last,
    details: last ? { ended: ended.map(endedDetails), runbook: UNCLEAN_RUNBOOK } : null,
  };
}
