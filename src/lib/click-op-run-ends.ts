import { endRun, realWorld, sendStop, stopPod, stopWaiting, watchingRun, type RunWorld, type StopSend } from "./click-op-run";
import type { Todo } from "./domain/todos";
import type { ClickOpRun } from "./domain/click-ops";
import { CLICK_OP_LIVE_STATES } from "./domain/click-ops";
import { log } from "./log";
import { outsideRequest } from "./request-note";
import { outsideCount } from "./store/connection";
import { getClickOpRun, listLiveClickOpRuns, listUnstoppedClickOpRuns, updateClickOpRun } from "./store/bound/click-op-runs";
import type { InFlightKind } from "./takeover-types";

/**
 * How a click op's device-code run ends from outside its watch (AFK-10223):
 * a person's Stop, a new start over a run a restart cut off, and a boot's
 * takeover of the runs a previous lifetime left live. Each reaches the run's
 * cell from what is stored, not only from what this process watches, since
 * a cell stops a run by its id alone.
 */

/** Whether a live run is one no watch of this process holds: cut off by a restart. */
export function cutOff(run: ClickOpRun): boolean {
  return CLICK_OP_LIVE_STATES.includes(run.state) && !watchingRun(run.id);
}

/**
 * The stop of an ended run afk couldn't send before, sent again (AFK-11329):
 * whether the cell has it now, by `until` where a press waits on it
 * (AFK-12289). A run with no mark has nothing to send.
 */
export async function stopUnsent(todo: Todo, run: ClickOpRun, world?: RunWorld, until?: number): Promise<boolean> {
  if (!run.stopUnsent) return true;
  return await sendStop(todo, run, world ?? (await realWorld()), { until });
}

/** What a run cut off by a restart reads: its pod stopped, and with it the sign-in. Its band closes the sentence. */
export const RESTARTED_WHY = "afk restarted while the run went on, so it stopped the run's pod, and its sign-in with it";
/** What a run cut off by a restart while it waited for its cell reads (AFK-11330): it had no pod or sign-in to stop. */
export const RESTARTED_WAITING_WHY = "afk restarted while the run waited for its cell, so no code showed. Your approval stands";

/** Why a run a restart cut off ended: a run still waiting for its cell had no pod yet (AFK-11330). */
const restartedWhy = (run: ClickOpRun) => (run.state === "starting" && run.why ? RESTARTED_WAITING_WHY : RESTARTED_WHY);

/**
 * A person's Stop on a live run: it reads stopped by them, and its pod's stop
 * goes behind the reply, so the press answers inside its cut whatever the
 * cell does (AFK-12289); a stop the cell doesn't take stays marked for the
 * next start or boot.
 */
export async function stopRun(todo: Todo, run: ClickOpRun, by: { id: string | null; name: string }, world?: RunWorld): Promise<ClickOpRun> {
  const ended = await endRun(run.id, { state: "stopped", stopped: "you", stoppedBy: by, stopUnsent: true });
  stopWaiting(run.id);
  const w = world ?? (await realWorld());
  outsideRequest(() =>
    outsideCount(
      () =>
        // Ended already by its own watch, it is stopped all the same, unmarked.
        void (ended ? sendStop(todo, ended, w) : stopPod(todo, run.id, w)).catch((e: Error) => log.warn("click-ops", `couldn't stop ${todo.ref}'s run ${run.id} after its Stop: ${e.message}`)),
    ),
  );
  return (await getClickOpRun(run.id)) ?? ended ?? run;
}

/**
 * A live run no process here watches, cut off by a restart: it reads lost,
 * so the gateway's orders drop its hosts, and its cell removes its pod,
 * which a new start waits for (once, by its press's deadline: AFK-12289) and
 * a boot sends again a while. A stop not sent stays marked on the run for the
 * next start or boot.
 */
export async function endUnwatched(todo: Todo, run: ClickOpRun, world?: RunWorld, send: StopSend = {}): Promise<boolean> {
  const ended = await endRun(run.id, { state: "lost", why: restartedWhy(run), stopUnsent: true });
  const w = world ?? (await realWorld());
  return ended ? await sendStop(todo, ended, w, send) : await stopPod(todo, run.id, w, send);
}

/**
 * Device-code runs a previous lifetime left live (AFK-2013's takeover): each
 * is cut off, since no watch of this process reads it, and its pod stopped
 * by its cell, sent again while the cell comes back to a restarted hub. A
 * driver's run has a session, and its session's end settles it. A run an
 * earlier lifetime ended without reaching its cell has its stop sent again
 * too (AFK-11329). What it marked, and the stops still being sent.
 */
export async function takeOverDeviceRuns(world?: RunWorld, tries = TAKEOVER_TRIES): Promise<{ lost: string[]; stopped: Promise<boolean[]> }> {
  const stops: Promise<boolean>[] = [];
  const send = (todo: Todo, run: ClickOpRun) =>
    stops.push(
      (world ? sendStop(todo, run, world, { tries }) : realWorld().then((w) => sendStop(todo, run, w, { tries }))).catch((e) => {
        log.warn("click-ops", `couldn't stop ${todo.ref}'s run ${run.id} after a restart: ${(e as Error).message}`);
        return false;
      }),
    );
  await sendUnsent(send);
  const lost = await cutOffLive(send);
  return { lost, stopped: Promise.all(stops) };
}

/** The ended runs whose stop no earlier lifetime could send, each handed to `send` again (AFK-11329). */
async function sendUnsent(send: (todo: Todo, run: ClickOpRun) => void): Promise<void> {
  const { getTodo } = await import("./store/bound/products");
  for (const run of await listUnstoppedClickOpRuns()) {
    const todo = await getTodo(run.todoId);
    if (todo) send(todo, run);
  }
}

/** Each live device-code run no watch here holds, ended lost with its stop marked and handed to `send`: the runs it ended. */
async function cutOffLive(send: (todo: Todo, run: ClickOpRun) => void): Promise<string[]> {
  const { getTodo } = await import("./store/bound/products");
  const lost: string[] = [];
  for (const run of await listLiveClickOpRuns()) {
    if (run.sessionId || watchingRun(run.id)) continue;
    const todo = await getTodo(run.todoId);
    if (todo?.clickOp?.signIn.kind !== "device_code") continue;
    const ended = await endRun(run.id, { state: "lost", why: restartedWhy(run), stopUnsent: true });
    if (!ended) continue;
    lost.push(run.id);
    send(todo, ended);
  }
  return lost;
}

export const deviceRunsInFlight: InFlightKind = {
  name: "click ops' device-code runs",
  // A run's pod is a cell's, and only a hub's server has cells.
  on: "hub",
  takeOver: async () => {
    const taken = await takeOverDeviceRuns();
    // Each stop catches its own end, so nothing here waits on a cell coming back.
    void taken.stopped.catch(() => undefined);
    return { resumed: 0, lost: taken.lost.length };
  },
};

/** How many times a boot sends a cut-off run's stop: ten minutes of a cell coming back. */
const TAKEOVER_TRIES = 20;
