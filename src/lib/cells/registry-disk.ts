import type { ClockSpec } from "../clock";
import type { AlertReading } from "../store/alert-poll";
import type { BuildkitDisk, Cell, CellDisk } from "./types";
import { growthWords } from "../disk-growth";
import { log } from "../log";

/**
 * Each cell's Zot disk, watched (AFK-1813). Dev Squad's cell Zot filled
 * while the release train pushed a runner, and the build failed with `no
 * space left on device`; nobody had been told it was nearly full.
 *
 * The cell's agent reads the disk with `df` at each hello, through a sidecar
 * in Zot's pod (`deploy/cell/chart/templates/zot.yaml`), and says it in its
 * report; the hub keeps it on the cell (`cells.registry_disk`). A
 * `cell_disk` source on the hub's own product turns every cell's last
 * reading into one alert group each, bad from {@link CELL_DISK_ALERT_PCT},
 * so the ops manager's alert poll wakes a session before a push meets a
 * full disk, as `vm_disk` does for Colima's VM (AFK-900).
 */

/** How full, in percent, a cell's Zot may get before the ops manager is woken: the agent logs from the same figure. */
export const CELL_DISK_ALERT_PCT = 80;
/** The `cell_disk` source's label on its product. */
export const CELL_DISK_SOURCE_LABEL = "Cells' Zot disks";
/** A reading older than this says nothing: the cell has stopped saying hello, which is not this alert's to tell. */
const STALE_MS = 60 * 60_000;

/** A reading as an agent sent it; null where it is missing or doesn't parse. */
export function readCellDisk(v: unknown): CellDisk | null {
  if (!v || typeof v !== "object") return null;
  const { usedBytes, sizeBytes, at } = v as Record<string, unknown>;
  if (typeof usedBytes !== "number" || typeof sizeBytes !== "number" || typeof at !== "string") return null;
  if (!Number.isFinite(usedBytes) || !Number.isFinite(sizeBytes) || usedBytes < 0 || sizeBytes <= 0 || Number.isNaN(Date.parse(at))) return null;
  return { usedBytes, sizeBytes, at };
}

export const diskPercent = (d: CellDisk) => Math.round((d.usedBytes / d.sizeBytes) * 100);

