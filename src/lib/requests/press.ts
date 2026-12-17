import type { Actor } from "../domain/jobs";
import type { Todo } from "../domain/todos";
import { getTodo } from "../store/bound/products";
import { getRequest } from "../store/bound/teams";
import type { StoredRequest } from "../store/requests";
import { requestClosedBy, requestReopened } from "./close";
import type { RequestActor } from "./record";

/** Why a request raised in a tracker closes only with its issue, as a person reads it on its page. */
export function trackerRequestRefusal(ref: string, key: string | null): string {
  return `${ref} was raised in the team's tracker${key ? ` as ${key}` : ""}, and closes when the issue there does: the team marks it done there, and a session drops it with close_todo, which closes the issue as not planned.`;
}

/**
 * A person's close or reopen of a todo on its page (`PATCH /api/todos/[id]`),
 * as a request reads it: a request raised in a tracker is refused, since it
 * closes with its issue; any other request keeps how it closed once the todo
 * has, or clears it once reopened (`after`). On any other todo, nothing.
 */
export async function requestPressed(todo: Todo | null, state: unknown): Promise<{ refused: string | null; after: (now: Todo | null, by: Actor | null, reason: string) => Promise<void> }> {
  const request = todo?.hold === "request" ? await getRequest(todo.id) : null;
  const pressed = request && pressOf(request, state);
  const linkedId = pressed?.press === "closed" ? pressed.request.request.linkedTodoId : null;
  if (pressed && linkedId) {
    const linked = await getTodo(linkedId);
    return { refused: trackerRequestRefusal(pressed.request.ref, linked?.issue?.key ?? null), after: async () => {} };
  }
  return {
    refused: null,
    after: async (now, by, reason) => {
      if (pressed && now?.state === pressed.press) await afterPress(pressed.request, now, by ? { person: by } : { name: "someone" }, reason || null);
    },
  };
}

/** Which way a person's press moves a request: closes an open one, reopens a closed one, or neither. */
function pressOf(request: StoredRequest, state: unknown): { request: StoredRequest; press: "open" | "closed" } | null {
  if (state === "closed" && request.state === "open") return { request, press: "closed" };
  if (state === "open" && request.state === "closed") return { request, press: "open" };
  return null;
}

/** What follows a person's close or reopen of a request once the todo is written: its closing kept with the reason they gave, or cleared. */
async function afterPress(request: StoredRequest, now: Todo, by: RequestActor, reason: string | null): Promise<void> {
  if (now.state === "closed") await requestClosedBy(request, now.outcome, by, reason);
  else await requestReopened(now.id);
}

