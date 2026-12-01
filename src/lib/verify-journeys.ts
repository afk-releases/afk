import { journeysOnMain } from "./store/bound/journey-runs";
import { journeysOnProduct } from "./store/bound/journeys";
import type { Journey } from "./domain/journeys";
import type { Product } from "./domain/products";
import type { Todo } from "./domain/todos";
import { criteriaOf, declarationsAt } from "./journey-changes";
import { journeysNamed } from "./journey-lines";
import { changesOf, journeysRow, type TouchedJourney } from "./journeys-gate";
import type { JourneyDeclaration } from "./journeys-spec";
import { mainRefOf, MAIN_UNREAD } from "./main-ref";

/**
 * The journeys a Do's change touches (AFK-1852), for its Verify's brief:
 * those whose test file or `.afk/journeys.yaml` entry it changes, read from
 * main's copy and the branch's in afk's bare repo, and those its todo's
 * `Journey:` line names, each with its newest result on main, as
 * `journeyChanges` decides it (AFK-3754). Never throws: what can't be read
 * is said in the row.
 */
export async function journeysOfChange(product: Product, todo: Todo, git: string, head: string, paths: string[] | null): Promise<string> {
  try {
    const journeys = await journeysOnProduct(product.id);
    if (journeys.length === 0) return journeysRow([]);
    if (!paths) return journeysRow("the paths the branch changes couldn't be read");
    const main = await mainRefOf(git);
    if (!main) return journeysRow(MAIN_UNREAD);
    const read = async (ref: string): Promise<JourneyDeclaration[] | null> => {
      const at = await declarationsAt(git, ref);
      if (at.state === "unparsed") throw new Error(at.why);
      return at.state === "read" ? at.file.journeys : null;
    };
    const criteria = (await criteriaOf([todo.ref])).get(todo.ref) ?? null;
    const named = journeysNamed(criteria, journeys.map((j) => j.ref));
    const changes = changesOf((await read(main)) ?? [], await read(head), paths, named.length > 0 ? { todo: todo.ref, refs: named } : null);
    if (changes.size === 0) return journeysRow([]);
    const onMain = await journeysOnMain(product.id, [...changes.keys()]);
    const touched: TouchedJourney[] = journeys
      .filter((j) => changes.has(j.ref))
      .map((j) => {
        const m = onMain.get(j.ref);
        return { ref: j.ref, title: j.title, state: j.state, change: changes.get(j.ref)!, onMain: m ? { result: m.result, sha: m.landedSha, at: m.recordedAt } : null };
      });
    return journeysRow(touched);
  } catch (e) {
    return journeysRow((e as Error).message.slice(0, 300));
  }
}

/**
 * A product's complete journeys, oldest first, each with the steps its test
 * on main named at its newest landed run, null before that test ran there
 * (AFK-3684): what `list_journeys` gives a plan's author, and what a plan
 * Verify reads the draft against, so both see the screens each step walks.
 */
export async function completeJourneySteps(productId: string, all?: readonly Journey[]): Promise<Map<string, string[] | null>> {
  const complete = (all ?? (await journeysOnProduct(productId))).filter((j) => j.state === "complete");
  const onMain = await journeysOnMain(productId, complete.map((j) => j.ref), { steps: true });
  return new Map(complete.map((j) => [j.ref, onMain.get(j.ref)?.steps ?? null]));
}

/** The same, as a plan Verify's brief lists them: ref, title and steps. */
export async function planJourneys(productId: string): Promise<{ ref: string; title: string; steps: string[] | null }[]> {
  const all = await journeysOnProduct(productId);
  const steps = await completeJourneySteps(productId, all);
  return all.filter((j) => steps.has(j.ref)).map((j) => ({ ref: j.ref, title: j.title, steps: steps.get(j.ref)! }));
}