/** In GB as `df -h` counts them (2^30 bytes), so the numbers match what an operator sees in the pod. */
const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`;

/** What the ops manager does about a cell's Zot disk, carried on its group (AFK-4798's growth words, held by disk-growth.test.ts). */
export const ZOT_DISK_RUNBOOK =
  "The cell's Zot (deployment zot in its namespace, PVC zot-data) holds the release train's builds under release/, platform images synced from the hub under afk/, its clients' environment, toolchain and check images under products/, and public mirrors under mirror/. Retention keeps the newest `zot.keepReleases` tags under afk/; under release/ the newest build's own tags, the newest `zot.keepReleases` releases tagged `_built-`, the one tagged `_prepared`, the one tagged `_pinned`, which a rehearsal hub's release.json names, the hub and runner tagged `_integration`, which afk's integration runs, and every release tagged `_held-`, which an environment, a copy or a pin holds, with no count, so at most `zot.keepReleases` + 3 releases, those two images and the held releases, about 0.4 GB of layers of its own each; `zot.keepTags` elsewhere; and drops a pruned manifest once it is `zot.untaggedDelay` old. A release is about 4 GB, so a building cell needs room for one more. Read what holds it over the registry API (`/v2/_catalog`, each repository's tags), then lower a keep in the cell's values or grow zot-data. " +
  growthWords("cinder") +
  " " +
  growthWords("systemPool") +
  " So grow `zot.storage` in the cell's values by the cell's fence delivery, on whatever pool Zot runs: the delivery grows zot-data before the cell's release (deploy/cell/cell_zot_grow.py), and where the claim hasn't reached the size within five minutes, that disk grows only while detached, so it scales Zot to 0 until no VolumeAttachment holds the disk and the disk reads the size, then back to 1, and Zot's mount grows the filesystem, at most 15 minutes with the cell's pushes and pulls waiting. Its change set names the grow (`PersistentVolumeClaim/zot-data`) and the restart, so the user approves both on every fence step. Then read zot-data's `status.capacity` and this group's size at Zot's next reading. Where the delivery failed, its output names what the claim and its VolumeAttachment read, and Zot is back up; the next fence delivery finishes the grow. Record what it read as that pool's row in the installation's table of how its disks grow.";

/** What the ops manager does about a BuildKit's disk, carried on its group (AFK-4798's growth words, held by disk-growth.test.ts). */
export const BUILDKIT_DISK_RUNBOOK =
  "The figures are the disk as a build found it, before the agent made room. Each fenced BuildKit's GC caps the cache at half its disk (`maxUsedSpace`), the open BuildKit's at the disk's own size unless the cell's values name a lower cap (AFK-9644), and each keeps an eighth free, but it runs only between builds and counts only the records it doesn't mark Shared. Before each build the agent prunes the cache until half the disk is free, and where that can't, as a disk held outside the cache's records would (ingests a failed export left, say), it remakes a fenced BuildKit on an empty disk (`made`: prune or remake); the open BuildKit's disk is the chart's and never remade. The build's own output says the same. A reading bad again and again means the disk is too small for a build's working set: raise `buildkit.fenced.storage` (or `buildkit.storage`) in the cell's values by its fence delivery. " +
  growthWords("cinder") +
  " " +
  growthWords("buildsPool") +
  " So after the delivery, read the claim's `status.capacity` and the next build's reading here. Where the disk grows only while detached, the agent detaches it itself, at a build's turn, which holds every other build off that BuildKit: where the claim has read short of its request with a resize under way for five minutes, the build scales the BuildKit to zero, waits until no VolumeAttachment holds its disk and its PersistentVolume reads the request (at most fifteen minutes, ending early where the claim's `allocatedResourceStatuses` says the controller can't grow it), then brings it up, and its mount grows the filesystem. The build's output says each step. Where that status already says the controller can't grow it, the build stops nothing. Where the controller can't grow it, the disk didn't detach or grow, or the claim still reads short after the mount, the agent's log has one warning naming the claim, its request, its capacity, what happened and when the next try comes, which read_cell finds, and the builds of the next six hours leave the BuildKit attached, so a grow that can't happen stops it at most once in six hours: this is a bound, not a fault. A new request on the claim, as the next fence delivery's, or a restart of the agent tries again at once. A fence that doesn't yet let the agent read VolumeAttachments leaves the BuildKit as it is, with the same warning, until that cell's fence delivery brings the read. A fenced BuildKit is also remade on an empty disk at the new size where a build can't make room (`made`: remake). Record what it read as that pool's row in the installation's table of how its disks grow.";

/** The alert group's key for a cell. */
export const cellDiskGroupKey = (cellId: string) => `cell-disk:${cellId}`;

/** The alert poll's readings: one group per cell with a fresh reading, bad from the threshold. */
export function cellDiskReadings(cells: Cell[], now: Date = new Date()): AlertReading[] {
  const out: AlertReading[] = [];
  for (const cell of cells) {
    const d = cell.registryDisk;
    if (!d || now.getTime() - Date.parse(d.at) > STALE_MS) continue;
    const percent = diskPercent(d);
    out.push({
      groupKey: cellDiskGroupKey(cell.id),
      label: `${cell.name}'s Zot disk ${percent}% full`,
      bad: percent >= CELL_DISK_ALERT_PCT,
      details: {
        cell: cell.name,
        percent,
        threshold: CELL_DISK_ALERT_PCT,
        used: gb(d.usedBytes),
        size: gb(d.sizeBytes),
        free: gb(Math.max(0, d.sizeBytes - d.usedBytes)),
        readAt: d.at,
        runbook: ZOT_DISK_RUNBOOK,
      },
    });
  }
  return out;
}

/**
 * Each cell's BuildKits' disks, watched the same way (AFK-6222). On 9 Nov
 * Dev Squad's fenced BuildKit filled its 32Gi under eight copies of afk, and
 * every build after them failed with `no space left on device`. Its agent
 * reads each BuildKit's disk when a build takes its turn, before it makes
 * room (`makeRoom` in cell-agent/agent.mts), and says the last readings at
 * each hello; the hub keeps them on the cell (`cells.buildkit_disks`). A
 * BuildKit is at zero between builds and its disk doesn't change, so a
 * reading holds while its cell says hello, however old.
 */
