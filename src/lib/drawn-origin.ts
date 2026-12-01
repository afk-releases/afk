import { getSession } from "./store/bound/sessions";
import { originRef } from "./session-rows";
import { answersAsFiler, profileOf } from "./job-profiles";
import type { DrawnOrigin } from "./preambles";

/**
 * The session that drew a Do's todo, as its briefing names it (AFK-290) — an
 * exploration or a codebase pass, which settled a shape with the user and
 * so holds a plan for a finding to be measured against. Undefined for the
 * three cases the clause must not be given in:
 *
 *  - **A todo nobody filed**, or one filed by a session the store has lost.
 *  - **A Do that filed it** (AFK-249), or a Chat before there were none. It found the work and holds no
 *    plan, so a finding is not its to take, and its Do's loose ends stay the
 *    user's exactly as before.
 *  - **An origin with no resume handle.** That is the one case `routeToOrigin`
 *    refuses, so it is the one case where the clause's promise that a route
 *    wakes an ended origin would be false. Read off the same field rather than
 *    asking the manager, because liveness is a fact about this instant and a
 *    spec outlives the turn that built it — while the handle, once recorded,
 *    stays.
 *  - **A Verify** (AFK-1892), which files a failed range's fix todos but
 *    answers nothing (`answersAsFiler`): `routeToOrigin` puts its todo's
 *    questions to the tech lead in its place (AFK-11253), which drew none
 *    of it, so there is still no plan to measure a finding against.
 *
 * The name is the ref where there is one and the title otherwise, which is
 * what the Do's card calls it too (`originRef`). Apart from
 * `session-specs.ts`, so routing a question reads it without loading every
 * briefing (AFK-8853).
 */
export async function drawnOrigin(creatorSessionId: string | null): Promise<DrawnOrigin | undefined> {
  const record = creatorSessionId ? await getSession(creatorSessionId) : null;
  if (!record || record.altitude === "todo") return undefined;
  if (!record.cliSessionId || !answersAsFiler(record)) return undefined;
  return {
    name: await originRef(record) ?? record.title,
    kind: profileOf(record).noun,
  };
}
