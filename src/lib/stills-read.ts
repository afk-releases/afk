import { getProduct, getTodo } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { answerOf, getStill } from "./store/bound/stills";
import type { StillPanePayload } from "./domain/journeys";
import { hrefsForSessions } from "./session-where";

/** Where a still's screenshot is served on the board. */
export function stillImageHref(productId: string, stillId: string): string {
  return `/api/products/${encodeURIComponent(productId)}/stills/${encodeURIComponent(stillId)}/image`;
}

/**
 * A todo's still as its Inbox pane reads it (AFK-1866): null where the
 * product has no such still. Its screenshot is served only once taken.
 */
export async function readStillPane(productId: string, stillId: string): Promise<StillPanePayload | null> {
  const [still, product] = await Promise.all([getStill(stillId), getProduct(productId)]);
  if (!still || !product || still.productId !== productId) return null;
  const [todo, answer] = await Promise.all([getTodo(still.todoId), answerOf(still.id)]);
  const session = answer?.sessionId ? await getSession(answer.sessionId) : null;
  const hrefs = session ? await hrefsForSessions([session]) : new Map<string, string | null>();
  return {
    id: still.id,
    productName: product.name,
    todoRef: still.todoRef,
    todoTitle: todo?.title ?? still.todoRef,
    line: still.line,
    sha: still.sha,
    takenAt: still.takenAt,
    image: still.state === "taken" && still.file ? stillImageHref(productId, still.id) : null,
    answered: answer
      ? {
          how: answer.how,
          at: answer.at,
          by: answer.personName,
          words: answer.words,
          sentTo: answer.sentTo,
          session: answer.sessionId ? { id: answer.sessionId, href: hrefs.get(answer.sessionId) ?? null } : null,
        }
      : null,
    // One taken before its todo lands goes back to that todo's Do (AFK-5505).
    redirectTo: still.branch ? "do" : product.rolesOn.includes("product_manager") ? "product_manager" : "exploration",
  };
}
