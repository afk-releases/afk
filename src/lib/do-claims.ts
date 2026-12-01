import { awaitingAdoption } from "./adoption-grace";
import { type HarnessSession, isLiveStatus } from "./domain/sessions";
import type { LiveSessionFace } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { listSessionsFor } from "./store/bound/sessions";

/**
 * The Do claims (AFK-800, AFK-654), moved out of `session-manager.ts` by
 * AFK-5224 (SM7 of AFK-5132's plan): one Do on a todo at a time, judged
 * from its `do` rows, the live map and the starts in flight. Below
 * `reach-run.ts` and `session-revives.ts`, which import it.
 */

const g = globalThis as unknown as {
  __afkStartingTodos?: Set<string>;
};

/**
 * The todos a Do is being started on right now (AFK-654), on `globalThis`
 * beside the live map (AFK-800): instrumentation and the route handlers are
 * separate bundles holding separate copies of this module, and one claim
 * per copy is no claim at all.
 */
export const startingTodos = (g.__afkStartingTodos ??= new Set<string>());

export class DoClaims {
  private get live(): Map<string, LiveSessionFace> {
    return liveSessions.live;
  }

  /**
   * Why a Do may not come up on this todo now (AFK-800), or null: one Do
   * runs on a todo at a time. Pure over the todo's `do` rows, so a caller
   * that has read them can check and claim with no await between.
   *
   * - Another of its Dos is live here, or still coming back after a restart
   *   (spared at boot, not yet adopted): a fresh start, a revive and an
   *   adoption are all refused. An adoption reads only the live map — two
   *   runners spared at one boot would otherwise refuse each other.
   * - `sessionId` is not the todo's newest Do: a fresh Start took the todo
   *   over (AFK-588) — one on a parked card revives its Do instead
   *   (AFK-2300), unless it cannot be resumed — so the older Do is never
   *   revived beside it — not by a message, a route or the sweep. Not for
   *   an adoption: a runner still running is working, and the first one
   *   back is kept whichever row is newer.
   * - A start of it is claimed in flight.
   */
  doRefusal(
    todo: { id: string; ref: string },
    dos: HarnessSession[],
    sessionId: string | null,
    opts: { adopting?: boolean } = {},
  ): string | null {
    for (const other of dos) {
      if (other.id === sessionId) continue;
      const live = this.live.get(other.id);
      if (live && isLiveStatus(live.status)) {
        return `${todo.ref} already has a live Do (session ${other.id}) — message it rather than starting another`;
      }
      if (!opts.adopting && awaitingAdoption(other.id)) {
        return `${todo.ref}'s Do (session ${other.id}) is coming back after a restart and has not been adopted yet`;
      }
    }
    if (sessionId !== null) {
      const current = dos.at(-1);
      if (current && current.id !== sessionId && !opts.adopting) {
        return `session ${sessionId} is not ${todo.ref}'s Do any more — session ${current.id} took it over`;
      }
      if (startingTodos.has(todo.id)) return `a Do is already starting on ${todo.ref}`;
    }
    return null;
  }

  /** A todo's `do` rows, oldest first: what `doRefusal` judges. */
  async dosOn(todoId: string): Promise<HarnessSession[]> {
    return (await listSessionsFor("todo", todoId)).filter((s) => s.mode === "do");
  }

}

export const doClaims = new DoClaims();
