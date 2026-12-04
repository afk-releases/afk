import { getSession } from "./store/bound/sessions";
import type { RoleJob } from "./domain/jobs";
import type { Todo } from "./domain/todos";

/**
 * Whether a session of the role `job` on this product filed the todo
 * (AFK-12652): the one test both credential_reach's `add`, which refuses
 * such a todo for the ops manager, and the routed lead, which tells the
 * role it filed it, read, so the two can't drift apart.
 */
export async function filedByRole(todo: Pick<Todo, "creatorSessionId">, job: RoleJob, productId: string): Promise<boolean> {
  if (!todo.creatorSessionId) return false;
  const filer = await getSession(todo.creatorSessionId);
  // One comparison of the filer's job, altitude and product against the role's.
  return [filer?.job, filer?.altitude, filer?.attachId].join("/") === [job, "product", productId].join("/");
}
