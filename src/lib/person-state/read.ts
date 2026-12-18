import { teamBlockOf, type BlockOnTeam, type PersonState } from "../domain/person-state";
import type { Todo } from "../domain/todos";
import { personStates } from "../store/bound/teams";

/**
 * Where a person stands on an Ask or a request, as its pane reads it
 * (AFK-14300): none on anything else, or on a click op, which takes none.
 * A writing whose session is no longer live, which ended some way its turn's
 * end never saw, reads as afk couldn't write the request, as a filed
 * conversation whose reader ended reads Not read yet (AFK-14297): read so,
 * never written by the read.
 */
export async function paneState(todo: Todo): Promise<PersonState | null> {
  if (!takesState(todo)) return null;
  const state = (await personStates([todo.id])).get(todo.id) ?? null;
  if (!state?.writing || (await live(state.writing.sessionId))) return state;
  return writingGone(state);
}

/** Whether a todo takes a person's state: an open Ask or request, but a click op. */
function takesState(todo: Todo): boolean {
  if (todo.state !== "open" || todo.clickOp) return false;
  return todo.hold === "ask" || todo.hold === "request";
}

/** A state whose writing's session is gone: its block, where it still waited on the writing, reads as afk couldn't write it. */
function writingGone(state: PersonState): PersonState {
  const block = waitingBlock(state);
  if (!block) return { ...state, writing: null };
  return { ...state, writing: null, block: { ...block, failed: { at: state.writing!.at, refused: null } } };
}

/** The block on a team, where it still waits on afk's writing: no request yet, and no failure said. */
function waitingBlock(state: PersonState): BlockOnTeam | null {
  const block = teamBlockOf(state);
  return block?.request ?? block?.failed ? null : block;
}

/** Whether a session is live: starting, working or waiting, rather than ended. */
async function live(sessionId: string): Promise<boolean> {
  const [{ getSession }, { isLiveStatus }] = await Promise.all([import("../store/bound/sessions"), import("../domain/sessions")]);
  const s = await getSession(sessionId);
  return !!s && isLiveStatus(s.status);
}
