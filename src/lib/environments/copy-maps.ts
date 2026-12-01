import type { Kube } from "../delivery/delivery-job";
import { COPY_INSTALL_LABEL } from "../delivery/throwaway-job";
import { COPY_MAX_AGE_MS } from "./copies";

/**
 * The install maps full and kind copies leave in the sandbox runner's
 * namespace (AFK-11706): each `copy-src-<16 hex>` and `copy-move-<16 hex>`
 * ConfigMap, labelled `afk.dev/copy-install=source`, is named by its content
 * and reused by any copy or move at the same content (AFK-10560), so no one
 * copy owns it and nothing deletes it at a copy's end. A sweep deletes each
 * map no Job there mounts, ended Jobs included, since they are kept a day,
 * and that no pack of this lifetime has claimed within {@link CLAIM_MS}.
 * Only the leader packs, so a claim held in this process covers every pack,
 * and one taken before a pack's read of the map keeps a reused map from the
 * sweep until its Jobs are made. A claim and a sweep's check and delete take
 * turns, so no claim lands between the two.
 */

/** How long a claim keeps a map: a copy's whole life. */
export const CLAIM_MS = COPY_MAX_AGE_MS;

/** The most maps one sweep deletes, so a backlog drains over several sweeps rather than in one tick. */
export const MAP_DELETES = 50;

/** The label every install map carries. */
export const MAP_SELECTOR = `${COPY_INSTALL_LABEL}=source`;

/** The claims and their turn, on globalThis, since a copy's install runs in the tool's bundle and the sweep in the clock's. */
const g = globalThis as unknown as { __afkCopyMapClaims?: Map<string, number>; __afkCopyMapTurn?: Promise<unknown> };
const claims = () => (g.__afkCopyMapClaims ??= new Map());

/** `fn` once every claim and delete queued before it has finished. */
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const done = (g.__afkCopyMapTurn ?? Promise.resolve()).then(fn);
  g.__afkCopyMapTurn = done.catch(() => {});
  return done;
}

/** Keep the map `name` from the sweep for {@link CLAIM_MS}: called before a pack reads or makes it. */
export function claimCopyMap(name: string, now = Date.now()): Promise<void> {
  return inTurn(async () => void claims().set(name, now));
}

/** Whether a pack of this lifetime claimed `name` within {@link CLAIM_MS}; a claim past it is dropped. */
function claimed(name: string, now: number): boolean {
  const at = claims().get(name);
  if (at !== undefined && now - at >= CLAIM_MS) claims().delete(name);
  return at !== undefined && now - at < CLAIM_MS;
}

/** Every claim dropped, for tests. */
export function forgetCopyMapClaims(): void {
  claims().clear();
}

/** What one sweep of a namespace found and did. */
export interface MapSweep {
  found: number;
  deleted: number;
  /** The bytes the deleted maps held, as packBytes counts them. */
  bytes: number;
  mounted: number;
  claimed: number;
  /** Maps past {@link MAP_DELETES}, left for the next sweep. */
  left: number;
}

type MapRef = { configMap?: { name?: string } };
type Volume = MapRef & { projected?: { sources?: MapRef[] } };
type JobSpec = { spec?: { template?: { spec?: { volumes?: Volume[] } } } };

/** The ConfigMaps one volume mounts: its own, and a projected volume's sources'. */
function volumeMaps(v: Volume): string[] {
  return [v, ...(v.projected?.sources ?? [])].map((r) => r.configMap?.name).filter((n): n is string => !!n);
}

/** Every ConfigMap a Job in `jobsJson` mounts, whatever its labels. */
export function mountedMaps(jobsJson: string): Set<string> {
  const jobs = (JSON.parse(jobsJson) as { items?: JobSpec[] }).items ?? [];
  return new Set(jobs.flatMap((j) => (j.spec?.template?.spec?.volumes ?? []).flatMap(volumeMaps)));
}

/** A go-template printing the length of each value a map holds, `b` before binaryData's and `d` before data's, so no map's data reaches this process. */
export const LENGTHS_TEMPLATE = "{{range .binaryData}}b{{len .}} {{end}}{{range .data}}d{{len .}} {{end}}";

/** The bytes a map holds, from {@link LENGTHS_TEMPLATE}'s output: binaryData's base64 read as three quarters of its length. */
export function bytesOfLengths(out: string): number {
  let bytes = 0;
  for (const m of out.matchAll(/([bd])(\d+)/g)) bytes += m[1] === "b" ? Math.floor((Number(m[2]) * 3) / 4) : Number(m[2]);
  return bytes;
}

/** Read `args` through `k`, or throw naming `what`. */
async function read(k: Kube, args: string[], what: string): Promise<string> {
  const r = await k(args);
  if (!r.ok) throw new Error(`${what} couldn't be read: ${r.out.slice(-300)}`);
  return r.stdout;
}

/** Delete `name`, sized first, unless a claim landed since the Jobs were read: what it held, or null where it is kept. */
function deleteUnclaimed(k: Kube, ns: string, name: string, now: number): Promise<number | null> {
  return inTurn(async () => {
    if (claimed(name, now)) return null;
    const bytes = bytesOfLengths(await read(k, ["-n", ns, "get", "configmap", name, "-o", `go-template=${LENGTHS_TEMPLATE}`], `${ns}/${name}`));
    const gone = await k(["-n", ns, "delete", "configmap", name, "--ignore-not-found"]);
    if (!gone.ok) throw new Error(`${ns}/${name}, an install map, couldn't be deleted: ${gone.out.slice(-300)}`);
    return bytes;
  });
}

/**
 * One sweep of the runner's namespace `ns`: its install maps listed through
 * kubectl's table, which carries no data, every Job there read for the maps
 * it mounts, and at most `cap` of the rest deleted, each sized in kubectl's
 * own process just before.
 */
export async function sweepMapsIn(k: Kube, ns: string, now = Date.now(), cap = MAP_DELETES): Promise<MapSweep> {
  const listed = await read(k, ["-n", ns, "get", "configmaps", "-l", MAP_SELECTOR, "--no-headers"], `the install maps in ${ns}`);
  const names = listed.split("\n").map((l) => l.trim().split(/\s+/)[0]).filter(Boolean).sort();
  const mounts = mountedMaps(await read(k, ["-n", ns, "get", "jobs", "-o", "json"], `the Jobs in ${ns}`));
  const out: MapSweep = { found: names.length, deleted: 0, bytes: 0, mounted: 0, claimed: 0, left: 0 };
  for (const name of names) {
    if (mounts.has(name)) out.mounted++;
    else if (out.deleted >= cap) out.left++;
    else {
      const bytes = await deleteUnclaimed(k, ns, name, now);
      if (bytes === null) out.claimed++;
      else (out.deleted++, (out.bytes += bytes));
    }
  }
  return out;
}

/** The log line a sweep of `ns` writes. */
export function mapSweepWords(product: string, ns: string, s: MapSweep): string {
  const kept = s.mounted + s.claimed;
  const left = s.left ? `, ${s.left} left for the next sweep` : "";
  return `${product}: ${s.found} install maps found in ${ns}, ${s.deleted} deleted (${Math.round(s.bytes / 1024)} KiB), ${kept} kept (${s.mounted} mounted by a Job, ${s.claimed} claimed)${left}`;
}
