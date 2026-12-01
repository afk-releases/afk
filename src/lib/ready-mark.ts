import { rmSync, writeFileSync } from "node:fs";

/**
 * When a hub's server reads Ready to the kubelet (AFK-7701). The chart's
 * readiness probe on a hub with two servers tests for the file
 * `AFK_READY_FILE` names, which this process writes once it leads, or once
 * its standby's pre-warm has ended or passed its bound (`leader.ts`). So a
 * rolling update stops the next old pod, often the leader, only once the new
 * standby is warm, and the new leader's warm-up at the door finds the routes
 * warm. Readiness routes nothing: the door reaches the leader through the
 * slice it writes (`leader-slice.ts`). Off where `AFK_READY_FILE` is unset.
 */

function readyFile(): string | null {
  return process.env.AFK_READY_FILE?.trim() || null;
}

/** Read Ready from now on. */
export function markReady(file = readyFile()): void {
  if (file) writeFileSync(file, `${new Date().toISOString()}\n`);
}

/** Not Ready, as this process boots: a mark a container left behind in its pod never stands for this one. */
export function clearReady(file = readyFile()): void {
  if (file) rmSync(file, { force: true });
}
