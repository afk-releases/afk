import { statfs as statfsAsync } from "node:fs/promises";
import { kube } from "./cells/kube";
import type { ClockSpec } from "./clock";
import type { AlertReading } from "./store/alert-poll";
import { nudge } from "./live";
import { log } from "./log";
import { shellImage, shellNamespace } from "./shell-pods/pods";

/**
 * The hub node's own disk, watched (AFK-6436). The hub's system node has one
 * OS disk for the OS, container images, container logs and every emptyDir
 * not held in memory, the leader's and standby's lander clones and people's
 * shell pods among them. On 9 Nov 2026 it reached DiskPressure, the node
 * took a NoSchedule taint, and nothing read it.
 *
 * An emptyDir is a directory on that filesystem, so a `statfs` of one reads
 * the node's disk with no pod or role of its own: afk's server holds no right
 * to read nodes, and needs none. The shells' quota, below, is the one
 * figure here it reads through a role, `afk-hub-shells`. The chart mounts
 * one that nothing writes, `node-disk`, in every shape, since the lander's (`/data/afk/lander`) is an
 * emptyDir only with two servers and sits on afk-home's claim with one, and
 * names it as `AFK_NODE_DISK_PATH`. The leader reads it every
 * {@link NODE_DISK_SWEEP_MS} into one group on the `hub_server` source, bad
 * from {@link NODE_DISK_ALERT_PCT} of bytes or of inodes used.
 *
 * Used counts as the kubelet counts it: everything but what an unprivileged
 * writer may still take (`f_bavail`), against the filesystem's blocks, so the
 * root reserve reads as full. The kubelet evicts below 10% of bytes or 5% of
 * inodes free, and garbage-collects images from 85% used, so the group
 * reads bad where that collection should already be freeing room, before
 * any eviction.
 *
 * A mount that can't be read is a reading too: once the sweep has had
 * nothing from it for {@link NODE_DISK_SILENT_MS}, the group reads bad.
 * {@link readDiskFigures} reads any mount: `home-disk.ts` reads the hub's
 * home volume with it (AFK-4669).
 *
 * The group reaches an ops manager only where the `hub_server` source sits
 * on a product with the ops manager on, which `ensureHubServerSource` puts
 * on the product that holds afk's hub-wide sources (`ops-home.ts`). Where
 * none hears it, as on an installation with no ops manager on, the Inbox lists the reading to the installation's Admins
 * while it reads full ({@link nodeDiskListed}, AFK-10028), pushed like any
 * new item, and drops it once the disk is under the threshold again. The
 * tick reads which it is, so the Inbox reads only what the sweep kept.
 *
 * Each tick also reads the afk-shells ResourceQuota, `shells`, that caps
 * people's shell pods together on this disk (AFK-7952), and the group's
 * details carry its `hard` and `used` `limits.ephemeral-storage` beside the
 * node's own figures, since no session may read afk-shells itself. A quota
 * the hub can't read changes nothing of the reading but those details, which
 * say why.
 */

/** How full, in percent of bytes or inodes, the node's disk may get before the ops manager is woken. */
export const NODE_DISK_ALERT_PCT = 85;
export const NODE_DISK_SWEEP_MS = 5 * 60_000;
/** How long the mount may go unread before its silence reads bad. */
export const NODE_DISK_SILENT_MS = 30 * 60_000;
export const NODE_DISK_GROUP_KEY = "hub-server:node-disk";

/** A filesystem as `statfs` counts it, in bytes and inodes. */
export interface DiskFigures {
  sizeBytes: number;
  /** What an unprivileged writer may still take: the kubelet's `available`. */
  availableBytes: number;
  inodes: number;
  inodesFree: number;
}

/** What the sweep keeps of one mount: since when it has run, its last figures, and why the last read failed. */
export interface MountDiskState {
  path: string;
  node: string | null;
  startedAt: string;
  last: { figures: DiskFigures; at: string } | null;
  error: string | null;
  /** Since when the figures have read full without a break, from the threshold of bytes or inodes; null while they don't. */
  fullSince?: string | null;
  /** Whether an ops manager hears the group (AFK-10028), as the clock's last tick read it; null or absent before one has. */
  heard?: boolean | null;
  /** The shells' quota as the last tick read it (AFK-7952); absent before one has. */
  shellsQuota?: ShellsQuota;
}

/** The `shells` ResourceQuota's `limits.ephemeral-storage`, as the cluster says it, or why it couldn't be read. */
export type ShellsQuota = { namespace: string; hard: string | null; used: string | null; readAt: string } | { namespace: string; error: string; readAt: string };

export const SHELLS_QUOTA = "shells";
const STORAGE = "limits.ephemeral-storage";

