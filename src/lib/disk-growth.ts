/**
 * Whether a claim's disk grows while a pod holds it, as afk has seen it
 * (AFK-4798). On 3 Nov 2026 the hub's afk-home claim grew from 20Gi to 128Gi
 * on Azure, but the system node went on seeing 20 GiB until afk's server
 * stopped and the disk detached, while the runbooks said managed-csi grows a
 * disk online. Each runbook that tells someone to grow a disk takes its words
 * on growth from a row here, and `disk-growth.test.ts` holds it to them: a
 * runbook says "online" only in a row that is.
 *
 * A row names a disk by its driver and the role of the pool it sits on, never
 * by an installation's own names. Each installation keeps its own table, pool
 * by pool, in its documents, and a row moves only on a reading: a probe's, or
 * a real grow read afterwards.
 */
export type Growth = "online" | "detached" | "unproven";

export interface GrowthRow {
  growth: Growth;
  /** The runbooks' sentence on it, whole. */
  words: string;
}

export const DISK_GROWTH = {
  /** The hub's home volume, the hub's Zot and a cell's Zot where it shares that node. */
  systemPool: {
    growth: "detached",
    words:
      "afk has seen a managed-csi disk on a cluster's system pool grow only while detached: the hub's Zot on 24 Oct 2026 and afk-home on 3 Nov 2026 each read the old size on the node until their pod stopped and the disk's VolumeAttachment went (AFK-4798).",
  },
  /** afk-pg's data and WAL, on a pool of their own. */
  storePool: {
    growth: "online",
    words:
      "afk has seen a managed-csi disk on afk-pg's own pool grow online: a hub delivery grew both instances' data claims from 64Gi to 256Gi under their running pods, each in under 4 minutes, with no restart, on 24 Nov 2026 (AFK-9635).",
  },
  /** A cell's BuildKits, on its builds pool. */
  buildsPool: {
    growth: "unproven",
    words:
      "Whether a managed-csi disk on a cell's builds pool grows while attached is unproven: no session's pod may run there to probe it (AFK-4798).",
  },
  /** An environments pool, the one a session's own pods run on. */
  environmentsPool: {
    growth: "online",
    words:
      "afk has seen a managed-csi disk on an environments pool grow online: a probe grew a claim from 1Gi to 2Gi under a running pod, with no restart, on 23 Nov 2026 (AFK-4798).",
  },
  /** OpenStack's Cinder classes, which a cell on OVH puts its Zot and BuildKits on. */
  cinder: {
    growth: "online",
    words:
      "afk has seen a Cinder volume (csi-cinder-high-speed or csi-cinder-high-speed-gen2) grow online: a probe of each grew a claim from 1Gi to 2Gi under a running pod, with no restart, on 23 Nov 2026 (AFK-4798).",
  },
  /** The hub chart's Azure Files class for the shared home, in nfs mode. */
  azureFiles: {
    growth: "online",
    words: "The chart's Azure Files class grows the share online, with no stop.",
  },
} as const satisfies Record<string, GrowthRow>;

export type GrowthKey = keyof typeof DISK_GROWTH;

/** A row's sentence, for a runbook to carry whole. */
export const growthWords = (key: GrowthKey): string => DISK_GROWTH[key].words;
