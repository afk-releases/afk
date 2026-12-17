import { workOffMain, type OffMain } from "./close-on-main";
import type { Product } from "./domain/products";
import { journeysNamed } from "./journey-lines";
import { log } from "./log";
import { onActivityNaming } from "./store/bound/journeys";
import { lastLandedOf } from "./store/bound/landings";
import { getTodo } from "./store/bound/products";

/**
 * What a todo holds off main (AFK-14238, AFK-14355): what of its namespace
 * main lacks, read as close_todo reads a Do's work. The one decider of
 * whether work on a todo is still to land, for a fix todo a passed round
 * would close and for main's recording of a journey the todo names.
 */
export function offMainOf(product: Pick<Product, "id" | "slug" | "repos">, ref: string): Promise<OffMain[]> {
  return workOffMain(product, ref, (repo) => lastLandedOf(product.id, repo, ref));
}

/**
 * What of a todo's namespace is off main while a Do is on it: on Activity,
 * so a Do is live or parked there. A todo nobody is on runs no git, and
 * holds nothing.
 */
export async function heldOffMain(product: Product, t: { id: string; ref: string }): Promise<OffMain[]> {
  if (!(await getTodo(t.id))?.onActivityAt) return [];
  return await offMainOf(product, t.ref);
}

/** What `recordingHolders` reads: the open todos on Activity that may name the journeys, and what of a todo's namespace main lacks. */
export interface HoldReads {
  naming: (refs: string[]) => Promise<{ ref: string; criteria: string }[]>;
  offMain: (ref: string) => Promise<OffMain[]>;
}

export const holdReadsOf = (product: Pick<Product, "id" | "slug" | "repos">): HoldReads => ({
  naming: (refs) => onActivityNaming(product.id, refs),
  offMain: (ref) => offMainOf(product, ref),
});

/**
 * The todos holding back main's waiting recording of each journey, sorted,
 * by journey ref (AFK-1861, AFK-14355): open, on Activity, naming it on
 * their `Journey:` line, and holding work off main, which would change the
 * journey again once it lands. A Do parked with nothing off main holds
 * nothing. One whose namespace can't be read holds it, since its work may
 * be there.
 */
export async function recordingHolders(refs: readonly string[], reads: HoldReads): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(refs.map((r) => [r, []]));
  if (refs.length === 0) return out;
  const holding = (ref: string) =>
    reads.offMain(ref).then(
      (off) => off.length > 0,
      (e) => {
        log.warn("journeys", `what ${ref} holds off main wasn't read, so it holds the recordings it names`, e);
        return true;
      },
    );
  for (const t of await reads.naming([...refs])) {
    const named = journeysNamed(t.criteria, refs);
    if (named.length === 0 || !(await holding(t.ref))) continue;
    for (const j of named) out.get(j)!.push(t.ref);
  }
  for (const by of out.values()) by.sort();
  return out;
}