/** Read the shells' quota once; never throws, since a refusal is a reading too. */
export async function readShellsQuota(now = new Date(), get: (path: string) => Promise<Record<string, unknown> | null> = (p) => kube().get(p)): Promise<ShellsQuota> {
  const namespace = shellNamespace();
  const readAt = now.toISOString();
  if (!shellImage()) return { namespace, error: "this hub has no terminals, so no shells quota", readAt };
  try {
    const q = (await get(`/api/v1/namespaces/${namespace}/resourcequotas/${SHELLS_QUOTA}`)) as { status?: { hard?: Record<string, string>; used?: Record<string, string> } } | null;
    if (!q) return { namespace, error: `no ResourceQuota ${SHELLS_QUOTA} in ${namespace}`, readAt };
    return { namespace, hard: q.status?.hard?.[STORAGE] ?? null, used: q.status?.used?.[STORAGE] ?? null, readAt };
  } catch (e) {
    return { namespace, error: e instanceof Error ? e.message : String(e), readAt };
  }
}

export type Statfs = (path: string) => Promise<{ bsize: number; blocks: number; bavail: number; files: number; ffree: number }>;

/** Percent used as the kubelet counts it: all but what may still be written, against the whole. */
export const bytesPercent = (f: DiskFigures) => Math.ceil(((f.sizeBytes - f.availableBytes) / Math.max(1, f.sizeBytes)) * 100);
export const inodesPercent = (f: DiskFigures) => (f.inodes > 0 ? Math.ceil(((f.inodes - f.inodesFree) / f.inodes) * 100) : 0);

/** One `statfs`, as figures; throws where the path can't be read or reads as no filesystem. */
export async function readDiskFigures(path: string, statfs: Statfs = statfsAsync): Promise<DiskFigures> {
  const s = await statfs(path);
  const figures = { sizeBytes: s.blocks * s.bsize, availableBytes: s.bavail * s.bsize, inodes: s.files, inodesFree: s.ffree };
  if (!(figures.sizeBytes > 0) || !(figures.availableBytes >= 0)) throw new Error(`${path} reads as no filesystem`);
  return figures;
}

const hub = globalThis as unknown as { __afkNodeDisk?: MountDiskState };

/** The sweep's state; null before it has run. */
export const nodeDisk = (): MountDiskState | null => hub.__afkNodeDisk ?? null;

/** Read the mount once and keep what it says; a failed read keeps the last figures, to read as silence once they are old. */
export async function readNodeDisk(
  path = process.env.AFK_NODE_DISK_PATH,
  now = new Date(),
  statfs: Statfs = statfsAsync,
  node = process.env.NODE_NAME ?? null,
): Promise<MountDiskState> {
  const state: MountDiskState = hub.__afkNodeDisk ?? { path: path ?? "", node, startedAt: now.toISOString(), last: null, error: null };
  state.path = path ?? "";
  state.node = node;
  try {
    if (!path) throw new Error("no mount is named");
    const figures = await readDiskFigures(path, statfs);
    state.last = { figures, at: now.toISOString() };
    state.error = null;
    state.fullSince = isFull(figures) ? (state.fullSince ?? now.toISOString()) : null;
  } catch (e) {
    state.error = e instanceof Error ? e.message : String(e);
  }
  hub.__afkNodeDisk = state;
  return state;
}

/** Whether figures read full: the threshold reached in bytes or in inodes. */
export const isFull = (f: DiskFigures) => bytesPercent(f) >= NODE_DISK_ALERT_PCT || inodesPercent(f) >= NODE_DISK_ALERT_PCT;

/**
 * Whether an ops manager hears the `hub_server` source, the node's disk and
 * the server's unclean ends among it (AFK-10712): an enabled source on an
 * active product with the ops manager on that may hold a hub-wide source
 * (`holdsHubWide`), as the alert poll reads them (`sweepAlertPoll`).
 */
export async function opsManagerHears(): Promise<boolean> {
  const [{ listAlertSources }, { listProducts }] = await Promise.all([import("./store/bound/alert-poll"), import("./store/bound/products")]);
  const { holdsHubWide } = await import("./ops-home");
  const active = await listProducts("active");
  const on = new Set(active.filter((p) => p.rolesOn.includes("ops_manager") && holdsHubWide(p, active)).map((p) => p.id));
  return (await listAlertSources()).some((s) => s.kind === "hub_server" && s.enabled && on.has(s.productId));
}

