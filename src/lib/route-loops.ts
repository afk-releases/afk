import { log } from "./log";
import { getSession, routeHolder } from "./store/bound/sessions";
import { isLiveStatus } from "./domain/sessions";
import { liveSessions } from "./live-sessions";
import { originRef } from "./session-rows";

/**
 * Two sessions whose questions are routed to each other (AFK-10277): each
 * parked in `ask_questions` on the other, so neither takes the turn that
 * would answer. A session's open question waits on its holder (`routedTo`),
 * and that holder's on its own, so the waits form a chain; a route that
 * would hand the asker's batch to a session whose chain comes back to the
 * asker closes a loop. `reach` refuses such a session, `keptRoute` keeps no
 * route with one, and the park sweep breaks a loop that stood before either
 * did (`breakRouteLoops`).
 */

/**
 * Whether `holderId`'s own open question waits on `askerId`, directly or
 * through other sessions: its `routedTo` chain, walked once round with a
 * visited set, reaches the asker. True where the holder is the asker. False
 * where the chain ends, or comes round on itself without the asker.
 */
export function waitsOn(holderId: string, askerId: string, routedTo: (id: string) => string | null): boolean {
  const seen = new Set<string>();
  for (let id: string | null = holderId; id && !seen.has(id); id = routedTo(id)) {
    if (id === askerId) return true;
    seen.add(id);
  }
  return false;
}

/** Who a live session's open question is out with: null where it isn't live or has nothing out. */
function liveRoutedTo(id: string): string | null {
  const session = liveSessions.live.get(id);
  return session && isLiveStatus(session.status) ? session.routedTo : null;
}

/** `waitsOn`, read off the live map: what `reach`, `keptRoute` and the sweep ask. */
export function waitsOnAsker(holderId: string, askerId: string): boolean {
  return waitsOn(holderId, askerId, liveRoutedTo);
}

/**
 * Each loop of routes among `ids`, as the sessions in it in route order,
 * each loop once. Pure, so the test reads it without a session.
 */
export function routeLoops(ids: readonly string[], routedTo: (id: string) => string | null): string[][] {
  const loops: string[][] = [];
  const inLoop = new Set<string>();
  for (const start of ids) {
    if (inLoop.has(start)) continue;
    const path: string[] = [];
    const at = new Map<string, number>();
    for (let id: string | null = start; id && !inLoop.has(id); id = routedTo(id)) {
      const seen = at.get(id);
      if (seen !== undefined) {
        const loop = path.slice(seen);
        for (const member of loop) inLoop.add(member);
        loops.push(loop);
        break;
      }
      at.set(id, path.length);
      path.push(id);
    }
  }
  return loops;
}

/**
 * The key a route's `questions_routed` names its asker by: a Do's todo's
 * ref, any other session's own ref, else its title, as the routes write it.
 */
async function routeKey(askerId: string): Promise<string | null> {
  const record = await getSession(askerId);
  if (!record) return null;
  return (await originRef(record)) ?? record.title;
}

/**
 * When the asker's batch first went to its holder: the holder's newest
 * `questions_routed` holding the batch's head (`routeHolder`), the time a
 * kept route keeps as `since`. Never the asker's own `routedAt`, which a
 * re-ask resets. Null where the store has none.
 */
async function firstRoutedAt(askerId: string, holderId: string, head: string): Promise<number | null> {
  const key = await routeKey(askerId);
  if (!key) return null;
  return (await routeHolder(askerId, [holderId], key, head))?.at ?? null;
}

/**
 * The park sweep's backstop (AFK-10277): a loop that stood before the
 * routes refused one, or that a server's restart kept, is broken by sending
 * on the route in it that first went to its holder latest, the one that
 * closed it. It is forwarded with the role rung open, since the holder
 * never looked at it, and `reach` then passes the looped holder over. Not
 * awaited, as `settleRoutesTo` isn't: the role rung may start a session.
 * Returns the askers whose routes it sent on.
 */
export async function breakRouteLoops(): Promise<string[]> {
  const ids = [...liveSessions.live.keys()].filter((id) => liveRoutedTo(id) !== null);
  const broken: string[] = [];
  for (const loop of routeLoops(ids, liveRoutedTo)) {
    let latest: { askerId: string; at: number } | null = null;
    for (const askerId of loop) {
      const asker = liveSessions.live.get(askerId);
      const holderId = liveRoutedTo(askerId);
      const head = asker?.routedQuestions[0];
      if (!asker || !holderId || !head) continue;
      const at = (await firstRoutedAt(askerId, holderId, head)) ?? -Infinity;
      if (!latest || at >= latest.at) latest = { askerId, at };
    }
    if (!latest) continue;
    const askerId = latest.askerId;
    const asker = liveSessions.live.get(askerId);
    const holderId = liveRoutedTo(askerId);
    // Read again: the store round trips above may have let it settle.
    if (!asker || !holderId || !waitsOnAsker(holderId, askerId)) continue;
    log.info("route-loops", `the sweep broke a route loop: ${askerId}'s questions leave ${holderId}, which waits on it, and go on past it`);
    void asker.forwardRouted(`${asker.grillState?.routedTo ?? holderId} waits on this session's own question`, false, undefined, true).then(
      (sent) => log.info("route-loops", `${askerId}'s ${sent.length} question(s) went on from ${holderId} to ${asker.routedTo ?? "its store or card"}`),
      (e) => log.error("route-loops", `could not send ${askerId}'s questions on from ${holderId}`, e),
    );
    broken.push(askerId);
  }
  return broken;
}
