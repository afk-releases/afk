import { hiddenKey } from "./hidden-key";
import type { LoopEdge } from "./domain/wait-loops";

/**
 * A loop's words as a reader may read them (AFK-2320), apart from
 * `wait-loops.ts`, which the browser's bundle loads, and from
 * `ref-sight.ts`'s page cuts, so the store refuses a loop without loading
 * either (AFK-5227).
 */

/** Whether a reader sees a product's todos: the one question a loop's words ask of them. */
export type Sees = (productId: string) => boolean;

/**
 * A loop's edges as the reader may see them (AFK-2320): writing an edge
 * needs reach only on its two ends, but a refusal names the whole path back,
 * so each todo on a product the reader can't see loses its ref and its
 * label, and is said only as "a todo on a product you can't see"
 * (`loopLine`, which says a run of them once). One they can see is named
 * as it is.
 */
export function loopFor<E extends LoopEdge>(edges: readonly E[], sees: Sees): E[] {
  return edges.map((e) => {
    const from = sees(e.fromProductId);
    const to = sees(e.toProductId);
    if (from && to) return e;
    return {
      ...e,
      ...(from ? {} : { fromId: hiddenKey(e.fromId), fromRef: "", fromProductId: "", fromHidden: true as const }),
      ...(to ? {} : { toId: hiddenKey(e.toId), toRef: "", toProductId: "", toHidden: true as const }),
      // A session's name leads with its product, so it goes with a hidden end; a target is the waiting todo's product's.
      label: from && e.kind === "delivery" ? e.label : null,
    };
  });
}

