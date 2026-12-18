import { getTodo } from "../store/bound/products";
import { fileRequest, JudgeRefused, RequestRefused, type RequestDeps, type RequestFiled, type RequestInput } from "../requests/file";
import type { Todo } from "../domain/todos";
import type { Writing } from "../domain/person-state";
import { filingOf, writingFailed, writingFiled } from "./filing";

/**
 * The `conversation` job's filing mode's one write (AFK-14300, part G of
 * AFK-14150's plan): the request afk writes from a person's words, filed
 * through `fileRequest` and its judge for the Ask they set Blocked on
 * another team, to that team alone. The Ask, not its waiting work, needs
 * what it files. One attempt: a judge's refusal ends the writing, and the
 * Ask's box gives the reason; another call after that files nothing.
 */

/** What the session tells the tool: the request, never its team or its work, which afk holds. */
export type FilingInput = Pick<RequestInput, "kind" | "title" | "need" | "why" | "known" | "join" | "checkedOpen">;

/** What a session that writes for no Ask, or writes no more, is told. */
export const NO_FILING = "This session writes no request now: there is nothing for it to file. End your turn.";

/** The Ask a session writes for, and its writing; null where it writes for none, or writes no more. */
async function askOf(sessionId: string): Promise<{ ask: Todo; writing: Writing } | null> {
  const f = await filingOf(sessionId);
  const ask = f ? await getTodo(f.askId) : null;
  return ask ? { ask, writing: f!.writing } : null;
}

/** File the request for the Ask this session writes for, and say what came of it, as the tool's answer. */
export async function fileForAsk(sessionId: string, input: FilingInput, deps: RequestDeps = {}): Promise<string> {
  const f = await askOf(sessionId);
  if (!f) return NO_FILING;
  const { ask } = f;
  try {
    const filed = await fileRequest({ ...input, team: f.writing.team.name, for: [ask.ref], forAsk: ask.id, sessionId, ownProductId: ask.productId }, deps);
    return await filedWords(ask, sessionId, filed);
  } catch (e) {
    return await refusedWords(ask, sessionId, e);
  }
}

/** What the session hears of a filing that went through: the team's open requests to read first, or the request the Ask now needs. */
async function filedWords(ask: Todo, sessionId: string, filed: RequestFiled): Promise<string> {
  if ("open" in filed) {
    return JSON.stringify({ filed: false, team: filed.team, open: filed.open, next: `Nothing was filed: ${filed.team} has open requests. Where one asks what the words need, call again with \`join\` naming it; otherwise call again with \`checked_open: true\`.` });
  }
  const request = filed.filed ? filed.request : filed.joined;
  await writingFiled(ask.id, sessionId, { id: request.id, ref: request.ref, productId: request.productId });
  return JSON.stringify({ [filed.filed ? "filed" : "joined"]: request.ref, team: filed.team, next: `${ask.ref} waits on ${request.ref} now. End your turn.` });
}

/** What the session hears of a refusal: the judge's ends the writing with its reason; any other it puts right and calls again. */
async function refusedWords(ask: Todo, sessionId: string, e: unknown): Promise<string> {
  if (e instanceof JudgeRefused) {
    await writingFailed(ask.id, sessionId, e.said);
    return JSON.stringify({ filed: false, refused: e.said, next: `afk's judge refused it, so nothing was filed, and ${ask.ref}'s box gives the reason to the person, who changes their words. Don't try again: end your turn.` });
  }
  if (e instanceof RequestRefused) return JSON.stringify({ filed: false, refused: e.message, next: "Put right what it names and call again." });
  throw e;
}
