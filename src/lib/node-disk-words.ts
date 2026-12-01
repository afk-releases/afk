import type { InboxItem } from "./domain/activity";
import { bytesPercent, gb, inodesPercent, nodeDisk, nodeDiskListed, NODE_DISK_ALERT_PCT, type MountDiskState } from "./node-disk";

/**
 * The words of the Admins' item for the hub node's disk (AFK-10028), which
 * the Inbox lists while `nodeDiskListed` says so. The local sample's node
 * is the one kind node `deploy/local/up.sh` makes, so where the reading
 * names it the item names the sample's own holders and commands, the image
 * builder's cache among them; elsewhere it names what any hub's node holds.
 */

/** The local sample's one node, as `deploy/local/up.sh` names it (`NODE`). */
export const LOCAL_SAMPLE_NODE = "afk-local-control-plane";

/** How full it reads: by its inodes where they are the fuller and past the threshold, else by its bytes. */
function fullness(bytes: number, inodes: number): string {
  return inodes >= NODE_DISK_ALERT_PCT && inodes > bytes ? `${inodes}% of its inodes used` : `${bytes}% full`;
}

/** Where to look and what to free, on the local sample or on any other hub. */
function holders(sample: boolean): string[] {
  if (sample) {
    return [
      "The node's images: each upgrade's hub, runner and shell images, and each toolchain a session ran. Between upgrades the node frees none of them by itself. `docker exec afk-local-control-plane crictl images` lists them, and `deploy/local/up.sh` removes those no container uses at each upgrade.",
      "Docker's image builder keeps its cache on the same disk. `docker buildx du --builder afk-local` reads it. To empty it, run `docker buildx prune --builder afk-local --all --force`; the next `up.sh` then builds from cold.",
      "The claims: afk-pg, the registries, OpenBao and each session's disk, which all share this disk whatever size each asks for. `kubectl --context kind-afk-local get pvc -A` lists them. A session's disk goes once its session can't come back.",
      "Where that frees too little, grow the disk as docs/INSTALL-local.md's Its disk says. A disk can grow, but never shrink.",
    ];
  }
  return [
    "The node's container images, and the pods that finished on it, usually hold most of it. `kubectl get node <node> -o yaml` lists the images under status.images, and `kubectl get pods -A --field-selector=status.phase!=Running` the pods that are done.",
    "The claims on that node's disk: `kubectl get pvc -A` lists them.",
    "Where that frees too little, give the node a larger disk.",
  ];
}

/** The Inbox's item for the Admins while the node's disk is listed; null otherwise. */
export function nodeDiskAlert(state: MountDiskState | null = nodeDisk(), now: Date = new Date()): InboxItem | null {
  if (!state || !nodeDiskListed(state, now)) return null;
  const f = state.last!.figures;
  const bytes = bytesPercent(f);
  const inodes = inodesPercent(f);
  const where = state.node ? `node ${state.node}` : "node";
  const full = fullness(bytes, inodes);
  return {
    key: "alert:node-disk",
    kind: "alert",
    ref: null,
    title: `The hub's ${where} disk is ${full}`,
    product: null,
    client: null,
    from: { lead: "afk", trail: null },
    subject: `Node disk ${full}`,
    snippet: `${gb(f.availableBytes)} free of ${gb(f.sizeBytes)}.`,
    count: 1,
    at: state.fullSince!,
    due: null,
    unblocks: [],
    behind: 0,
    unread: false,
    settled: null,
    alert: {
      id: "node-disk",
      body: [
        `The disk under the hub's ${where} is ${bytes}% full: ${gb(f.sizeBytes - f.availableBytes)} used of ${gb(f.sizeBytes)}, ${gb(f.availableBytes)} free${inodes >= NODE_DISK_ALERT_PCT ? `, and ${inodes}% of its inodes used` : ""}. Once it fills, nothing on it can write.`,
        ...holders(state.node === LOCAL_SAMPLE_NODE),
        `This leaves the Inbox once the disk is under ${NODE_DISK_ALERT_PCT}% again.`,
      ],
    },
  };
}
