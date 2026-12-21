import type { Actor } from "../domain/jobs";
import type { Todo } from "../domain/todos";
import { getTodo } from "../store/bound/products";
import { getRequest } from "../store/bound/teams";
import type { StoredRequest } from "../store/requests";
import { reopenRequest, requestClosedBy } from "./close";

/** Why a request raised in a tracker closes only with its issue, as a person reads it on its page. */
export function trackerRequestRefusal(ref: string, key: string | null): string {
  return `${ref} was raised in the team's tracker${key ? ` as ${key}` : ""}, and closes when the issue there does: the team marks it done there, and a session drops it with close_todo, which closes the issue as not planned.`;
}

/** What a person's press reads of a todo: whether it is refused, how its state is written, and what follows the write. */
export interface RequestPress {
  refused: string | null;
  /** Write the state: for a request's reopen, behind its team (`reopenRequest`), refused where the team is gone, nothing written. */
  write: (write: () => Promise<Todo | null>) => Promise<{ todo: Todo | null; refused: string | null }>;
  after: (now: Todo | null, by: Actor | null, reason: string) => Promise<void>;
}

/**
 * A person's close or reopen of a todo on its page (`PATCH /api/todos/[id]`),
 * as a request reads it: a request raised in a tracker is refused, since it
 * closes with its issue; any other request keeps how it closed once the todo
 * has (`after`), and reopens only while its team is there, its closing
 * cleared as it does (`write`, AFK-14676). On any other todo, nothing.
 */
export async function requestPressed(todo: Todo | null, state: unknown): Promise<RequestPress> {
  const request = todo?.hold === "request" ? await getRequest(todo.id) : null;
  const pressed = request && pressOf(request, state);
  const linkedId = pressed?.press === "closed" ? pressed.request.request.linkedTodoId : null;
  if (pressed && linkedId) {
    const linked = await getTodo(linkedId);
    return { refused: trackerRequestRefusal(pressed.request.ref, linked?.issue?.key ?? null), write: plainWrite, after: async () => {} };
  }
  return {
    refused: null,
    write: pressed?.press === "open" ? (write) => reopenRequest(pressed.request, write) : plainWrite,
    after: async (now, by, reason) => {
      if (pressed?.press === "closed" && now?.state === "closed") await requestClosedBy(pressed.request, now.outcome, by ? { person: by } : { name: "someone" }, reason || null);
    },
  };
}

/** Backlog's check before it closes a selection (AFK-14678): the page's refusal for the first request in it raised in a tracker, before any row is written; null where none is. */
export async function selectionCloseRefusal(todos: readonly Todo[]): Promise<string | null> {
  for (const todo of todos.filter((t) => t.hold === "request")) {
    const { refused } = await requestPressed(todo, "closed");
    if (refused) return refused;
  }
  return null;
}

/** A write no request's team holds. */
const plainWrite = async (write: () => Promise<Todo | null>) => ({ todo: await write(), refused: null });

/** Which way a person's press moves a request: closes an open one, reopens a closed one, or neither. */
function pressOf(request: StoredRequest, state: unknown): { request: StoredRequest; press: "open" | "closed" } | null {
  if (state === "closed" && request.state === "open") return { request, press: "closed" };
  if (state === "open" && request.state === "closed") return { request, press: "open" };
  return null;
}
