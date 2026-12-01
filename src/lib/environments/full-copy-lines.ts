import { getSetting } from "../store/bound/settings";
import type { CopyHolder } from "./copies";

/**
 * The Cells card's line for each live full copy (AFK-3161, decision 13 of
 * AFK-3141's plan): its todo, who holds it, how far it has got, its age and
 * what it has cost so far, at the Ops policy's hourly figures. Read from the
 * one setting the copies are kept in, so the card's look reads one row.
 */
export interface FullCopyLine {
  ref: string;
  holder: "Do" | "Verify";
  state: FullCopyState;
  /** Hours since its cluster was made; null while it waits or is being made. */
  hours: number | null;
  /** Pounds so far, about. */
  cost: number;
}

/** A full copy as afk keeps it, by its group, in the setting `full_copies` (full-copies.ts). */
export type FullCopyState = "queued" | "making" | "installing" | "ready" | "failed" | "ending";

export interface FullCopy {
  group: string;
  product: string;
  ref: string;
  holder: CopyHolder;
  /** The holder's commit of afk. */
  sha: string;
  /** Its name within the todo's throwaways: `copy` for a Do's, `verify` for its Verify's, and `kind` and `kindv` for their kind copies. */
  name: string;
  nodes: CopyNodes;
  /** A `one` copy's node size, given it at its claim ({@link COPY_SIZES}, AFK-10446); a copy recorded before that took Standard_D8ps_v6. */
  size?: CopySize;
  /** The families Azure refused it room on since its last wait, each tried past at once on another (AFK-10446). */
  roomSkips?: string[];
  state: FullCopyState;
  step: string;
  /** What it did, the tail kept. */
  output: string;
  requestedAt: string;
  /** Its apply's end: its life, and its spend, count from here. */
  madeAt?: string;
  readyAt?: string;
  failedAt?: string;
  /** The copy's API server, as Azure names it. */
  api?: string;
  /** The sandbox's egress appliance, as its apply's AFK-EGRESS-LIST line names it: the one address of the sandbox's range the copy's cell reaches. */
  egress?: string;
  /** The holder's kubeconfig lines, as its apply handed them over. */
  handed?: string[];
  /** Each cell kubeconfig its holder's session was refused, to put again at its next pinned_copy call (AFK-11364): cluster, server and expiry, no secret. */
  owed?: { cluster: string; server: string; expires: string }[];
  /** How often the sandbox has refused it room in a row, and when it is tried again: the clock waits longer after each refusal. */
  roomFailures?: number;
  nextTryAt?: string;
  /** When room last freed with this copy still to have its turn for it (AFK-10563): a group that held a cluster destroyed, so it is tried in its turn, whatever its wait. */
  roomFreedAt?: string;
  /** When its latest try for room began: a freeing after it is one that try never had its turn at. */
  roomTryAt?: string;
  /** It was refused room in its turn since room last freed, so the copies after it are tried in theirs. */
  roomPassed?: boolean;
  /** Whether the metadata block was in place after the install. */
  metadata?: "held" | "lifted and put back";
  /** A kind copy's size (AFK-6948): the local sample in one privileged pod in place of afk's charts. */
  kind?: KindSize;
  /** A kind copy's second commit of afk (AFK-11586), whose images, history and charts its pod holds beside the copy's own, for a rehearsal of the sample's upgrade from it. */
  beside?: string;
}

/** What a kind copy's pod holds: the memory and the CPUs its Docker, and so the sample's kind node, may use. */
export interface KindSize {
  memoryGiB: number;
  cpus: number;
}

export type CopyNodes = keyof typeof COPY_HOURLY;

/** What a copy costs an hour with its OS disks, in the sandbox's currency, by its size: the Ops policy's figures. */
export const COPY_HOURLY = { one: 0.26, three: 0.38 } as const;

/**
 * The node sizes a copy at size `one` is made on (AFK-10446): 8 Arm vCPUs
 * each, each in an Azure family of its own, since the sandbox holds every
 * family at {@link FAMILY_VCPUS}. A copy takes the first whose family has
 * room beside the copies standing, so the families a `three` copy needs
 * (Epsv6 and Dpsv6) come last. afk-deploy's `throwaway/copy` takes these
 * four alone, as `copy_size`. `hourly` is about what each costs with its OS
 * disk, scaled from the Ops policy's D8ps_v6 figure by Azure's list prices.
 */
export const COPY_SIZES = [
  { size: "Standard_D8pds_v6", family: "StandardDpdsv6Family", hourly: 0.29 },
  { size: "Standard_E8pds_v6", family: "StandardEpdsv6Family", hourly: 0.38 },
  { size: "Standard_E8ps_v6", family: "StandardEpsv6Family", hourly: 0.33 },
  { size: "Standard_D8ps_v6", family: "StandardDpsv6Family", hourly: COPY_HOURLY.one },
] as const;

export type CopySize = (typeof COPY_SIZES)[number]["size"];

/** The vCPUs Azure gives each family in the sandbox: 10, read live on 26 Nov 2026, the raise to 24 refused (AFK-6785). */
export const FAMILY_VCPUS = 10;

/** What a copy costs an hour: a `three` copy at its figure, a `one` copy at its size's. */
export function copyHourly(c: Pick<FullCopy, "nodes" | "size">): number {
  if (c.nodes === "three") return COPY_HOURLY.three;
  return COPY_SIZES.find((s) => s.size === c.size)?.hourly ?? COPY_HOURLY.one;
}

export function fullCopyLines(all: Record<string, FullCopy>, now = Date.now()): FullCopyLine[] {
  return Object.values(all)
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
    .map((c) => {
      const hours = c.madeAt ? Math.max(0, now - Date.parse(c.madeAt)) / 3_600_000 : null;
      return { ref: c.ref, holder: c.name === "verify" || c.name === "kindv" ? "Verify" : "Do", state: c.state, hours, cost: hours === null ? 0 : Math.round(hours * copyHourly(c) * 100) / 100 };
    });
}

export async function readFullCopyLines(now = Date.now()): Promise<FullCopyLine[]> {
  return fullCopyLines(await readFullCopies(), now);
}

/** Every full copy afk keeps, by its group; none where the setting can't be read. */
export async function readFullCopies(): Promise<Record<string, FullCopy>> {
  try {
    return JSON.parse((await getSetting("full_copies")) ?? "{}") as Record<string, FullCopy>;
  } catch {
    return {};
  }
}

/** A queued copy's place in its product's queue, the order room is given in (AFK-10563), from 1. */
export function queuePlace(copy: Pick<FullCopy, "group" | "product">, all: FullCopy[]): number {
  const queue = all.filter((c) => c.state === "queued" && c.product === copy.product).sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  return queue.findIndex((c) => c.group === copy.group) + 1;
}