/** Bytes as the disk groups' details say them, and a reading's time as their labels do. */
export const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GiB`;
export const at = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

const RUNBOOK =
  "The hub's node has one OS disk for the OS, container images, container logs, the writable layer of every container, dead or alive, and every emptyDir not held in memory: afk-hub's lander clones (`server.landerScratch` each, leader and standby), people's shell pods in afk-shells (capped together by `shells.ephemeralStorage` on their ResourceQuota, whose `used` against `hard` these details' `shellsQuota` gives), delivery and snapshot Jobs, and Zot's and afk-pg-disk's pods where they run there. Finished delivery Jobs are the usual growth: each keeps its pod, its dead container and a hold on its image until its TTL deletes it: an hour for a `hub`, `hub-bundle` or fence install, a day for any other delivery Job, a week for a Terraform save Job. So a busy day of deliveries, plans and throwaway calls holds that day's containers, and each `afk/hub` image an install ran on stays held for its hour. `kubectl get pods -A --field-selector=status.phase!=Running` lists them, and the node's images are in `kubectl get node <node> -o yaml` under status.images. The kubelet garbage-collects unused images from 85% used, but an image a dead container holds is in use, so it frees nothing while those pods remain. Below 10% of bytes or 5% of inodes free it takes a DiskPressure NoSchedule taint, so no shell, delivery Job or hub pod schedules there, and reclaims in order: every dead container and unused image first, then, only where that frees too little, it evicts running pods, first those furthest over their ephemeral-storage request at the lowest priority (afk-hub, Zot and the cell's pods request none and run at priority 0). A lander directory past a few GiB means a landing's clone left behind: `read_hub_log` with grep `lander`. Room comes from a lower `shells.ephemeralStorage` in the installation's hub values by a `hub` delivery, on the user's card, or a larger system-node OS disk (`system_pool.os_disk_size_gb` in afk-deploy's hub Terraform), a `hub-infra` delivery that rotates the system pool.";

const SILENT_RUNBOOK =
  "The leader reads the node's disk by a statfs of its `node-disk` emptyDir, named by AFK_NODE_DISK_PATH in the chart (deploy/hub/chart/templates/server.yaml). The error says why the read failed: a missing path means the mount is gone from the pod's spec. Until it reads, nobody knows how full the node's disk is.";

/** The alert poll's reading: one group, bad from the threshold of bytes or inodes, or bad once the mount has gone unread too long. */
export function nodeDiskReadings(state: MountDiskState | null = nodeDisk(), now: Date = new Date()): AlertReading[] {
  if (!state) return [];
  const where = state.node ? `node ${state.node}` : "node";
  const last = state.last;
  if (last && now.getTime() - Date.parse(last.at) <= NODE_DISK_SILENT_MS) {
    const f = last.figures;
    const bytes = bytesPercent(f);
    const inodes = inodesPercent(f);
    return [
      {
        groupKey: NODE_DISK_GROUP_KEY,
        label: `The hub's ${where} disk ${bytes}% full${inodes >= NODE_DISK_ALERT_PCT ? `, inodes ${inodes}%` : ""}`,
        bad: bytes >= NODE_DISK_ALERT_PCT || inodes >= NODE_DISK_ALERT_PCT,
        details: {
          node: state.node,
          path: state.path,
          percent: bytes,
          inodesPercent: inodes,
          threshold: NODE_DISK_ALERT_PCT,
          used: gb(f.sizeBytes - f.availableBytes),
          free: gb(f.availableBytes),
          size: gb(f.sizeBytes),
          readAt: last.at,
          ...(state.shellsQuota ? { shellsQuota: state.shellsQuota } : {}),
          runbook: RUNBOOK,
        },
      },
    ];
  }
  const since = last?.at ?? state.startedAt;
  if (now.getTime() - Date.parse(since) < NODE_DISK_SILENT_MS) return [];
  return [
    {
      groupKey: NODE_DISK_GROUP_KEY,
      label: `The hub's ${where} disk unread since ${at(since)}`,
      bad: true,
      details: {
        node: state.node,
        path: state.path,
        lastReadAt: last?.at ?? null,
        error: state.error,
        ...(state.shellsQuota ? { shellsQuota: state.shellsQuota } : {}),
        runbook: SILENT_RUNBOOK,
      },
    },
  ];
}

/**
 * Whether the Inbox lists the node's disk to the Admins (AFK-10028): it
 * reads full where no ops manager hears it, from figures no older than
 * {@link NODE_DISK_SILENT_MS}. `node-disk-words.ts` words the item.
 */
export function nodeDiskListed(state: MountDiskState | null = nodeDisk(), now: Date = new Date()): boolean {
  const last = state?.last;
  if (!state || state.heard !== false || !last || !state.fullSince || !isFull(last.figures)) return false;
  return now.getTime() - Date.parse(last.at) <= NODE_DISK_SILENT_MS;
}

/**
 * The sweep's clock, a hub leader's (or a hub's one server's), where the
 * chart names the mount. A dev server reads one too where it is named,
 * which is how a scratch server shows the Admins' item (AFK-10028).
 */
export const nodeDiskClock: ClockSpec = {
  name: "hub node disk sweep",
  everyMs: NODE_DISK_SWEEP_MS,
  first: "now",
  enabled: () => !!process.env.AFK_NODE_DISK_PATH && !process.env.VITEST,
  tick: async (now) => {
    const listed = nodeDiskListed(nodeDisk(), now);
    const state = await readNodeDisk(process.env.AFK_NODE_DISK_PATH, now);
    if (state.error) log.warn("node-disk", `hub node disk: ${state.error}`);
    state.shellsQuota = await readShellsQuota(now);
    try {
      state.heard = await opsManagerHears();
    } catch (e) {
      log.warn("node-disk", "whether an ops manager hears the node's disk", e);
    }
    if (nodeDiskListed(state, now) !== listed) nudge();
  },
};
