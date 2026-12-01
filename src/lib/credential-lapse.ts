import { moveCredentialJobs } from "./credential-files";
import { lapseTodoCredentials, restoreCredentialTodo } from "./store/bound/credentials";
import { recordSettingWrite } from "./store/bound/people";
import type { Credential } from "./domain/credentials";
import type { Todo } from "./domain/todos";
import { log } from "./log";

/**
 * A todo's reach on a key lapses at its close (AFK-11139). Every close comes
 * through `store/bound/todo-writes.ts`'s seam, which calls this from the
 * session manager's hook beside ending the todo's Dos: each row of its
 * product naming it loses it while an open todo stays on the row, so a
 * reopened todo is handed nothing. A row left with no open todo is retired
 * instead and keeps its content: deleting a key is a person's, on
 * Settings, or the ops manager's recorded `retire` (`credential_reach`).
 *
 * The row is written first and the todo's own copy removed after, as
 * `moveCredentialJobs` orders it, since a Do on the row is handed the copy
 * of the first todo it names. Where that removal fails, the todo goes back
 * on the row, so no copy is left that no row names, and the close stands:
 * the key reaches no session of a closed todo, and a later Remove, retire or
 * change of reach removes the copy. Each row afk moved is recorded as a
 * settings write with no person.
 */
export async function lapseClosedTodoCredentials(todo: Pick<Todo, "id" | "ref" | "productId">): Promise<void> {
  for (const { before, after } of await lapseTodoCredentials(todo.id)) {
    const action = after.retiredAt ? "retired at close" : await followCopy(before, after, todo);
    await recordSettingWrite({
      person: null,
      scope: `product:${todo.productId}`,
      what: "product.credential.update",
      value: { id: after.id, envVar: after.envVar, action, by: "afk", todo: todo.ref },
    });
  }
}

/** Remove the closed todo's own copy, or put the todo back on the row where that fails: what the record says was done. */
async function followCopy(before: Credential, after: Credential, todo: Pick<Todo, "id" | "ref">): Promise<string> {
  try {
    await moveCredentialJobs(before, after);
    return "lapsed at close";
  } catch (e) {
    await restoreCredentialTodo(after.id, todo.id);
    log.error("credentials", `${todo.ref} closed, and ${after.envVar}'s copy for it could not be removed, so it stays on the row`, e);
    return "kept at close, its copy not removed";
  }
}
