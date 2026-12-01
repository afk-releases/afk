import { mailbox } from "../dial-out/mailbox";
import { gatewayCarries, type RouteNeed } from "./gateway-applied";
import type { CellAction, CellCommand, CellTasks } from "./types";
import { log } from "../log";

/**
 * Asking a cell's agent, and waking its held poll: the cells' mailbox, below
 * `coordinator.ts` and everything that asks a cell (its sessions, research,
 * images, release and toolchains, environments and the lander's checks), so
 * none of them loads the coordinator to ask (AFK-5217). The mailbox keeps
 * its state on `globalThis` by name, so the coordinator's hello, poll and
 * answers reach the same box.
 */

const box = mailbox<CellCommand>("cells", {
  couldNot: "the cell said it could not",
  timedOut: (action, ms) => `the cell did not finish the ${action} in ${Math.round(ms / 60_000)} min`,
});

/** Wake a cell's held poll, so it polls now: for its orders, and to report what its gateway serves. */
export function wakeCell(cellId: string): void {
  box.wake(cellId);
}

/** How long a session's start waits for its gateway to carry its route (AFK-2972): past it, it starts anyway, and the gateway refuses what it can't carry. */
export const GATEWAY_WAIT_MS = 5 * 60_000;
/** How often the wait wakes the cell's held poll, so its agent reports what its replicas serve. */
const GATEWAY_WAKE_MS = 5_000;
/** How long the wait goes before it says so on the session. */
const GATEWAY_QUIET_MS = 3_000;

/**
 * Wait until a cell's gateway carries a session's route (AFK-2972): every
 * Ready replica serving orders sent since `since`, which the dispatch takes
 * once it has written the session's credentials, with nothing on its route
 * still on its way. It wakes the cell's poll at once, so orders built after
 * `since` go, and then every few seconds, so each report comes. A cell whose
 * agent doesn't say what it serves isn't waited on. At the cap it goes on,
 * naming what it still waited on. A `stop`ped wait, its start given up, goes
 * at once. What it waited, for the dispatch's line. `goesOn` says what
 * happens past the cap, and `what` whose route it was: a session's start's
 * by default, or a proof's lease (AFK-7658). With no `need`, it waits for
 * the orders alone: a proof lease's end (AFK-10400).
 */
export async function awaitGatewayRoute(
  cellId: string,
  cellName: string,
  need: RouteNeed | null,
  since: number,
  note?: (line: string) => void | Promise<void>,
  waitMs = GATEWAY_WAIT_MS,
  stop?: AbortSignal,
  what = `session for ${need?.client}`,
  goesOn = "this starts anyway",
): Promise<number> {
  const startedAt = Date.now();
  let noted = false;
  let wokeAt = 0;
  for (;;) {
    const now = Date.now();
    if (stop?.aborted) return now - startedAt;
    const state = gatewayCarries(cellId, need, since);
    if (!state || state.carried) return now - startedAt;
    if (now - startedAt >= waitMs) {
      const line = `${cellName}'s gateway still waited on ${state.waitingOn.join(", ")} after ${waitMs >= 60_000 ? `${Math.round(waitMs / 60_000)} min` : `${Math.round(waitMs / 1000)} s`}, so ${goesOn}`;
      log.warn("cells", `${what} in ${cellName}: ${line}`);
      await note?.(line);
      return now - startedAt;
    }
    if (!noted && now - startedAt >= GATEWAY_QUIET_MS) {
      noted = true;
      await note?.(`waiting for ${cellName}'s gateway to carry this session's route: ${state.waitingOn.join(", ")}`);
    }
    if (now - wokeAt >= GATEWAY_WAKE_MS) {
      wokeAt = now;
      wakeCell(cellId);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Ask a cell's agent one task, and wait for its answer: what `CellTasks` says the newest agent answers. */
export function askCell<A extends CellAction>(
  cellId: string,
  task: { action: A; args: CellTasks[A]["args"] },
  timeoutMs: number,
  onProgress?: (r: Record<string, unknown>) => void,
): Promise<CellTasks[A]["result"]> {
  // What the agent answered is off the wire: the catalogue says what the newest agent answers.
  return box.ask<CellTasks[A]["result"]>(cellId, task.action, timeoutMs, (taskId) => ({ type: "task", taskId, ...task }) as CellCommand, onProgress);
}

export { box as cellBox };