const bytes = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** A cell's BuildKits' disks as its agent sent them; absent where it said nothing, which keeps what was last said. */
export function readBuildkitDisks(v: unknown): BuildkitDisk[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: BuildkitDisk[] = [];
  for (const x of v.slice(0, 50)) {
    const disk = readCellDisk(x);
    if (!disk) continue;
    const r = x as Record<string, unknown>;
    const kind = r.kind === "fenced" ? "fenced" : r.kind === "open" ? "open" : null;
    const clientId = typeof r.clientId === "string" ? r.clientId.slice(0, 200) : null;
    if (!kind || (kind === "fenced" && !clientId)) continue;
    const made = r.made as Record<string, unknown> | null | undefined;
    out.push({
      ...disk,
      kind,
      clientId: kind === "fenced" ? clientId : null,
      sharedBytes: bytes(r.sharedBytes),
      privateBytes: bytes(r.privateBytes),
      ingestBytes: bytes(r.ingestBytes),
      made: made && (made.by === "prune" || made.by === "remake") ? { by: made.by, usedBytes: bytes(made.usedBytes) } : null,
    });
  }
  return out;
}

/** A BuildKit's alert group's key on its cell. */
export const buildkitDiskGroupKey = (cellId: string, d: Pick<BuildkitDisk, "kind" | "clientId">) => `buildkit-disk:${cellId}:${d.kind === "open" ? "open" : d.clientId}`;

/** The alert poll's readings of every cell's BuildKits: one group each, bad from the threshold as the build found it; none from a cell no longer saying hello. */
export function buildkitDiskReadings(cells: Cell[], now: Date = new Date()): AlertReading[] {
  const out: AlertReading[] = [];
  for (const cell of cells) {
    if (!cell.lastSeenAt || now.getTime() - Date.parse(cell.lastSeenAt) > STALE_MS) continue;
    for (const d of cell.buildkitDisks ?? []) {
      const percent = diskPercent(d);
      const which = d.kind === "open" ? `${cell.name}'s BuildKit` : `${cell.name}'s fenced BuildKit for client ${d.clientId}`;
      const counted = d.privateBytes !== null && d.sharedBytes !== null;
      out.push({
        groupKey: buildkitDiskGroupKey(cell.id, d),
        label: `${which}: disk ${percent}% full as a build took its turn`,
        bad: percent >= CELL_DISK_ALERT_PCT,
        details: {
          cell: cell.name,
          buildkit: d.kind,
          ...(d.clientId ? { client: d.clientId } : {}),
          percent,
          threshold: CELL_DISK_ALERT_PCT,
          used: gb(d.usedBytes),
          size: gb(d.sizeBytes),
          free: gb(Math.max(0, d.sizeBytes - d.usedBytes)),
          ...(counted ? { private: gb(d.privateBytes!), shared: gb(d.sharedBytes!), outsideRecords: gb(Math.max(0, d.usedBytes - d.privateBytes! - d.sharedBytes!)) } : {}),
          ...(d.ingestBytes !== null ? { ingests: gb(d.ingestBytes) } : {}),
          ...(d.made ? { made: d.made.by, ...(d.made.usedBytes !== null ? { usedAfter: gb(d.made.usedBytes) } : {}) } : {}),
          readAt: d.at,
          runbook: BUILDKIT_DISK_RUNBOOK,
        },
      });
    }
  }
  return out;
}

/** The `cell_disk` source on its product, made once per process; a source someone disabled stays disabled. */
const made = new Map<string, Promise<boolean>>();
export function ensureCellDiskSource(slug = process.env.AFK_CELL_DISK_PRODUCT ?? "afk"): Promise<boolean> {
  let p = made.get(slug);
  if (!p) {
    p = (async () => {
      const { upsertAlertSource } = await import("../store/bound/alert-poll");
const { listProducts } = await import("../store/bound/products");
      const product = (await listProducts("active")).find((x) => x.slug === slug);
      if (!product) return false;
      await upsertAlertSource({ productId: product.id, kind: "cell_disk", label: CELL_DISK_SOURCE_LABEL });
      return true;
    })();
    // Not made, or failed: tried again at the next hello that says a disk.
    p.then((ok) => void (ok || made.delete(slug)), () => void made.delete(slug));
    made.set(slug, p);
  }
  return p;
}

