import { teamBlockOf, type BlockOnTeam, type PersonState, type Writing } from "../domain/person-state";
import type { RequestRef } from "../domain/requests";
import { log } from "../log";
import { askFiledBy, asksBlockedOn, changePersonState, getTeam } from "../store/bound/teams";

/**
 * What follows afk's writing of a team request from a person's words, and a
 * request a block waits on closing (AFK-14300, part G of AFK-14150's plan).
 * Each writes the Ask's state only where it still stands as the event
 * found it: a filing session's outcome only while it is still the Ask's
 * writer, and the box only while the Ask is still blocked on that team, so
 * a person's own set-back always holds.
 */

/** The open Ask a filing session writes for, and what it writes from; null where it writes for none. */
export async function filingOf(sessionId: string): Promise<{ askId: string; writing: Writing } | null> {
  const askId = await askFiledBy(sessionId);
  if (!askId) return null;
  const { personStates } = await import("../store/bound/teams");
  const writing = (await personStates([askId])).get(askId)?.writing;
  return writing?.sessionId === sessionId ? { askId, writing } : null;
}

/** The block on the team a writing was for, while it still waits on that writing with no request yet; null otherwise. */
function writingBlock(now: PersonState, w: Writing): BlockOnTeam | null {
  const block = teamBlockOf(now);
  if (!block || block.request) return null;
  return block.team.id === w.team.id ? block : null;
}

/** End a session's writing, its block put as `end` says where it still waits on it, where the session is still the Ask's writer. */
async function endWriting(askId: string, sessionId: string, end: (block: BlockOnTeam) => BlockOnTeam): Promise<void> {
  await changePersonState(askId, (now) => {
    if (now?.writing?.sessionId !== sessionId) return undefined;
    const block = writingBlock(now, now.writing);
    return block ? { ...now, writing: null, block: end(block) } : { ...now, writing: null };
  });
}

/** The session filed or joined a request: the Ask already needs it (`fileRequest`), and its box names it where it still waits on the writing. */
export async function writingFiled(askId: string, sessionId: string, request: RequestRef): Promise<void> {
  await endWriting(askId, sessionId, (block) => ({ ...block, request, failed: null }));
}

/** The judge refused, or the session ended without filing (`refused` null): the box gives the reason where it still waits on the writing. */
export async function writingFailed(askId: string, sessionId: string, refused: string | null): Promise<void> {
  await endWriting(askId, sessionId, (block) => ({ ...block, failed: { at: new Date().toISOString(), refused } }));
}

/** A filing session ended: where it never filed nor was refused, its Ask reads that afk couldn't write the request this time. */
export async function filingSessionEnded(sessionId: string): Promise<void> {
  const f = await filingOf(sessionId);
  if (f) await writingFailed(f.askId, sessionId, null);
}

/** A request as a closing names it. */
type ClosedRequest = { id: string; ref: string; productId: string; request: { teamId: string } };

/**
 * A request closed (`requestClosedTold`): answered, each Ask blocked on it
 * is back to On it, its setter told once; merged by a tidy, each block now
 * waits on the request kept. Any other closing leaves them as they are.
 */
export async function blocksOnClosedRequest(request: ClosedRequest, how: string, into: RequestRef | null): Promise<void> {
  if (how === "answered") return await moveBlocks(request, await liftTo(request));
  if (how === "merged" && into) await moveBlocks(request, (now, block) => ({ ...now, block: { ...block, request: into } }));
}

/** On it again, telling whoever set the block that the team answered the request. */
async function liftTo(request: ClosedRequest): Promise<(now: PersonState) => PersonState> {
  const team = (await getTeam(request.request.teamId))?.name ?? "The team";
  return (now) => {
    const at = new Date().toISOString();
    return { ...now, state: "on_it", at, block: null, told: { at, why: { by: "answer", team, request: request.ref, productId: request.productId } } };
  };
}

/** Each open Ask still blocked on the request, moved as `move` says; a write that fails is logged, never thrown. */
async function moveBlocks(request: ClosedRequest, move: (now: PersonState, block: BlockOnTeam) => PersonState): Promise<void> {
  for (const askId of await asksBlockedOn(request.id)) {
    try {
      await changePersonState(askId, (now) => {
        const block = teamBlockOf(now);
        return block?.request?.id === request.id ? move(now!, block) : undefined;
      });
    } catch (e) {
      log.warn("person-state", `couldn't move the block of ${askId} on ${request.ref}: ${(e as Error).message}`);
    }
  }
}
