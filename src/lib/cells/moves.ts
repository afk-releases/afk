/**
 * A session moved (AFK-2624): its pod went, and under a cell's Kubernetes
 * placement the hub revives it in a new one. Why it went says what it asks
 * for there: after a move for memory, more than it held; after anything
 * else, the size it had. An eviction is for memory only where the kubelet's
 * words say so, or where none came (AFK-4728). What a move costs is the command that was running;
 * the disk and the transcript carry on.
 */
import type { CellPodEnd, CellPreemptor, MoveReason } from "./types";

const MiB = 1024 * 1024;

/** How much more a session moved for memory asks than the most it was seen holding. */
export const MOVE_MARGIN = 1.25;
/** A raised size is a whole number of these. */
export const MOVE_STEP_BYTES = 256 * MiB;

/**
 * Each reason as the transcript's moved line says it (AFK-2518's plan,
 * *Screens*). An eviction's cause is in the kubelet's words, so
 * {@link moveReason} says it. A preemption's words name no preemptor: a
 * conversation, a Verify, a landing's checks and a person's pod all rank
 * above a Do (AFK-2626), and the scheduler's DisruptionTarget says only that
 * a higher priority pod needed the room (AFK-6498).
 */
export const MOVE_REASON: Record<MoveReason, string> = {
  evicted: "evicted",
  oom_killed: "OOM-killed at its limit",
  preempted: "preempted for higher-priority work",
  node_lost: "its node was lost",
  deleted: "stopped",
  pressure: "stalled under memory pressure",
  disk_full: "its own disk filled",
};

/**
 * What the kubelet's words for an eviction say it was for (AFK-4728), the one
 * reading of them: `memory` where the node was low on it (`The node was low
 * on resource: memory. …`); `tmp` where the session pod's `tmp` volume, which
 * is /tmp in a pod an agent made before /tmp moved onto the session's own
 * disk, went past its cap (`Usage of EmptyDir volume "tmp" exceeds the
 * limit "4Gi".`); `disk` where a `sessions.local` disk, an emptyDir of the
 * pod's own (AFK-8179), went past its size (AFK-9717); `other` for anything else, such as the node's ephemeral
 * storage, inodes or PIDs; and `unknown` where none came, which a move takes
 * as memory, since a memory eviction at the same size comes again.
 */
export type EvictionCause = "memory" | "tmp" | "disk" | "other" | "unknown";

export function evictionCause(message: string | null): EvictionCause {
  if (message === null) return "unknown";
  if (/low on resource: memory\b/i.test(message)) return "memory";
  if (/emptydir volume "tmp"/i.test(message)) return "tmp";
  if (/emptydir volume "disk"/i.test(message)) return "disk";
  return "other";
}

/** A move for memory raises what the session asks for; any other, a full disk's (AFK-9717) among them, keeps it. `message` is the kubelet's words for an eviction. */
export function forMemory(reason: MoveReason, message: string | null): boolean {
  if (reason !== "evicted") return reason === "oom_killed" || reason === "pressure";
  const cause = evictionCause(message);
  return cause === "memory" || cause === "unknown";
}

/**
 * Why a session moved, as its moved line, loss line and revive say it: an
 * eviction for memory where the kubelet's words say so, in its words where
 * they name anything else, and with no cause where none came (AFK-4728); a
 * stall for memory with how stalled, and for how long (AFK-3602); a full
 * disk with what held it (AFK-9717).
 */
export function moveReason(reason: MoveReason, message: string | null): string {
  if ((reason === "pressure" || reason === "disk_full") && message !== null) return `${MOVE_REASON[reason]}, ${message}`;
  if (reason !== "evicted" || message === null) return MOVE_REASON[reason];
  return evictionCause(message) === "memory" ? "evicted for memory" : `evicted: ${message}`;
}