/**
 * The hub's own Zot disk, watched the same way (AFK-1817). Every hub
 * delivery copies a release into it before helm applies anything, and it
 * filled once while it kept every release. A sidecar in its pod answers with
 * what `df` says of the volume (`deploy/hub/chart/templates/zot.yaml`), on a
 * port only afk's server reaches, so reading it takes no exec right in the
 * namespace afk-pg runs in. The chart names it as `AFK_HUB_ZOT_DISK_URL`;
 * the hub's leader reads it every {@link HUB_ZOT_DISK_SWEEP_MS}, and its
 * reading is one more group on the `cell_disk` source.
 */
export const HUB_ZOT_DISK_SWEEP_MS = 5 * 60_000;
/** The hub's own Zot's alert group, beside the cells'. */
export const HUB_ZOT_DISK_GROUP_KEY = "hub-zot-disk";

const hub = globalThis as unknown as { __afkHubZotDisk?: CellDisk | null };

/** The last reading the sweep took; null before one, or while the sidecar doesn't answer. */
export const hubZotDisk = (): CellDisk | null => hub.__afkHubZotDisk ?? null;

/** Read the sidecar and keep what it says; a sidecar that doesn't answer leaves no reading. */
export async function readHubZotDisk(
  url = process.env.AFK_HUB_ZOT_DISK_URL,
  now = new Date(),
  fetchImpl: typeof fetch = fetch,
): Promise<CellDisk | null> {
  let reading: CellDisk | null = null;
  if (url) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) {
        const body = (await res.json()) as Record<string, unknown>;
        reading = readCellDisk({ usedBytes: body.usedBytes, sizeBytes: body.sizeBytes, at: now.toISOString() });
      }
    } catch {
      // Zot's pod is restarting or gone: that is the hub's health check's to say, not this alert's.
    }
  }
  hub.__afkHubZotDisk = reading;
  return reading;
}

/** The alert poll's reading of the hub's own Zot: one group, bad from the threshold; none while there is no fresh reading. */
export function hubZotDiskReadings(d: CellDisk | null = hubZotDisk(), now: Date = new Date()): AlertReading[] {
  if (!d || now.getTime() - Date.parse(d.at) > STALE_MS) return [];
  const percent = diskPercent(d);
  return [
    {
      groupKey: HUB_ZOT_DISK_GROUP_KEY,
      label: `The hub's Zot disk ${percent}% full`,
      bad: percent >= CELL_DISK_ALERT_PCT,
      details: {
        percent,
        threshold: CELL_DISK_ALERT_PCT,
        used: gb(d.usedBytes),
        size: gb(d.sizeBytes),
        free: gb(Math.max(0, d.sizeBytes - d.usedBytes)),
        readAt: d.at,
        runbook:
          "The hub's own Zot (deployment zot in the hub's namespace, PVC zot-data) holds afk's releases under afk/, which each hub delivery copies in from the cell that built them before helm applies, and the cell chart's versions under afk/charts/. Retention keeps the newest `zot.keepReleases` tags of each afk/ repository and every chart version, and drops a pruned manifest once it is `zot.untaggedDelay` old. A release is about 3.7 GB, and a hub delivery refuses a copy that won't fit. Read what holds it over the registry API (`/v2/_catalog`, each repository's tags), then lower `zot.keepReleases` or raise `zot.storage` in the installation's hub values, by a `hub` delivery, which grows zot-data before it copies.",
      },
    },
  ];
}

/** The sweep's clock, a hub leader's, where the chart names the sidecar. */
export const hubZotDiskClock: ClockSpec = {
  name: "hub Zot disk sweep",
  everyMs: HUB_ZOT_DISK_SWEEP_MS,
  first: "now",
  on: "hub",
  enabled: () => !!process.env.AFK_HUB_ZOT_DISK_URL && !process.env.VITEST,
  onStart: () => void ensureCellDiskSource().catch((e) => log.warn("registry-disk", "hub zot disk: its alert source", e)),
  tick: () => readHubZotDisk(),
};