/**
 * What a session moved for memory asks for next: the most of what it had,
 * its cgroup's peak and the limit it was killed at, times
 * {@link MOVE_MARGIN}, in whole {@link MOVE_STEP_BYTES}. A peak is sampled
 * once a minute and dies with the container, so it under-reads (AFK-2623's
 * record), and the margin covers it. Capped at the most any node of its cell
 * holds, so a near fit isn't refused, unless what it was seen holding is
 * already that much or more: then it asks past it, and never fits. A pod's
 * limit is written in whole MiB, so a kill at a limit the cap set reads as
 * that cap (AFK-10742), never as just under it, which would move it at the
 * cap again for good.
 */
export function raisedBytes(had: number, seen: { peakBytes?: number | null; oomLimitBytes?: number | null }, capBytes: number | null): number {
  const held = Math.max(seen.peakBytes ?? 0, seen.oomLimitBytes ?? 0);
  const raised = Math.ceil((Math.max(had, held) * MOVE_MARGIN) / MOVE_STEP_BYTES) * MOVE_STEP_BYTES;
  if (capBytes === null || held >= Math.floor(capBytes / MiB) * MiB) return raised;
  return Math.min(raised, Math.max(capBytes, had));
}

/** Bytes as the moved line says them: GiB to one place. */
export function gib(bytes: number): string {
  return `${(bytes / (1024 * MiB)).toFixed(1)} GiB`;
}

/**
 * The transcript's moved line: why, what it now asks for, and what the move
 * cost. Where no node can hold what it asks, that instead of coming back.
 */
export function movedLine(reason: MoveReason, message: string | null, asksBytes: number, never: string | null = null): string {
  const why = moveReason(reason, message);
  if (never) return `moved: ${why} · asks ${gib(asksBytes)}, and ${never}`;
  return `moved: ${why} · back asking ${gib(asksBytes)} · the command that was running was lost`;
}

/** A move's loss of a running session's runner, as its error says it (AFK-2624). */
export function podWentLine(reason: MoveReason, message: string | null): string {
  return `its pod went: ${moveReason(reason, message)}`;
}

/**
 * Whether an error is a line for a pod that took its runner (AFK-8214): a
 * move, or, in a session from before every cell placed by Kubernetes
 * (AFK-11053), an admission cell's OOM kill or eviction, again or not. Read
 * from the start of the line, so an error that only mentions a pod or a move
 * elsewhere is not one.
 */
export function isPodLossLine(message: string): boolean {
  return /^(moved: |its pod went: |its pod ran out of memory\b|its pod was evicted\b)/.test(message);
}

/** A pod end as its session's `pod_ended` event records it: the one writer, wherever it is recorded (AFK-4213). */
export function podEndPayload(end: CellPodEnd): Record<string, unknown> {
  return {
    reason: end.reason,
    at: end.at,
    ...(end.limitBytes ? { limitBytes: end.limitBytes } : {}),
    ...(end.message ? { message: end.message } : {}),
    // What took a preempted pod's room (AFK-14624): its kind, job, run and class, never a session's id; null where the agent read no event.
    ...(end.preemptor !== undefined ? { preemptor: end.preemptor && recordedPreemptor(end.preemptor) } : {}),
  };
}

function recordedPreemptor(p: CellPreemptor): Record<string, unknown> {
  return { kind: p.kind, ...(p.job ? { job: p.job } : {}), ...(p.run ? { run: p.run } : {}), class: p.class };
}

/** A session whose pod went while nothing was in hand (AFK-6664), ended rather than errored: its transcript's line. */
export const POD_GONE_AT_REST_EVENT = "pod_gone_at_rest";

/**
 * The line a {@link POD_GONE_AT_REST_EVENT} says (AFK-6664): why its runner
 * went, and that the session ended, `ending` once it had asked to, `idle`
 * at rest.
 */
export function podGoneAtRestLine(why: string, at: "ending" | "idle"): string {
  return at === "ending" ? `${why}, after it had asked to end, so it ended as asked` : `${why}, while it was idle, so it ended, and a message brings it back`;
}
